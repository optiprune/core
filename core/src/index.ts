import fs from "node:fs";
import { promises as fsp } from "node:fs";
import crypto from "node:crypto";
import path from "pathe";
import { fileURLToPath } from "node:url";
import { walkAst } from "./parser.js";
import {
  buildGraph,
  contextWithGraph,
  buildImportUsage,
  calculateReachability,
  calculateComponentReachability,
  edgeTargets,
  hasTagSemantic,
  isReExportProtectingTag,
  matchingTagSemantic,
} from "./graph.js";
import { analyzeLayer2 } from "./layer2.js";
import { analyzeLayer3 } from "./layer3.js";
import { analyzeLayer4 } from "./layer4.js";
import { analyzeLayer5 } from "./layer5.js";
import { analyzeLayer6 } from "./layer6.js";
import { analyzeLayer7 } from "./layer7.js";
import { SemanticGraph } from "./semantic-graph.js";
import { TopologyManager } from "./topology-manager.js";
import { SymbolicEngine } from "./symbolic-engine.js";
import { buildMonorepoTopology } from "./workspace.js";
import { PluginEngine } from "./engine.js";
import {
  CACHE_VERSION,
  loadCache,
  parseCacheContent,
  saveCache,
  getFileHash,
  getAnalysisCacheSignature,
  isCacheValid,
  AnalysisCache,
} from "./cache.js";
import { parseModulesInWorkers, parseModulesSynchronously } from "./parse-workers.js";
import { formatTerminal, formatSarif } from "./reporters.js";
import {
  compileGlobs,
  conventionalEntryPatterns,
  DEFAULT_EXTENSIONS,
  DEFAULT_IGNORE,
  discoverPackageEntryPatterns,
  discoverPackageBinEntryPatterns,
  discoverPackageExportEntryPatterns,
  discoverPackageScriptTargets,
  discoverSourceFiles,
  expandEntryPatterns,
  ingestPackageImports,
  ingestTsConfigPaths,
  normalizeAbsolute,
  matchesAnyGlob,
  TEST_IGNORE_PATTERNS,
  readJsonFile,
  readJsonFileWithDiagnostics,
  relativeDisplayPath,
  rootLooksValid,
  isConfigurationFile,
} from "./fs-utils.js";
import {
  loadSourceMappings,
  sourceCandidatesForOutput,
  toSourceMappedSpecifiers,
} from "./source-mapping.js";
import type {
  AnalysisContext,
  AnalyzerOptions,
  AnalysisReport,
  SymbolHint,
  AnalysisSummary,
  Finding,
  ModuleRecord,
  ResolvedOptions,
} from "./types.js";
import { CONFIDENCE_RANK } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = (await readJsonFile(path.join(__dirname, "..", "package.json"))) as {
  version?: string;
} | null;
if (!pkg?.version) {
  throw new Error("Unable to determine @optiprune/core version from package.json");
}
const VERSION = pkg.version;

import { DEFAULT_CONFIG, loadConfig, mergeConfig } from "./config-loader.js";
import { applyFixes as runFixes } from "./fixer.js";

function isPureStaticExpression(node: any): boolean {
  if (!node) return true;
  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "Literal":
    case "Identifier":
      return true;
    case "UnaryExpression":
      return isPureStaticExpression(node.argument);
    case "BinaryExpression":
    case "LogicalExpression":
      return isPureStaticExpression(node.left) && isPureStaticExpression(node.right);
    case "ConditionalExpression":
      return (
        isPureStaticExpression(node.test) &&
        isPureStaticExpression(node.consequent) &&
        isPureStaticExpression(node.alternate)
      );
    case "ArrayExpression":
      return (node.elements ?? []).every((element: any) => isPureStaticExpression(element));
    case "ObjectExpression":
      return (node.properties ?? []).every((property: any) => {
        if (property.type === "SpreadElement" || property.type === "SpreadProperty") return false;
        if (property.computed && !isPureStaticExpression(property.key)) return false;
        return isPureStaticExpression(property.value);
      });
    case "TemplateLiteral":
      return (node.expressions ?? []).every((expression: any) =>
        isPureStaticExpression(expression),
      );
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TypeCastExpression":
      return isPureStaticExpression(node.expression);
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    default:
      return false;
  }
}

function isPureExportDeclaration(node: any): boolean {
  if (!node) return true;
  if (node.type === "VariableDeclaration") {
    return (node.declarations ?? []).every((declaration: any) =>
      isPureStaticExpression(declaration.init),
    );
  }
  if (node.type === "FunctionDeclaration") return true;
  // Classes may execute computed keys or static blocks at module evaluation.
  return false;
}

function isPureExportOnlyModule(module: ModuleRecord): boolean {
  const body = (module.ast as any)?.program?.body ?? (module.ast as any)?.body;
  if (!Array.isArray(body) || body.length === 0 || module.exports.length === 0) return false;

  return body.every((statement: any) => {
    if (statement.type === "ExportNamedDeclaration") {
      if (statement.source) return false;
      return isPureExportDeclaration(statement.declaration);
    }
    if (statement.type === "ExportDefaultDeclaration") {
      return (
        isPureStaticExpression(statement.declaration) ||
        isPureExportDeclaration(statement.declaration)
      );
    }
    return false;
  });
}

async function resolveOptions(options: AnalyzerOptions): Promise<ResolvedOptions> {
  const rootDir = normalizeAbsolute(options.rootDir ?? process.cwd());

  // Load config from optiprune.json / optiprune.jsonc / optiprune.config.{ts,js,mjs}
  // / package.json#optiprune – in that priority order.
  const fileConfig = await loadConfig(rootDir);

  // CLI / programmatic options always win over file config.
  // Strip explicit `undefined` keys so they cannot clobber fileConfig values,
  // and chain mergeConfig so nested objects (layers/rules/plugins) merge cleanly.
  const definedOptions = Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined),
  ) as Partial<import("./types.js").Config>;
  const withFileConfig = mergeConfig(DEFAULT_CONFIG, {
    ...fileConfig,
    rootDir,
  } as import("./types.js").Config);
  const merged = mergeConfig(withFileConfig, {
    ...definedOptions,
    rootDir,
  } as import("./types.js").Config);

  // Map top-level skip flags from CLI/Options to layers object
  if (options.skip3 !== undefined) merged.layers.skip3 = options.skip3;
  if (options.skip4 !== undefined) merged.layers.skip4 = options.skip4;
  if (options.skipSmt !== undefined) merged.layers.skipSmt = options.skipSmt;
  if (merged.layers.skipSmt) merged.layers.skip3 = true;

  // Sync the legacy `json` boolean with the `output` field so both are
  // always consistent regardless of which one the caller set.
  if (options.output) {
    merged.output = options.output;
    merged.json = options.output === "json";
  } else if (typeof options.json === "boolean") {
    merged.json = options.json;
    merged.output = options.json ? "json" : "terminal";
  }

  const { paths: pathAliases, baseUrl } = await ingestTsConfigPaths(rootDir);
  const packageImports = await ingestPackageImports(rootDir);

  return {
    ...merged,
    entry: merged.entry?.map((entry) => normalizeAbsolute(path.resolve(rootDir, entry))) ?? [],
    // DEFAULT_IGNORE is already baked into mergeConfig; avoid doubling it.
    ignore: merged.ignore,
    pathAliases,
    packageImports,
    baseUrl,
  } as ResolvedOptions;
}
/** Rebase a package-local path or glob so root-level discovery can match it. */
function rebaseWorkspacePattern(rootDir: string, packageRoot: string, pattern: string): string {
  const negated = pattern.startsWith("!");
  const raw = negated ? pattern.slice(1) : pattern;
  const absolutePattern = path.isAbsolute(raw) ? raw : path.resolve(packageRoot, raw);
  const rebased = path.relative(rootDir, absolutePattern).replace(/\\/g, "/");
  return negated ? `!${rebased}` : rebased;
}

