import type { AnalysisReport, Finding } from "./types.js";
import path from "pathe";

function sarifUri(file: string, rootDir: string): string {
  const normalizedFile = file.replace(/\\/g, "/");
  const normalizedRoot = rootDir.replace(/\\/g, "/").replace(/\/$/, "");
  const rootPrefix = `${normalizedRoot}/`;
  const isInsideRoot =
    process.platform === "win32"
      ? normalizedFile.toLowerCase().startsWith(rootPrefix.toLowerCase())
      : normalizedFile.startsWith(rootPrefix);
  if (isInsideRoot) {
    return normalizedFile
      .slice(normalizedRoot.length + 1)
      .split("/")
      .map(encodeURIComponent)
      .join("/");
  }
  if (!normalizedFile.startsWith("/") && !/^[A-Za-z]:\//.test(normalizedFile)) {
    return normalizedFile.split("/").map(encodeURIComponent).join("/");
  }
  const drivePath = normalizedFile.replace(
    /^([A-Za-z]):\//,
    (_, drive: string) => `/${drive.toUpperCase()}:/`,
  );
  return `file://${drivePath
    .split("/")
    .map((segment, idx) => (idx === 1 && /^[A-Z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join("/")}`;
}

export function formatTerminal(
  report: AnalysisReport,
  options: { showCycles?: boolean } = {},
): string {
  const lines: string[] = [];
  lines.push(`\x1b[1mOptiprune Analysis Report v${report.version}\x1b[0m`);
  lines.push(`Root: ${report.rootDir}`);
  lines.push("");

  const summary = report.summary;
  lines.push(`\x1b[1mSummary:\x1b[0m`);
  lines.push(`  Files: ${summary.filesDiscovered} discovered, ${summary.filesParsed} parsed`);
  lines.push(
    `  Findings: ${summary.findings} total (\x1b[31m${summary.errors} errors\x1b[0m, \x1b[33m${summary.warnings} warnings\x1b[0m)`,
  );
  if (options.showCycles) {
    const cycles = report.components.filter((component) => component.isCycle);
    lines.push(`  Cycles: ${cycles.length}`);
    for (const cycle of cycles) {
      lines.push(`    Cycle #${cycle.id}: ${cycle.modules.join(" -> ")}`);
    }
  }
  lines.push("");

  if (report.findings.length === 0) {
    lines.push("\x1b[32m✔ No issues found!\x1b[0m");
    appendHints(lines, report);
    return lines.join("\n");
  }

  let currentFile = "";
  for (const finding of report.findings) {
    if (finding.file !== currentFile) {
      currentFile = finding.file;
      lines.push(`\x1b[1m\x1b[4m${currentFile}\x1b[0m`);
    }

    const severityColor =
      finding.severity === "error"
        ? "\x1b[31m"
        : finding.severity === "warning"
          ? "\x1b[33m"
          : "\x1b[36m";
    const loc = finding.location
      ? `:${finding.location.start.line}:${finding.location.start.column}`
      : "";
    lines.push(
      `  ${severityColor}${finding.severity.toUpperCase()}\x1b[0m [${finding.rule}] ${finding.message}`,
    );

    if (finding.location) {
      // Simple snippet display (in a real CLI, we'd read the file and show the line)
      lines.push(`    at ${finding.file}${loc} (Confidence: ${finding.confidence})`);
    }
  }

  appendHints(lines, report);
  return lines.join("\n");
}

/**
 * Hints are informational observations about configuration that had no effect
 * (for example an `@ignore` tag on a symbol that is referenced anyway). They are
 * reported after the findings and never influence the exit code.
 */
function appendHints(lines: string[], report: AnalysisReport): void {
  const hints = report.hints ?? [];
  if (hints.length === 0) return;
  lines.push("");
  lines.push(`\x1b[1mHints:\x1b[0m`);
  for (const hint of hints) {
    lines.push(`  \x1b[36mHINT\x1b[0m ${hint.message}`);
    lines.push(`    at ${hint.file}`);
  }
}

export function formatSarif(report: AnalysisReport): string {
  const sarif = {
    $schema: "https://www.schemastore.org/sarif-2.1.0-rtm.5.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Optiprune",
            version: report.version,
            informationUri: "https://github.com/optiprune/core",
            rules: Array.from(new Set(report.findings.map((f) => f.rule))).map((ruleId) => ({
              id: ruleId,
              shortDescription: { text: `Optiprune rule: ${ruleId}` },
            })),
          },
        },
        results: report.findings.map((finding) => ({
          ruleId: finding.rule,
          level:
            finding.severity === "error"
              ? "error"
              : finding.severity === "warning"
                ? "warning"
                : "note",
          message: { text: finding.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: sarifUri(finding.file, report.rootDir) },
                region: finding.location
                  ? {
                      startLine: finding.location.start.line,
                      startColumn: finding.location.start.column,
                      endLine: finding.location.end.line,
                      endColumn: finding.location.end.column,
                    }
                  : undefined,
              },
            },
          ],
          properties: {
            confidence: finding.confidence,
            evidence: finding.evidence,
          },
        })),
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
