import { promises as fs } from "node:fs";
import path from "pathe";
import { AnalysisReport, Finding, FixConfig } from "./types.js";
import { readJsonFile } from "./fs-utils.js";
import { repairJsonDocument } from "./json-utils.js";
import { parseWithYukuBackend, extractSfcScript } from "./parser.js";

const CONFIDENCE_LEVELS: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  info: 0,
};

const DEFAULT_SAFE_RULES = new Set([
  "unreachable-file",
  "unused-dependency",
  "unused-dev-dependency",
  "parse-recovery",
]);

const SUPPORTED_SOURCE_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx", ".vue"]);

type TextEdit = { start: number; end: number; replacement: string };

function getMinConfidence(config: FixConfig | boolean): number {
  if (typeof config === "boolean") return 3;
  switch (config.confidence) {
    case "all":
      return 0;
    case "low":
    case "low+":
      return 1;
    case "medium+":
      return 2;
    case "high":
      return 3;
    default:
      return 3;
  }
}

function isRequestedRule(allowedRules: Set<string>, rule: string): boolean {
  if (allowedRules.has(rule)) return true;
  if (allowedRules.has("files") && rule === "unreachable-file") return true;
  if (
    allowedRules.has("dependencies") &&
    (rule === "unused-dependency" || rule === "missing-dependency")
  )
    return true;
  if (
    allowedRules.has("devDependencies") &&
    (rule === "unused-dev-dependency" || rule === "missing-dev-dependency")
  )
    return true;
  if (allowedRules.has("exports") && (rule === "unused-export" || rule === "unused-member"))
    return true;
  if (allowedRules.has("conditions") && rule === "constant-condition") return true;
  if (allowedRules.has("json") && rule === "parse-recovery") return true;
  return false;
}

function lineBounds(
  source: string,
  lineNumber: number,
): { start: number; end: number; text: string } | null {
  const lines = source.split("\n");
  const index = lineNumber - 1;
  if (index < 0 || index >= lines.length) return null;
  let start = 0;
  for (let i = 0; i < index; i++) start += (lines[i] ?? "").length + 1;
  const text = lines[index] ?? "";
  return { start, end: start + text.length, text };
}

function extensionOf(file: string): string {
  const match = file.match(/\.[^.\\/]+$/);
  return match ? match[0].toLowerCase() : "";
}

/**
 * Return whether the source fixer supports this file type.
 */
function isSupportedSourceFile(file: string): boolean {
  return SUPPORTED_SOURCE_EXTENSIONS.has(extensionOf(file));
}

function exportTokenForFinding(
  source: string,
  finding: Finding,
): { index: number; name: string } | null {
  const exportName = finding.evidence?.exportName;
  if (typeof exportName !== "string" || !exportName) return null;
  const from = finding.location
    ? Math.max(0, lineBounds(source, finding.location.start.line)?.start ?? 0)
    : 0;
  const escapedExportName = exportName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(
    String.raw`\bexport\s+(?:default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var)\s+${escapedExportName}\b)`,
  );
  const match = declaration.exec(source.slice(from));
  return match && match.index !== undefined
    ? { index: from + match.index, name: exportName }
    : null;
}

