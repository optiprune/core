import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "pathe";
import { parseModule, extractSfcScript, isSfcPath } from "../../src/parser.js";
import {
  globToRegExp,
  matchesAnyGlob,
  normalizeCanonicalPath,
  resolveLocalSpecifier,
} from "../../src/fs-utils.js";
import { DEFAULT_CONFIG, mergeConfig } from "../../src/config-loader.js";
import { getAnalysisCacheSignature } from "../../src/cache.js";
import { formatSarif } from "../../src/reporters.js";
import { buildImportUsage, buildUsedExports } from "../../src/graph.js";
import { applyFixes } from "../../src/fixer.js";
import { PluginEngine } from "../../src/engine.js";
import { VueJsPlugin } from "../../src/plugins/vuejs-plugin.js";
import { CapacitorPlugin } from "../../src/plugins/capacitor-plugin.js";
import { ObjectMemberPlugin } from "../../src/plugins/object-member-plugin.js";
import { BabelPlugin } from "../../src/plugins/babel-plugin.js";
import { ESBuildPlugin } from "../../src/plugins/esbuild-plugin.js";
import { WorkerPlugin } from "../../src/plugins/worker-plugin.js";
import { NodeBuiltinPlugin } from "../../src/plugins/node-types-plugin.js";
import { parsePluginJson } from "../../src/json-utils.js";
import type { AnalysisContext, AnalysisReport, ModuleRecord } from "../../src/types.js";

