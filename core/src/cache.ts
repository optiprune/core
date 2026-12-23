import fs from "node:fs";
import path from "pathe";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ModuleRecord, ResolvedOptions } from "./types.js";

export const CACHE_VERSION = "3.0";

const CORE_VERSION = (() => {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof parsed.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
})();

export interface CacheEntry {
  /** Content fingerprint used to validate the serialized AST. */
  hash: string;
  moduleRecord: ModuleRecord;
  timestamp: number;
  findings?: unknown[];
}

/** Persistent cache of parsed module records only. Analysis results are never cached. */
export interface AnalysisCache {
  version: string;
  /** Fingerprint of parser/core/plugin/options semantics used to build entries. */
  signature?: string;
  entries: Record<string, CacheEntry>;
  /** Optional compatibility metadata consumed by the language-server integration. */
  report?: unknown;
  fileStats?: Record<string, { findings: unknown[] }>;
  fileHashes?: Record<string, string>;
}

const CACHE_DIR = ".optiprune";
const CACHE_FILE = "cache.json";

export function getFileHash(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function getAnalysisCacheSignature(
  options: Pick<
    ResolvedOptions,
    | "extensions"
    | "ignore"
    | "ignoreTests"
    | "ignoreUnknownImport"
    | "production"
    | "entry"
    | "plugins"
  >,
  pluginVersions: Record<string, string>,
): string {
  const contract = {
    cacheContract: CACHE_VERSION,
    coreVersion: CORE_VERSION,
    parserContract: `parser-v1:${CORE_VERSION}`,
    extensions: [...options.extensions].sort(),
    ignore: [...options.ignore].sort(),
    ignoreTests: options.ignoreTests,
    ignoreUnknownImport: options.ignoreUnknownImport,
    production: options.production,
    entry: [...options.entry].sort(),
    plugins: Object.fromEntries(
      Object.entries(options.plugins).sort(([left], [right]) => left.localeCompare(right)),
    ),
    pluginVersions: Object.fromEntries(
      Object.entries(pluginVersions).sort(([left], [right]) => left.localeCompare(right)),
    ),
  };
  return getFileHash(JSON.stringify(contract));
}

function sanitizeEntries(entries: unknown): Record<string, CacheEntry> {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return {};
  const sanitized: Record<string, CacheEntry> = {};
  for (const [file, value] of Object.entries(entries)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Partial<CacheEntry>;
    const moduleRecord = entry.moduleRecord as Partial<ModuleRecord> | undefined;
    if (
      typeof entry.hash !== "string" ||
      !moduleRecord ||
      typeof moduleRecord.id !== "string" ||
      typeof moduleRecord.sourceText !== "string" ||
      !Array.isArray(moduleRecord.exports) ||
      !Array.isArray(moduleRecord.edges) ||
      !Array.isArray(moduleRecord.parseDiagnostics) ||
      !Array.isArray(moduleRecord.scannedDirectories) ||
      !Array.isArray(moduleRecord.dynamicImportCandidates) ||
      (moduleRecord.parseStatus !== "parsed" &&
        moduleRecord.parseStatus !== "recovered" &&
        moduleRecord.parseStatus !== "fallback")
    )
      continue;
    sanitized[file] = {
      hash: entry.hash,
      moduleRecord: moduleRecord as ModuleRecord,
      timestamp: typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
      ...(Array.isArray(entry.findings) && { findings: entry.findings }),
    };
  }
  return sanitized;
}

/** Parse and sanitize local, imported, and externally supplied cache content. */
export function parseCacheContent(raw: string): AnalysisCache {
  try {
    const parsed = JSON.parse(raw) as Partial<AnalysisCache>;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.entries &&
      typeof parsed.entries === "object" &&
      !Array.isArray(parsed.entries)
    ) {
      return {
        version: typeof parsed.version === "string" ? parsed.version : CACHE_VERSION,
        ...(typeof parsed.signature === "string" && { signature: parsed.signature }),
        entries: sanitizeEntries(parsed.entries),
        ...(parsed.report !== undefined && { report: parsed.report }),
        ...(parsed.fileStats &&
          typeof parsed.fileStats === "object" && {
            fileStats: parsed.fileStats as Record<string, { findings: unknown[] }>,
          }),
        ...(parsed.fileHashes &&
          typeof parsed.fileHashes === "object" && {
            fileHashes: parsed.fileHashes as Record<string, string>,
          }),
      };
    }
  } catch {
    // Ignore malformed cache content and rebuild the AST cache.
  }
  return { version: CACHE_VERSION, entries: {} };
}

export function loadCache(rootDir: string): AnalysisCache {
  const cachePath = path.join(rootDir, CACHE_DIR, CACHE_FILE);
  if (!fs.existsSync(cachePath)) return { version: CACHE_VERSION, entries: {} };
  try {
    return parseCacheContent(fs.readFileSync(cachePath, "utf-8"));
  } catch {
    return { version: CACHE_VERSION, entries: {} };
  }
}

export function saveCache(rootDir: string, cache: AnalysisCache): void {
  let temporaryPath: string | undefined;
  try {
    const dirPath = path.join(rootDir, CACHE_DIR);
    fs.mkdirSync(dirPath, { recursive: true });
    const targetPath = path.join(dirPath, CACHE_FILE);
    temporaryPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(cache));
    try {
      fs.renameSync(temporaryPath, targetPath);
    } catch (renameError) {
      if (process.platform !== "win32") throw renameError;
      // Fallback for Windows targets where replacing an existing file fails
      fs.copyFileSync(temporaryPath, targetPath);
    }
  } catch {
    // Cache writes are best-effort and must never fail an analysis.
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

export async function exportCache(rootDir: string, targetPath: string): Promise<void> {
  const cache = loadCache(rootDir);
  await fs.promises.writeFile(targetPath, JSON.stringify(cache));
}

export async function importCache(rootDir: string, sourcePath: string): Promise<void> {
  const content = await fs.promises.readFile(sourcePath, "utf-8");
  saveCache(rootDir, parseCacheContent(content));
}

export function isCacheValid(entry: CacheEntry, currentContent: string): boolean {
  return Boolean(entry?.hash && entry.moduleRecord) && entry.hash === getFileHash(currentContent);
}