function identifierCount(source: string, name: string): number {
  return (
    source.match(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g")) ?? []
  ).length;
}

function isUsedInSameFile(source: string, finding: Finding): boolean {
  const name = finding.evidence?.exportName;
  if (typeof name !== "string" || !name || name === "default") return false;
  // Remove export lists first: `export { value }` is not a local use of `value`.
  const withoutExportLists = source.replace(/\bexport\s*\{[^{}]*\}\s*;?/g, "");
  // For declaration exports, the declaration itself remains one occurrence.
  return identifierCount(withoutExportLists, name) > 1;
}

function matchingBrace(source: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function wholeExportDeclarationEdit(source: string, finding: Finding): TextEdit | null {
  if (!isSupportedSourceFile(finding.file)) return null;
  const token = exportTokenForFinding(source, finding);
  if (!token) return null;
  const declarationStart = token.index;
  const declarationEnd = source.indexOf(";", declarationStart);
  const bodyStart = source.indexOf("{", declarationStart);
  const keywordEnd = source.slice(declarationStart).search(/\b(?:function|class)\b/);
  let end = declarationEnd >= 0 ? declarationEnd + 1 : -1;
  if (keywordEnd >= 0 && (declarationEnd < 0 || declarationStart + keywordEnd < declarationEnd)) {
    const open = source.indexOf("{", declarationStart + keywordEnd);
    const close = open >= 0 ? matchingBrace(source, open) : -1;
    if (close >= 0) end = close;
  } else if (bodyStart >= 0 && (declarationEnd < 0 || bodyStart < declarationEnd)) {
    const close = matchingBrace(source, bodyStart);
    if (close >= 0 && /\b(?:const|let|var)\b/.test(source.slice(declarationStart, bodyStart)))
      end = source.indexOf(";", close) >= 0 ? source.indexOf(";", close) + 1 : close;
  }
  if (end < 0) return null;
  while (end < source.length && (source[end] === "\r" || source[end] === "\n")) end++;
  return { start: declarationStart, end, replacement: "" };
}

function exportListEdit(source: string, finding: Finding): TextEdit | null {
  if (!isSupportedSourceFile(finding.file)) return null;
  const name = finding.evidence?.exportName;
  if (typeof name !== "string" || !name) return null;
  const listPattern = /\bexport\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = listPattern.exec(source))) {
    const body = match[1] ?? "";
    const parts = [...body.matchAll(/[^,]+/g)];
    const target = parts.find((part) =>
      new RegExp(String.raw`\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\b`).test(
        part[0] ?? "",
      ),
    );
    if (!target || target.index === undefined) continue;
    const absolute = (match.index ?? 0) + match[0].indexOf("{") + 1;
    const start = absolute + target.index;
    const end = start + target[0].length;
    const before = source.slice(absolute, start);
    const after = source.slice(end, absolute + body.length);
    if (/\s*,\s*$/.test(before))
      return { start: before.lastIndexOf(",") + absolute, end, replacement: "" };
    const nextComma = after.indexOf(",");
    if (nextComma >= 0) return { start, end: end + nextComma + 1, replacement: "" };
    return { start, end, replacement: "" };
  }
  return null;
}

/** Remove only the export modifier when the declaration is referenced locally. */
function exportModifierEdit(source: string, finding: Finding): TextEdit | null {
  if (!isSupportedSourceFile(finding.file)) return null;
  const token = exportTokenForFinding(source, finding);
  if (!token) return null;
  const match = /\bexport\s+(?:default\s+)?/.exec(source.slice(token.index));
  if (!match || match.index !== 0) return null;
  return { start: token.index, end: token.index + match[0].length, replacement: "" };
}

function forceExportEdit(source: string, finding: Finding): TextEdit | null {
  if (!isSupportedSourceFile(finding.file)) return null;
  const exportName = finding.evidence?.exportName;
  if (typeof exportName !== "string" || !exportName) return null;
  const escaped = exportName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const declaration = new RegExp(
    `\\bexport\\s+(?:default\\s+)?(?=(?:async\\s+)?(?:function|class|const|let|var)\\s+${escaped}\\b)`,
  );
  const declarationMatch = declaration.exec(source);
  if (declarationMatch && declarationMatch.index !== undefined) {
    const exportOffset = declarationMatch.index;
    return {
      start: exportOffset,
      end: exportOffset + declarationMatch[0].length,
      replacement: "",
    };
  }

  const listPattern = /\bexport\s*\{([^{}]*)\}/g;
  let listMatch: RegExpExecArray | null;
  while ((listMatch = listPattern.exec(source))) {
    const body = listMatch[1] ?? "";
    const specifiers = body
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const remaining = specifiers.filter((specifier) => {
      const match = /^(?<local>[A-Za-z_$][\w$]*)(?:\s+as\s+(?<exported>[A-Za-z_$][\w$]*))?$/.exec(
        specifier,
      );
      return (
        !match || (match.groups?.local !== exportName && match.groups?.exported !== exportName)
      );
    });
    if (remaining.length === specifiers.length) continue;
    const openBrace = listMatch[0].indexOf("{");
    const bodyStart = (listMatch.index ?? 0) + openBrace + 1;
    const bodyEnd = bodyStart + body.length;
    if (remaining.length === 0) return { start: bodyStart, end: bodyEnd, replacement: "" };
    const indent = body.match(/\n([ \t]+)\S/)?.[1] ?? " ";
    const multiline = body.includes("\n");
    const replacement = multiline
      ? `\n${indent}${remaining.join(`,\n${indent}`)},\n`
      : ` ${remaining.join(", ")} `;
    return { start: bodyStart, end: bodyEnd, replacement };
  }
  return null;
}