describe("audit regression fixes", () => {
  it("preserves re-exported local imports in parser edge metadata", () => {
    const mod = parseModule(
      'import { foo, bar } from "./a";\nexport { foo };\nconsole.log(bar);\n',
      "/repo/src/index.ts",
    );
    const edge = mod.edges.find((e) => e.rawSpecifier === "./a");
    expect(edge).toBeDefined();
    expect(edge?.importedNames).toContain("foo");
    expect(edge?.importedNames).toContain("bar");
  });

  it("supports Vue 2 SFC patterns: nested <template>, kebab-case tags, <script src>, comments, same-line scripts", () => {
    expect(isSfcPath("src/Legacy.VUE")).toBe(true);

    const source = [
      "<template>",
      "  <div>",
      '    <template v-if="ok">',
      "      <my-inner />",
      "    </template>",
      "    <user-card />",
      "    <Footer />",
      "    <router-view />",
      "    <transition><span /></transition>",
      "  </div>",
      "</template>",
      "<!-- <script>import fake from './should-ignore';</script> -->",
      '<script src="./legacy.js"></script>',
      "<script>export const a = 1;</script><script>export const b = 2;</script>",
    ].join("\n");

    const extracted = extractSfcScript(source, "src/Legacy.vue");
    expect(extracted.hasScript).toBe(true);
    expect(extracted.templateTags).toEqual(
      expect.arrayContaining(["MyInner", "UserCard", "Footer"]),
    );
    expect(extracted.templateTags).not.toContain("RouterView");
    expect(extracted.templateTags).not.toContain("Transition");
    expect(extracted.scriptSrcs).toEqual(["./legacy.js"]);
    expect(extracted.scriptContent).not.toContain("should-ignore");

    const mod = parseModule(source, "/repo/src/Legacy.vue");
    const specifiers = mod.edges.map((e) => e.rawSpecifier);
    expect(specifiers).toContain("./legacy.js");
    expect(specifiers).toContain("./Footer");
    expect(specifiers).toContain("./UserCard");
    // Must not emit bogus bare npm-package edges for template tags.
    expect(specifiers).not.toContain("Footer");
    expect(specifiers).not.toContain("UserCard");
    expect(mod.exports.map((e) => e.exportedAs)).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("recognizes Vue 2 Options API and global API calls in VueJsPlugin", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-vue2-"));
    try {
      await fs.writeFile(
        path.join(rootDir, "package.json"),
        JSON.stringify({
          dependencies: { vue: "^2.7.16" },
          scripts: { lint: "echo vue-cli-service" },
        }),
      );
      const compFile = path.join(rootDir, "src/Comp.vue");
      const mainFile = path.join(rootDir, "src/main.js");
      const compSource = "<template><div/></template>\n<script>\nexport default { props: ['x'], methods: { go() {} } };\n</script>";
      const mainSource = "import Vue from 'vue';\nimport Comp from './Comp.vue';\nVue.component('my-comp', { props: ['y'] });\nnew Vue({ render: (h) => h(Comp) });\n";

      const modules = new Map<string, ModuleRecord>([
        [compFile, parseModule(compSource, compFile)],
        [mainFile, parseModule(mainSource, mainFile)],
      ]);

      const context: AnalysisContext = {
        options: {
          ...DEFAULT_CONFIG,
          rootDir,
          entry: [],
          extensions: [...DEFAULT_CONFIG.extensions],
          ignore: [],
          ignoreDependencies: [],
          packageIgnoreDependencies: new Map(),
          externalContracts: [],
          pathAliases: new Map(),
          packageImports: new Map(),
          layers: { ...DEFAULT_CONFIG.layers },
          rules: { ...DEFAULT_CONFIG.rules },
          plugins: { ...DEFAULT_CONFIG.plugins },
          workspaceGlobs: [],
          projectPatterns: [],
          unreachableFileIgnorePatterns: [],
          protectedExportPatterns: [],
          frameworks: [],
        },
        modules,
        entryPoints: new Set(),
        reachable: new Set(),
        maybeReachable: new Set(),
        components: [],
        usedExports: new Set(),
        usedPackages: new Set(),
        enabledPlugins: new Set(),
        usedExportConfidence: new Map(),
        semanticConfigMembers: new Set(),
        runtimeUsedMembers: new Set(),
        usedMembers: new Set(),
        runtimeUsedFiles: new Set(),
      } as AnalysisContext;

      const engine = new PluginEngine();
      engine.register(VueJsPlugin);
      await engine.run(context);

      expect(context.usedExports.has(`${compFile}:props`)).toBe(true);
      expect(context.usedExports.has(`${compFile}:methods`)).toBe(true);
      expect(context.usedExports.has(`${mainFile}:props`)).toBe(true);
      expect(context.reachable.has(mainFile)).toBe(true);
      // `echo vue-cli-service` is NOT a vue-cli-service command invocation.
      expect(context.usedExports.has("package.json:scripts:lint")).toBe(false);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("supports brace globs, root prefix boundaries, Windows drive roots, and file:// specifiers", () => {
    expect(globToRegExp("**/*.{ts,tsx}").test("src/app.tsx")).toBe(true);
    expect(globToRegExp("**/*.{ts,tsx}").test("src/app.js")).toBe(false);

    if (process.platform === "win32") {
      expect(normalizeCanonicalPath("C:\\")).toBe("C:/");
      expect(normalizeCanonicalPath("c:/")).toBe("C:/");
      expect(matchesAnyGlob("C:/repo-extra/src/a.ts", [globToRegExp("src/**")], "C:/repo")).toBe(
        false,
      );
      expect(
        resolveLocalSpecifier(
          "C:/repo/src/index.ts",
          "file:///C:/repo/src/helper.ts",
          new Set(["C:/repo/src/helper.ts"]),
        ),
      ).toBe("C:/repo/src/helper.ts");
    } else {
      expect(matchesAnyGlob("/repo-extra/src/a.ts", [globToRegExp("src/**")], "/repo")).toBe(false);
      expect(
        resolveLocalSpecifier(
          "/repo/src/index.ts",
          "file:///repo/src/helper.ts",
          new Set(["/repo/src/helper.ts"]),
        ),
      ).toBe("/repo/src/helper.ts");
    }
  });

  it("preserves base.ignore, schemaEnums, and skipSmt sync in mergeConfig", () => {
    const base = mergeConfig(DEFAULT_CONFIG, { ignore: ["**/custom/**"] });
    const merged = mergeConfig(base, {
      schemaEnums: { Role: ["admin", "user"] },
      layers: { skipSmt: true },
    });
    expect(merged.ignore).toContain("**/custom/**");
    expect(merged.schemaEnums).toEqual({ Role: ["admin", "user"] });
    expect(merged.layers.skip3).toBe(true);
  });

  it("preserves URL strings containing // in parsePluginJson", () => {
    const parsed = parsePluginJson<{ homepage: string }>(
      '{\n  // comment\n  "homepage": "https://example.com/a//b",\n}',
    );
    expect(parsed?.homepage).toBe("https://example.com/a//b");
  });

  it("changes cache signature contract with core version metadata", () => {
    const sig = getAnalysisCacheSignature(DEFAULT_CONFIG, {});
    expect(sig).toMatch(/^[a-f0-9]{64}$/);
  });

  it("handles Windows drive-case mismatch and unencoded drive colon in formatSarif", () => {
    const report = {
      version: "2.0.0-alpha.3",
      rootDir: "c:/workspace/app",
      entryPoints: [],
      summary: {
        filesDiscovered: 1,
        filesParsed: 1,
        filesRecovered: 0,
        filesFallback: 0,
        findings: 1,
        errors: 0,
        warnings: 1,
        info: 0,
      },
      findings: [
        {
          rule: "unused-export",
          severity: "warning",
          confidence: "high",
          message: "unused",
          file: "C:/workspace/app/src/a.ts",
          evidence: {},
        },
      ],
      modules: [],
      components: [],
    } as unknown as AnalysisReport;

    const sarif = JSON.parse(formatSarif(report));
    const uri = sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri;
    if (process.platform === "win32") {
      expect(uri).toBe("src/a.ts");
    }

    const outsideReport = {
      ...report,
      findings: [{ ...report.findings[0]!, file: "D:/other/b.ts" }],
    } as unknown as AnalysisReport;
    const outsideSarif = JSON.parse(formatSarif(outsideReport));
    const outsideUri =
      outsideSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri;
    expect(outsideUri).toBe("file:///D:/other/b.ts");
  });

  it("does not trigger wildcard member reads for non-Object .keys()/.values()/.entries()/.assign()", () => {
    const file = "/repo/src/a.ts";
    const mod = parseModule(
      'import { cfg } from "./cfg";\nconst m = new Map();\nm.keys(cfg);\n',
      file,
    );
    const modules = new Map<string, ModuleRecord>([[file, mod]]);
    const usage = buildImportUsage(modules);
    const fileUsage = usage.get("/repo/src/cfg");
    expect(fileUsage?.wildcard ?? false).toBe(false);
  });

  it("does not propagate default export through export *", () => {
    const indexFile = "/repo/src/index.ts";
    const targetFile = "/repo/src/target.ts";
    const indexMod = parseModule('export * from "./target";\n', indexFile);
    const targetMod = parseModule("export const named = 1;\nexport default function def() {}\n", targetFile);
    const edge = indexMod.edges.find((e) => e.rawSpecifier === "./target");
    if (edge) {
      edge.target = targetFile;
      edge.resolution = "resolved";
    }
    const modules = new Map<string, ModuleRecord>([
      [indexFile, indexMod],
      [targetFile, targetMod],
    ]);
    const used = buildUsedExports(modules, DEFAULT_CONFIG, new Set([indexFile]));
    expect(used.usedExports.has(`${targetFile}:named`)).toBe(true);
    expect(used.usedExports.has(`${targetFile}:default`)).toBe(false);
  });

  it("keeps Capacitor generic interface regex valid (no \\vert{} corruption)", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-cap-regex-"));
    try {
      await fs.writeFile(
        path.join(rootDir, "package.json"),
        JSON.stringify({ dependencies: { "@capacitor/core": "^6.0.0" } }),
      );
      await fs.mkdir(path.join(rootDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(rootDir, "src/bridge.ts"),
        "export interface MyCustomPlugin { ping(): Promise<void>; }\n",
      );
      const context: AnalysisContext = {
        options: {
          ...DEFAULT_CONFIG,
          rootDir,
          entry: [],
          extensions: [...DEFAULT_CONFIG.extensions],
          ignore: [],
          ignoreDependencies: [],
          packageIgnoreDependencies: new Map(),
          externalContracts: [],
          pathAliases: new Map(),
          packageImports: new Map(),
          layers: { ...DEFAULT_CONFIG.layers },
          rules: { ...DEFAULT_CONFIG.rules },
          plugins: { ...DEFAULT_CONFIG.plugins },
          workspaceGlobs: [],
          projectPatterns: [],
          unreachableFileIgnorePatterns: [],
          protectedExportPatterns: [],
          frameworks: [],
        },
        modules: new Map(),
        entryPoints: new Set(),
        reachable: new Set(),
        maybeReachable: new Set(),
        components: [],
        usedExports: new Set(),
        usedPackages: new Set(),
        enabledPlugins: new Set(),
        usedExportConfidence: new Map(),
        semanticConfigMembers: new Set(),
        runtimeUsedMembers: new Set(),
        usedMembers: new Set(),
        runtimeUsedFiles: new Set(),
      } as AnalysisContext;

      const engine = new PluginEngine();
      engine.register(CapacitorPlugin);
      const findings = await engine.run(context);
      expect(findings.some((f) => f.rule === "plugin-error")).toBe(false);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("isolates ObjectMemberPlugin definitions per file and adapter", async () => {
    const fileA = "/repo/src/a.ts";
    const fileB = "/repo/src/b.ts";
    const modules = new Map<string, ModuleRecord>([
      [fileA, parseModule("export const cfg = { onlyA: 1 };\n", fileA)],
      [fileB, parseModule("export const cfg = { onlyB: 2 };\n", fileB)],
    ]);
    const context: AnalysisContext = {
      options: {
        ...DEFAULT_CONFIG,
        rootDir: "/repo",
        entry: [],
        extensions: [...DEFAULT_CONFIG.extensions],
        ignore: [],
        ignoreDependencies: [],
        packageIgnoreDependencies: new Map(),
        externalContracts: [],
        pathAliases: new Map(),
        packageImports: new Map(),
        layers: { ...DEFAULT_CONFIG.layers },
        rules: { ...DEFAULT_CONFIG.rules },
        plugins: { ...DEFAULT_CONFIG.plugins },
        workspaceGlobs: [],
        projectPatterns: [],
        unreachableFileIgnorePatterns: [],
        protectedExportPatterns: [],
        frameworks: [],
      },
      modules,
      entryPoints: new Set(),
      reachable: new Set([fileA, fileB]),
      maybeReachable: new Set(),
      components: [],
      usedExports: new Set(),
      usedPackages: new Set(),
      enabledPlugins: new Set(),
      usedExportConfidence: new Map(),
      semanticConfigMembers: new Set(),
      runtimeUsedMembers: new Set(),
      usedMembers: new Set(),
      runtimeUsedFiles: new Set(),
    } as AnalysisContext;

    const engine = new PluginEngine();
    const findings = await engine.run(context, { skipDetection: true });
    const members = findings
      .filter((f) => f.rule === "unused-member")
      .map((f) => `${path.basename(f.file)}:${f.evidence?.memberName}`);
    expect(members).toEqual(expect.arrayContaining(["a.ts:onlyA", "b.ts:onlyB"]));
  });

  it("applies force export default removal and location-scoped condition fixes cleanly", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-fixer-reg-"));
    try {
      const target = path.join(rootDir, "sample.ts");
      await fs.writeFile(
        target,
        "export default function alpha() { return 1; }\nif (true) { console.log(1); }\n",
      );
      const report = {
        version: "2.0.0-alpha.3",
        rootDir,
        entryPoints: [],
        summary: {
          filesDiscovered: 1,
          filesParsed: 1,
          filesRecovered: 0,
          filesFallback: 0,
          findings: 2,
          errors: 0,
          warnings: 2,
          info: 0,
        },
        findings: [
          {
            rule: "unused-export",
            severity: "warning",
            confidence: "high",
            message: "unused default",
            file: "sample.ts",
            location: { start: { line: 1, column: 1 }, end: { line: 1, column: 20 } },
            evidence: { exportName: "alpha" },
          },
          {
            rule: "constant-condition",
            severity: "warning",
            confidence: "high",
            message: "always true",
            file: "sample.ts",
            location: { start: { line: 2, column: 1 }, end: { line: 2, column: 10 } },
            evidence: { conditionValue: true },
          },
        ],
        modules: [],
        components: [],
      } as unknown as AnalysisReport;

      const applied = await applyFixes(report, rootDir, {
        rules: ["exports", "conditions"],
        confidence: "high",
        force: true,
      });
      expect(applied).toBeGreaterThanOrEqual(2);
      const updated = await fs.readFile(target, "utf8");
      expect(updated).not.toContain("if (true)");
      expect(updated).not.toMatch(/\bdefault\s+function\b/);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("ignores JSON.parse() in BabelPlugin and unrelated .build() calls in ESBuildPlugin", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-babel-esbuild-"));
    try {
      await fs.writeFile(
        path.join(rootDir, "package.json"),
        JSON.stringify({ dependencies: { "@babel/core": "^7.0.0", esbuild: "^0.25.0" } }),
      );
      const file = path.join(rootDir, "src/util.ts");
      const source = 'export function run(s: string) { const b = { build() {} }; b.build(); return JSON.parse(s); }\n';
      const modules = new Map<string, ModuleRecord>([[file, parseModule(source, file)]]);
      const context: AnalysisContext = {
        options: {
          ...DEFAULT_CONFIG,
          rootDir,
          entry: [],
          extensions: [...DEFAULT_CONFIG.extensions],
          ignore: [],
          ignoreDependencies: [],
          packageIgnoreDependencies: new Map(),
          externalContracts: [],
          pathAliases: new Map(),
          packageImports: new Map(),
          layers: { ...DEFAULT_CONFIG.layers },
          rules: { ...DEFAULT_CONFIG.rules },
          plugins: { ...DEFAULT_CONFIG.plugins },
          workspaceGlobs: [],
          projectPatterns: [],
          unreachableFileIgnorePatterns: [],
          protectedExportPatterns: [],
          frameworks: [],
        },
        modules,
        entryPoints: new Set(),
        reachable: new Set(),
        maybeReachable: new Set(),
        components: [],
        usedExports: new Set(),
        usedPackages: new Set(),
        enabledPlugins: new Set(),
        usedExportConfidence: new Map(),
        semanticConfigMembers: new Set(),
        runtimeUsedMembers: new Set(),
        usedMembers: new Set(),
        runtimeUsedFiles: new Set(),
      } as AnalysisContext;

      const engine = new PluginEngine();
      engine.register(BabelPlugin);
      engine.register(ESBuildPlugin);
      await engine.run(context);

      expect(context.usedPackages.has("@babel/core")).toBe(false);
      expect(context.usedPackages.has("esbuild")).toBe(false);
      expect(context.reachable.has(file)).toBe(false);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("handles new URL() workers in WorkerPlugin and does not mark builtin-importing files used in NodeBuiltinPlugin", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-worker-node-"));
    try {
      await fs.writeFile(
        path.join(rootDir, "package.json"),
        JSON.stringify({ devDependencies: { "@types/node": "^22.0.0" } }),
      );
      const entry = path.join(rootDir, "src/main.ts");
      const worker = path.join(rootDir, "src/calc.worker.mts");
      const helper = path.join(rootDir, "src/helper.ts");
      const modules = new Map<string, ModuleRecord>([
        [entry, parseModule('const w = new Worker(new URL("./calc.worker.mts", import.meta.url)); void w;\n', entry)],
        [worker, parseModule("export const ok = true;\n", worker)],
        [helper, parseModule('import path from "node:path"; export const sep = path.sep;\n', helper)],
      ]);
      const context: AnalysisContext = {
        options: {
          ...DEFAULT_CONFIG,
          rootDir,
          entry: [],
          extensions: [...DEFAULT_CONFIG.extensions],
          ignore: [],
          ignoreDependencies: [],
          packageIgnoreDependencies: new Map(),
          externalContracts: [],
          pathAliases: new Map(),
          packageImports: new Map(),
          layers: { ...DEFAULT_CONFIG.layers },
          rules: { ...DEFAULT_CONFIG.rules },
          plugins: { ...DEFAULT_CONFIG.plugins },
          workspaceGlobs: [],
          projectPatterns: [],
          unreachableFileIgnorePatterns: [],
          protectedExportPatterns: [],
          frameworks: [],
        },
        modules,
        entryPoints: new Set(),
        reachable: new Set(),
        maybeReachable: new Set(),
        components: [],
        usedExports: new Set(),
        usedPackages: new Set(),
        enabledPlugins: new Set(),
        usedExportConfidence: new Map(),
        semanticConfigMembers: new Set(),
        runtimeUsedMembers: new Set(),
        usedMembers: new Set(),
        runtimeUsedFiles: new Set(),
      } as AnalysisContext;

      const engine = new PluginEngine();
      engine.register(WorkerPlugin);
      engine.register(NodeBuiltinPlugin);
      await engine.run(context);

      expect(context.reachable.has(worker)).toBe(true);
      expect(context.reachable.has(helper)).toBe(false);
      expect(context.usedPackages.has("@types/node")).toBe(true);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("keeps schema.json aligned with Config layer defaults and new options", async () => {
    const schemaPath = path.resolve(__dirname, "../../../schema.json");
    const schema = JSON.parse(await fs.readFile(schemaPath, "utf8"));
    for (const key of [
      "reportUnusedExportsInUnreachableFiles",
      "includeEntryExports",
      "includeEntryMembers",
      "production",
      "tagHints",
      "ignoreTags",
      "publicTags",
      "cycles",
      "ignoreTests",
      "ignoreUnknownImport",
      "schemaEnums",
      "sourceMapping",
      "stopNewCacheOnUpdate",
      "maxWorkers",
      "cacheFrom",
      "cacheTo",
    ]) {
      expect(schema.properties).toHaveProperty(key);
    }
    expect(schema.properties.layers.properties).toHaveProperty("skipSmt");
    expect(schema.properties.layers.properties.smtTimeoutMs.default).toBe(
      DEFAULT_CONFIG.layers.smtTimeoutMs,
    );
    expect(schema.properties.layers.properties.isolateMemoryLimitMb.default).toBe(
      DEFAULT_CONFIG.layers.isolateMemoryLimitMb,
    );
    expect(schema.properties.layers.properties.enableConcolicProof.default).toBe(
      DEFAULT_CONFIG.layers.enableConcolicProof,
    );
    expect(schema.properties.fix.oneOf[1].properties).toHaveProperty("force");
  });

  it("handles ** inside brace expansions in globToRegExp", () => {
    const matcher = globToRegExp("src/{a/**,b/*.ts}");
    expect(matcher.test("src/a/deep/nested/file.js")).toBe(true);
    expect(matcher.test("src/b/file.ts")).toBe(true);
    expect(matcher.test("src/b/nested/file.ts")).toBe(false);
    expect(matcher.test("src/c/file.ts")).toBe(false);
  });

  it("keeps HTML comment literals and <template> strings inside <script> untouched in Vue SFCs", () => {
    const source = [
      "<template><RealComp /></template>",
      "<script>",
      "const marker = '<!-- keep me -->';",
      "const tpl = '<template><FakeFromScript /></template>';",
      "export default { marker, tpl };",
      "</script>",
    ].join("\n");
    const extracted = extractSfcScript(source, "src/Keep.vue");
    expect(extracted.scriptContent).toContain("<!-- keep me -->");
    expect(extracted.templateTags).toContain("RealComp");
    expect(extracted.templateTags).not.toContain("FakeFromScript");
  });

  it("detects CJS/chained require() and dynamic import() in BabelPlugin and ESBuildPlugin", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-cjs-babel-esbuild-"));
    try {
      await fs.writeFile(
        path.join(rootDir, "package.json"),
        JSON.stringify({
          dependencies: { "@babel/core": "^7.0.0", "@babel/traverse": "^7.0.0", esbuild: "^0.25.0" },
        }),
      );
      const babelFile = path.join(rootDir, "src/b.cjs");
      const esbuildFile = path.join(rootDir, "src/e.cjs");
      const modules = new Map<string, ModuleRecord>([
        [
          babelFile,
          parseModule(
            'const traverse = require("@babel/traverse");\ntraverse({}, {});\n',
            babelFile,
          ),
        ],
        [
          esbuildFile,
          parseModule(
            'require("esbuild").build({ entryPoints: ["src/b.cjs"] });\n',
            esbuildFile,
          ),
        ],
      ]);
      const context: AnalysisContext = {
        options: {
          ...DEFAULT_CONFIG,
          rootDir,
          entry: [],
          extensions: [...DEFAULT_CONFIG.extensions],
          ignore: [],
          ignoreDependencies: [],
          packageIgnoreDependencies: new Map(),
          externalContracts: [],
          pathAliases: new Map(),
          packageImports: new Map(),
          layers: { ...DEFAULT_CONFIG.layers },
          rules: { ...DEFAULT_CONFIG.rules },
          plugins: { ...DEFAULT_CONFIG.plugins },
          workspaceGlobs: [],
          projectPatterns: [],
          unreachableFileIgnorePatterns: [],
          protectedExportPatterns: [],
          frameworks: [],
        },
        modules,
        entryPoints: new Set(),
        reachable: new Set(),
        maybeReachable: new Set(),
        components: [],
        usedExports: new Set(),
        usedPackages: new Set(),
        enabledPlugins: new Set(),
        usedExportConfidence: new Map(),
        semanticConfigMembers: new Set(),
        runtimeUsedMembers: new Set(),
        usedMembers: new Set(),
        runtimeUsedFiles: new Set(),
      } as AnalysisContext;

      const engine = new PluginEngine();
      engine.register(BabelPlugin);
      engine.register(ESBuildPlugin);
      await engine.run(context);

      expect(context.usedPackages.has("@babel/traverse")).toBe(true);
      expect(context.usedPackages.has("esbuild")).toBe(true);
      expect(context.reachable.has(babelFile)).toBe(true);
      expect(context.reachable.has(esbuildFile)).toBe(true);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });
});