/**
 * In production mode a manifest or plugin entry glob must not promote a test
 * file to a production entry. A wildcard such as `"./*": "./src/*.ts"` matches
 * `src/math.test.ts`; analyzing that file as a production root hides the fact
 * that the symbols it imports are only used by tests.
 */
const compiledProductionEntryNegations = compileGlobs(TEST_IGNORE_PATTERNS);

function isProductionExcludedEntry(relativePath: string): boolean {
  return matchesAnyGlob(relativePath, compiledProductionEntryNegations);
}

/**
 * Applies only the configuration fields that have package-local semantics. The
 * root configuration remains the source of global analyzer options; workspace
 * configuration can contribute its own entry points, discovery ignores, source
 * extensions, external contracts, and manifest-scoped dependency exceptions.
 */
async function applyWorkspacePackageConfigs(options: ResolvedOptions): Promise<void> {
  const workspaces = options.monorepo?.packageMap.values();
  if (!workspaces) return;

  const entries = new Set(options.entry);
  const ignores = new Set(options.ignore);
  const extensions = new Set(options.extensions);
  const externalContracts = new Set(options.externalContracts);
  const packageIgnoreDependencies = new Map(options.packageIgnoreDependencies);

  for (const workspacePackage of workspaces) {
    const packageConfig = await loadConfig(workspacePackage.location);

    for (const entry of packageConfig.entry ?? []) {
      if (typeof entry !== "string" || entry.trim().length === 0) continue;
      entries.add(path.resolve(workspacePackage.location, entry));
    }

    for (const ignore of packageConfig.ignore ?? []) {
      if (typeof ignore !== "string" || ignore.trim().length === 0) continue;
      ignores.add(rebaseWorkspacePattern(options.rootDir, workspacePackage.location, ignore));
    }

    for (const extension of packageConfig.extensions ?? []) {
      if (typeof extension === "string" && extension.trim().length > 0) {
        extensions.add(extension);
      }
    }

    for (const contract of packageConfig.externalContracts ?? []) {
      if (typeof contract === "string" && contract.trim().length > 0) {
        externalContracts.add(contract);
      }
    }

    const ignoredDependencies = (packageConfig.ignoreDependencies ?? []).filter(
      (dependency): dependency is string =>
        typeof dependency === "string" && dependency.trim().length > 0,
    );
    if (ignoredDependencies.length > 0) {
      packageIgnoreDependencies.set(
        workspacePackage.manifestPath,
        Array.from(new Set(ignoredDependencies)),
      );
    }
  }

  options.entry = Array.from(entries);
  options.ignore = Array.from(ignores);
  options.extensions = Array.from(extensions);
  options.externalContracts = Array.from(externalContracts);
  options.packageIgnoreDependencies = packageIgnoreDependencies;
}

export function shouldFail(report: AnalysisReport, failOn: ResolvedOptions["failOn"]): boolean {
  if (failOn === "none") {
    return false;
  }
  const failThreshold = CONFIDENCE_RANK[failOn];
  return report.findings.some(
    (f) => f.severity !== "info" && CONFIDENCE_RANK[f.confidence] >= failThreshold,
  );
}

/** @internal Recalculate graph reachability after plugin-provided marks. */
export function propagatePluginReachability(
  context: AnalysisContext,
  modules: Map<string, ModuleRecord>,
): void {
  // Plugins may add concrete entry points without directly marking the file
  // reachable. Seed the traversal with both forms of plugin evidence.
  const pluginSeeds = new Set([...context.reachable, ...context.entryPoints]);
  const newReachability = calculateReachability(
    modules,
    pluginSeeds,
    context.options.ignoreUnknownImport,
  );
  for (const r of newReachability.reachable) {
    context.reachable.add(r);
    context.maybeReachable.delete(r);
  }
  for (const mr of newReachability.maybeReachable) {
    if (!context.reachable.has(mr)) context.maybeReachable.add(mr);
  }
  context.hasReachableUnknownDynamicBoundary ||= newReachability.hasReachableUnknownDynamicBoundary;
  calculateComponentReachability(context.components, context.reachable, context.maybeReachable);
}