/**
 * Remove a simple object-literal member, such as `primary: '#09f'`. Complex
 * expressions, getters, spreads, and multiline values are deliberately left
 * untouched because deleting them safely requires an AST printer.
 */
function objectMemberEdit(source: string, finding: Finding): TextEdit | null {
  const memberName = finding.evidence?.memberName;
  const exportName = finding.evidence?.exportName;
  if (typeof memberName !== "string") return null;

  let bounds = finding.location ? lineBounds(source, finding.location.start.line) : null;
  if (!bounds && typeof exportName === "string") {
    const lines = source.split("\n");
    const lineIndex = lines.findIndex((line) =>
      new RegExp(`\\bexport\\s+(?:const|let|var)\\s+${exportName}\\s*=\\s*\\{`).test(line),
    );
    if (lineIndex >= 0) bounds = lineBounds(source, lineIndex + 1);
  }
  if (!bounds) return null;
  const beforeObject = bounds.text.lastIndexOf("{");
  const afterObject = bounds.text.indexOf("}", beforeObject + 1);
  if (beforeObject < 0 || afterObject < 0) return null;
  const objectText = bounds.text.slice(beforeObject + 1, afterObject);
  const escaped = memberName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const property = new RegExp(
    `\\b${escaped}\\s*:\\s*(?:'[^'\\n]*'|"[^"\\n]*"|true|false|null|[-+]?\\d+(?:\\.\\d+)?)\\s*(,)?`,
  );
  const match = property.exec(objectText);
  if (!match || match.index === undefined) return null;
  const trailingComma = match[1] ? match[0].length - 1 : match[0].length;
  return {
    start: bounds.start + beforeObject + 1 + match.index,
    end: bounds.start + beforeObject + 1 + match.index + trailingComma,
    replacement: "",
  };
}

/**
 * Force-mode fallback for multiline object members. The normal edit above only
 * handles a member whose opening and closing braces are on the same line.
 * Removing the complete member line is safe when the line contains a simple
 * property and its comma; the result is validated before it is written.
 */
function forceObjectMemberEdit(source: string, finding: Finding): TextEdit | null {
  const memberName = finding.evidence?.memberName;
  if (typeof memberName !== "string" || !memberName) return null;
  const bounds = finding.location ? lineBounds(source, finding.location.start.line) : null;
  if (!bounds) return null;
  const escaped = memberName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const property = new RegExp(String.raw`^\s*(?:["']${escaped}["']|${escaped})\s*:`);
  if (!property.test(bounds.text)) return null;
  let start = bounds.start;
  let end = bounds.end;
  if (finding.location && finding.location.end.line > finding.location.start.line) {
    const endBounds = lineBounds(source, finding.location.end.line);
    if (!endBounds) return null;
    end = endBounds.end;
  }
  if (source[end] === "\r") end++;
  if (source[end] === "\n") end++;
  else if (start > 0 && source[start - 1] === "\n") start--;
  return { start, end, replacement: "" };
}

function sourceParses(source: string, file: string): boolean {
  const extension = extensionOf(file);
  if (!SUPPORTED_SOURCE_EXTENSIONS.has(extension)) return true;
  try {
    if (extension === ".vue") {
      const extracted = extractSfcScript(source, file);
      if (!extracted.hasScript) return true;
      const result = parseWithYukuBackend(extracted.scriptContent, {
        lang: extracted.lang,
        sourceType: "module",
        semanticErrors: false,
      });
      return !result.diagnostics.some((diagnostic) => diagnostic.severity === "error");
    }
    const lang =
      extension === ".tsx"
        ? "tsx"
        : extension === ".jsx"
          ? "jsx"
          : extension === ".ts"
            ? "ts"
            : "js";
    const result = parseWithYukuBackend(source, {
      lang,
      sourceType: "module",
      semanticErrors: false,
    });
    return !result.diagnostics.some((diagnostic) => diagnostic.severity === "error");
  } catch {
    return false;
  }
}

