import { AnalyzerPlugin, PluginAdapter } from "../types.js";
import { t } from "../ast-utils.js";
import { walkAst } from "../parser.js";
import { tokenizeCommand } from "../plugin-utils.js";

const esbuildImportCache = new WeakMap<PluginAdapter, Map<string, boolean>>();

function fileImportsEsbuild(adapter: PluginAdapter, fileId: string): boolean {
  let cache = esbuildImportCache.get(adapter);
  if (!cache) {
    cache = new Map<string, boolean>();
    esbuildImportCache.set(adapter, cache);
  }
  const cached = cache.get(fileId);
  if (cached !== undefined) return cached;
  const ast = adapter.getAst(fileId);
  let found = false;
  if (ast) {
    walkAst(ast, (n: any) => {
      if (found) return;
      if (
        (n.type === "ImportDeclaration" ||
          n.type === "ExportNamedDeclaration" ||
          n.type === "ExportAllDeclaration") &&
        n.source?.value === "esbuild"
      ) {
        found = true;
        return;
      }
      if (n.type === "CallExpression") {
        const isReq = n.callee?.type === "Identifier" && n.callee.name === "require";
        const isDynImport = n.callee?.type === "Import";
        if ((isReq || isDynImport) && n.arguments?.[0]?.value === "esbuild") {
          found = true;
        }
      }
    });
  }
  cache.set(fileId, found);
  return found;
}

const ESBUILD_CONFIG_FILES = [
  "esbuild.config.js",
  "esbuild.config.mjs",
  "esbuild.config.ts",
  "esbuild.config.cjs",
  "build.js",
  "build.ts",
  "build.mjs",
  "build.cjs",
];

const ESBUILD_METHODS = new Set([
  "build",
  "buildSync",
  "context",
  "transform",
  "transformSync",
  "serve",
  "analyzeMetafile",
  "formatMessages",
  "initialize",
]);

/**
 * Extracts entry point file paths from esbuild entryPoints option.
 * Handles strings, arrays of strings/objects, and key-value objects.
 */
