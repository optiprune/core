import path from "pathe";
import {
  normalizeCanonicalPath,
  resolveDynamicPattern,
  resolveLocalSpecifier,
  resolvePackageExportTargets,
} from "./fs-utils.js";
import {
  STANDARD_SOURCE_EXTENSIONS,
  sourceCandidatesForOutput,
  stripOutputExtension,
} from "./source-mapping.js";
import { walkAst } from "./parser.js";
import type {
  AnalysisContext,
  DependencyEdge,
  ModuleRecord,
  ResolvedOptions,
  StronglyConnectedComponent,
} from "./types.js";

export interface GraphBuildResult {
  components: StronglyConnectedComponent[];
  reachable: Set<string>;
  maybeReachable: Set<string>;
  hasReachableUnknownDynamicBoundary: boolean;
  usedExports: Set<string>;
  /** Export usage inferred from a package.json public entry point is deliberately low confidence. */
  usedExportConfidence: Map<string, import("./types.js").Confidence>;
  usedMembers: Set<string>;
}

export interface ImportUsage {
  consumers: Set<string>;
  names: Set<string>;
  memberAccess: Map<string, Set<string>>; // Added for Member-Level Analysis: exportName -> Set of memberNames
  wildcard: boolean;
  reExportOnly: boolean;
}

interface CompiledPathAlias {
  alias: string;
  targets: string[];
  wildcardCount: number;
  matcher: RegExp;
}

const compiledPathAliasCache = new WeakMap<object, CompiledPathAlias[]>();

function compiledPathAliases(options: ResolvedOptions): CompiledPathAlias[] {
  const cached = compiledPathAliasCache.get(options);
  if (cached) return cached;

  const compiled = [...options.pathAliases.entries()]
    .map(([alias, targets]) => {
      const wildcardCount = (alias.match(/\*/g) ?? []).length;
      const aliasPattern = alias
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&"))
        .join("(.*)");
      return {
        alias,
        targets: [...targets],
        wildcardCount,
        matcher: new RegExp(`^${aliasPattern}$`),
      };
    })
    .sort((left, right) => {
      if (left.wildcardCount !== right.wildcardCount) {
        return left.wildcardCount - right.wildcardCount;
      }
      return right.alias.length - left.alias.length;
    });

  compiledPathAliasCache.set(options, compiled);
  return compiled;
}

/** Return whether a JSDoc tag gives an export/member a configured semantic. */
export function hasTagSemantic(
  value: { tags?: string[]; isIgnored?: boolean; isPublic?: boolean },
  options: ResolvedOptions,
  semantic: "ignore" | "public",
): boolean {
  return matchingTagSemantic(value, options, semantic) !== undefined;
}

/**
 * Returns the tag (without `@`) that gives an export/member a configured
 * semantic, or `undefined`. Reporting needs the tag's own name to tell the user
 * which tag had no effect, so callers use this instead of the boolean form.
 */
export function matchingTagSemantic(
  value: { tags?: string[]; isIgnored?: boolean; isPublic?: boolean },
  options: ResolvedOptions,
  semantic: "ignore" | "public",
): string | undefined {
  if (semantic === "ignore" && value.isIgnored) return configuredSemanticTags(options, semantic)[0];
  if (semantic === "public" && value.isPublic) return configuredSemanticTags(options, semantic)[0];
  const configured = new Set(configuredSemanticTags(options, semantic));
  for (const tag of value.tags ?? []) {
    const normalized = tag.toLowerCase().replace(/^@/, "");
    if (configured.has(normalized)) return normalized;
  }
  return undefined;
}

function configuredSemanticTags(options: ResolvedOptions, semantic: "ignore" | "public"): string[] {
  return [
    ...(semantic === "ignore" ? options.ignoreTags : options.publicTags),
    ...Object.entries(options.tagHints ?? {})
      .filter(([, mapped]) => mapped === semantic)
      .map(([tag]) => tag),
  ].map((tag) => tag.toLowerCase().replace(/^@/, ""));
}

/**
 * Tags that make an entry re-export protect the symbol it points to. Knip
 * documents `@public`, `@beta`, `@alias` and any excluded tag for this check, so
 * the marker tags are accepted here in addition to the configured semantics.
 */
const RE_EXPORT_PUBLIC_TAGS = new Set(["public", "beta", "alias"]);

export function isReExportProtectingTag(
  tags: string[] | undefined,
  options: ResolvedOptions,
): boolean {
  if (!tags || tags.length === 0) return false;
  if (matchingTagSemantic({ tags }, options, "ignore")) return true;
  if (matchingTagSemantic({ tags }, options, "public")) return true;
  return tags.some((tag) => RE_EXPORT_PUBLIC_TAGS.has(tag.toLowerCase().replace(/^@/, "")));
}

function dynamicParts(rawSpecifier: string): { prefix: string; suffix: string } | undefined {
  const marker = "${…}";
  const index = rawSpecifier.indexOf(marker);
  if (index < 0) {
    return undefined;
  }
  return {
    prefix: rawSpecifier.slice(0, index),
    suffix: rawSpecifier.slice(index + marker.length),
  };
}

/**
 * Reverse-maps a build artifact inside a package to the source files that may
 * have produced it. `tsconfig`-derived mappings are used when available; the
 * conventional `dist/` -> `src/` layout is the fallback so projects without
 * compiler metadata still resolve.
 */
function mappedSourceCandidates(
  absoluteTarget: string,
  pkgRoot: string,
  options: ResolvedOptions,
): string[] {
  const normalizedTarget = normalizeCanonicalPath(absoluteTarget);
  const normalizedPkgRoot = normalizeCanonicalPath(pkgRoot);
  const candidates: string[] = [];

  const mappings =
    options.sourceMappings?.get(normalizedPkgRoot) ??
    options.sourceMappings?.get(normalizeCanonicalPath(options.rootDir)) ??
    [];
  for (const mapping of mappings) {
    for (const candidate of sourceCandidatesForOutput(normalizedTarget, mapping)) {
      candidates.push(normalizeCanonicalPath(candidate));
    }
  }

  const relative = path.relative(normalizedPkgRoot, normalizedTarget);
  const [head, ...rest] = relative.split("/");
  if (head && ["dist", "build", "out", "lib"].includes(head) && rest.length > 0) {
    const stem = stripOutputExtension(rest.join("/"));
    if (stem !== undefined) {
      for (const extension of STANDARD_SOURCE_EXTENSIONS) {
        candidates.push(
          normalizeCanonicalPath(path.join(normalizedPkgRoot, "src", `${stem}${extension}`)),
        );
      }
    }
  }

  return [...new Set(candidates)];
}

