import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "pathe";
import { analyze } from "../../src/index.js";
import { DEFAULT_CONFIG, mergeConfig } from "../../src/config-loader.js";
import { getAnalysisCacheSignature, parseCacheContent, saveCache } from "../../src/cache.js";
import { parseModulesInWorkers } from "../../src/parse-workers.js";

const temporaryRoots: string[] = [];
const parserWorkerLimits: Array<number | undefined> = [];

vi.mock("../../src/parse-workers.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/parse-workers.js")>(
    "../../src/parse-workers.js",
  );
  return {
    ...actual,
    parseModulesInWorkers: async (
      tasks: Array<{ file: string; sourceText: string }>,
      configuredMaxWorkers?: number,
    ) => {
      parserWorkerLimits.push(configuredMaxWorkers);
      return actual.parseModulesInWorkers(tasks, configuredMaxWorkers);
    },
  };
});

afterEach(async () => {
  parserWorkerLimits.length = 0;
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("experimental performance and cache contracts", () => {
  it("normalizes and clamps the configurable parser worker limit", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { maxWorkers: 7 }).maxWorkers).toBe(7);
    expect(mergeConfig(DEFAULT_CONFIG, { maxWorkers: 2.9 }).maxWorkers).toBe(2);
    expect(mergeConfig(DEFAULT_CONFIG, { maxWorkers: -3 }).maxWorkers).toBe(0);
  });

  it("keeps worker fallback semantics when the configured pool is disabled", async () => {
    const result = await parseModulesInWorkers(
      [{ file: "/virtual/index.ts", sourceText: "export const value = 1;" }],
      0,
    );
    expect(result.get("/virtual/index.ts")?.parseStatus).toBe("parsed");
  });

  it("passes the configured worker limit through the analyze pipeline", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-worker-limit-"));
    temporaryRoots.push(root);
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "worker-limit" }));
    await fs.writeFile(path.join(root, "index.ts"), "export const value = 1;\n");

    await analyze({
      rootDir: root,
      entry: ["index.ts"],
      maxWorkers: 1,
      layers: { skip3: true, skip4: true },
    });

    expect(parserWorkerLimits).toContain(1);
  });

  it("changes the cache signature when analysis semantics change", () => {
    const base = {
      extensions: [".ts"],
      ignore: ["dist/**"],
      ignoreTests: false,
      ignoreUnknownImport: false,
      production: false,
      entry: ["src/index.ts"],
      plugins: { vite: true },
    } as const;
    const first = getAnalysisCacheSignature(base, { vite: "1" });
    expect(getAnalysisCacheSignature(base, { vite: "2" })).not.toBe(first);
    expect(getAnalysisCacheSignature({ ...base, production: true }, { vite: "1" })).not.toBe(first);
  });

  it("preserves compatible cache signatures and writes a complete envelope", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-cache-contract-"));
    temporaryRoots.push(root);
    const signature = getAnalysisCacheSignature(
      {
        extensions: [".ts"],
        ignore: [],
        ignoreTests: false,
        ignoreUnknownImport: false,
        production: false,
        entry: [],
        plugins: {},
      },
      {},
    );
    saveCache(root, { version: "3.0", signature, entries: {} });
    const raw = await fs.readFile(path.join(root, ".optiprune", "cache.json"), "utf8");
    expect(parseCacheContent(raw).signature).toBe(signature);
    expect(raw).not.toContain(".tmp");
  });

  it("drops malformed module records from imported cache content", () => {
    const cache = parseCacheContent(
      JSON.stringify({
        version: "3.0",
        entries: {
          malformed: { hash: "abc", moduleRecord: {} },
        },
      }),
    );

    expect(cache.entries).toEqual({});
  });

  it("replaces an existing cache without leaving temporary files behind", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-cache-replace-"));
    temporaryRoots.push(root);
    const first = { version: "3.0", signature: "first", entries: {} };
    const second = { version: "3.0", signature: "second", entries: {} };

    saveCache(root, first);
    saveCache(root, second);

    const cachePath = path.join(root, ".optiprune", "cache.json");
    expect(parseCacheContent(await fs.readFile(cachePath, "utf8")).signature).toBe("second");
    expect(
      (await fs.readdir(path.dirname(cachePath))).filter((file) => file.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("does not relabel an incompatible cache when reuse is explicitly requested", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "optiprune-cache-reuse-"));
    temporaryRoots.push(root);
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "cache-reuse" }));
    await fs.writeFile(path.join(root, "index.ts"), "export const value = 1;\n");
    const oldCachePath = path.join(root, "old-cache.json");
    const newCachePath = path.join(root, "new-cache.json");

    await analyze({
      rootDir: root,
      entry: ["index.ts"],
      cacheTo: oldCachePath,
      layers: { skip3: true, skip4: true },
    });
    const oldSignature = parseCacheContent(await fs.readFile(oldCachePath, "utf8")).signature;

    await analyze({
      rootDir: root,
      entry: ["index.ts"],
      production: true,
      stopNewCacheOnUpdate: true,
      cacheFrom: oldCachePath,
      cacheTo: newCachePath,
      layers: { skip3: true, skip4: true },
    });

    expect(parseCacheContent(await fs.readFile(newCachePath, "utf8")).signature).toBe(oldSignature);
  });
});
