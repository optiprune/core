#!/usr/bin/env node
import {
  createConnection,
  Diagnostic,
  InitializeParams,
  InitializeResult,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";
import { analyze } from "@optiprune/core";
import { findingDiagnostic } from "./language-server-utils.js";
import { resolve } from "node:path";

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
let workspaceRoot: string | undefined;
let analysisTimer: NodeJS.Timeout | undefined;
let analysisInFlight = false;
let analysisQueued = false;
let isShuttingDown = false;
const publishedUris = new Set<string>();

function uriToPath(uri: string): string {
  const parsed = URI.parse(uri);
  return parsed.scheme === "file" ? parsed.fsPath : uri;
}

function pathToUri(filePath: string): string {
  return URI.file(resolve(filePath)).toString();
}

function canonicalUri(uri: string): string {
  if (process.platform !== "win32") return uri;
  return uri.replace(/^file:\/\/\/([a-zA-Z])(?:%3A|:)/, (_m, drive: string) => `file:///${drive.toLowerCase()}%3A`);
}

function rootFromParams(params: InitializeParams): string {
  const rootUri = params.rootUri ?? params.workspaceFolders?.[0]?.uri;
  return rootUri ? uriToPath(rootUri) : process.cwd();
}

async function publishDiagnostics(): Promise<void> {
  if (!workspaceRoot || isShuttingDown) return;
  if (analysisInFlight) {
    analysisQueued = true;
    return;
  }
  analysisInFlight = true;
  try {
    // Let Core's own config loader enforce priority order instead of overriding
    // optiprune.json / optiprune.config.* with package.json#optiprune.
    const report = await analyze({
      rootDir: workspaceRoot,
      output: "json",
    });
    if (isShuttingDown) return;

    const byFile = new Map<string, { uri: string; diagnostics: Diagnostic[] }>();
    for (const finding of report.findings) {
      const absolute = resolve(workspaceRoot, finding.file);
      const uri = pathToUri(absolute);
      const key = canonicalUri(uri);
      const entry = byFile.get(key) ?? { uri, diagnostics: [] };
      entry.diagnostics.push(findingDiagnostic(finding));
      byFile.set(key, entry);
    }

    const targets = new Map<string, { uri: string; diagnostics: Diagnostic[] }>();
    for (const [key, entry] of byFile.entries()) {
      targets.set(key, entry);
    }
    for (const document of documents.all()) {
      const key = canonicalUri(document.uri);
      if (!targets.has(key)) targets.set(key, { uri: document.uri, diagnostics: [] });
    }
    for (const previousUri of publishedUris) {
      const key = canonicalUri(previousUri);
      if (!targets.has(key)) targets.set(key, { uri: previousUri, diagnostics: [] });
    }

    const nextPublished = new Set<string>();
    for (const entry of targets.values()) {
      if (isShuttingDown) return;
      await connection.sendDiagnostics({ uri: entry.uri, diagnostics: entry.diagnostics });
      if (entry.diagnostics.length > 0) nextPublished.add(entry.uri);
    }
    publishedUris.clear();
    for (const uri of nextPublished) publishedUris.add(uri);
    connection.console.info(`OptiPrune analyzed ${report.findings.length} finding(s).`);
  } catch (error) {
    if (!isShuttingDown) {
      connection.console.error(`OptiPrune analysis failed: ${String(error)}`);
    }
  } finally {
    analysisInFlight = false;
    if (analysisQueued && !isShuttingDown) {
      analysisQueued = false;
      void publishDiagnostics();
    }
  }
}

function scheduleAnalysis(): void {
  if (isShuttingDown) return;
  if (analysisTimer) clearTimeout(analysisTimer);
  analysisTimer = setTimeout(() => void publishDiagnostics(), 350);
}

connection.onInitialize((params): InitializeResult => {
  workspaceRoot = rootFromParams(params);
  return {
    capabilities: {
      textDocumentSync: {
        openClose: true,
        change: TextDocumentSyncKind.Incremental,
        save: { includeText: false },
      },
      workspaceSymbolProvider: false,
    },
    serverInfo: { name: "OptiPrune Language Server", version: "2.0.0-alpha.3" },
  };
});

connection.onInitialized(() => scheduleAnalysis());
documents.onDidOpen(() => scheduleAnalysis());
documents.onDidSave(() => scheduleAnalysis());
documents.onDidClose((event) =>
  connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] }),
);

connection.onShutdown(() => {
  isShuttingDown = true;
  analysisQueued = false;
  if (analysisTimer) clearTimeout(analysisTimer);
});

documents.listen(connection);
connection.listen();