function resolveEdge(
  edge: DependencyEdge,
  source: ModuleRecord,
  knownFiles: Set<string>,
  options: ResolvedOptions,
): void {
  if (edge.kind === "unknown-dynamic") {
    edge.resolution = "unknown";
    return;
  }

  if (edge.kind === "dynamic-pattern") {
    const parts = edge.dynamicPattern || dynamicParts(edge.rawSpecifier);
    if (!parts) {
      edge.resolution = "unknown";
      return;
    }
    const candidates = resolveDynamicPattern(source.id, parts.prefix, parts.suffix, knownFiles);
    const baseDirectory = path.resolve(path.dirname(source.id), parts.prefix || ".");
    edge.dynamicPattern = {
      prefix: parts.prefix,
      suffix: parts.suffix,
      baseDirectory,
      candidates,
    };
    edge.resolution = candidates.length > 0 ? "resolved" : "unresolved";
    return;
  }

  // 1. Try local resolution
  let target = resolveLocalSpecifier(source.id, edge.rawSpecifier, knownFiles, options.extensions);
  if (edge.rawSpecifier.startsWith(".")) {
    // console.log("Resolving " + edge.rawSpecifier + " from " + source.id + " -> " + target);
  }

  // 2. Try tsconfig path aliases. Match the most specific alias first and
  // substitute every wildcard capture in order (`@/*/test/*` is valid),
  // rather than reusing only the first capture.
  if (!target && options.pathAliases.size > 0) {
    for (const { alias, targets, wildcardCount, matcher } of compiledPathAliases(options)) {
      const match = edge.rawSpecifier.match(matcher);
      if (!match) continue;
      const sourceDirectory = path.dirname(source.id);
      // Target ordering cannot be cached with the alias matcher: the preferred
      // target depends on the importing file's sourceDirectory.
      const orderedTargets = [...targets].sort((left, right) => {
        const parentSegments = (candidate: string) =>
          path
            .relative(sourceDirectory, path.dirname(candidate))
            .split(/[\\/]+/)
            .filter((segment) => segment === "..").length;
        return parentSegments(left) - parentSegments(right);
      });

      for (const targetPattern of orderedTargets) {
        let captureIndex = 1;
        const resolvedSpecifier = targetPattern.replace(/\*/g, () => match[captureIndex++] ?? "");
        const absoluteTarget = path.isAbsolute(resolvedSpecifier)
          ? resolvedSpecifier
          : path.resolve(options.rootDir, options.baseUrl || ".", resolvedSpecifier);
        target = resolveLocalSpecifier(source.id, absoluteTarget, knownFiles, options.extensions);
        if (target) break;
      }
      if (target || wildcardCount === 0) break;
    }
  }

  // 3. Try Node.js package.json#imports aliases. These aliases are internal
  // module specifiers and must be resolved before falling back to an external
  // package; otherwise Layer 6 emits a false missing-dependency finding.
  if (!target && edge.rawSpecifier.startsWith("#")) {
    const aliases = [...(options.packageImports ?? new Map<string, string[]>()).entries()].sort(
      ([left], [right]) => right.length - left.length,
    );
    for (const [alias, targets] of aliases) {
      const wildcardIndex = alias.indexOf("*");
      const matched =
        wildcardIndex >= 0
          ? edge.rawSpecifier.startsWith(alias.slice(0, wildcardIndex)) &&
            edge.rawSpecifier.endsWith(alias.slice(wildcardIndex + 1))
          : edge.rawSpecifier === alias;
      if (!matched) continue;
      const wildcardValue =
        wildcardIndex >= 0
          ? edge.rawSpecifier.slice(
              alias.slice(0, wildcardIndex).length,
              edge.rawSpecifier.length - alias.slice(wildcardIndex + 1).length,
            )
          : "";
      for (const candidate of targets) {
        const substituted =
          wildcardIndex >= 0 ? candidate.replace(/\*/g, wildcardValue) : candidate;
        target = resolveLocalSpecifier(source.id, substituted, knownFiles, options.extensions);
        if (target) break;
      }
      if (target) break;
    }
  }

  // 4. Try baseUrl resolution (non-relative imports)
  if (
    !target &&
    options.baseUrl &&
    !edge.rawSpecifier.startsWith(".") &&
    !path.isAbsolute(edge.rawSpecifier)
  ) {
    const absoluteTarget = path.resolve(options.rootDir, options.baseUrl, edge.rawSpecifier);
    target = resolveLocalSpecifier(source.id, absoluteTarget, knownFiles, options.extensions);
  }

  // 5. Try Monorepo Workspace resolution
  if (!target && options.monorepo) {
    // Check if the specifier starts with a workspace package name
    for (const [pkgName, pkg] of options.monorepo.packageMap.entries()) {
      if (edge.rawSpecifier === pkgName || edge.rawSpecifier.startsWith(pkgName + "/")) {
        // Resolve to the package's entry point (main/exports)
        // For simplicity, we assume index.ts/js in the package root or src
        const subPath = edge.rawSpecifier.slice(pkgName.length);
        const pkgRoot = pkg.location;

        // Try common entry points if it's just the package name
        const normalize = (p: string): string => path.resolve(p).replace(/\\/g, "/");

        // Check if the subpath is empty or points to the root directory
        const isRoot = !subPath || subPath === "/" || subPath === "." || subPath === "./";

        // (a) Semantic `exports` resolution first. Condition order and fallback
        // arrays select the artifact a real consumer loads; the selected
        // artifact is then reverse-mapped to the source file that produced it.
        const subpathKey = isRoot
          ? "."
          : subPath.startsWith("./")
            ? subPath
            : `./${subPath.replace(/^\//, "")}`;
        const exportResolution = resolvePackageExportTargets(pkg.exportsField, subpathKey, {
          production: options.production,
        });
        if (exportResolution.matched) {
          const specifiers = [
            ...(exportResolution.target ? [exportResolution.target] : []),
            ...exportResolution.all.filter((candidate) => candidate !== exportResolution.target),
          ];
          for (const specifier of specifiers) {
            if (!specifier.startsWith(".")) continue;
            const absoluteTarget = normalize(path.resolve(pkgRoot, specifier));
            const mapped = mappedSourceCandidates(absoluteTarget, pkgRoot, options);
            target = mapped.find((candidate) => knownFiles.has(candidate));
            if (target) break;
            target = resolveLocalSpecifier(
              path.join(pkgRoot, "package.json"),
              specifier,
              knownFiles,
              options.extensions,
            );
            if (target) break;
          }
        }

        if (isRoot) {
          if (target) break;
          const entries = [
            "src/index.ts",
            "src/index.tsx",
            "src/index.mts",
            "src/index.mjs",
            "src/index.cjs",
            "src/index.js",
            "index.ts",
            "index.tsx",
            "index.mts",
            "index.mjs",
            "index.cjs",
            "index.js",
          ];

          // Build a lookup map of [normalizedPath -> originalKnownFilePath]
          const normalizedKnownMap = new Map<string, string>(
            Array.from(knownFiles).map((f: string) => [normalize(f), f]),
          );

          for (const e of entries) {
            const entryPath = normalize(path.join(pkgRoot, e));
            if (normalizedKnownMap.has(entryPath)) {
              target = normalizedKnownMap.get(entryPath);
              break;
            }
          }
        } else if (!target) {
          // Try the package-local sub-path first. Source repositories often
          // expose TypeScript source while their package export map names the
          // eventual JavaScript artifact.
          const localSpecifier = subPath.startsWith("./")
            ? subPath
            : `./${subPath.replace(/^\//, "")}`;
          target = resolveLocalSpecifier(
            path.join(pkgRoot, "package.json"),
            localSpecifier,
            knownFiles,
            options.extensions,
          );

          // When no built artifact exists, resolve one unambiguous source file
          // by its package-relative sub-path. This supports exports such as
          // `./chart` -> `src/Chart.tsx` without guessing among multiple files.
          if (!target) {
            const requested = subPath
              .replace(/^\.?\//, "")
              .replace(/\.[^./]+$/, "")
              .toLowerCase();
            const candidatePaths = new Set<string>([
              requested,
              `src/${requested}`,
              `${requested}/index`,
              `src/${requested}/index`,
            ]);

            const pkgRootNorm = normalize(pkgRoot);

            const candidates = Array.from(knownFiles).filter((filePath: string) => {
              const fileNorm = normalize(filePath);
              const relativePath = path.posix.relative(pkgRootNorm, fileNorm);
              const sourcePath = relativePath.replace(/\.[^./]+$/, "").toLowerCase();
              return candidatePaths.has(sourcePath);
            });
            if (candidates.length === 1) target = candidates[0];
          }
        }

        if (target) break;
      }
    }
  }

  if (target) {
    edge.target = target;
    edge.resolution = "resolved";
  } else if (
    edge.rawSpecifier.startsWith(".") ||
    edge.rawSpecifier.startsWith("/") ||
    edge.rawSpecifier.startsWith("file:")
  ) {
    edge.resolution = "unresolved";
  } else {
    edge.resolution = "external";
  }
}

/**
 * Resolve a concrete runtime import specifier using the same rules as the
 * static graph builder. Layer 4 calls this after its WASM sandbox evaluates a
 * dynamic import expression, including workspace package subpaths.
 */
export function resolveConcreteSpecifier(
  sourceFile: string,
  specifier: string,
  knownFiles: Set<string>,
  options: ResolvedOptions,
): string | undefined {
  const source: ModuleRecord = {
    id: sourceFile,
    relativePath: sourceFile,
    parseStatus: "parsed",
    parseDiagnostics: [],
    sourceText: "",
    exports: [],
    edges: [],
    hasUnknownDynamicBoundary: false,
    hasParseError: false,
    hasUnresolvedCommonJsExports: false,
    scannedDirectories: [],
    dynamicImportCandidates: [],
  };
  const edge: DependencyEdge = {
    source: sourceFile,
    rawSpecifier: specifier,
    kind: "import",
    importedNames: [],
    resolution: "unknown",
  };
  resolveEdge(edge, source, knownFiles, options);
  return edge.target;
}

export function resolveDependencies(
  modules: Map<string, ModuleRecord>,
  options: ResolvedOptions,
): void {
  const knownFiles = new Set(modules.keys());
  for (const module of modules.values()) {
    for (const edge of module.edges) {
      resolveEdge(edge, module, knownFiles, options);
    }
  }
}

export function edgeTargets(edge: DependencyEdge): string[] {
  if (edge.target) {
    return [edge.target];
  }
  if (edge.resolution === "resolved" && edge.runtimeTargets) {
    return edge.runtimeTargets;
  }
  return edge.dynamicPattern?.candidates ?? [];
}

interface AdjacencyIndex {
  forward: Map<string, string[]>;
  reverse: Map<string, string[]>;
}

function buildAdjacencyIndex(modules: Map<string, ModuleRecord>): AdjacencyIndex {
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const moduleId of modules.keys()) {
    forward.set(moduleId, []);
    reverse.set(moduleId, []);
  }
  for (const module of modules.values()) {
    const targets = module.edges.flatMap(edgeTargets).filter((target) => modules.has(target));
    forward.set(module.id, targets);
    for (const target of targets) {
      const reverseTargets = reverse.get(target);
      if (reverseTargets) {
        reverseTargets.push(module.id);
      }
    }
  }
  return { forward, reverse };
}