type IfRegion = {
  condition: string;
  start: number;
  thenStart: number;
  thenEnd: number;
  elseStart?: number | undefined;
  elseEnd?: number | undefined;
  end: number;
};

function matchingDelimiter(source: string, start: number, open: string, close: string): number {
  let depth = 0;
  let quote = "";
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const closeComment = source.indexOf("*/", i + 2);
      if (closeComment < 0) return -1;
      i = closeComment + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findIfRegions(source: string): IfRegion[] {
  const regions: IfRegion[] = [];
  const matcher = /\bif\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(source))) {
    const openParen = source.indexOf("(", match.index);
    const closeParen = matchingDelimiter(source, openParen, "(", ")");
    if (closeParen < 0) continue;
    const thenOpen = source.indexOf("{", closeParen + 1);
    if (thenOpen < 0) continue;
    const thenClose = matchingDelimiter(source, thenOpen, "{", "}");
    if (thenClose < 0) continue;
    let end = thenClose + 1;
    let elseStart: number | undefined;
    let elseEnd: number | undefined;
    const afterThen = source.slice(end).match(/^\s*else\s*\{/);
    if (afterThen) {
      const elseOpen = end + afterThen[0].lastIndexOf("{");
      const elseClose = matchingDelimiter(source, elseOpen, "{", "}");
      if (elseClose >= 0) {
        elseStart = elseOpen + 1;
        elseEnd = elseClose;
        end = elseClose + 1;
      }
    }
    regions.push({
      condition: source.slice(openParen + 1, closeParen).trim(),
      start: match.index,
      thenStart: thenOpen + 1,
      thenEnd: thenClose,
      elseStart,
      elseEnd,
      end,
    });
  }
  return regions;
}

function conditionEdit(source: string, finding: Finding, used: Set<number>): TextEdit | null {
  const regions = findIfRegions(source);
  const value = finding.evidence?.conditionValue;
  const reason = finding.evidence?.reason;
  const targetStart = finding.location
    ? lineBounds(source, finding.location.start.line)?.start
    : undefined;
  const targetEnd = finding.location
    ? lineBounds(source, finding.location.start.line)?.end
    : undefined;
  const matchesCondition = (region: IfRegion): boolean => {
    if (value === true && region.condition === "true") return true;
    if (value === false && region.condition === "false") return true;
    if (reason === "unsat-path-then" && /^(?:false\s*&&|0\s*&&)/.test(region.condition))
      return true;
    return false;
  };
  const candidate = regions.findIndex((region, index) => {
    if (used.has(index) || !matchesCondition(region)) return false;
    if (targetStart !== undefined && targetEnd !== undefined) {
      return region.start >= targetStart && region.start <= targetEnd;
    }
    return true;
  });
  if (candidate < 0) return null;
  used.add(candidate);
  const region = regions[candidate]!;
  const isTrue = value === true;
  if (isTrue && region.elseStart !== undefined && region.elseEnd !== undefined) {
    return {
      start: region.start,
      end: region.end,
      replacement: source.slice(region.thenStart, region.thenEnd),
    };
  }
  if (!isTrue && region.elseStart !== undefined && region.elseEnd !== undefined) {
    return {
      start: region.start,
      end: region.end,
      replacement: source.slice(region.elseStart, region.elseEnd),
    };
  }
  if (isTrue) {
    return {
      start: region.start,
      end: region.thenEnd + 1,
      replacement: source.slice(region.thenStart, region.thenEnd),
    };
  }
  return { start: region.start, end: region.thenEnd + 1, replacement: "" };
}

function sourceFindingLabel(finding: Finding): string {
  const exportName =
    typeof finding.evidence?.exportName === "string" ? finding.evidence.exportName : undefined;
  const memberName =
    typeof finding.evidence?.memberName === "string" ? finding.evidence.memberName : undefined;
  if (finding.rule === "unused-member" && exportName && memberName)
    return `${exportName}.${memberName}`;
  if (exportName) return exportName;
  return finding.rule;
}