function extractEntryPoints(val: any, sourceFileId: string, adapter: any): void {
  if (!val) return;

  const markEntryPoint = (entryPoint: string): void => {
    const entryHasDirectory = entryPoint.includes("/") || entryPoint.includes("\\");
    if (entryHasDirectory) adapter.markAsUsed(entryPoint);
    else adapter.markRelativeFileAsUsed(sourceFileId, entryPoint);
    if (!entryPoint.startsWith("/") && !entryPoint.startsWith(".")) {
      const lastSlash = Math.max(sourceFileId.lastIndexOf("/"), sourceFileId.lastIndexOf("\\"));
      const sourceDir = lastSlash === -1 ? "" : sourceFileId.slice(0, lastSlash);
      if (!entryHasDirectory) {
        adapter.addEntryPatterns?.([sourceDir ? `${sourceDir}/${entryPoint}` : entryPoint]);
      }
    }
  };

  // Build scripts frequently construct an entry path with path.join/resolve.
  // We cannot evaluate arbitrary expressions safely, but literal source-file
  // arguments are still useful evidence (for example join(testDir,
  // "client.js")).
  if (val.type === "CallExpression") {
    const callee = val.callee;
    const isPathHelper =
      (t.isIdentifier(callee) && (callee.name === "join" || callee.name === "resolve")) ||
      (t.isMemberExpression(callee) &&
        t.isIdentifier(callee.object) &&
        callee.object.name === "path" &&
        t.isIdentifier(callee.property) &&
        (callee.property.name === "join" || callee.property.name === "resolve"));
    if (isPathHelper) {
      const pathParts: string[] = [];
      for (let index = (val.arguments?.length ?? 0) - 1; index >= 0; index -= 1) {
        const argument = val.arguments[index];
        if (!t.isStringLiteral(argument)) break;
        pathParts.unshift(argument.value);
      }
      if (pathParts.length > 0 && /\.[cm]?[jt]sx?$/.test(pathParts[pathParts.length - 1] ?? "")) {
        markEntryPoint(pathParts.join("/").replace(/\/+/g, "/"));
      }
    }
    return;
  }

  // Single string: entryPoints: 'src/index.ts'
  if (t.isStringLiteral(val)) {
    markEntryPoint(val.value);
    return;
  }

  // Array: entryPoints: ['src/a.ts', { in: 'src/b.ts', out: 'b' }]
  if (t.isArrayExpression(val)) {
    val.elements.forEach((el: any) => {
      if (!el) return;
      if (t.isStringLiteral(el)) {
        markEntryPoint(el.value);
      } else if (el.type === "CallExpression") {
        extractEntryPoints(el, sourceFileId, adapter);
      } else if (t.isObjectExpression(el)) {
        el.properties.forEach((p: any) => {
          const k = p.key?.name || p.key?.value;
          if (k === "in") {
            extractEntryPoints(p.value, sourceFileId, adapter);
          }
        });
      }
    });
    return;
  }

  // Object map: entryPoints: { out1: 'src/entry1.ts', out2: 'src/entry2.ts' }
  if (t.isObjectExpression(val)) {
    val.properties.forEach((p: any) => {
      if (t.isObjectProperty(p)) {
        if (t.isStringLiteral(p.value)) {
          markEntryPoint(p.value.value);
        } else if (p.value?.type === "CallExpression") {
          extractEntryPoints(p.value, sourceFileId, adapter);
        } else if (t.isObjectExpression(p.value)) {
          // entryPoints: { out1: { in: 'src/entry1.ts' } }
          p.value.properties.forEach((subP: any) => {
            const subK = subP.key?.name || subP.key?.value;
            if (subK === "in") {
              extractEntryPoints(subP.value, sourceFileId, adapter);
            }
          });
        }
      }
    });
  }
}