/** Kosaraju with explicit stacks avoids stack overflows on deep graphs and cycles. */
export function stronglyConnectedComponents(
  modules: Map<string, ModuleRecord>,
): StronglyConnectedComponent[] {
  const visited = new Set<string>();
  const finishOrder: string[] = [];
  const adjacency = buildAdjacencyIndex(modules);

  for (const root of modules.keys()) {
    if (visited.has(root)) {
      continue;
    }
    const stack: Array<{ moduleId: string; nextIndex: number; neighbors: string[] }> = [];
    visited.add(root);
    stack.push({
      moduleId: root,
      nextIndex: 0,
      neighbors: adjacency.forward.get(root) ?? [],
    });

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (!frame) {
        break;
      }
      if (frame.nextIndex < frame.neighbors.length) {
        const neighbor = frame.neighbors[frame.nextIndex];
        frame.nextIndex += 1;
        if (neighbor && !visited.has(neighbor)) {
          visited.add(neighbor);
          stack.push({
            moduleId: neighbor,
            nextIndex: 0,
            neighbors: adjacency.forward.get(neighbor) ?? [],
          });
        }
      } else {
        finishOrder.push(frame.moduleId);
        stack.pop();
      }
    }
  }

  const assigned = new Set<string>();
  const components: StronglyConnectedComponent[] = [];

  while (finishOrder.length > 0) {
    const root = finishOrder.pop();
    if (!root || assigned.has(root)) {
      continue;
    }
    const members: string[] = [];
    const stack = [root];
    assigned.add(root);
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) {
        continue;
      }
      members.push(current);
      for (const neighbor of adjacency.reverse.get(current) ?? []) {
        if (!assigned.has(neighbor)) {
          assigned.add(neighbor);
          stack.push(neighbor);
        }
      }
    }
    members.sort((left, right) => left.localeCompare(right));
    const selfLoop =
      members.length === 1 &&
      (adjacency.forward.get(members[0] ?? "") ?? []).includes(members[0] ?? "");
    components.push({
      id: components.length,
      modules: members,
      isCycle: members.length > 1 || selfLoop,
    });
  }

  return components;
}

type ReachabilityCertainty = "exact" | "maybe";

interface ReachabilityWorkItem {
  moduleId: string;
  certainty: ReachabilityCertainty;
}

/**
 * Traverse the graph iteratively. Pattern imports and edges extracted from malformed files
 * propagate `maybe` reachability. A reachable completely unknown dynamic boundary makes every
 * project module only maybe-reachable, preventing unsafe unreachable-file claims.
 */