function sourceFindingStatus(source: string, finding: Finding): "removed" | "edited" {
  return finding.rule === "unused-export" && !isUsedInSameFile(source, finding)
    ? "removed"
    : "edited";
}

function buildSourceEdits(
  source: string,
  file: string,
  findings: Finding[],
  force: boolean,
): TextEdit[] {
  const edits: TextEdit[] = [];
  const usedConditions = new Set<number>();
  for (const finding of findings) {
    const edit =
      finding.rule === "unused-export"
        ? isUsedInSameFile(source, finding)
          ? exportModifierEdit(source, finding)
          : (exportListEdit(source, finding) ??
            wholeExportDeclarationEdit(source, finding) ??
            (force ? forceExportEdit(source, finding) : null))
        : finding.rule === "unused-member"
          ? (objectMemberEdit(source, finding) ??
            (force ? forceObjectMemberEdit(source, finding) : null))
          : finding.rule === "constant-condition"
            ? conditionEdit(source, finding, usedConditions)
            : null;
    if (edit) {
      const duplicate = edits.some(
        (existing) => existing.start === edit.start && existing.end === edit.end,
      );
      if (!duplicate) edits.push(edit);
    } else if (!(force && finding.rule === "unused-export")) {
      console.error(
        `[Fixer] Skipping unsafe or unsupported source fix: ${finding.rule} in ${file}`,
      );
    }
  }
  edits.sort((a, b) => b.start - a.start);
  for (let i = 1; i < edits.length; ) {
    const previous = edits[i - 1];
    const current = edits[i];
    if (previous && current && previous.start < current.end) {
      edits.splice(i, 1);
    } else {
      i++;
    }
  }
  return edits;
}

function applyEdits(source: string, edits: TextEdit[]): string {
  let result = source;
  for (const edit of edits)
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
  return result;
}