export const ESBuildPlugin: AnalyzerPlugin = {
  name: "esbuild-plugin",
  version: "1.2.0",

  detect: async (adapter) => {
    const pkg = await adapter.readJson("package.json");
    if (pkg) {
      const hasDep = !!(
        pkg.dependencies?.["esbuild"] ||
        pkg.devDependencies?.["esbuild"] ||
        pkg.optionalDependencies?.["esbuild"]
      );
      if (hasDep) return true;
    }

    // Workspace manifests are a cheaper and more reliable signal than
    // scanning every source file, especially when the root manifest relies on
    // a hoisted workspace dependency.
    const packageFiles = await adapter.findFiles(["package.json"]);
    for (const packageFile of packageFiles) {
      if (packageFile === "package.json") continue;
      const workspacePkg = await adapter.readJson(packageFile);
      if (
        workspacePkg?.dependencies?.esbuild ||
        workspacePkg?.devDependencies?.esbuild ||
        workspacePkg?.optionalDependencies?.esbuild
      ) {
        return true;
      }
    }

    for (const configPath of ESBUILD_CONFIG_FILES) {
      if (await adapter.folderExists(configPath)) {
        return true;
      }
    }

    // Build scripts are often ordinary files rather than conventional
    // esbuild config filenames. Inspect source text so API calls in those
    // files can expose their concrete entryPoints to the graph.
    const sourceFiles = await adapter.findFilesByGlob([
      "**/*.js",
      "**/*.jsx",
      "**/*.mjs",
      "**/*.cjs",
      "**/*.ts",
      "**/*.tsx",
      "**/*.mts",
      "**/*.cts",
    ]);
    for (const sourceFile of sourceFiles) {
      const source = await adapter.readFile(sourceFile);
      if (
        source &&
        /(?:from\s*["']esbuild["']|require\(\s*["']esbuild["']\s*\)|import\(\s*["']esbuild["']\s*\))/.test(
          source,
        )
      ) {
        return true;
      }
    }

    return false;
  },

  lifecycle: {
    onProjectInit: async (adapter) => {
      const pkg = await adapter.readJson("package.json");
      const hasEsbuildDep = pkg
        ? !!(pkg.dependencies?.["esbuild"] || pkg.devDependencies?.["esbuild"])
        : false;

      let hasConfigFile = false;
      for (const file of ESBUILD_CONFIG_FILES) {
        if (await adapter.folderExists(file)) {
          hasConfigFile = true;
          adapter.markAsUsed(file);
          break;
        }
      }

      if (pkg?.scripts) {
        for (const [name, script] of Object.entries(pkg.scripts)) {
          if (typeof script === "string" && script.includes("esbuild")) {
            adapter.markAsUsed("package.json", `scripts:${name}`);
            adapter.markPackageAsUsed("esbuild");

            // Extract CLI files (ignoring flags like --bundle or --outdir=dist)
            const tokens = tokenizeCommand(script);
            for (const token of tokens) {
              const cleanToken = token.replace(/['"]/g, "");
              if (!cleanToken.startsWith("-") && /\.[jt]sx?$/.test(cleanToken)) {
                adapter.markAsUsed(cleanToken);
              }
            }
          }
        }
      }

      if (hasConfigFile && !hasEsbuildDep) {
        adapter.emitFinding({
          rule: "missing-dependency",
          severity: "error",
          confidence: "high",
          file: "package.json",
          message: "esbuild config found but 'esbuild' is not listed in package.json.",
          evidence: { hasConfigFile },
        });
      }
    },

    onFileStart: (fileId, adapter) => {
      const normalized = fileId.replace(/\\/g, "/");

      // Match exact root/config build files
      if (
        ESBUILD_CONFIG_FILES.some(
          (pattern) => normalized.endsWith(`/${pattern}`) || normalized === pattern,
        )
      ) {
        adapter.markAsUsed(fileId);
        adapter.markPackageAsUsed("esbuild");
      }
    },

    onASTNode: (node, fileId, adapter) => {
      // 1. Detect esbuild ESM imports
      if (t.isImportDeclaration(node)) {
        if (node.source.value === "esbuild") {
          adapter.markAsUsed(fileId);
          adapter.markPackageAsUsed("esbuild");
        }
      }

      // 2. Detect require('esbuild')
      if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee) &&
        node.callee.name === "require"
      ) {
        const arg = node.arguments[0];
        if (t.isStringLiteral(arg) && arg.value === "esbuild") {
          adapter.markAsUsed(fileId);
          adapter.markPackageAsUsed("esbuild");
        }
      }

      // 3. Detect esbuild API calls & entryPoints extraction (only when file imports/requires esbuild)
      if (t.isCallExpression(node)) {
        if (!fileImportsEsbuild(adapter, fileId)) return;
        let methodName: string | null = null;

        // Matches esbuild.build(...) or esbuild.context(...)
        if (t.isMemberExpression(node.callee)) {
          const prop = (node.callee as any).property;
          if (t.isIdentifier(prop) && ESBUILD_METHODS.has(prop.name)) {
            methodName = prop.name;
          }
        }
        // Matches direct call build(...) or context(...)
        else if (t.isIdentifier(node.callee) && ESBUILD_METHODS.has(node.callee.name)) {
          methodName = node.callee.name;
        }

        if (methodName) {
          adapter.markAsUsed(fileId);
          adapter.markPackageAsUsed("esbuild");

          // Process config object passed into build({ ... }) or context({ ... })
          if (node.arguments.length > 0) {
            const configArg = node.arguments[0];
            if (t.isObjectExpression(configArg)) {
              configArg.properties.forEach((prop: any) => {
                const keyName = prop.key?.name || prop.key?.value;
                if (keyName === "entryPoints") {
                  extractEntryPoints(prop.value, fileId, adapter);
                }
              });
            }
          }
        }
      }
    },
  },
};

export default ESBuildPlugin;