export function calculateReachability(
  modules: Map<string, ModuleRecord>,
  entryPoints: Set<string>,
  ignoreUnknownImport = false,
): Pick<GraphBuildResult, "reachable" | "maybeReachable" | "hasReachableUnknownDynamicBoundary"> {
  const reachable = new Set<string>();
  const maybeReachable = new Set<string>();
  const queue: ReachabilityWorkItem[] = [...entryPoints].map((moduleId) => ({
    moduleId,
    certainty: "exact",
  }));
  let cursor = 0;
  let hasReachableUnknownDynamicBoundary = false;

  while (cursor < queue.length) {
    const current = queue[cursor];
    cursor += 1;
    if (!current || !modules.has(current.moduleId)) {
      continue;
    }

    if (current.certainty === "exact") {
      if (reachable.has(current.moduleId)) {
        continue;
      }
      reachable.add(current.moduleId);
      maybeReachable.delete(current.moduleId);
    } else if (reachable.has(current.moduleId) || maybeReachable.has(current.moduleId)) {
      continue;
    } else {
      maybeReachable.add(current.moduleId);
    }

    const module = modules.get(current.moduleId);
    if (!module) {
      continue;
    }
    if (!ignoreUnknownImport && module.hasUnknownDynamicBoundary) {
      hasReachableUnknownDynamicBoundary = true;
    }

    for (const edge of module.edges) {
      if (
        ignoreUnknownImport &&
        (edge.kind === "dynamic-pattern" || edge.kind === "unknown-dynamic")
      ) {
        continue;
      }
      // Type-only imports DO contribute to file reachability, but not necessarily runtime usage
      // The `isTypeOnly` flag is preserved on the edge for later analysis.
      // If a module has a parse error, we treat its edges as "maybe" because the AST might be incomplete.
      const edgeIsMaybe =
        (edge.kind === "dynamic-pattern" && edge.resolution !== "resolved") || module.hasParseError;
      const childCertainty: ReachabilityCertainty =
        current.certainty === "maybe" || edgeIsMaybe ? "maybe" : "exact";
      for (const target of edgeTargets(edge)) {
        queue.push({ moduleId: target, certainty: childCertainty });
      }
    }
  }

  // Generic Dynamic Discovery:
  // If a reachable module scans a directory (readdir) and also has dynamic import patterns,
  // we assume it's a plugin loader and mark all files in that directory as maybe-reachable.
  for (const module of modules.values()) {
    if (!ignoreUnknownImport && reachable.has(module.id)) {
      const hasDynamicPatterns = module.edges.some(
        (e) => e.kind === "dynamic-pattern" || e.kind === "unknown-dynamic",
      );
      const hasScannedDirs = module.scannedDirectories && module.scannedDirectories.length > 0;

      if (hasDynamicPatterns && (hasScannedDirs || module.hasUnknownDynamicBoundary)) {
        if (hasScannedDirs) {
          for (const dir of module.scannedDirectories) {
            // Resolve the scanned directory relative to the module
            const absoluteDir = path.resolve(path.dirname(module.id), dir);
            for (const candidate of modules.keys()) {
              if (!reachable.has(candidate) && !maybeReachable.has(candidate)) {
                // Require a real path boundary. Without the separator check,
                // scanning `plugins` also keeps `plugins-old/**` alive.
                const normalizedCandidate = path.normalize(candidate);
                const normalizedDirectory = path.normalize(absoluteDir);
                if (
                  normalizedCandidate === normalizedDirectory ||
                  normalizedCandidate.startsWith(`${normalizedDirectory}/`)
                ) {
                  maybeReachable.add(candidate);
                }
              }
            }
          }
        }

        // If we have an unknown dynamic boundary (like a variable readdir or unknown import),
        // we must be conservative to ensure "World Peace" and not flag unreachable files
        // that might be part of this dynamic system.
        if (module.hasUnknownDynamicBoundary) {
          hasReachableUnknownDynamicBoundary = true;
        }
      }
    }
  }

  // Do not turn one unknown dynamic import into a repository-wide maybe edge.
  // Directory scans above already scope uncertainty to the scanned directory.
  // An unknown import with no discoverable directory remains represented by the
  // flag, allowing callers to lower confidence without hiding every dead file.

  return { reachable, maybeReachable, hasReachableUnknownDynamicBoundary };
}