async function readSourceFilesBounded(
  files: string[],
  concurrency = 16,
): Promise<Map<string, string>> {
  const sourceTexts = new Map<string, string>();
  let cursor = 0;
  const workerCount = Math.min(files.length, Math.max(1, Math.floor(concurrency)));
  const readNext = async (): Promise<void> => {
    while (cursor < files.length) {
      const file = files[cursor++];
      if (!file) continue;
      let rawText: string;
      try {
        rawText = await fsp.readFile(file, "utf8");
      } catch (e: any) {
        if (e.code === "ENOENT") continue;
        throw e;
      }
      sourceTexts.set(file, rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => readNext()));
  return sourceTexts;
}

export async function analyze(options: AnalyzerOptions): Promise<AnalysisReport> {
  const resolvedOptions = await resolveOptions(options);

  // Load only the traditional per-file AST cache. Reports are always rebuilt so
  // plugin, graph, and configuration changes cannot return stale analysis.
  let cache: AnalysisCache;
  if (resolvedOptions.cacheFrom && fs.existsSync(resolvedOptions.cacheFrom)) {
    try {
      cache = parseCacheContent(fs.readFileSync(resolvedOptions.cacheFrom, "utf-8"));
    } catch {
      cache = loadCache(resolvedOptions.rootDir);
    }
  } else {
    cache = loadCache(resolvedOptions.rootDir);
  }
  // v2.1 entries contain the same per-file AST records. Upgrade the envelope
  // without discarding valid ASTs; only the old report-level fields disappear.
  if (cache.version !== CACHE_VERSION) cache = { version: CACHE_VERSION, entries: cache.entries };
  const newCache: AnalysisCache = { version: CACHE_VERSION, entries: {} };

  // Phase 1: Core Graph & AST (Instant)
  const { rootDir } = resolvedOptions;

  if (!(await rootLooksValid(rootDir))) {
    throw new Error(`Root directory does not exist: ${rootDir}`);
  }

  // Parse the root package manifest once with diagnostics. Safe JSONC-style
  // recovery keeps dependency analysis available while preserving actionable
  // errors for malformed manifests.
  const packageJsonPath = path.join(rootDir, "package.json");
  const packageJsonRead =
    await readJsonFileWithDiagnostics<Record<string, unknown>>(packageJsonPath);
  const packageJsonDiagnostics = packageJsonRead?.diagnostics ?? [];
  const packageJsonRecovered = packageJsonRead?.recovered ?? false;
  const packageJsonRepairable = packageJsonRead?.repairable ?? false;

  // ── RUN PLUGIN ENGINE INIT BEFORE FILE DISCOVERY ───────────────────────────
  // Initialize early context and run PluginEngine so CustomConfigPlugin can populate
  // resolvedOptions.ignore / entry / failOn BEFORE discoverSourceFiles is called.
  const initialModules = new Map<string, ModuleRecord>();
  const initialEntryPoints = new Set<string>();
  const earlyContext = contextWithGraph(
    initialModules,
    initialEntryPoints,
    resolvedOptions,
    new Set(),
  );

  const pluginEngine = new PluginEngine();
  const pluginFindings = await pluginEngine.run(earlyContext);
  // Package-manager and framework plugins can contribute workspace patterns
  // during their early configuration pass. Build topology only after those
  // declarations have been applied so no workspace metadata is discarded.
  let hasMonorepo = false;
  try {
    resolvedOptions.monorepo = await buildMonorepoTopology(
      resolvedOptions.rootDir,
      resolvedOptions.workspaceGlobs,
      resolvedOptions.ignoreTests ? TEST_IGNORE_PATTERNS : [],
    );
    hasMonorepo = resolvedOptions.monorepo.packageMap.size > 0;
  } catch (e) {
    // Ignore malformed package-manager configuration and continue analysis.
  }

  // Workspace packages can supply package-local entries, ignore patterns, and
  // dependency exceptions. Apply them after topology discovery and before
  // source discovery, so every package config has the same effect as a root
  // config without leaking its relative paths into sibling packages.
  if (hasMonorepo) {
    await applyWorkspacePackageConfigs(resolvedOptions);
  }

  // Compute the cache contract only after plugins and workspace configuration
  // have contributed their final analysis options.
  const cacheSignature = getAnalysisCacheSignature(
    resolvedOptions,
    pluginEngine.getEnabledPluginVersions(),
  );
  const cacheCompatible = cache.signature === cacheSignature;
  if (!cacheCompatible && !resolvedOptions.stopNewCacheOnUpdate) {
    cache = { ...cache, signature: cacheSignature, entries: {} };
  }
  // Do not relabel entries from an incompatible contract as compatible merely
  // because the caller explicitly requested reuse of the old cache.
  if (!cacheCompatible && resolvedOptions.stopNewCacheOnUpdate) {
    if (cache.signature !== undefined) newCache.signature = cache.signature;
  } else {
    newCache.signature = cacheSignature;
  }

  // Preload reverse source mappings for the project root and every workspace
  // package. Graph resolution is synchronous, so it reads these instead of
  // touching the filesystem while resolving an import edge.
  const compilerExtensions = resolvedOptions.extensions.filter(
    (extension) =>
      ![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(extension),
  );
  const sourceMappings = new Map<string, Awaited<ReturnType<typeof loadSourceMappings>>>();
  sourceMappings.set(
    normalizeAbsolute(rootDir),
    await loadSourceMappings(rootDir, {
      extensions: resolvedOptions.extensions,
      sourceMapping: resolvedOptions.sourceMapping,
    }),
  );
  for (const pkg of resolvedOptions.monorepo?.packageMap.values() ?? []) {
    if (sourceMappings.has(normalizeAbsolute(pkg.location))) continue;
    sourceMappings.set(
      normalizeAbsolute(pkg.location),
      await loadSourceMappings(pkg.location, {
        extensions: resolvedOptions.extensions,
        sourceMapping: resolvedOptions.sourceMapping,
      }),
    );
  }
  resolvedOptions.sourceMappings = sourceMappings;

  // Re-read configuration options after plugin initialization
  const { extensions, entry, includeConventionalEntries } = resolvedOptions;
  const ignore = resolvedOptions.ignoreTests
    ? [...resolvedOptions.ignore, ...TEST_IGNORE_PATTERNS]
    : resolvedOptions.ignore;
  const compiledIgnorePatterns = compileGlobs(ignore);

  const discoveredSourceFiles = await discoverSourceFiles(
    rootDir,
    extensions,
    compiledIgnorePatterns,
  );
  const projectPatterns = resolvedOptions.projectPatterns ?? [];
  const includedProjectPatterns = projectPatterns.filter((pattern) => !pattern.startsWith("!"));
  const excludedProjectPatterns = projectPatterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => pattern.slice(1));
  const compiledIncludedProjectPatterns = compileGlobs(includedProjectPatterns);
  const compiledExcludedProjectPatterns = compileGlobs(excludedProjectPatterns);
  const allSourceFiles =
    projectPatterns.length === 0
      ? discoveredSourceFiles
      : discoveredSourceFiles.filter((file) => {
          const included =
            includedProjectPatterns.length === 0 ||
            matchesAnyGlob(file, compiledIncludedProjectPatterns, rootDir);
          return included && !matchesAnyGlob(file, compiledExcludedProjectPatterns, rootDir);
        });

  const modules = new Map<string, ModuleRecord>();
  const semanticGraph = new SemanticGraph();
  const topologyManager = new TopologyManager(semanticGraph);
  const symbolicEngine = new SymbolicEngine(semanticGraph);

  let filesParsed = 0;
  let filesRecovered = 0;
  let filesFallback = 0;
  let hasFrameworkNodes = false;
  const sourceTexts = await readSourceFilesBounded(allSourceFiles);
  const uncachedTasks: Array<{ file: string; sourceText: string }> = [];
  const uncachedHashes = new Map<string, string>();

  // Read files once, reuse valid ASTs immediately, and send only cache misses
  // to the bounded parser worker pool. The read map is populated concurrently,
  // while all later loops retain the deterministic discovered-file ordering.
  for (const file of allSourceFiles) {
    const sourceText = sourceTexts.get(file);
    if (sourceText === undefined) continue;
    const cached = cache.entries[file];
    if (cached && isCacheValid(cached, sourceText)) {
      newCache.entries[file] = cached;
    } else {
      uncachedHashes.set(file, getFileHash(sourceText));
      uncachedTasks.push({ file, sourceText });
    }
  }
  let parsedWorkers: Map<string, ModuleRecord>;
  try {
    parsedWorkers = await parseModulesInWorkers(uncachedTasks, resolvedOptions.maxWorkers);
  } catch {
    parsedWorkers = await parseModulesSynchronously(uncachedTasks);
  }

  for (const file of allSourceFiles) {
    const sourceText = sourceTexts.get(file);
    if (sourceText === undefined) continue;
    const cached = newCache.entries[file];
    const moduleRecord = cached?.moduleRecord ?? parsedWorkers.get(file);
    if (!moduleRecord) continue;
    if (!cached) {
      const hash = uncachedHashes.get(file);
      if (hash) {
        newCache.entries[file] = {
          hash,
          moduleRecord,
          timestamp: Date.now(),
        };
      }
    }
    modules.set(file, moduleRecord);

    if (moduleRecord.parseStatus === "parsed") {
      filesParsed += 1;
      // Quick framework detection for Layer 5 gating
      if (!hasFrameworkNodes && moduleRecord.ast) {
        walkAst(moduleRecord.ast, (rawNode) => {
          const node = rawNode as any;
          const isDecorator =
            !!node.decorators ||
            (Array.isArray(node.modifiers) &&
              node.modifiers.some((m: any) => m.type === "Decorator" || m.kind === "Decorator"));
          const isZodCall =
            node.type === "CallExpression" &&
            ((node.callee?.type === "MemberExpression" &&
              (node.callee.object?.name === "z" || node.callee.object?.name === "zod")) ||
              (node.callee?.type === "Identifier" &&
                (node.callee.name === "z" || node.callee.name.startsWith("zod"))));

          if (isDecorator || isZodCall) {
            hasFrameworkNodes = true;
            return true;
          }
        });
      }
    } else if (moduleRecord.parseStatus === "recovered") {
      filesRecovered += 1;
    } else {
      filesFallback += 1;
    }
  }

  let entryPoints = new Set<string>();
  // Tool configuration files are protected separately in the unreachable-file
  // pass below; they are not synthetic entry points and must not change the
  // public entry-point summary.
  // Existing public-entry behavior for conventional/package roots.
  const publicEntryPoints = new Set<string>();
  // Entries declared in package.json exports specifically describe public API.
  const publicApiEntryPoints = new Set<string>();
  // Private workspace barrels are locally reachable, but their re-exports do
  // not become external contracts without an actual consuming import.
  const privateWorkspaceEntryPoints = new Set<string>();
  const missingScriptTargets: Array<{
    scriptName: string;
    command: string;
    targetPath: string;
    manifestPath: string;
  }> = [];

  // 1. Explicit Entry Points
  if (entry.length > 0) {
    for (const pattern of entry) {
      const expanded = expandEntryPatterns(allSourceFiles, rootDir, [pattern]);
      for (const e of expanded) {
        entryPoints.add(path.normalize(e));
      }
    }
  }

  // 2. Conventional Entry Points (Public)
  // Helper to add patterns relative to a base directory
  const addPatterns = async (
    baseDir: string,
    relativeToRoot: string = "",
    isRoot: boolean = false,
  ) => {
    // Reverse-map every declared entry artifact back to the source files it may
    // have been produced from. `tsconfig` `outDir`/`rootDir` pairs define the
    // directory translation, and `.jsx`/`.tsx` as well as custom compiler
    // extensions are handled by the shared resolver. The original entry stays
    // first so a real build output still wins when it exists in the project.
    const packageMappings =
      resolvedOptions.sourceMappings?.get(normalizeAbsolute(baseDir)) ??
      (await loadSourceMappings(baseDir, {
        extensions: resolvedOptions.extensions,
        sourceMapping: resolvedOptions.sourceMapping,
      }));
    const expandBuildEntryToSourceCandidates = (entries: string[]) =>
      entries.flatMap((entry) => {
        const mapped = packageMappings.flatMap((mapping) =>
          toSourceMappedSpecifiers(path.resolve(baseDir, entry), mapping).map((candidate) =>
            path.relative(baseDir, candidate).replace(/\\/g, "/"),
          ),
        );
        return [entry, ...mapped];
      });

    const packageManifest = await readJsonFile<{ private?: boolean }>(
      path.join(baseDir, "package.json"),
    );
    const rawEntries = expandBuildEntryToSourceCandidates(
      await discoverPackageEntryPatterns(baseDir),
    );
    const binEntries = expandBuildEntryToSourceCandidates(
      await discoverPackageBinEntryPatterns(baseDir),
    );
    const publicExportEntries = expandBuildEntryToSourceCandidates(
      await discoverPackageExportEntryPatterns(baseDir, resolvedOptions.production),
    );
    const scriptTargets = await discoverPackageScriptTargets(baseDir, compilerExtensions);

    // Production mode subtracts test files from manifest- and convention-derived
    // entries. A wildcard export such as `"./*": "./src/*.ts"` matches
    // `src/math.test.ts`; treating that test as a production root would hide
    // symbols that only tests import.
    const productionEntryAllowed = (absoluteFile: string): boolean => {
      if (!resolvedOptions.production) return true;
      return !isProductionExcludedEntry(path.relative(rootDir, absoluteFile).replace(/\\/g, "/"));
    };

    for (const scriptTarget of scriptTargets) {
      const adjustedPattern = relativeToRoot
        ? path.posix.join(relativeToRoot, scriptTarget.relativePath)
        : scriptTarget.relativePath;
      const requestedPattern = relativeToRoot
        ? path.posix.join(relativeToRoot, scriptTarget.requestedPath)
        : scriptTarget.requestedPath;
      if (!scriptTarget.exists) {
        missingScriptTargets.push({
          scriptName: scriptTarget.scriptName,
          command: scriptTarget.command,
          targetPath: requestedPattern,
          manifestPath: path.join(baseDir, "package.json"),
        });
        continue;
      }
      for (const scriptFile of expandEntryPatterns(allSourceFiles, rootDir, [adjustedPattern])) {
        entryPoints.add(path.normalize(scriptFile));
      }
    }

    for (const binPattern of binEntries) {
      const adjustedPattern =
        relativeToRoot && !binPattern.startsWith("/")
          ? path.posix.join(relativeToRoot, binPattern)
          : binPattern;
      for (const binFile of expandEntryPatterns(allSourceFiles, rootDir, [adjustedPattern])) {
        entryPoints.add(path.normalize(binFile));
      }
    }

    // An exports map declares package entry points that external consumers may
    // import. Analyze them as roots regardless of conventional-entry settings.
    for (const entryPattern of publicExportEntries) {
      const adjustedPattern =
        relativeToRoot && !entryPattern.startsWith("/")
          ? path.posix.join(relativeToRoot, entryPattern)
          : entryPattern;
      for (const entryFile of expandEntryPatterns(allSourceFiles, rootDir, [adjustedPattern])) {
        if (!productionEntryAllowed(entryFile)) continue;
        const normalized = path.normalize(entryFile);
        entryPoints.add(normalized);
        publicEntryPoints.add(normalized);
        if (packageManifest?.private === true && !isRoot) {
          privateWorkspaceEntryPoints.add(normalized);
        } else {
          publicApiEntryPoints.add(normalized);
        }
      }
    }

    for (const pattern of [...rawEntries, ...conventionalEntryPatterns()]) {
      const adjustedPattern =
        relativeToRoot && !pattern.startsWith("/")
          ? path.posix.join(relativeToRoot, pattern)
          : pattern;

      const expanded = expandEntryPatterns(allSourceFiles, rootDir, [adjustedPattern]);
      for (const e of expanded) {
        if (!productionEntryAllowed(e)) continue;
        const normalized = path.normalize(e);
        if (isRoot && includeConventionalEntries) {
          entryPoints.add(normalized);
          publicEntryPoints.add(normalized);
        }
        // Workspace barrels are entry points even when private. Only
        // publishable packages enter `publicApiEntryPoints`, which controls
        // whether their re-exports propagate external-contract protection.
        if (!isRoot) {
          // Every workspace package entry is an analysis root. Keep the public
          // and private-contract bookkeeping separate from reachability: a
          // private package is still reachable through its package boundary.
          entryPoints.add(normalized);
          publicEntryPoints.add(normalized);
          if (packageManifest?.private === true) {
            privateWorkspaceEntryPoints.add(normalized);
          }
        }
      }
    }
  };

  // Root entries
  await addPatterns(rootDir, "", true);

  // Monorepo sub-package entries
  if (resolvedOptions.monorepo) {
    for (const pkg of resolvedOptions.monorepo.packageMap.values()) {
      const relativeToRoot = path.posix.relative(rootDir, pkg.location);
      await addPatterns(pkg.location, relativeToRoot, false);
    }
  }

  const findings: Finding[] = [];
  // Informational observations, e.g. a tag on a symbol that is referenced
  // anyway. Hints never fail a build and never drive a fix.
  const hints: SymbolHint[] = [];
  for (const diagnostic of packageJsonDiagnostics) {
    findings.push({
      rule: "parse-recovery",
      severity: packageJsonRecovered ? "warning" : "error",
      confidence: "high",
      message: `Invalid package.json: ${diagnostic.message} (${diagnostic.code}).`,
      file: relativeDisplayPath(rootDir, packageJsonPath),
      location: diagnostic.location,
      evidence: {
        kind: "json-parse",
        code: diagnostic.code,
        excerpt: diagnostic.excerpt,
        repairable: packageJsonRepairable,
      },
    });
  }
  for (const missing of missingScriptTargets) {
    findings.push({
      rule: "missing-script-target",
      severity: "error",
      confidence: "high",
      message: `Script '${missing.scriptName}' executes local Node target '${missing.targetPath}', but that path does not exist.`,
      file: missing.manifestPath,
      evidence: {
        script: missing.scriptName,
        command: missing.command,
        targetPath: missing.targetPath,
      },
    });
  }

  if (entryPoints.size === 0) {
    findings.push({
      rule: "no-entry-points",
      severity: "warning",
      confidence: "info",
      message: "No entry points found or configured. All files will be considered unreachable.",
      file: rootDir,
      evidence: {},
    });
  }

  const context = contextWithGraph(modules, entryPoints, resolvedOptions, publicApiEntryPoints);
  (context as any).publicEntryPoints = publicEntryPoints;
  context.publicApiEntryPoints = publicApiEntryPoints;
  context.semanticGraph = semanticGraph;
  context.symbolicContracts = new Map();

  // ── PLUGIN LIFECYCLE SYNC ────────────────────────────────────────────────
  // 1. Transfer marks from earlyContext (onProjectInit effects) to the final context
  for (const r of earlyContext.reachable) context.reachable.add(r);
  for (const mr of earlyContext.maybeReachable) {
    if (!context.reachable.has(mr)) context.maybeReachable.add(mr);
  }
  for (const e of earlyContext.entryPoints) {
    context.entryPoints.add(e);
    entryPoints.add(e);
  }
  for (const r of earlyContext.runtimeUsedFiles ?? []) context.runtimeUsedFiles?.add(r);
  for (const m of earlyContext.semanticConfigMembers ?? []) context.semanticConfigMembers?.add(m);
  for (const m of earlyContext.runtimeUsedMembers ?? []) context.runtimeUsedMembers?.add(m);
  for (const m of earlyContext.usedMembers ?? []) context.usedMembers?.add(m);
  for (const [key, conf] of earlyContext.usedExportConfidence ?? []) {
    if (!context.usedExportConfidence.has(key)) context.usedExportConfidence.set(key, conf);
  }
  context.hasReachableUnknownDynamicBoundary ||= earlyContext.hasReachableUnknownDynamicBoundary;
  for (const p of earlyContext.usedPackages) context.usedPackages.add(p);
  for (const e of earlyContext.usedExports) context.usedExports.add(e);
  for (const pl of earlyContext.enabledPlugins) context.enabledPlugins.add(pl);

  // 2. Run full plugin execution (File Hooks + AST Nodes + Analysis Complete)
  // We skip detection as it was already handled in earlyContext.
  const finalPluginFindings = await pluginEngine.run(context, { skipDetection: true });

  // 3. Combine findings from both runs (init-time + execution-time)
  findings.push(...pluginFindings);
  findings.push(...finalPluginFindings);

  // --- RE-CALCULATE REACHABILITY ---
  // Ensure that plugin marks (reachable files) are propagated through the graph
  propagatePluginReachability(context, modules);

  // Headless Living Graph Engine: Initial Ingestion
  for (const module of modules.values()) {
    const fileNode = {
      id: SemanticGraph.generateLei(module.id, "File"),
      contentHash: SemanticGraph.generateContentHash(module.sourceText),
      type: "File" as const,
      name: module.id,
      fileId: module.id,
      metadata: {},
      incomingReferences: [],
      outgoingReferences: [],
    };
    semanticGraph.addNode(fileNode);
  }

  // Gated Layer 5: Schema Alignment
  if (hasFrameworkNodes || resolvedOptions.externalContracts?.length) {
    await analyzeLayer5(context);
  }

  // Layer 6: Dependency & Boundary Engine.
  // Dependency auditing must not depend on monorepo, declaration-file, or
  // framework-contract detection: every workspace has a package manifest that
  // may declare packages which are no longer imported or used by scripts.
  // Contract revocation remains a no-op when the project contains no protected
  // exports, so running the layer unconditionally is safe.
  const layer6Findings = await analyzeLayer6(context);
  findings.push(...layer6Findings);

  // Layer 2: Control Flow Graph (CFG)
  const layer2Findings = analyzeLayer2(context);
  findings.push(...layer2Findings);

  // Phase 2: Layer 3 (Conditional Z3 SMT)
  if (!resolvedOptions.layers.skip3 && !resolvedOptions.layers.skipSmt) {
    const layer3Findings = await analyzeLayer3(context);
    findings.push(...layer3Findings);
  }

  // Phase 3: Layer 4 (node:vm sandbox)
  if (!resolvedOptions.layers.skip4) {
    const layer4Findings = await analyzeLayer4(context);
    findings.push(...layer4Findings);
  }

  // Phase 4: Layer 7 (Non-Standard Entry & Implicit Binding Engine)
  const layer7Findings = await analyzeLayer7(context);
  findings.push(...layer7Findings);

  // Phase 5: Headless Living Graph Engine (Symbolic Evaluation)
  const symbolicFindings = await symbolicEngine.evaluateContracts(context);
  findings.push(...symbolicFindings);

  // Add parser and resolution findings after all layers had a chance to resolve them
  for (const module of modules.values()) {
    for (const diagnostic of module.parseDiagnostics) {
      findings.push({
        rule: "parse-recovery",
        severity: diagnostic.recovered ? "info" : "error",
        confidence: diagnostic.recovered ? "low" : "high",
        message:
          "Parse " +
          (diagnostic.recovered ? "recovered with errors" : "failed") +
          ": " +
          diagnostic.message,
        file: diagnostic.file,
        ...(diagnostic.location && { location: diagnostic.location }),
        evidence: {},
      });
    }

    for (const edge of module.edges) {
      if (edge.resolution === "unresolved") {
        findings.push({
          rule: "unresolved-import",
          severity: "info",
          confidence: "high",
          message: "Unresolved import specifier: '" + edge.rawSpecifier + "'",
          file: edge.source,
          ...(edge.location && { location: edge.location }),
          evidence: {},
        });
      }
      if (
        !resolvedOptions.ignoreUnknownImport &&
        edge.kind === "unknown-dynamic" &&
        edge.resolution !== "resolved"
      ) {
        findings.push({
          rule: "unknown-dynamic-import",
          severity: "warning",
          confidence: "medium",
          message:
            "Unknown dynamic import pattern: '" +
            edge.rawSpecifier +
            "'. This may hide reachable code.",
          file: edge.source,
          ...(edge.location && { location: edge.location }),
          evidence: {},
        });
      }
    }
  }

  // Final Reporting Phase: Unused Exports & Unreachable Files
  const protectedExportPatterns = compileGlobs(resolvedOptions.protectedExportPatterns ?? []);
  const fullyUnusedPureExportModules = new Set<string>();
  if (resolvedOptions.reportUnusedExports) {
    const importUsage = buildImportUsage(modules);
    const packagePublicModules = new Set<string>(publicApiEntryPoints);
    let packagePublicModulesChanged = true;
    while (packagePublicModulesChanged) {
      packagePublicModulesChanged = false;
      for (const module of modules.values()) {
        if (!packagePublicModules.has(module.id)) continue;
        for (const edge of module.edges) {
          if (edge.kind !== "export-all" && edge.kind !== "export-from") continue;
          for (const targetId of edgeTargets(edge)) {
            if (!packagePublicModules.has(targetId)) {
              packagePublicModules.add(targetId);
              packagePublicModulesChanged = true;
            }
          }
        }
      }
    }
    for (const module of modules.values()) {
      const unreachableAndOptedIn =
        resolvedOptions.reportUnusedExportsInUnreachableFiles &&
        !context.reachable.has(module.id) &&
        !context.maybeReachable.has(module.id);
      if (
        (context.reachable.has(module.id) || unreachableAndOptedIn) &&
        !matchesAnyGlob(module.id, protectedExportPatterns, rootDir)
      ) {
        let allExportsUnused = module.exports.length > 0;
        for (const exp of module.exports) {
          const ignoredTag = matchingTagSemantic(exp, resolvedOptions, "ignore");
          const publicTag = matchingTagSemantic(exp, resolvedOptions, "public");
          if (exp.isExternalContract || ignoredTag || publicTag) {
            allExportsUnused = false;
            // A tag only "applies" when it suppresses something. Knowing that an
            // export is referenced anyway lets the report point out the tag that
            // had no effect, instead of silently hiding a live symbol.
            const tag = ignoredTag ?? publicTag;
            if (
              tag &&
              (context.usedExports.has(`${module.id}:${exp.exportedAs}`) ||
                context.usedExports.has(`${module.id}:*`))
            ) {
              hints.push({
                file: module.id,
                symbol: exp.exportedAs,
                tag,
                severity: "hint",
                message: `Unused tag: @${tag} (${exp.exportedAs})`,
              });
            }
            continue;
          }

          const isExportUsed =
            context.usedExports.has(`${module.id}:${exp.exportedAs}`) ||
            context.usedExports.has(`${module.id}:*`);

          let confidence: import("./types.js").Confidence = "high";
          if (context.maybeReachable.has(module.id)) confidence = "medium";
          if (context.hasReachableUnknownDynamicBoundary) confidence = "low";
          if (context.usedExportConfidence.get(`${module.id}:${exp.exportedAs}`) === "low")
            confidence = "low";

          if (context.hasReachableUnknownDynamicBoundary && isExportUsed) {
            allExportsUnused = false;
            continue;
          }

          let isEffectivelyUsed = isExportUsed;

          // PUBLIC ENTRY POINT & BARREL PROTECTION
          // PUBLIC ENTRY POINT & BARREL PROTECTION (symbol-aware)
          // Protect only the export that is actually re-exported through a
          // public barrel. The previous module-level check protected every
          // export in a re-exported JSX/TSX/SFC file, including unrelated
          // dead exports.
          const visited = new Set<string>();
          const checkPublicReachability = (
            moduleId: string,
            exportName: string,
            packageOnly = false,
          ): boolean => {
            const visitKey = `${packageOnly ? "package" : "workspace"}:${moduleId}:${exportName}`;
            if (visited.has(visitKey)) return false;
            visited.add(visitKey);

            if (
              !resolvedOptions.includeEntryExports &&
              (packageOnly ? packagePublicModules : publicEntryPoints).has(moduleId)
            )
              return true;

            const usage = importUsage.get(moduleId);
            if (!usage) return false;

            // A direct consumer can request a specific export from a public
            // workspace barrel, e.g. app -> ui -> Button. Protect only the
            // requested name (or a wildcard), not every export in the module.
            if (!usage.reExportOnly) {
              if (packageOnly) {
                const requested =
                  usage.wildcard ||
                  usage.names.has(exportName) ||
                  (exportName === "default" && usage.names.has("default"));
                return (
                  requested &&
                  Array.from(usage.consumers).some((consumerId) =>
                    packagePublicModules.has(consumerId),
                  )
                );
              }
              return (
                usage.wildcard ||
                usage.names.has(exportName) ||
                (exportName === "default" && usage.names.has("default"))
              );
            }

            const module = modules.get(moduleId);
            if (!module) return false;

            return Array.from(usage.consumers).some((consumerId) => {
              const consumer = modules.get(consumerId);
              if (!consumer) return false;

              for (const edge of consumer.edges) {
                if (!edgeTargets(edge).includes(moduleId)) continue;

                // An exclude or public tag on the re-export declaration protects
                // the symbol it points to, exactly like a tagged declaration
                // does. Only checking the declaration's own tags missed this.
                // An exclude or public tag on the re-export declaration protects
                // the symbol it points to, exactly like a tagged declaration
                // does. Reading only the declaration's own tags missed this, and
                // reading them under the origin name broke renamed re-exports.
                if (isReExportProtectingTag(edge.tags, resolvedOptions)) {
                  return true;
                }

                // A private workspace barrel exposes its own surface to local
                // consumers, but its re-export alone is not evidence that the
                // underlying source symbol is externally consumed.
                if (privateWorkspaceEntryPoints.has(consumerId)) {
                  continue;
                }
                if (edge.kind === "export-all" && exportName !== "default") {
                  if (checkPublicReachability(consumerId, exportName, packageOnly)) return true;
                }
                if (
                  edge.kind === "export-from" &&
                  (edge.importedNames.includes(exportName) || edge.importedNames.includes("*"))
                ) {
                  if (checkPublicReachability(consumerId, exportName, packageOnly)) return true;
                }
              }
              return false;
            });
          };

          if (checkPublicReachability(module.id, exp.exportedAs)) {
            isEffectivelyUsed = true;
          } else if (isExportUsed) {
            const usage = importUsage.get(module.id);
            if (usage && usage.reExportOnly) {
              const deepVisited = new Set<string>();
              const checkConsumer = (consumerId: string): boolean => {
                if (deepVisited.has(consumerId)) return false;
                deepVisited.add(consumerId);

                // With includeEntryExports the entry's own exports are checked
                // too, so reaching an entry through a re-export is not by itself
                // a real consumer: the entry export must be consumed further
                // down the chain. Without it an entry export is never reported,
                // so the short circuit stays correct.
                if (!resolvedOptions.includeEntryExports) {
                  if (context.entryPoints.has(consumerId)) return true;
                  if (publicEntryPoints.has(consumerId)) return true;
                }

                const consumerUsage = importUsage.get(consumerId);
                if (!consumerUsage) return false;
                if (!consumerUsage.reExportOnly) return true;

                return Array.from(consumerUsage.consumers).some((c) => checkConsumer(c));
              };

              const hasRealConsumer = Array.from(usage.consumers).some((c) => checkConsumer(c));
              if (!hasRealConsumer) {
                isEffectivelyUsed = false;
              }
            }
          }

          if (isEffectivelyUsed) allExportsUnused = false;

          // A maybe-reachable module can be loaded through an unresolved dynamic
          // path (for example, a plugin name supplied via an environment variable).
          // Its exports are not statically provable as unused, so do not emit a
          // misleading unused-export finding for that module. Exact reachability
          // still reports genuinely unused exports as before.
          if (
            (!isEffectivelyUsed || unreachableAndOptedIn) &&
            exp.exportedAs !== "default" &&
            exp.exportedAs !== "*"
          ) {
            findings.push({
              rule: "unused-export",
              severity: "warning",
              confidence: confidence,
              message: "Export '" + exp.exportedAs + "' is never imported or referenced.",
              file: module.id,
              ...(exp.location && { location: exp.location }),
              evidence: { exportName: exp.exportedAs },
            });
          } else if (
            isEffectivelyUsed &&
            !checkPublicReachability(module.id, exp.exportedAs, true) &&
            exp.members &&
            exp.members.length > 0
          ) {
            for (const member of exp.members) {
              // A member referenced by sibling code inside its own namespace is
              // live even when nothing outside the namespace reads it. Deleting
              // it would break the namespace, so it is never reported.
              if (member.hasRefsInFile) continue;
              const memberIgnoredTag = matchingTagSemantic(member, resolvedOptions, "ignore");
              const memberPublicTag = matchingTagSemantic(member, resolvedOptions, "public");
              if (memberIgnoredTag || memberPublicTag) {
                // The member's own tags decide the hint. Reading the parent
                // export's tags (the previous behavior) meant a hint could never
                // fire for a namespaced or enum member.
                const memberTag = memberIgnoredTag ?? memberPublicTag;
                const isMemberReferenced =
                  context.usedMembers.has(`${module.id}:${exp.exportedAs}:${member.name}`) ||
                  context.usedMembers.has(`${module.id}:${exp.name}:${member.name}`);
                if (memberTag && isMemberReferenced) {
                  hints.push({
                    file: module.id,
                    symbol: `${exp.exportedAs}.${member.name}`,
                    member: member.name,
                    tag: memberTag,
                    severity: "hint",
                    message: `Unused tag: @${memberTag} (${exp.exportedAs}.${member.name})`,
                  });
                }
                continue;
              }
              const memberKey = `${module.id}:${exp.exportedAs}:${member.name}`;
              const internalKey = `${module.id}:${exp.name}:${member.name}`;
              if (!context.usedMembers.has(memberKey) && !context.usedMembers.has(internalKey)) {
                findings.push({
                  rule: "unused-member",
                  severity: "warning",
                  confidence: confidence,
                  message: `Member '${member.name}' of export '${exp.exportedAs}' is never referenced.`,
                  file: module.id,
                  ...(member.location && { location: member.location }),
                  evidence: { exportName: exp.exportedAs, memberName: member.name },
                });
              }
            }
          }
        }
        if (
          allExportsUnused &&
          isPureExportOnlyModule(module) &&
          !context.runtimeUsedFiles?.has(module.id) &&
          !isConfigurationFile(module.id)
        ) {
          fullyUnusedPureExportModules.add(module.id);
        }
      }
    }
  }

  const unreachableFileIgnorePatterns = compileGlobs(
    resolvedOptions.unreachableFileIgnorePatterns ?? [],
  );
  for (const module of modules.values()) {
    if (
      !isConfigurationFile(module.id) &&
      !matchesAnyGlob(module.id, unreachableFileIgnorePatterns, rootDir) &&
      ((!context.reachable.has(module.id) && !context.maybeReachable.has(module.id)) ||
        fullyUnusedPureExportModules.has(module.id))
    ) {
      const fileComponent = context.components.find((c) => c.modules.includes(module.id));
      const isIsolatedComponent =
        fileComponent && !fileComponent.isReachable && !fileComponent.isMaybeReachable;
      findings.push({
        rule: "unreachable-file",
        severity: "warning",
        confidence: context.hasReachableUnknownDynamicBoundary
          ? "low"
          : module.hasUnknownDynamicBoundary
            ? "medium"
            : "high",
        message: fullyUnusedPureExportModules.has(module.id)
          ? "File contains only exports that are unused and has no top-level runtime logic."
          : isIsolatedComponent
            ? `File is part of an isolated ${fileComponent.isCycle ? "cycle" : "component"} (#${fileComponent.id}) that is unreachable from any entry point.`
            : "File is not reachable from any entry point.",
        file: module.id,
        evidence: {
          entryPoints: [...context.entryPoints].map((p) => relativeDisplayPath(rootDir, p)),
          componentId: fileComponent?.id,
          componentSize: fileComponent?.modules.length,
          isCycle: fileComponent?.isCycle ?? false,
          reason: fullyUnusedPureExportModules.has(module.id)
            ? "all-exports-unused-and-no-top-level-runtime-logic"
            : undefined,
        },
      });
    }
  }

  // A file that is already proven unreachable will be removed as a whole by
  // the fixer. Member- and statement-level diagnostics inside it are therefore
  // redundant and misleading; keeping only unreachable-file makes the report
  // actionable and prevents follow-up edits against a file that will disappear.
  const unreachableFiles = new Set(
    findings
      .filter((finding) => finding.rule === "unreachable-file")
      .map((finding) => finding.file),
  );
  for (let index = findings.length - 1; index >= 0; index--) {
    const finding = findings[index];
    if (
      finding &&
      unreachableFiles.has(finding.file) &&
      (finding.rule === "unused-member" || finding.rule === "unreachable-statement") &&
      !(
        finding.rule === "unused-member" &&
        resolvedOptions.includeEntryMembers &&
        context.entryPoints.has(finding.file)
      )
    ) {
      findings.splice(index, 1);
    }
  }

  // Ignore means ignore the entire path, not only source files. In particular,
  // package.json and other metadata below test/fixtures directories must not
  // produce dependency, schema, or parse findings either.
  for (let index = findings.length - 1; index >= 0; index -= 1) {
    const finding = findings[index];
    if (finding && matchesAnyGlob(finding.file, compiledIgnorePatterns, rootDir)) {
      findings.splice(index, 1);
    }
  }

  // Regex fallback parsing is intentionally conservative: every finding whose
  // source file was recovered by regex is low confidence, regardless of which
  // analysis layer produced it.
  const regexFallbackFiles = new Set(
    [...modules.values()]
      .filter((module) => module.parserBackend === "regex" || module.parseStatus === "fallback")
      .map((module) => module.id),
  );
  for (const finding of findings) {
    if (regexFallbackFiles.has(finding.file)) {
      finding.confidence = "low";
    }
  }

  const summary: AnalysisSummary = {
    filesDiscovered: allSourceFiles.length,
    filesParsed,
    filesRecovered,
    filesFallback,
    edges: [...modules.values()].reduce((sum, module) => sum + module.edges.length, 0),
    entryPoints: entryPoints.size,
    stronglyConnectedComponents: context.components.length,
    cycles: context.components.filter((c) => c.isCycle).length,
    findings: findings.length,
    errors: findings.filter((f) => f.severity === "error").length,
    warnings: findings.filter((f) => f.severity === "warning").length,
  };

  const modulesByStatus: Record<ModuleRecord["parseStatus"], number> = {
    parsed: 0,
    recovered: 0,
    fallback: 0,
  };
  let parserDiagnosticCount = 0;
  for (const module of modules.values()) {
    modulesByStatus[module.parseStatus] += 1;
    parserDiagnosticCount += module.parseDiagnostics.length;
  }
  const verboseJsonDebug = resolvedOptions.verbose && resolvedOptions.output === "json";

  const report: AnalysisReport = {
    version: VERSION,
    rootDir,
    entryPoints: [...entryPoints].map((p) => relativeDisplayPath(rootDir, p)),
    summary,
    findings: findings.sort((a, b) => {
      if (a.file !== b.file) return a.file.localeCompare(b.file);
      if (a.location && b.location) {
        if (a.location.start.line !== b.location.start.line)
          return a.location.start.line - b.location.start.line;
        return a.location.start.column - b.location.start.column;
      }
      return 0;
    }),
    hints,
    modules: [...modules.values()].map((module) => ({
      path: relativeDisplayPath(rootDir, module.id),
      parseStatus: module.parseStatus,
      parserBackend: module.parserBackend,
      parseDiagnostics: module.parseDiagnostics.map((diagnostic) => ({
        ...diagnostic,
        file: relativeDisplayPath(rootDir, diagnostic.file),
      })),
      exports: module.exports.map((e) => {
        const confidence = context.usedExportConfidence.get(`${module.id}:${e.exportedAs}`);
        const isUsed =
          context.usedExports.has(`${module.id}:${e.exportedAs}`) || confidence !== undefined;
        return {
          name: e.name,
          exportedAs: e.exportedAs,
          isUsed,
          isDefault: e.isDefault,
          isReExport: e.isReExport,
          isWildcard: e.isWildcard,
          isTypeOnly: e.isTypeOnly ?? false,
          isExternalContract: e.isExternalContract ?? false,
          ...(confidence !== undefined && { usageConfidence: confidence }),
        };
      }),
      edges: module.edges.map((edge) => ({
        kind: edge.kind,
        specifier: edge.rawSpecifier,
        ...(edge.target && { target: relativeDisplayPath(rootDir, edge.target) }),
        resolution: edge.resolution,
      })),
    })),
    components: context.components.map((c) => ({
      id: c.id,
      modules: c.modules.map((m) => relativeDisplayPath(rootDir, m)),
      isCycle: c.isCycle,
    })),
    ...(verboseJsonDebug && {
      debug: {
        json: {
          diagnostics: packageJsonDiagnostics.map((diagnostic) => ({
            file: relativeDisplayPath(rootDir, packageJsonPath),
            code: diagnostic.code,
            message: diagnostic.message,
            location: diagnostic.location,
            excerpt: diagnostic.excerpt,
            recovered: packageJsonRecovered,
            repairable: packageJsonRepairable,
          })),
        },
        parser: {
          modulesByStatus,
          diagnostics: parserDiagnosticCount,
        },
      },
    }),
  };

  // Support automated fixes
  if (resolvedOptions.fix) {
    const fixedCount = await runFixes(report, resolvedOptions.rootDir, resolvedOptions.fix);
    if (
      resolvedOptions.verbose ||
      (typeof resolvedOptions.fix === "object" && resolvedOptions.fix.dryRun)
    ) {
      console.error(`[Fixer] Applied ${fixedCount} fixes.`);
    }
  }

  // Persist ASTs plus compatibility metadata used by the language-server
  // integration. The analyzer still ignores the report on input, so stale
  // reports can never affect a fresh analysis.
  newCache.report = report;
  newCache.fileHashes = Object.fromEntries(
    [...sourceTexts.entries()].map(([file, source]) => [file, getFileHash(source)]),
  );
  const canonicalFilePath = (file: string): string => {
    const absolute = path.normalize(path.isAbsolute(file) ? file : path.resolve(rootDir, file));
    const normalized = absolute.replace(/\\/g, "/");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  const findingsByFile = new Map<string, Finding[]>();
  for (const finding of report.findings) {
    if (!finding.file) continue;
    const key = canonicalFilePath(finding.file);
    const grouped = findingsByFile.get(key) ?? [];
    grouped.push(finding);
    findingsByFile.set(key, grouped);
  }
  newCache.fileStats = Object.fromEntries(
    [...sourceTexts.keys()].map((file) => [
      file,
      {
        findings: findingsByFile.get(canonicalFilePath(file)) ?? [],
      },
    ]),
  );
  for (const [file, entry] of Object.entries(newCache.entries)) {
    entry.findings = newCache.fileStats[file]?.findings ?? [];
  }
  saveCache(resolvedOptions.rootDir, newCache);

  // Support external cache-to path
  if (resolvedOptions.cacheTo) {
    let temporaryPath: string | undefined;
    try {
      const dir = path.dirname(resolvedOptions.cacheTo);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      temporaryPath = `${resolvedOptions.cacheTo}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temporaryPath, JSON.stringify(newCache, null, 2));
      if (process.platform === "win32" && fs.existsSync(resolvedOptions.cacheTo)) {
        fs.unlinkSync(resolvedOptions.cacheTo);
      }
      fs.renameSync(temporaryPath, resolvedOptions.cacheTo);
    } catch (error) {
      if (resolvedOptions.verbose) {
        console.error(
          `[Cache] Could not write cacheTo '${resolvedOptions.cacheTo}': ${String(error)}`,
        );
      }
    } finally {
      if (temporaryPath) {
        try {
          fs.unlinkSync(temporaryPath);
        } catch {
          // Cleanup is best-effort after a successful rename or failed write.
        }
      }
    }
  }

  return report;
}

/**
 * Headless API: Cache Management
 */
export { exportCache, importCache } from "./cache.js";

/**
 * Headless API: Automated Fixes
 */
export { applyFixes } from "./fixer.js";

// Fix für CLI-Imports
export { exportCache as exportCacheAlias, importCache as importCacheAlias } from "./cache.js";

/**
 * Headless API: Configuration loading and resolution.
 */
export { DEFAULT_CONFIG, loadConfig, mergeConfig } from "./config-loader.js";
export { defineConfig } from "./types.js";