export async function applyFixes(
  report: AnalysisReport,
  rootDir: string,
  fixConfig?: boolean | FixConfig,
): Promise<number> {
  let fixesApplied = 0;
  const config = fixConfig ?? true;
  const minConfidence = getMinConfidence(config);
  const allowedRules =
    typeof config === "object" && config.rules ? new Set(config.rules) : DEFAULT_SAFE_RULES;
  const dryRun = typeof config === "object" && !!config.dryRun;
  const force = typeof config === "object" && !!config.force;

  const fixableFindings = report.findings.filter((finding) => {
    const confidence = CONFIDENCE_LEVELS[finding.confidence] ?? 0;
    return confidence >= minConfidence && isRequestedRule(allowedRules, finding.rule);
  });
  if (fixableFindings.length === 0) return 0;

  // A dependency imported only by unreachable files is a valid reportable
  // cleanup candidate, but it is not independently safe to remove. Retain it
  // until every supporting file is either selected for deletion in this run or
  // is already absent from disk.
  const scheduledFileRemovals = new Set(
    fixableFindings
      .filter((finding) => finding.rule === "unreachable-file")
      .map((finding) => path.resolve(rootDir, finding.file)),
  );
  const canRemoveConditionalDependency = async (finding: Finding): Promise<boolean> => {
    const requiredFiles = finding.evidence?.removalRequiresFiles;
    if (!Array.isArray(requiredFiles) || requiredFiles.length === 0) return true;
    for (const file of requiredFiles) {
      if (typeof file !== "string" || !file) return false;
      const absoluteFile = path.resolve(rootDir, file);
      if (scheduledFileRemovals.has(absoluteFile)) continue;
      try {
        await fs.access(absoluteFile);
        return false;
      } catch {
        // The file has already been removed, so it cannot retain the dependency.
      }
    }
    return true;
  };

  const findingsByFile = new Map<string, Finding[]>();
  for (const finding of fixableFindings) {
    const list = findingsByFile.get(finding.file) ?? [];
    list.push(finding);
    findingsByFile.set(finding.file, list);
  }

  const orderedFiles = [...findingsByFile.entries()].sort(([left], [right]) => {
    const leftNorm = left.replace(/\\/g, "/");
    const rightNorm = right.replace(/\\/g, "/");
    const leftIsManifest = leftNorm === "package.json" || leftNorm.endsWith("/package.json");
    const rightIsManifest = rightNorm === "package.json" || rightNorm.endsWith("/package.json");
    return Number(leftIsManifest) - Number(rightIsManifest);
  });

  for (const [file, findings] of orderedFiles) {
    const absolutePath = path.resolve(rootDir, file);
    if (dryRun) {
      const eligibleFindings = await Promise.all(
        findings.map(async (finding) => {
          if (finding.rule !== "unused-dependency" && finding.rule !== "unused-dev-dependency")
            return true;
          return canRemoveConditionalDependency(finding);
        }),
      );
      const eligibleCount = eligibleFindings.filter(Boolean).length;
      console.error(`[Fixer] [Dry Run] Would fix ${eligibleCount} issue(s) in ${file}`);
      fixesApplied += eligibleCount;
      continue;
    }

    const normalizedFile = file.replace(/\\/g, "/");
    if (normalizedFile === "package.json" || normalizedFile.endsWith("/package.json")) {
      let pkgChanged = false;
      const repairFinding = findings.find(
        (finding) =>
          finding.rule === "parse-recovery" &&
          finding.evidence?.kind === "json-parse" &&
          finding.evidence?.repairable === true,
      );
      if (repairFinding) {
        try {
          const original = await fs.readFile(absolutePath, "utf8");
          const repaired = repairJsonDocument(original);
          if (repaired && repaired !== original) {
            await fs.writeFile(absolutePath, repaired);
            fixesApplied++;
            console.error(`[Fixer] ${file} (edited)`);
          }
        } catch {
          // A concurrent file change or an unsafe document leaves the manifest untouched.
        }
      }

      const pkg = await readJsonFile<any>(absolutePath);
      if (!pkg) continue;
      for (const finding of findings) {
        if (
          (finding.rule === "unused-dependency" || finding.rule === "unused-dev-dependency") &&
          finding.evidence?.package &&
          (await canRemoveConditionalDependency(finding))
        ) {
          const section =
            finding.rule === "unused-dev-dependency" ? "devDependencies" : "dependencies";
          const packageName = finding.evidence.package as string;
          if (pkg[section] && Object.prototype.hasOwnProperty.call(pkg[section], packageName)) {
            delete pkg[section][packageName];
            pkgChanged = true;
            fixesApplied++;
            console.error(`[Fixer] ${file} -> ${packageName} (removed)`);
          }
        }
        if (
          finding.rule === "missing-dev-dependency" &&
          typeof finding.evidence?.package === "string"
        ) {
          const packageName = finding.evidence.package;
          pkg.devDependencies ??= {};
          if (!Object.prototype.hasOwnProperty.call(pkg.devDependencies, packageName)) {
            pkg.devDependencies[packageName] = "*";
            pkgChanged = true;
            fixesApplied++;
            console.error(`[Fixer] ${file} -> ${packageName} (added as *)`);
          }
        }
      }
      if (pkgChanged) await fs.writeFile(absolutePath, JSON.stringify(pkg, null, 2) + "\n");
      continue;
    }

    if (findings.some((finding) => finding.rule === "unreachable-file")) {
      try {
        await fs.unlink(absolutePath);
        fixesApplied++;
        console.error(`[Fixer] ${file} (removed)`);
      } catch {
        // The file may already have been removed by another finding.
      }
      continue;
    }

    const sourceFindings = findings.filter(
      (finding) =>
        finding.rule === "unused-export" ||
        finding.rule === "unused-member" ||
        finding.rule === "constant-condition",
    );
    if (sourceFindings.length === 0) continue;
    const source = await fs.readFile(absolutePath, "utf8");
    const edits = buildSourceEdits(source, file, sourceFindings, force);
    if (edits.length === 0) continue;
    if (dryRun) continue;
    const editedSource = applyEdits(source, edits);
    if (!sourceParses(editedSource, file)) {
      console.error(`[Fixer] Skipping source fix because it would produce invalid syntax: ${file}`);
      continue;
    }
    await fs.writeFile(absolutePath, editedSource);
    fixesApplied += edits.length;
    for (const finding of sourceFindings) {
      const label = sourceFindingLabel(finding);
      const status = sourceFindingStatus(source, finding);
      console.error(`[Fixer] ${file}:${label} (${status})`);
    }
  }

  return fixesApplied;
}