export function buildImportUsage(modules: Map<string, ModuleRecord>): Map<string, ImportUsage> {
  const usage = new Map<string, ImportUsage>();
  const typeNameFromAnnotation = (annotation: any): string | undefined => {
    const typeName = annotation?.typeAnnotation?.typeName ?? annotation?.typeName;
    return typeName?.type === "Identifier" ? typeName.name : undefined;
  };

  // Collect the exact imported bindings whose return type can be relevant.
  // The previous implementation walked a target AST once per binding; indexing
  // each requested target once avoids repeated whole-module traversals.
  const requestedReturnTypes = new Map<string, Set<string>>();
  for (const module of modules.values()) {
    for (const edge of module.edges) {
      const targetId = edgeTargets(edge)[0];
      if (!targetId || !modules.has(targetId)) continue;
      let requestedNames = requestedReturnTypes.get(targetId);
      if (!requestedNames) {
        requestedNames = new Set<string>();
        requestedReturnTypes.set(targetId, requestedNames);
      }
      for (const importedName of edge.importedNames) requestedNames.add(importedName);
    }
  }

  const exportedReturnTypes = new Map<string, Map<string, string>>();
  for (const [moduleId, requestedNames] of requestedReturnTypes) {
    const targetModule = modules.get(moduleId);
    if (!targetModule?.ast) continue;
    const returnTypes = new Map<string, string>();
    exportedReturnTypes.set(moduleId, returnTypes);
    walkAst(targetModule.ast, (node: any) => {
      if (
        node.type === "FunctionDeclaration" &&
        requestedNames.has(node.id?.name) &&
        !returnTypes.has(node.id.name)
      ) {
        const returnType = typeNameFromAnnotation(node.returnType);
        if (returnType) returnTypes.set(node.id.name, returnType);
        return;
      }
      if (
        node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" &&
        requestedNames.has(node.id.name) &&
        !returnTypes.has(node.id.name)
      ) {
        const init = node.init;
        if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") {
          const returnType = typeNameFromAnnotation(init.returnType);
          if (returnType) returnTypes.set(node.id.name, returnType);
        }
      }
    });
  }

  for (const module of modules.values()) {
    // Member Access Tracking within the module
    const localMemberAccess = new Map<string, Set<string>>();
    // Track local aliases such as `const meta = SITE` so member reads through
    // an alias are attributed to the original exported object.
    const localAliases = new Map<string, Set<string>>();
    // Keep type-derived accesses separate from direct identifier accesses. The
    // former can safely be associated with an export in this same module.
    const localTypeMemberAccess = new Map<string, Set<string>>();
    const localInstanceTypes = new Map<string, string>();
    const exportedReturnType = (
      targetModule: ModuleRecord,
      exportName: string,
    ): string | undefined => exportedReturnTypes.get(targetModule.id)?.get(exportName);
    // Connect `const value = importedFactory()` with the factory's explicit
    // exported return type so member reads are attributed to that type.
    for (const edge of module.edges) {
      const targetId = edgeTargets(edge)[0];
      const targetModule = targetId ? modules.get(targetId) : undefined;
      if (!targetModule) continue;
      for (const [index, importedName] of edge.importedNames.entries()) {
        const localName = edge.importedLocals?.[index] ?? importedName;
        const returnType = exportedReturnType(targetModule, importedName);
        if (returnType) localInstanceTypes.set(localName, returnType);
      }
    }
    const resolveScopedTypeName = (objectName: string, stack: any[]): string | undefined => {
      // `localTypeMap` is module-wide and can be overwritten when distinct
      // functions reuse a parameter name. Resolve the nearest matching
      // function parameter from the AST stack first to retain lexical scope.
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const scope = stack[index] as any;
        if (
          !scope ||
          !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
            scope.type,
          )
        )
          continue;
        for (const parameter of scope.params ?? []) {
          if (parameter?.type !== "Identifier" || parameter.name !== objectName) continue;
          const typeName = parameter.typeAnnotation?.typeAnnotation?.typeName;
          if (typeName?.type === "Identifier") return typeName.name;
        }
      }
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const scope = stack[index] as any;
        if (
          scope?.type !== "VariableDeclarator" ||
          scope.id?.type !== "Identifier" ||
          scope.id.name !== objectName
        )
          continue;
        const annotation = scope.id.typeAnnotation?.typeAnnotation?.typeName;
        if (annotation?.type === "Identifier") return annotation.name;
        if (scope.init?.type === "NewExpression" && scope.init.callee?.type === "Identifier")
          return scope.init.callee.name;
      }
      return localInstanceTypes.get(objectName) ?? module.localTypeMap?.[objectName];
    };
    const recordMemberAccess = (objectName: string, memberName: string): void => {
      const queue = [objectName];
      const visited = new Set<string>();
      while (queue.length > 0) {
        const currentName = queue.shift()!;
        if (visited.has(currentName)) continue;
        visited.add(currentName);
        if (!localMemberAccess.has(currentName)) localMemberAccess.set(currentName, new Set());
        localMemberAccess.get(currentName)!.add(memberName);
        for (const alias of localAliases.get(currentName) ?? []) queue.push(alias);
      }
    };
    const recordWildcardAccess = (objectName: string): void => recordMemberAccess(objectName, "*");
    // Resolve the base binding through chained calls/member calls, e.g.
    // `make().builder().live` and `service.make().live`. Return-type precision
    // remains dependent on the known local/imported instance type maps.
    const memberObjectRoot = (object: any): string | undefined => {
      if (!object) return undefined;
      if (object.type === "Identifier") return object.name;
      if (object.type === "CallExpression") return memberObjectRoot(object.callee);
      if (object.type === "MemberExpression") return memberObjectRoot(object.object);
      return undefined;
    };

    if (module.ast) {
      walkAst(module.ast, (node: any, stack: any[]) => {
        // Preserve object aliases (`const config = SITE`) for later member reads.
        if (
          node.type === "VariableDeclarator" &&
          node.id?.type === "Identifier" &&
          node.init?.type === "Identifier"
        ) {
          if (!localAliases.has(node.id.name)) localAliases.set(node.id.name, new Set());
          localAliases.get(node.id.name)!.add(node.init.name);
        }
        // Object spread, enumeration, and serialization consume the entire
        // object contract; individual properties cannot be proven dead.
        if (node.type === "SpreadElement" && node.argument?.type === "Identifier") {
          recordWildcardAccess(node.argument.name);
        }
        if (node.type === "ForInStatement" && node.right?.type === "Identifier") {
          recordWildcardAccess(node.right.name);
        }
        if (
          node.type === "CallExpression" &&
          node.callee?.type === "MemberExpression" &&
          node.callee.object?.type === "Identifier" &&
          !node.callee.computed &&
          ["keys", "values", "entries", "assign"].includes(node.callee.property?.name)
        ) {
          for (const argument of node.arguments ?? []) {
            if (argument?.type === "Identifier") recordWildcardAccess(argument.name);
          }
        }
        if (
          node.type === "VariableDeclarator" &&
          node.id?.type === "Identifier" &&
          node.init?.type === "NewExpression" &&
          node.init.callee?.type === "Identifier"
        ) {
          localInstanceTypes.set(node.id.name, node.init.callee.name);
        }
        if (
          node.type === "VariableDeclarator" &&
          node.id?.type === "Identifier" &&
          node.init?.type === "CallExpression" &&
          node.init.callee?.type === "Identifier"
        ) {
          const returnType = localInstanceTypes.get(node.init.callee.name);
          if (returnType) localInstanceTypes.set(node.id.name, returnType);
        }

        // Track destructured typed function parameters, e.g.
        // `({ children }: ButtonProps) => ...`.
        if (
          node.type === "FunctionDeclaration" ||
          node.type === "FunctionExpression" ||
          node.type === "ArrowFunctionExpression"
        ) {
          for (const parameter of node.params ?? []) {
            if (parameter?.type !== "ObjectPattern" || !parameter.typeAnnotation) continue;
            const typeName = typeNameFromAnnotation(parameter.typeAnnotation);
            if (!typeName) continue;
            for (const property of parameter.properties ?? []) {
              if (
                (property.type !== "Property" && property.type !== "ObjectProperty") ||
                property.computed
              )
                continue;
              const memberName = property.key?.name ?? property.key?.value;
              if (typeof memberName !== "string") continue;
              if (!localMemberAccess.has(typeName)) localMemberAccess.set(typeName, new Set());
              localMemberAccess.get(typeName)!.add(memberName);
              if (!localTypeMemberAccess.has(typeName))
                localTypeMemberAccess.set(typeName, new Set());
              localTypeMemberAccess.get(typeName)!.add(memberName);
            }
          }
        }
        // 1. Track destructured properties (e.g. const { imports, schemaType } = config).
        // Destructuring is equivalent to reading those object members, but it is
        // not represented as a MemberExpression in the AST.
        if (
          node.type === "VariableDeclarator" &&
          node.id?.type === "ObjectPattern" &&
          node.init?.type === "Identifier"
        ) {
          for (const property of node.id.properties ?? []) {
            if (
              (property.type !== "Property" && property.type !== "ObjectProperty") ||
              property.computed
            )
              continue;
            const memberName = property.key?.name ?? property.key?.value;
            if (typeof memberName !== "string") continue;
            const objectName = node.init.name;
            if (!localMemberAccess.has(objectName)) localMemberAccess.set(objectName, new Set());
            localMemberAccess.get(objectName)!.add(memberName);
            const typeName = resolveScopedTypeName(objectName, stack);
            if (typeName) {
              if (!localMemberAccess.has(typeName)) localMemberAccess.set(typeName, new Set());
              localMemberAccess.get(typeName)!.add(memberName);
              if (!localTypeMemberAccess.has(typeName))
                localTypeMemberAccess.set(typeName, new Set());
              localTypeMemberAccess.get(typeName)!.add(memberName);
            }
          }
        }

        // 2. Track Member Expressions (e.g., Status.Active, user.id, this.items).
        // A computed non-string key such as Status[code] or Status[0] can read
        // any enum/namespace member (including reverse numeric enum mappings),
        // so treating it as one concrete property would create false positives.
        if (node.type === "MemberExpression") {
          const propertyName = node.computed
            ? (node.property?.type === "StringLiteral" || node.property?.type === "Literal") &&
              typeof node.property.value === "string"
              ? node.property.value
              : undefined
            : node.property?.name || node.property?.value;
          let objectName = memberObjectRoot(node.object);
          if (node.object?.type === "ThisExpression") {
            // `this.items` has no identifier object. Resolve it against the
            // nearest enclosing class so internal class-member usage reaches
            // the same `usedMembers` key as external `registry.items` access.
            const enclosingClass = [...stack]
              .reverse()
              .find(
                (ancestor: any) =>
                  ancestor?.type === "ClassDeclaration" || ancestor?.type === "ClassExpression",
              );
            objectName = enclosingClass?.id?.name;
          }
          if (objectName) {
            const typeName =
              localInstanceTypes.get(objectName) ?? resolveScopedTypeName(objectName, stack);
            if (propertyName !== undefined && propertyName !== null) {
              // Track direct access (Status.Active, Registry.items, this.items).
              recordMemberAccess(objectName, String(propertyName));

              // Track type-aware access (user.id where user is of type User).
              // Preserve a separate map so same-module type usage can later be
              // linked to that module's exported type without overmatching a
              // value identifier that happens to share the type's name.
              if (typeName) {
                if (!localMemberAccess.has(typeName)) localMemberAccess.set(typeName, new Set());
                localMemberAccess.get(typeName)!.add(String(propertyName));
                if (!localTypeMemberAccess.has(typeName))
                  localTypeMemberAccess.set(typeName, new Set());
                localTypeMemberAccess.get(typeName)!.add(String(propertyName));
              }
              if (node.object?.type === "ThisExpression") {
                if (!localTypeMemberAccess.has(objectName))
                  localTypeMemberAccess.set(objectName, new Set());
                localTypeMemberAccess.get(objectName)!.add(String(propertyName));
              }
            } else if (node.computed) {
              recordWildcardAccess(objectName);
              if (typeName) {
                if (!localMemberAccess.has(typeName)) localMemberAccess.set(typeName, new Set());
                localMemberAccess.get(typeName)!.add("*");
                if (!localTypeMemberAccess.has(typeName))
                  localTypeMemberAccess.set(typeName, new Set());
                localTypeMemberAccess.get(typeName)!.add("*");
              }
              if (node.object?.type === "ThisExpression") {
                if (!localTypeMemberAccess.has(objectName))
                  localTypeMemberAccess.set(objectName, new Set());
                localTypeMemberAccess.get(objectName)!.add("*");
              }
            }
          }
        }
      });
    }

    // Add a self-usage record for locally typed property accesses. This lets
    // an exported type declared in this module retain only the members that
    // local code actually reads. The final propagation pass still requires the
    // export itself to be used before accepting this member usage.
    if (localTypeMemberAccess.size > 0) {
      const current = usage.get(module.id) ?? {
        consumers: new Set<string>(),
        names: new Set<string>(),
        memberAccess: new Map<string, Set<string>>(),
        wildcard: false,
        reExportOnly: true,
      };
      for (const [typeName, members] of localTypeMemberAccess) {
        if (!current.memberAccess.has(typeName)) current.memberAccess.set(typeName, new Set());
        for (const member of members) current.memberAccess.get(typeName)!.add(member);
      }
      usage.set(module.id, current);
    }

    for (const edge of module.edges) {
      for (const target of edgeTargets(edge)) {
        const targetModule = modules.get(target);
        if (!targetModule) continue;
        const current = usage.get(target) ?? {
          consumers: new Set<string>(),
          names: new Set<string>(),
          memberAccess: new Map<string, Set<string>>(),
          wildcard: false,
          reExportOnly: true,
        };
        current.consumers.add(module.id);
        const isReExport = edge.kind === "export-all" || edge.kind === "export-from";
        if (!isReExport) {
          current.reExportOnly = false;
        }
        for (const [index, name] of edge.importedNames.entries()) {
          current.names.add(name);

          // Member expressions use the local binding (`Alias.member`), while
          // importedNames stores the exported binding (`Original`). Preserve
          // both keys so aliased imports and legacy edges are handled.
          const localName = edge.importedLocals?.[index] ?? name;
          const accessed = new Set<string>([
            ...(localMemberAccess.get(localName) ?? []),
            ...(localName !== name ? (localMemberAccess.get(name) ?? []) : []),
          ]);
          // A factory import may return an exported interface/class. If the
          // caller reads `theme.colors`, the usage is keyed by the return type
          // (`Theme`), not by the factory name (`createTheme`).
          const returnedType = exportedReturnType(targetModule, name);
          if (returnedType) {
            for (const member of localMemberAccess.get(returnedType) ?? []) accessed.add(member);
          }
          if (accessed.size > 0) {
            const usageKey = returnedType ?? name;
            if (!current.memberAccess.has(usageKey)) current.memberAccess.set(usageKey, new Set());
            for (const m of accessed) current.memberAccess.get(usageKey)!.add(m);
            if (name === "*" && accessed.has("*")) current.wildcard = true;
          } else if (name === "*") {
            current.wildcard = true;
          }
        }
        if (edge.kind === "dynamic-pattern") {
          current.wildcard = true;
        }
        usage.set(target, current);
      }
    }

    // Mark exports as used if they are referenced locally within the module
    for (const exportRecord of module.exports) {
      if (module.localReferences && module.localReferences.includes(exportRecord.name)) {
        const current = usage.get(module.id) ?? {
          consumers: new Set<string>(),
          names: new Set<string>(),
          memberAccess: new Map<string, Set<string>>(),
          wildcard: false,
          reExportOnly: true,
        };
        current.names.add(exportRecord.exportedAs);
        // Note: We keep reExportOnly = true here to not block unused-export detection
        // if this is the ONLY usage.
        usage.set(module.id, current);
      }
    }
  }
  return usage;
}

export function buildUsedExports(
  modules: Map<string, ModuleRecord>,
  options: ResolvedOptions,
  publicApiEntryPoints: ReadonlySet<string> = new Set<string>(),
): {
  usedExports: Set<string>;
  usedExportConfidence: Map<string, import("./types.js").Confidence>;
  usedMembers: Set<string>;
} {
  const usedExports = new Set<string>();
  const usedExportConfidence = new Map<string, import("./types.js").Confidence>();
  const usedMembers = new Set<string>();
  const importUsage = buildImportUsage(modules);

  // package.json's exports map is a declaration of externally reachable API.
  // It cannot prove that a consumer currently imports a symbol, so retain each
  // direct export with low confidence instead of reporting it as unused.
  for (const moduleId of publicApiEntryPoints) {
    const module = modules.get(moduleId);
    if (!module) continue;
    for (const exp of module.exports) {
      if (hasTagSemantic(exp, options, "ignore") || hasTagSemantic(exp, options, "public")) {
        usedExports.add(`${moduleId}:${exp.exportedAs}`);
        usedExportConfidence.set(`${moduleId}:${exp.exportedAs}`, "low");
        continue;
      }
      const exportKey = `${moduleId}:${exp.exportedAs}`;
      usedExports.add(exportKey);
      usedExportConfidence.set(exportKey, "low");
    }
  }
  // 1. Initial pass: Mark exports used by non-re-export imports
  // and resolve explicit re-exports (export { x } from 'mod')
  const worklist: Array<{ moduleId: string; name: string }> = [];
  for (const [targetId, usage] of importUsage.entries()) {
    const targetModule = modules.get(targetId);
    if (!targetModule) continue;

    if (options.verbose) {
      console.error(`[Graph] Processing module ${targetId}`);
      console.error(`  - Consumers: ${Array.from(usage.consumers).join(", ")}`);
      console.error(`  - reExportOnly: ${usage.reExportOnly}`);
    }

    for (const exp of targetModule.exports) {
      if (
        exp.isExternalContract ||
        hasTagSemantic(exp, options, "ignore") ||
        hasTagSemantic(exp, options, "public")
      ) {
        usedExports.add(`${targetId}:${exp.exportedAs}`);
        continue;
      }

      // SELF-IMPORT FIX: Check if there are consumers OTHER than the module itself.
      // If a file imports from itself, that shouldn't count as an external usage.
      const hasExternalConsumers = Array.from(usage.consumers).some((c) => c !== targetId);

      // If it's a direct import (not a re-export)
      if (!usage.reExportOnly && hasExternalConsumers) {
        const isRequested =
          usage.wildcard ||
          usage.names.has(exp.exportedAs) ||
          (exp.isDefault && usage.names.has("default")) ||
          (usage.names.has("*") &&
            [...(usage.memberAccess.get("*") ?? [])].some(
              (member) =>
                member === exp.exportedAs ||
                (exp.members ?? []).some((candidate: any) => candidate.name === member),
            ));
        if (isRequested) {
          if (!usedExports.has(`${targetId}:${exp.exportedAs}`)) {
            usedExports.add(`${targetId}:${exp.exportedAs}`);
            worklist.push({ moduleId: targetId, name: exp.exportedAs });
          }

          // Track member access
          const accessed =
            usage.memberAccess.get(exp.exportedAs) ??
            (usage.names.has("*") ? usage.memberAccess.get("*") : undefined);

          if (accessed) {
            const membersToMark = accessed.has("*")
              ? new Set((exp.members ?? []).map((member: any) => member.name))
              : accessed;
            for (const m of membersToMark) {
              usedMembers.add(`${targetId}:${exp.exportedAs}:${m}`);
            }
          }
        }
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const module of modules.values()) {
      for (const edge of module.edges) {
        if (edge.kind === "export-all" || edge.kind === "export-from") {
          for (const targetId of edgeTargets(edge)) {
            const targetModule = modules.get(targetId);
            if (!targetModule) continue;

            // If someone uses an export from 'module', and 'module' re-exports it from 'targetModule'
            const moduleUsage = importUsage.get(module.id);
            const isPublicApiModule = publicApiEntryPoints.has(module.id);
            if (!moduleUsage && !isPublicApiModule) continue;
            const effectiveUsage: ImportUsage = moduleUsage ?? {
              consumers: new Set<string>(),
              names: new Set<string>(),
              memberAccess: new Map<string, Set<string>>(),
              wildcard: false,
              reExportOnly: true,
            };

            for (const exp of targetModule.exports) {
              const exportKey = `${targetId}:${exp.exportedAs}`;
              if (usedExports.has(exportKey)) continue;

              let isUsedViaReExport = false;

              if (edge.kind === "export-all") {
                const locallyShadows = module.exports.some(
                  (candidate) => !candidate.isWildcard && candidate.exportedAs === exp.exportedAs,
                );
                const wildcardProviders = module.edges
                  .filter((candidate) => candidate.kind === "export-all")
                  .flatMap((candidate) => edgeTargets(candidate))
                  .map((candidate) => modules.get(candidate))
                  .filter((candidate): candidate is ModuleRecord => Boolean(candidate))
                  .filter((candidate) =>
                    candidate.exports.some(
                      (candidateExport) => candidateExport.exportedAs === exp.exportedAs,
                    ),
                  ).length;
                // ECMAScript excludes names provided by more than one export *;
                // a local declaration also shadows the star-propagated binding.
                if (locallyShadows || wildcardProviders > 1) continue;
                const isPublicApiReExport = isPublicApiModule;
                const namespaceReExport = module.exports.find(
                  (candidate) => candidate.isWildcard && candidate.name === "*",
                );
                const namespaceMembers = namespaceReExport
                  ? effectiveUsage.memberAccess.get(namespaceReExport.exportedAs)
                  : undefined;
                const isRequested =
                  effectiveUsage.wildcard || effectiveUsage.names.has(exp.exportedAs);
                const isRequestedThroughNamespace =
                  namespaceReExport !== undefined &&
                  effectiveUsage.names.has(namespaceReExport.exportedAs) &&
                  (!namespaceMembers ||
                    namespaceMembers.has("*") ||
                    namespaceMembers.has(exp.exportedAs));

                // Also check if it's a default export being requested via a name (not common for export *)
                const isDefaultRequested = exp.isDefault && effectiveUsage.names.has("default");

                if (
                  isPublicApiReExport ||
                  isRequested ||
                  isRequestedThroughNamespace ||
                  isDefaultRequested
                ) {
                  isUsedViaReExport = true;
                } else {
                  // DEEP ALIAS FIX for export *
                  // Check if any consumer of 'module' uses this name via wildcard or direct name
                  if (effectiveUsage.wildcard || effectiveUsage.names.has(exp.exportedAs)) {
                    isUsedViaReExport = true;
                  }
                }
              } else if (edge.kind === "export-from") {
                for (const edgeImportName of edge.importedNames) {
                  if (
                    edgeImportName === exp.exportedAs ||
                    (exp.isDefault && edgeImportName === "default")
                  ) {
                    // Find the name this is exported as in 'module'
                    const correspondingExport = module.exports.find(
                      (e) => e.isReExport && e.name === edgeImportName,
                    );
                    if (correspondingExport) {
                      const exportKeyInModule = `${module.id}:${correspondingExport.exportedAs}`;
                      if (usedExports.has(exportKeyInModule)) {
                        isUsedViaReExport = true;
                        break;
                      }
                      const moduleUsage = importUsage.get(module.id);
                      if (
                        moduleUsage &&
                        (moduleUsage.wildcard ||
                          moduleUsage.names.has(correspondingExport.exportedAs))
                      ) {
                        const namespaceMembers =
                          correspondingExport.name === "*"
                            ? moduleUsage.memberAccess.get(correspondingExport.exportedAs)
                            : undefined;
                        isUsedViaReExport =
                          !namespaceMembers ||
                          namespaceMembers.has("*") ||
                          namespaceMembers.has(exp.exportedAs);
                        break;
                      }
                    }
                  }
                }
              }

              if (isUsedViaReExport) {
                usedExports.add(exportKey);
                if (
                  isPublicApiModule ||
                  usedExportConfidence.get(`${module.id}:${exp.exportedAs}`) === "low"
                ) {
                  usedExportConfidence.set(exportKey, "low");
                }
                changed = true;

                // PROPAGATE MEMBER ACCESS THROUGH RE-EXPORTS
                const accessedInModule = effectiveUsage.memberAccess.get(
                  edge.kind === "export-all"
                    ? exp.exportedAs
                    : module.exports.find((e) => e.isReExport && e.name === exp.exportedAs)
                        ?.exportedAs || "",
                );
                if (accessedInModule) {
                  const membersToMark = accessedInModule.has("*")
                    ? new Set((exp.members ?? []).map((member: any) => member.name))
                    : accessedInModule;
                  for (const m of membersToMark) {
                    usedMembers.add(`${targetId}:${exp.exportedAs}:${m}`);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // 3. Local Symbol Propagation (Fix 3: TypeScript False Positives)
  // This handles two things:
  // A) If an export A is used, any local symbol B it references must also be used.
  // B) INTERNAL REFERENCE FIX: Symbols used in top-level code (captured under "")
  changed = true;
  while (changed) {
    changed = false;
    for (const module of modules.values()) {
      const localDeps = module.localSymbolMap || {};

      // INTERNAL REFERENCE FIX: Symbols used in top-level code
      // We only mark internal exports as used if the module itself is reachable.
      // If the module is unreachable, its internal references don't matter.
      const isReachable =
        usedExports.size > 0 && Array.from(usedExports).some((k) => k.startsWith(`${module.id}:`));

      if (isReachable) {
        const topLevelRefs = localDeps[""] || [];
        for (const refName of topLevelRefs) {
          const internalExport = module.exports.find((e) => e.name === refName);
          if (internalExport?.isTypeOnly) {
            // Preserve pure type exports referenced by a used public signature.
            // Runtime value exports referenced only inside another export remain
            // eligible for unused-export reporting.
            const internalKey = `${module.id}:${internalExport.exportedAs}`;
            if (!usedExports.has(internalKey)) {
              usedExports.add(internalKey);
              changed = true;
            }
          }
        }
      }

      for (const exp of module.exports) {
        const exportKey = `${module.id}:${exp.exportedAs}`;
        if (usedExports.has(exportKey)) {
          const queue = [...(exp.localReferences || [])];
          const visited = new Set<string>();

          while (queue.length > 0) {
            const current = queue.shift()!;
            if (!current || visited.has(current)) continue;
            visited.add(current);

            // If this local symbol is also a pure type export (e.g. an
            // interface used in a public signature), preserve its usage.
            // Runtime value exports remain independently reportable.
            const internalExport = module.exports.find((e) => e.name === current);
            if (internalExport?.isTypeOnly) {
              const internalKey = `${module.id}:${internalExport.exportedAs}`;
              if (!usedExports.has(internalKey)) {
                usedExports.add(internalKey);
                changed = true;
              }
            }

            // Propagate to symbols used by this symbol
            const deps = localDeps[current];
            if (Array.isArray(deps)) {
              queue.push(...deps);
            }
          }
        }
      }
    }
  }

  // 4. Local type-member propagation. The import pass above already handles
  // imported types. This final pass also covers access through a parameter or
  // variable whose type is exported from the same module.
  for (const [moduleId, usage] of importUsage) {
    const module = modules.get(moduleId);
    if (!module) continue;

    for (const exp of module.exports) {
      const exportKey = `${moduleId}:${exp.exportedAs}`;
      if (!usedExports.has(exportKey)) continue;

      const accessedMembers = new Set<string>();
      for (const key of [exp.name, exp.exportedAs]) {
        for (const member of usage.memberAccess.get(key) ?? []) {
          accessedMembers.add(member);
        }
      }

      const membersToMark = accessedMembers.has("*")
        ? new Set((exp.members ?? []).map((member: any) => member.name))
        : accessedMembers;
      for (const member of membersToMark) {
        usedMembers.add(`${moduleId}:${exp.exportedAs}:${member}`);
        usedMembers.add(`${moduleId}:${exp.name}:${member}`);
      }
    }
  }

  return { usedExports, usedExportConfidence, usedMembers };
}
/**
 * Refines component reachability. A component is reachable if at least one of its
 * modules is reachable from an entry point.
 */
export function calculateComponentReachability(
  components: StronglyConnectedComponent[],
  reachable: Set<string>,
  maybeReachable: Set<string>,
): void {
  for (const comp of components) {
    // A component is reachable if ANY of its modules are in the reachable set
    comp.isReachable = comp.modules.some((m) => reachable.has(m));
    // A component is maybe reachable if ANY of its modules are in the maybeReachable set
    // OR if it's not reachable but one of its modules is reachable via a maybe-path
    comp.isMaybeReachable = comp.modules.some((m) => maybeReachable.has(m));
  }
}

export function buildGraph(
  modules: Map<string, ModuleRecord>,
  entryPoints: Set<string>,
  options: ResolvedOptions,
  publicApiEntryPoints: ReadonlySet<string> = new Set<string>(),
): GraphBuildResult {
  resolveDependencies(modules, options);
  const components = stronglyConnectedComponents(modules);
  const reachability = calculateReachability(modules, entryPoints, options.ignoreUnknownImport);

  // Apply SCC reachability check
  calculateComponentReachability(components, reachability.reachable, reachability.maybeReachable);

  const { usedExports, usedExportConfidence, usedMembers } = buildUsedExports(
    modules,
    options,
    publicApiEntryPoints,
  );

  if (options.verbose) {
    console.error(`[Graph] Reachable files: ${reachability.reachable.size}`);
    console.error(`[Graph] Maybe reachable: ${reachability.maybeReachable.size}`);
    console.error(`[Graph] Used exports: ${usedExports.size}`);
    for (const exp of usedExports) {
      console.error(`  - ${exp}`);
    }
  }

  return { components, ...reachability, usedExports, usedExportConfidence, usedMembers };
}

export function contextWithGraph(
  modules: Map<string, ModuleRecord>,
  entryPoints: Set<string>,
  options: ResolvedOptions,
  publicApiEntryPoints: ReadonlySet<string> = new Set<string>(),
): AnalysisContext {
  const graph = buildGraph(modules, entryPoints, options, publicApiEntryPoints);
  return {
    options,
    modules,
    entryPoints,
    reachable: graph.reachable,
    maybeReachable: graph.maybeReachable,
    runtimeUsedFiles: new Set<string>(),
    semanticConfigMembers: new Set<string>(),
    runtimeUsedMembers: new Set<string>(),
    hasReachableUnknownDynamicBoundary: graph.hasReachableUnknownDynamicBoundary,
    components: graph.components,
    usedExports: graph.usedExports,
    usedExportConfidence: graph.usedExportConfidence,
    usedMembers: graph.usedMembers,
    candidateBranches: [],
    dynamicImportCandidates: Array.from(modules.values()).flatMap(
      (m) => m.dynamicImportCandidates || [],
    ),
    usedPackages: new Set(),
    enabledPlugins: new Set(),
  };
}
