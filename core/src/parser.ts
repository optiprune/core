import { isIgnored } from "./fs-utils.js";
import { isNativePlatformSupported } from "./platform.js";
import path from "pathe";

type ParserOptions = {
  lang: "ts" | "tsx" | "jsx" | "js" | "dts";
  sourceType: "module" | "script" | "commonjs";
  semanticErrors?: boolean;
  attachComments?: boolean;
};

type ParserResult = {
  program: any;
  comments: unknown[];
  diagnostics: Array<{
    severity: string;
    message: string;
    start?: number | null;
  }>;
};

type ParserModule = {
  parse: (source: string, options: ParserOptions & { core?: unknown }) => ParserResult;
  langFromPath: (path: string) => string;
  sourceTypeFromPath: (path: string) => string;
};

async function loadParserBackend(): Promise<
  (ParserModule & { kind: Exclude<ParserBackendName, "regex"> }) | undefined
> {
  const errors: unknown[] = [];
  let parser: ParserModule;
  try {
    parser = (await import("yuku-parser")) as unknown as ParserModule;
  } catch (error) {
    parserBackendLoadError = new Error("Yuku parser is not installed.", { cause: error });
    return undefined;
  }

  if (isNativePlatformSupported()) {
    try {
      // Verify that the optional platform-specific .node package is really
      // present, rather than merely listed in yuku-core's package metadata.
      const { load } = await import("yuku-core");
      const core = load();
      return {
        ...parser,
        parse: (source, options) => parser.parse(source, { ...options, core }),
        kind: "node",
      };
    } catch (error) {
      errors.push(error);
    }
  }

  try {
    const { load } = await import(/* @vite-ignore */ "@yuku-core/wasm");
    const core = await load();
    return {
      ...parser,
      parse: (source, options) => parser.parse(source, { ...options, core }),
      kind: "wasm",
    };
  } catch (wasmError) {
    errors.push(wasmError);
    parserBackendLoadError = new Error(
      "Yuku could not load a supported native .node binding or @yuku-core/wasm. " +
        "Install `@yuku-core/wasm` to run in this environment.",
      { cause: new AggregateError(errors) },
    );
    return undefined;
  }
}

let parserBackendLoadError: unknown;
const parserBackend = await loadParserBackend();

export function getParserBackend(): Exclude<ParserBackendName, "regex"> | undefined {
  return parserBackend?.kind;
}

export function parseWithYukuBackend(source: string, options: ParserOptions): ParserResult {
  if (!parserBackend) {
    throw parserBackendLoadError ?? new Error("No Yuku parser backend is available");
  }
  return parserBackend.parse(source, options);
}

export function yukuLangFromPath(filePath: string): string | undefined {
  return parserBackend?.langFromPath(filePath);
}

export function yukuSourceTypeFromPath(filePath: string): string | undefined {
  return parserBackend?.sourceTypeFromPath(filePath);
}

// ---------------------------------------------------------------------------
// SFC / Framework pre-processor
// ---------------------------------------------------------------------------
// .vue, .svelte, .astro and .angular component files contain HTML-like template
// syntax that yuku-parser (a JS/TS-only parser) cannot handle.  Before handing
// source text to the parser we extract only the JavaScript/TypeScript portion
// (the <script> / <script setup> block) and pad the preceding lines with empty
// lines so that byte-offset → line/column mapping stays accurate.

export interface SfcExtractResult {
  /** The extracted JS/TS source that can be fed to yuku-parser. */
  scriptContent: string;
  /** The language hint to use ("ts" | "tsx" | "jsx" | "js"). */
  lang: "ts" | "tsx" | "jsx" | "js";
  /** True when a <script setup> block was found (Vue / Svelte 5 runes). */
  isSetup: boolean;
  /** True when the file had a <script> block at all. */
  hasScript: boolean;
  /** Potential component names found in the template (PascalCase). */
  templateTags: string[];
  /** External script references declared via `<script src="...">` (common in Vue 2). */
  scriptSrcs?: string[];
}

const VUE_BUILTIN_TAGS = new Set([
  "template",
  "script",
  "style",
  "slot",
  "component",
  "transition",
  "transition-group",
  "keep-alive",
  "teleport",
  "suspense",
  "router-view",
  "router-link",
  "nuxt-link",
  "nuxt-child",
  "client-only",
]);

function stripHtmlCommentsPreservingNewlines(source: string): string {
  return source.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, " "));
}

function kebabToPascal(tag: string): string {
  return tag
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Find the index of the `>` closing an HTML/SFC opening tag starting at `start`,
 * ignoring `>` characters inside quoted attribute values.
 */
function findTagOpenEnd(source: string, start: number): number {
  let quote = "";
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

/**
 * Extract top-level balanced `<template>...</template>` inner contents so nested
 * Vue 2/3 `<template v-if="...">...</template>` blocks never truncate the outer template.
 */
function extractTopLevelTemplateBodies(source: string): string[] {
  const bodies: string[] = [];
  const tagRe = /<\/?template\b/gi;
  let match: RegExpExecArray | null;
  let depth = 0;
  let bodyStart = -1;

  while ((match = tagRe.exec(source)) !== null) {
    const isClosing = source[match.index + 1] === "/";
    const openEnd = findTagOpenEnd(source, match.index);
    if (openEnd < 0) break;
    const rawTag = source.slice(match.index, openEnd + 1);
    const isSelfClosing = !isClosing && rawTag.slice(0, -1).trimEnd().endsWith("/");
    tagRe.lastIndex = openEnd + 1;

    if (isSelfClosing) continue;
    if (!isClosing) {
      if (depth === 0) bodyStart = openEnd + 1;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && bodyStart >= 0) {
        bodies.push(source.slice(bodyStart, match.index));
        bodyStart = -1;
      }
    }
  }
  return bodies;
}

/**
 * Detects whether a file path belongs to a Single-File Component format that
 * requires pre-processing before JS/TS parsing.
 */
export function isSfcPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".vue") || lower.endsWith(".svelte") || lower.endsWith(".astro");
}

/**
 * Extracts `<script>` / `<script setup>` blocks from an SFC source string,
 * preserving line numbers via leading newlines. Handles Vue 2 patterns such as
 * nested `<template>` blocks, `<script src="...">`, kebab-case component tags,
 * HTML comments containing `<script>`, and multiple script blocks on one line.
 */
export function extractSfcScript(source: string, filePath: string): SfcExtractResult {
  let scriptContent = "";
  let hasScript = false;
  let isSetup = false;
  let detectedLang: "ts" | "tsx" | "jsx" | "js" = "js";
  let hasExplicitLang = false;
  const templateTags = new Set<string>();
  const scriptSrcs: string[] = [];
  const lowerPath = filePath.toLowerCase();

  // Default language heuristics per framework
  if (lowerPath.endsWith(".vue") || lowerPath.endsWith(".svelte") || lowerPath.endsWith(".astro")) {
    detectedLang = "ts";
  }

  const sanitized = stripHtmlCommentsPreservingNewlines(source);

  // ── 1. Handle .astro Frontmatter (--- ... ---) ───────────────────────────
  if (lowerPath.endsWith(".astro")) {
    const frontmatterRe = /^---\s*\n([\s\S]*?)\n---/m;
    const match = frontmatterRe.exec(sanitized);
    if (match) {
      scriptContent = "\n" + match[1];
    }
  }

  // ── 2. Handle <script> tags on raw source (skip HTML comments outside <script>) ─
  //    Mask extracted <script> bodies before scanning <template> blocks so JS/TS
  //    string literals like `template: '<template>...</template>'` or
  //    `'<!-- comment -->'` are never corrupted or misread as SFC markup.
  const maskedChars = source.split("");
  const maskRange = (start: number, end: number) => {
    for (let i = start; i < end && i < maskedChars.length; i++) {
      if (maskedChars[i] !== "\n") maskedChars[i] = " ";
    }
  };
  let cursor = 0;
  while (cursor < source.length) {
    if (source.startsWith("<!--", cursor)) {
      const commentEnd = source.indexOf("-->", cursor + 4);
      const end = commentEnd >= 0 ? commentEnd + 3 : source.length;
      maskRange(cursor, end);
      cursor = end;
      continue;
    }
    if (/^<script\b/i.test(source.slice(cursor, cursor + 8))) {
      const openEnd = findTagOpenEnd(source, cursor);
      if (openEnd < 0) break;
      const attrs = source.slice(cursor + 7, openEnd);
      // Skip self-closing `<script ... />` and `<script ... / >` tags.
      if (attrs.trimEnd().endsWith("/")) {
        maskRange(cursor, openEnd + 1);
        cursor = openEnd + 1;
        continue;
      }

      const closeRe = /<\/script\s*>/gi;
      closeRe.lastIndex = openEnd + 1;
      const closeMatch = closeRe.exec(source);
      if (!closeMatch) {
        cursor = openEnd + 1;
        continue;
      }

      const content = source.slice(openEnd + 1, closeMatch.index);
      const matchStart = cursor;
      const matchEnd = closeMatch.index + closeMatch[0].length;
      maskRange(matchStart, matchEnd);
      cursor = matchEnd;

      if (/\bsetup\b/i.test(attrs)) {
        isSetup = true;
      }

      const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(attrs);
      if (srcMatch?.[1]) {
        scriptSrcs.push(srcMatch[1]);
      }

      const langMatch = /\blang=["']([^"']+)["']/i.exec(attrs);
      if (langMatch?.[1]) {
        const l = langMatch[1].toLowerCase();
        if (l === "ts" || l === "typescript") {
          detectedLang = "ts";
          hasExplicitLang = true;
        } else if (l === "tsx") {
          detectedLang = "tsx";
          hasExplicitLang = true;
        } else if (l === "jsx" && (!hasExplicitLang || detectedLang === "js")) {
          detectedLang = "jsx";
          hasExplicitLang = true;
        } else if (l === "js" && !hasExplicitLang) {
          detectedLang = "js";
          hasExplicitLang = true;
        }
      }

      const precedingText = source.slice(0, matchStart);
      const targetLineCount = precedingText.split("\n").length;
      const currentLineCount = scriptContent.split("\n").length;

      if (targetLineCount > currentLineCount) {
        scriptContent += "\n".repeat(targetLineCount - currentLineCount);
      } else if (scriptContent.length > 0 && !scriptContent.endsWith("\n") && content.length > 0) {
        // Two <script> blocks on the same line must stay separated.
        scriptContent += ";\n";
      }

      scriptContent += content;
      hasScript = true;
      continue;
    }
    cursor++;
  }

  // ── 3. Extract potential component names from balanced <template> blocks ─
  //    Using maskedSource guarantees <script> bodies and HTML comments are ignored.
  const maskedSource = maskedChars.join("");
  for (const templateContent of extractTopLevelTemplateBodies(maskedSource)) {
    const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b/g;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = tagRe.exec(templateContent)) !== null) {
      const tag = tagMatch[1];
      if (!tag) continue;
      const lowerTag = tag.toLowerCase();
      if (VUE_BUILTIN_TAGS.has(lowerTag)) continue;
      if (tag.includes("-")) {
        // Vue 2/3 custom kebab-case component tags (e.g. `<my-button>` -> `MyButton`)
        templateTags.add(kebabToPascal(tag));
      } else if (tag.charAt(0) === tag.charAt(0).toUpperCase()) {
        templateTags.add(tag);
      }
    }
  }

  return {
    scriptContent,
    lang: detectedLang,
    isSetup,
    hasScript, // Crucial: keep false for Astro frontmatter to satisfy tests
    templateTags: Array.from(templateTags),
    ...(scriptSrcs.length > 0 && { scriptSrcs }),
  };
}

/**
 * Resolves the yuku-parser `lang` for any supported file extension, including
 * SFC formats.  For SFC files the caller is expected to have already extracted
 * the script block and should pass the `lang` from `SfcExtractResult` instead.
 */
export function resolveParserLang(filePath: string): "ts" | "tsx" | "jsx" | "js" | "dts" {
  const fromYuku = yukuLangFromPath(filePath);
  if (fromYuku) return fromYuku as "ts" | "tsx" | "jsx" | "js" | "dts";
  const lower = filePath.toLowerCase();
  // Fallback for framework extensions not known to yuku-parser
  if (lower.endsWith(".vue") || lower.endsWith(".svelte") || lower.endsWith(".astro")) {
    return "ts";
  }
  return "tsx"; // safe catch-all
}
import type {
  DependencyEdge,
  ExportMember,
  ExportRecord,
  ModuleRecord,
  ParseDiagnostic,
  Position,
  Range,
  DynamicImportCandidate,
  ParserBackend as ParserBackendName,
} from "./types.js";

interface AstNode {
  type?: string;
  start?: number;
  end?: number;
  // yuku-parser uses byte offsets (start/end) instead of loc; loc is computed on demand
  loc?: {
    start?: Position;
    end?: Position;
  };
  [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && typeof (value as AstNode).type === "string";
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// yuku-parser nodes carry byte offsets (start/end) but no loc object.
// We compute line/column from the source text when needed.
let _yukuSource = "";
function setYukuSource(src: string): void {
  _yukuSource = src;
}
/** Convert parser byte offsets to JavaScript UTF-16 offsets. ASCII is O(1). */
function sourceOffsetToIndex(offset: number): number {
  if (offset <= 0 || !_yukuSource || /^[\x00-\x7f]*$/.test(_yukuSource)) return Math.max(0, offset);
  const target = Math.max(0, offset);
  let low = 0;
  let high = _yukuSource.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(_yukuSource.slice(0, mid), "utf8") <= target) low = mid;
    else high = mid - 1;
  }
  return low;
}
function offsetToPosition(offset: number): Position {
  const before = _yukuSource.slice(0, sourceOffsetToIndex(offset));
  const line = before.split("\n").length;
  const lastNewline = before.lastIndexOf("\n");
  const column = lastNewline === -1 ? before.length : before.length - lastNewline - 1;
  return { line, column };
}
function positionRange(node: AstNode | undefined): Range | undefined {
  if (!node) return undefined;
  // Prefer pre-existing loc (e.g. from Babel-compatible AST shims)
  if (node.loc?.start && node.loc?.end) {
    const s = node.loc.start!;
    const e = node.loc.end!;
    return {
      start: { line: s.line, column: s.column },
      end: { line: e.line, column: e.column },
    };
  }
  // Fall back to computing from yuku-parser byte offsets
  if (typeof node.start === "number" && typeof node.end === "number") {
    return {
      start: offsetToPosition(node.start),
      end: offsetToPosition(node.end),
    };
  }
  return undefined;
}

function locationAtOffset(source: string, offset: number): Range {
  const before = source.slice(0, Math.max(0, offset));
  const line = before.split("\n").length;
  const lastNewline = before.lastIndexOf("\n");
  const column = lastNewline === -1 ? before.length : before.length - lastNewline - 1;
  return {
    start: { line, column },
    end: { line, column: column + 1 },
  };
}

function excerptAtPosition(source: string, position: Position | undefined): string | undefined {
  if (!position || position.line < 1) return undefined;
  return source.split("\n")[position.line - 1]?.trimEnd();
}

function nodeStringValue(node: unknown): string | undefined {
  if (!isNode(node)) {
    return undefined;
  }
  if (
    (node.type === "StringLiteral" || node.type === "Literal") &&
    typeof node.value === "string"
  ) {
    return node.value;
  }
  return undefined;
}

function nodeIdentifierName(node: unknown): string | undefined {
  if (!isNode(node)) {
    return undefined;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  return undefined;
}

function propertyKeyName(node: unknown): string | undefined {
  if (!isNode(node)) {
    return undefined;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (
    (node.type === "StringLiteral" || node.type === "NumericLiteral" || node.type === "Literal") &&
    node.value !== undefined
  ) {
    return String(node.value);
  }
  return undefined;
}

function bindingNames(node: unknown): string[] {
  if (!isNode(node)) {
    return [];
  }
  if (node.type === "Identifier") {
    return typeof node.name === "string" ? [node.name] : [];
  }
  if (node.type === "ObjectPattern") {
    return asArray(node.properties).flatMap((property) => {
      if (!isNode(property)) {
        return [];
      }
      if (property.type === "RestElement") {
        return bindingNames(property.argument);
      }
      return bindingNames(property.value);
    });
  }
  if (node.type === "ArrayPattern") {
    return asArray(node.elements).flatMap((element) => bindingNames(element));
  }
  if (node.type === "RestElement" || node.type === "AssignmentPattern") {
    return bindingNames(node.left ?? node.argument);
  }
  return [];
}

function addExport(
  exportsList: ExportRecord[],
  exportedAs: string,
  node: AstNode,
  identifierNode?: AstNode,
  options: Partial<
    Pick<
      ExportRecord,
      "name" | "isDefault" | "isReExport" | "isWildcard" | "isTypeOnly" | "members" | "tags"
    >
  > = {},
): void {
  const candidate: ExportRecord = {
    name: options.name ?? exportedAs,
    exportedAs,
    isDefault: options.isDefault ?? false,
    isReExport: options.isReExport ?? false,
    isWildcard: options.isWildcard ?? false,
    isTypeOnly: options.isTypeOnly ?? false,
  };
  if (options.members) candidate.members = options.members;
  const tags =
    options.tags ??
    Array.from(
      new Set([
        ...jsdocTagsBefore(_yukuSource, node),
        ...jsdocTagsBefore(_yukuSource, identifierNode),
      ]),
    );
  if (tags.length > 0) candidate.tags = tags;
  // Use precise identifier node location if provided, otherwise default to full node
  const location = positionRange(identifierNode) ?? positionRange(node);
  if (location) {
    candidate.location = location;
  }
  if (
    !exportsList.some(
      (item) => item.exportedAs === candidate.exportedAs && item.name === candidate.name,
    )
  ) {
    exportsList.push(candidate);
  }
}

/** Extract normalized JSDoc tag names immediately preceding an AST node. */
function jsdocTagsBefore(source: string, node: AstNode | undefined): string[] {
  if (!node || typeof node.start !== "number" || !source) return [];
  const prefix = source.slice(0, node.start);
  const commentStart = prefix.lastIndexOf("/**");
  if (commentStart < 0) return [];
  const commentEnd = prefix.indexOf("*/", commentStart + 3);
  if (commentEnd < 0 || prefix.slice(commentEnd + 2).trim().length > 0) return [];
  const comment = prefix.slice(commentStart + 3, commentEnd);
  const tags: string[] = [];
  for (const tagMatch of comment.matchAll(/@([A-Za-z][\w-]*)\b/g)) {
    const tag = tagMatch[1]?.toLowerCase();
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

function addEdge(
  edges: DependencyEdge[],
  sourceFile: string,
  rawSpecifier: string,
  kind: DependencyEdge["kind"],
  node: AstNode,
  importedNames: string[] = [],
  isTypeOnly: boolean = false,
  dynamicExpression?: string,
  importedLocals: string[] = [],
  tags: string[] = [],
): void {
  const edge: DependencyEdge = {
    source: sourceFile,
    rawSpecifier,
    kind,
    importedNames,
    ...(importedLocals.length > 0 ? { importedLocals } : {}),
    resolution: "unknown",
    isTypeOnly,
    dynamicExpression,
    ...(tags.length > 0 ? { tags } : {}),
  };
  const location = positionRange(node);
  if (location) {
    edge.location = location;
  }
  edges.push(edge);
}

function importSpecifierBindings(specifiers: unknown[]): { names: string[]; locals: string[] } {
  const names: string[] = [];
  const locals: string[] = [];
  for (const specifier of specifiers) {
    if (!isNode(specifier)) {
      continue;
    }
    if (specifier.type === "ImportDefaultSpecifier") {
      names.push("default");
      locals.push(nodeIdentifierName(specifier.local) ?? "default");
    } else if (specifier.type === "ImportNamespaceSpecifier") {
      names.push("*");
      locals.push(nodeIdentifierName(specifier.local) ?? "*");
    } else if (specifier.type === "ImportSpecifier") {
      names.push(propertyKeyName(specifier.imported) ?? "*");
      locals.push(
        nodeIdentifierName(specifier.local) ?? propertyKeyName(specifier.imported) ?? "*",
      );
    }
  }
  return { names, locals };
}

function exportSpecifierNames(specifiers: unknown[], useLocal: boolean = false): string[] {
  const names: string[] = [];
  for (const specifier of specifiers) {
    if (isNode(specifier)) {
      const nameNode = useLocal ? specifier.local || specifier.exported : specifier.exported;
      names.push(propertyKeyName(nameNode) ?? "*");
    }
  }
  return names;
}

function isRequireCall(node: AstNode): boolean {
  return node.type === "CallExpression" && nodeIdentifierName(node.callee) === "require";
}

function isRequireResolveCall(node: AstNode): boolean {
  return (
    node.type === "CallExpression" &&
    isNode(node.callee) &&
    node.callee.type === "MemberExpression" &&
    nodeIdentifierName(node.callee.object) === "require" &&
    nodeIdentifierName(node.callee.property) === "resolve"
  );
}

function isCreateRequireCall(node: unknown): boolean {
  if (!isNode(node) || node.type !== "CallExpression" || !isNode(node.callee)) return false;
  if (nodeIdentifierName(node.callee) === "createRequire") return true;
  return (
    node.callee.type === "MemberExpression" &&
    nodeIdentifierName(node.callee.object) === "module" &&
    nodeIdentifierName(node.callee.property) === "createRequire"
  );
}

function isFunctionScope(node: AstNode): boolean {
  return [
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ClassMethod",
    "ObjectMethod",
  ].includes(node.type ?? "");
}

function isTopLevelModuleScope(stack: AstNode[]): boolean {
  const strictProgramFileScope = stack.every(
    (ancestor) => ancestor.type === "Program" || ancestor.type === "File",
  );
  if (strictProgramFileScope) return true;
  // The native parser inserts declaration/export wrapper nodes between the
  // module root and a top-level declarator; permit only those known wrappers.
  return stack.every((ancestor) =>
    [
      "Program",
      "File",
      "VariableDeclaration",
      "ExportNamedDeclaration",
      "ExportDefaultDeclaration",
    ].includes(ancestor.type ?? ""),
  );
}

function isImportMetaResolveCall(node: AstNode): boolean {
  if (
    node.type !== "CallExpression" ||
    !isNode(node.callee) ||
    node.callee.type !== "MemberExpression"
  ) {
    return false;
  }
  if (nodeIdentifierName(node.callee.property) !== "resolve") return false;
  const object = node.callee.object;
  return (
    isNode(object) &&
    object.type === "MetaProperty" &&
    nodeIdentifierName(object.meta) === "import" &&
    nodeIdentifierName(object.property) === "meta"
  );
}

function isQualifiedUrlConstructor(node: AstNode): boolean {
  if (node.type !== "NewExpression" || !isNode(node.callee)) return false;
  if (nodeIdentifierName(node.callee) === "URL") return true;
  return (
    node.callee.type === "MemberExpression" &&
    ["globalThis", "window", "self"].includes(nodeIdentifierName(node.callee.object) ?? "") &&
    nodeIdentifierName(node.callee.property) === "URL"
  );
}

function isShadowedRequire(stack: AstNode[], topLevelShadowed: boolean): boolean {
  if (topLevelShadowed) return true;
  return stack.some(
    (scope) =>
      [
        "FunctionDeclaration",
        "FunctionExpression",
        "ArrowFunctionExpression",
        "ClassMethod",
        "ObjectMethod",
      ].includes(scope.type ?? "") &&
      asArray(scope.params).some((param) => bindingNames(param).includes("require")),
  );
}

function staticLoaderSpecifier(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  const direct = nodeStringValue(node);
  if (direct !== undefined) return direct;
  if (node.type !== "NewExpression" && node.type !== "CallExpression") return undefined;
  if (isQualifiedUrlConstructor(node) || isImportMetaResolveCall(node)) {
    return nodeStringValue(asArray(node.arguments)[0]);
  }
  return undefined;
}

function isDynamicImportCall(node: AstNode): boolean {
  return (
    node.type === "ImportExpression" ||
    (node.type === "CallExpression" && isNode(node.callee) && node.callee.type === "Import")
  );
}

function dynamicArgument(node: AstNode): unknown {
  if (node.type === "ImportExpression") {
    return node.source;
  }
  return asArray(node.arguments)[0];
}

function templateParts(node: unknown): { prefix: string; suffix: string } | undefined {
  if (!isNode(node) || node.type !== "TemplateLiteral") {
    return undefined;
  }
  const expressions = asArray(node.expressions);
  const quasis = asArray(node.quasis);
  if (expressions.length === 0 || quasis.length < 2) {
    return undefined;
  }
  const first = quasis[0];
  const last = quasis[quasis.length - 1];
  // TemplateElement.value is a plain `{ raw, cooked }` object in ESTree.
  // It is not an AST node, so requiring `isNode(first.value)` silently
  // discarded both static parts and emitted the useless `${…}` pattern.
  const firstValue = (first as any)?.value;
  const lastValue = (last as any)?.value;
  const readTemplateText = (value: any): string =>
    typeof value?.cooked === "string"
      ? value.cooked
      : typeof value?.raw === "string"
        ? value.raw
        : "";
  return { prefix: readTemplateText(firstValue), suffix: readTemplateText(lastValue) };
}

/**
 * Extract the static parts of a dynamic import argument such as
 * `"./plugins/" + suffix + ".js"`.  The parser does not need to know the
 * value of the interpolated expression; Layer 4 evaluates it in the sandbox.
 */
function binaryPatternParts(node: unknown): { prefix: string; suffix: string } | undefined {
  if (!isNode(node) || node.type !== "BinaryExpression" || node.operator !== "+") {
    return undefined;
  }

  const parts: Array<string | undefined> = [];
  const flatten = (current: unknown): void => {
    if (isNode(current) && current.type === "BinaryExpression" && current.operator === "+") {
      flatten(current.left);
      flatten(current.right);
      return;
    }
    const literal = nodeStringValue(current);
    if (literal !== undefined) {
      parts.push(literal);
      return;
    }
    parts.push(undefined);
  };
  flatten(node);

  const firstDynamic = parts.findIndex((part) => part === undefined);
  if (firstDynamic < 0) return undefined;
  const lastDynamic =
    parts.length - 1 - [...parts].reverse().findIndex((part) => part === undefined);
  return {
    prefix: parts.slice(0, firstDynamic).every((part): part is string => part !== undefined)
      ? parts.slice(0, firstDynamic).join("")
      : "",
    suffix: parts.slice(lastDynamic + 1).every((part): part is string => part !== undefined)
      ? parts.slice(lastDynamic + 1).join("")
      : "",
  };
}

function dynamicPatternParts(node: unknown): { prefix: string; suffix: string } | undefined {
  return templateParts(node) ?? binaryPatternParts(node);
}

function walk(
  node: unknown,
  visitor: (node: AstNode, stack: AstNode[]) => void,
  stack: AstNode[] = [],
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      walk(item, visitor, stack);
    }
    return;
  }
  if (!isNode(node)) {
    return;
  }

  // The visitor consumes the current ancestor stack synchronously. Reuse one
  // mutable stack while descending instead of allocating [...stack, node] for
  // every AST node; large projects walk their ASTs in several analysis phases.
  visitor(node, stack);
  stack.push(node);
  try {
    // If this is a File node, we only want to walk into the program.
    if (node.type === "File" && (node as any).program) {
      walk((node as any).program, visitor, stack);
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "tokens" ||
        key === "comments" ||
        key === "errors" ||
        key === "extra"
      ) {
        continue;
      }
      if (Array.isArray(value) || isNode(value)) {
        walk(value, visitor, stack);
      }
    }
  } finally {
    stack.pop();
  }
}

// ---------------------------------------------------------------------------
// TypeScript namespace member analysis
// ---------------------------------------------------------------------------
// `export namespace NS { … }` is a single export whose members are the symbols
// declared inside it. Those members cannot be imported individually, so a
// member that only sibling code inside the same namespace reads is still live.
// Reporting it as unused makes `--fix` delete a symbol the namespace itself
// needs. The analysis below records every member (including nested namespace
// paths) and resolves references made from within the namespace scope.

interface NamespaceMemberDraft {
  /** Simple member name as declared, e.g. `Size`. */
  name: string;
  /** Namespace-relative dotted path, e.g. `Sizes.Size`. */
  path: string;
  /** The namespace declaration that directly declares this member. */
  owner: AstNode;
  /** Innermost declaration node, used to detect self-references. */
  declNode: AstNode;
  /** Node whose preceding JSDoc comment belongs to the member. */
  tagNode: AstNode;
  location?: Range | undefined;
  tags: string[];
  hasRefsInFile: boolean;
}

const SHADOW_FUNCTION_SCOPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassMethod",
  "ObjectMethod",
  "StaticBlock",
  "ClassStaticBlock",
]);

const SHADOW_BLOCK_SCOPES = new Set([
  "BlockStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "CatchClause",
  "SwitchCase",
]);

function tsModuleStatements(moduleNode: AstNode): AstNode[] {
  const body = moduleNode.body;
  if (!isNode(body)) return [];
  if (body.type === "TSModuleBlock") {
    return asArray(body.body).filter(isNode) as AstNode[];
  }
  return [body];
}

/**
 * Collects the direct members of a namespace, recursing into nested namespaces
 * with a dotted path prefix so `namespace NS { namespace Inner { export type
 * Deep = 1 } }` yields both `Inner` and `Inner.Deep`.
 */
function collectNamespaceMemberDrafts(
  moduleNode: AstNode,
  owner: AstNode,
  prefix: string,
  drafts: NamespaceMemberDraft[],
  sourceText: string,
): void {
  const qualify = (name: string): string => (prefix ? `${prefix}.${name}` : name);

  for (const statement of tsModuleStatements(moduleNode)) {
    let declaration: AstNode | undefined;
    if (statement.type === "ExportNamedDeclaration") {
      if (isNode(statement.source)) continue;
      declaration = isNode(statement.declaration) ? statement.declaration : undefined;
    } else if (
      statement.type === "VariableDeclaration" ||
      statement.type === "FunctionDeclaration" ||
      statement.type === "ClassDeclaration" ||
      statement.type === "TSInterfaceDeclaration" ||
      statement.type === "TSTypeAliasDeclaration" ||
      statement.type === "TSEnumDeclaration" ||
      statement.type === "TSModuleDeclaration"
    ) {
      declaration = statement;
    }
    if (!declaration) continue;

    const tagNode = statement;
    const tags = jsdocTagsBefore(sourceText, tagNode);

    const pushDraft = (name: string, idNode: AstNode | undefined, declNode: AstNode): void => {
      drafts.push({
        name,
        path: qualify(name),
        owner,
        declNode,
        tagNode,
        location: positionRange(idNode) ?? positionRange(declNode),
        tags,
        hasRefsInFile: false,
      });
    };

    if (declaration.type === "TSModuleDeclaration") {
      const nestedName = nodeIdentifierName(declaration.id);
      if (!nestedName) continue;
      pushDraft(nestedName, isNode(declaration.id) ? declaration.id : undefined, declaration);
      collectNamespaceMemberDrafts(
        declaration,
        declaration,
        qualify(nestedName),
        drafts,
        sourceText,
      );
      continue;
    }

    if (declaration.type === "VariableDeclaration") {
      for (const declarator of asArray(declaration.declarations)) {
        if (!isNode(declarator)) continue;
        for (const name of bindingNames(declarator.id)) {
          pushDraft(name, isNode(declarator.id) ? declarator.id : undefined, declarator);
        }
      }
      continue;
    }

    const id = declaration.id;
    const name = nodeIdentifierName(id);
    if (name) pushDraft(name, isNode(id) ? id : undefined, declaration);
  }
}

/**
 * Resolves references made inside a namespace to its members.
 *
 * Bare identifiers are looked up through the chain of enclosing namespaces
 * (innermost first). Qualified references keep namespace and member together,
 * so `Sizes.Size` marks both `Sizes` and `Sizes.Size`, while `[1, 2].length`
 * cannot mark a sibling member named `length`. Local bindings shadow members,
 * but their type annotations are still visited, and a member's own declaration
 * never counts as a reference to itself.
 */
function markNamespaceMemberReferences(
  rootNode: AstNode,
  namespaceName: string,
  drafts: NamespaceMemberDraft[],
): void {
  if (drafts.length === 0) return;

  const memberByPath = new Map<string, NamespaceMemberDraft>();
  for (const draft of drafts) {
    if (!memberByPath.has(draft.path)) memberByPath.set(draft.path, draft);
  }

  // Simple name -> full path, per namespace declaration that owns the member.
  const scopeIndex = new Map<AstNode, Map<string, string>>();
  const declNodePaths = new Map<AstNode, string>();
  for (const draft of drafts) {
    let index = scopeIndex.get(draft.owner);
    if (!index) {
      index = new Map<string, string>();
      scopeIndex.set(draft.owner, index);
    }
    if (!index.has(draft.name)) index.set(draft.name, draft.path);
    if (!declNodePaths.has(draft.declNode)) declNodePaths.set(draft.declNode, draft.path);
  }

  // Bindings that shadow namespace members. Hoisted bindings (`var`, function
  // declarations) apply to their whole scope; block-scoped bindings only apply
  // from their declaration onwards.
  const hoistedBindings = new Map<AstNode, Set<string>>();
  const blockBindings = new Map<AstNode, Array<{ name: string; start: number }>>();
  const addHoisted = (scope: AstNode | undefined, names: string[]): void => {
    if (!scope || names.length === 0) return;
    if (!hoistedBindings.has(scope)) hoistedBindings.set(scope, new Set());
    for (const name of names) hoistedBindings.get(scope)!.add(name);
  };
  const addBlockScoped = (scope: AstNode | undefined, names: string[], start: number): void => {
    if (!scope || names.length === 0) return;
    if (!blockBindings.has(scope)) blockBindings.set(scope, []);
    for (const name of names) blockBindings.get(scope)!.push({ name, start });
  };

  const nearestFunctionScope = (stack: AstNode[]): AstNode | undefined => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index];
      if (scope && SHADOW_FUNCTION_SCOPES.has(scope.type ?? "")) return scope;
    }
    return undefined;
  };
  const nearestVarScope = (stack: AstNode[]): AstNode | undefined => {
    const fn = nearestFunctionScope(stack);
    if (fn) return fn;
    // Without an enclosing function, a `var` hoists to the nearest real block
    // inside the namespace. Namespace-level declarations are the members
    // themselves, so they never shadow.
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index];
      if (!scope) continue;
      if (scope.type === "BlockStatement") return scope;
      if (scope.type === "TSModuleBlock") return undefined;
    }
    return undefined;
  };
  const nearestBlockScope = (stack: AstNode[]): AstNode | undefined => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index];
      if (!scope) continue;
      if (SHADOW_FUNCTION_SCOPES.has(scope.type ?? "")) return scope;
      if (SHADOW_BLOCK_SCOPES.has(scope.type ?? "")) return scope;
    }
    return undefined;
  };

  // Index shadowing bindings first; the reference pass runs on the same tree.
  walk(rootNode, (node, stack) => {
    const current = node as any;
    if (node.type === "VariableDeclarator") {
      const declaration = [...stack]
        .reverse()
        .find((ancestor) => ancestor.type === "VariableDeclaration") as any;
      const names = bindingNames(current.id);
      if (declaration?.kind === "var") addHoisted(nearestVarScope(stack), names);
      else addBlockScoped(nearestBlockScope(stack), names, node.start ?? 0);
      return;
    }
    if (node.type === "FunctionDeclaration") {
      addHoisted(nearestBlockScope(stack), bindingNames(current.id));
      addHoisted(node, [
        ...bindingNames(current.id),
        ...asArray(current.params).flatMap((parameter: any) => bindingNames(parameter)),
      ]);
      return;
    }
    if (node.type === "ClassDeclaration") {
      addBlockScoped(nearestBlockScope(stack), bindingNames(current.id), node.start ?? 0);
      return;
    }
    if (node.type === "FunctionExpression" || node.type === "ClassExpression") {
      addHoisted(node, bindingNames(current.id));
      if (node.type === "FunctionExpression") {
        addHoisted(
          node,
          asArray(current.params).flatMap((parameter: any) => bindingNames(parameter)),
        );
      }
      return;
    }
    if (node.type === "CatchClause") {
      addHoisted(node, bindingNames(current.param));
      return;
    }
    if (SHADOW_FUNCTION_SCOPES.has(node.type ?? "")) {
      addHoisted(
        node,
        asArray(current.params).flatMap((parameter: any) => bindingNames(parameter)),
      );
    }
  });

  const isShadowed = (stack: AstNode[], start: number, name: string): boolean => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index];
      if (!scope) continue;
      // Namespace-level declarations are the members themselves.
      if (scope.type === "TSModuleBlock" || scope.type === "Program" || scope.type === "File") {
        return false;
      }
      if (hoistedBindings.get(scope)?.has(name)) return true;
      const bindings = blockBindings.get(scope);
      if (bindings) {
        for (const binding of bindings) {
          if (binding.name === name && binding.start <= start) return true;
        }
      }
    }
    return false;
  };

  const resolveSimple = (name: string, namespaceChain: AstNode[]): string | undefined => {
    for (let index = namespaceChain.length - 1; index >= 0; index -= 1) {
      const scope = namespaceChain[index];
      const path = scope ? scopeIndex.get(scope)?.get(name) : undefined;
      if (path) return path;
    }
    return undefined;
  };

  /** The member declaration currently being visited, if any. */
  const activeMemberPath = (stack: AstNode[]): string | undefined => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const ancestor = stack[index];
      const path = ancestor ? declNodePaths.get(ancestor) : undefined;
      if (path) return path;
    }
    return undefined;
  };

  /** Leading non-computed property/qualified-name segments above `node`. */
  const qualifiedSegments = (node: AstNode, stack: AstNode[]): string[] => {
    const segments: string[] = [];
    let current: AstNode = node;
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const parent = stack[index];
      if (!parent) break;
      const isMember =
        (parent.type === "MemberExpression" || parent.type === "TSQualifiedName") &&
        ((parent as any).object === current || (parent as any).left === current);
      if (!isMember) break;
      if ((parent as any).computed) break;
      const propertyNode = (parent as any).property ?? (parent as any).right;
      const propertyName = nodeIdentifierName(propertyNode) ?? nodeStringValue(propertyNode);
      if (propertyName === undefined) break;
      segments.push(propertyName);
      current = parent;
    }
    return segments;
  };

  /** Non-computed property names, declaration ids and binding patterns. */
  const isBindingOrKeyPosition = (node: AstNode, parent: AstNode): boolean => {
    if (parent.type === "MemberExpression" && (parent as any).property === node) {
      return !(parent as any).computed;
    }
    if (parent.type === "TSQualifiedName" && (parent as any).right === node) return true;
    if (
      (parent.type === "Property" || parent.type === "ObjectProperty") &&
      (parent as any).key === node
    ) {
      return !(parent as any).computed;
    }
    if (
      (parent.type === "TSPropertySignature" || parent.type === "TSMethodSignature") &&
      (parent as any).key === node
    ) {
      return true;
    }
    if (parent.type === "TSTypeParameter" || parent.type === "TSTypeParameterDeclaration") {
      return true;
    }
    if (
      parent.type === "ObjectPattern" ||
      parent.type === "ArrayPattern" ||
      parent.type === "RestElement" ||
      parent.type === "AssignmentPattern"
    ) {
      return true;
    }
    if (
      parent.type === "ImportSpecifier" ||
      parent.type === "ImportDefaultSpecifier" ||
      parent.type === "ImportNamespaceSpecifier" ||
      parent.type === "ExportSpecifier"
    ) {
      return true;
    }
    return false;
  };

  const declarationIdParents = new Set([
    "VariableDeclarator",
    "FunctionDeclaration",
    "ClassDeclaration",
    "ClassExpression",
    "FunctionExpression",
    "TSInterfaceDeclaration",
    "TSTypeAliasDeclaration",
    "TSEnumDeclaration",
    "TSModuleDeclaration",
  ]);

  walk(rootNode, (node, stack) => {
    if (node.type !== "Identifier") return;
    const parent = stack[stack.length - 1];
    if (!parent) return;
    if (isBindingOrKeyPosition(node, parent)) return;
    // A declaration identifier binds a name; its type annotations are separate
    // nodes and are still visited as references.
    if ((parent as any).id === node && declarationIdParents.has(parent.type ?? "")) return;

    const name =
      typeof (node as any).name === "string" ? ((node as any).name as string) : undefined;
    if (!name) return;
    const start = typeof node.start === "number" ? node.start : 0;
    if (isShadowed(stack, start, name)) return;

    const namespaceChain = stack.filter((ancestor) => ancestor.type === "TSModuleDeclaration");

    // A reference from module scope may qualify the namespace by its own name
    // (`API.Inner.Deep`), in which case the namespace root is the base path.
    let base = resolveSimple(name, namespaceChain);
    if (!base) {
      if (namespaceChain.length === 0 && name === namespaceName) base = "";
      else return;
    }

    const active = activeMemberPath(stack);
    const paths: string[] = base ? [base] : [];
    let currentPath = base;
    for (const segment of qualifiedSegments(node, stack)) {
      const candidate = currentPath ? `${currentPath}.${segment}` : segment;
      if (!memberByPath.has(candidate)) break;
      currentPath = candidate;
      paths.push(candidate);
    }
    for (const path of paths) {
      if (path === active) continue;
      const draft = memberByPath.get(path);
      if (draft) draft.hasRefsInFile = true;
    }
  });
}

function extractAstModule(
  sourceText: string,
  file: string,
  ast: AstNode,
  parserErrors: unknown[],
): ModuleRecord {
  const exportsList: ExportRecord[] = [];
  const edges: DependencyEdge[] = [];
  // Triple-slash directives are semantic imports even though the parser
  // exposes them only as comments. Path references must keep declaration files
  // reachable; types references must count as dependency evidence.
  for (const match of sourceText.matchAll(
    /^\s*\/\/\/\s*<reference\s+(path|types)=["']([^"']+)["']\s*\/?>\s*$/gm,
  )) {
    const specifier = match[2];
    const offset = match.index ?? 0;
    if (!specifier || edges.some((edge) => edge.rawSpecifier === specifier)) continue;
    addEdge(
      edges,
      file,
      specifier,
      "import",
      { type: "TSReferenceDirective", start: offset, end: offset + match[0].length },
      ["*"],
      true,
    );
  }
  const parseDiagnostics: ParseDiagnostic[] = parserErrors.map((error) => {
    const candidate = error as { message?: unknown; loc?: { line?: unknown; column?: unknown } };
    const diagnostic: ParseDiagnostic = {
      message:
        typeof candidate.message === "string" ? candidate.message : "Recoverable parser error",
      file,
      code: "YukuParserError",
      recovered: true,
    };
    if (typeof candidate.loc?.line === "number" && typeof candidate.loc?.column === "number") {
      diagnostic.location = {
        start: { line: candidate.loc.line, column: candidate.loc.column },
        end: { line: candidate.loc.line, column: candidate.loc.column + 1 },
      };
      const excerpt = excerptAtPosition(sourceText, diagnostic.location.start);
      if (excerpt !== undefined) diagnostic.excerpt = excerpt;
    }
    return diagnostic;
  });
  let hasUnknownDynamicBoundary = false;
  let hasUnresolvedCommonJsExports = false;
  const scannedDirectories: string[] = [];
  const dynamicImportCandidates: DynamicImportCandidate[] = [];
  const localSymbolDeps = new Map<string, Set<string>>();
  const localTypeMap: Record<string, string> = {};
  const localReferences = new Set<string>();
  const createRequireAliases = new Set<string>();
  const createRequireAliasShadows = new Map<AstNode, Set<string>>();
  let topLevelRequireShadowed = false;

  walk(ast, (node, stack) => {
    const scannedNode = node as any;
    if (
      node.type === "VariableDeclarator" &&
      scannedNode.id?.type === "Identifier" &&
      isCreateRequireCall(scannedNode.init) &&
      isTopLevelModuleScope(stack)
    ) {
      createRequireAliases.add(scannedNode.id.name);
    }
  });

  // Resolve simple top-level path aliases used by directory-scanning loaders.
  // Unknown runtime values remain conservative; this handles literal path
  // segments, import.meta.dirname, and path.join/resolve calls.
  const staticPathAliases = new Map<string, string>();
  const staticPathValue = (candidate: unknown): string | undefined => {
    if (!isNode(candidate)) return undefined;
    const literal = nodeStringValue(candidate);
    if (literal !== undefined) return literal;
    if (candidate.type === "Identifier") {
      return staticPathAliases.get(nodeIdentifierName(candidate) ?? "");
    }
    if (candidate.type === "MemberExpression") {
      const object = candidate.object as any;
      const property = candidate.computed
        ? nodeStringValue(candidate.property)
        : nodeIdentifierName(candidate.property);
      if (
        property === "dirname" &&
        object?.type === "MetaProperty" &&
        nodeIdentifierName(object.meta) === "import" &&
        nodeIdentifierName(object.property) === "meta"
      ) {
        return path.dirname(file);
      }
      return undefined;
    }
    if (candidate.type === "CallExpression") {
      const callee = candidate.callee as any;
      const method =
        callee?.type === "MemberExpression"
          ? nodeIdentifierName(callee.property)
          : nodeIdentifierName(callee);
      if (method !== "resolve" && method !== "join") return undefined;
      const args = asArray(candidate.arguments).map((argument) => staticPathValue(argument));
      if (args.length === 0 || args.some((argument) => argument === undefined)) return undefined;
      return method === "resolve"
        ? path.resolve(...(args as string[]))
        : path.join(...(args as string[]));
    }
    return undefined;
  };
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    walk(ast, (node, stack) => {
      const declarator = node as any;
      if (
        node.type !== "VariableDeclarator" ||
        !isTopLevelModuleScope(stack) ||
        !isNode(declarator.id) ||
        declarator.id.type !== "Identifier"
      )
        return;
      const name = nodeIdentifierName(declarator.id);
      const value = staticPathValue(declarator.init);
      if (name && value !== undefined && staticPathAliases.get(name) !== value) {
        staticPathAliases.set(name, value);
        changed = true;
      }
    });
    if (!changed) break;
  }
  // Pre-index lexical declarations so same-named locals do not count as reads
  // of module-level exports or imported bindings.
  const scopeBindings = new Map<AstNode, Set<string>>();
  const addScopeBindings = (scope: AstNode | undefined, names: string[]) => {
    if (!scope || names.length === 0) return;
    if (!scopeBindings.has(scope)) scopeBindings.set(scope, new Set());
    for (const name of names) scopeBindings.get(scope)!.add(name);
  };
  const functionScopeTypes = new Set([
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ClassMethod",
    "ObjectMethod",
  ]);
  const blockScopeTypes = new Set([
    "BlockStatement",
    "ForStatement",
    "ForInStatement",
    "ForOfStatement",
    "CatchClause",
  ]);
  const nearestScope = (stack: AstNode[], includeBlocks: boolean): AstNode | undefined =>
    [...stack]
      .reverse()
      .find(
        (ancestor) =>
          ancestor.type === "Program" ||
          functionScopeTypes.has(ancestor.type ?? "") ||
          (includeBlocks && blockScopeTypes.has(ancestor.type ?? "")),
      );
  walk(ast, (node, stack) => {
    const current = node as any;
    if (node.type === "VariableDeclarator") {
      const declaration = [...stack]
        .reverse()
        .find((ancestor) => ancestor.type === "VariableDeclaration") as any;
      addScopeBindings(nearestScope(stack, declaration?.kind !== "var"), bindingNames(current.id));
    } else if (node.type === "ImportDeclaration") {
      addScopeBindings(
        nearestScope(stack, false),
        asArray(current.specifiers).flatMap((specifier: any) => bindingNames(specifier.local)),
      );
    } else if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
      addScopeBindings(nearestScope(stack, true), bindingNames(current.id));
      if (node.type === "FunctionDeclaration") {
        addScopeBindings(node, bindingNames(current.id));
        addScopeBindings(
          node,
          asArray(current.params).flatMap((parameter: any) => bindingNames(parameter)),
        );
      }
    } else if (functionScopeTypes.has(node.type ?? "")) {
      addScopeBindings(
        node,
        asArray(current.params).flatMap((parameter: any) => bindingNames(parameter)),
      );
      if (node.type === "FunctionExpression") addScopeBindings(node, bindingNames(current.id));
    } else if (node.type === "CatchClause") {
      addScopeBindings(node, bindingNames(current.param));
    }
  });
  const referencedModuleBindings = new Set<string>();
  const exportedLocals = new Set<string>();
  const hasLexicalShadow = (stack: AstNode[], name: string): boolean => {
    // Resolve the nearest binding along the active lexical path rather than
    // asking whether any pre-indexed ancestor happens to contain this name.
    // let/const bindings shadow their entire block (including their TDZ and
    // initializer); parameter defaults do not include the function body scope.
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const scope = stack[index];
      if (!scope) continue;
      if (scope.type === "Program" || scope.type === "File") return false;
      if (scopeBindings.get(scope)?.has(name)) return true;
    }
    return false;
  };

  const getActiveDeclaration = (s: AstNode[]) => {
    for (let i = s.length - 1; i >= 0; i--) {
      const n = s[i];
      if (!n) continue;
      if (
        n.type === "FunctionDeclaration" ||
        n.type === "ClassDeclaration" ||
        n.type === "TSInterfaceDeclaration" ||
        n.type === "TSTypeAliasDeclaration" ||
        n.type === "TSEnumDeclaration"
      ) {
        return nodeIdentifierName(n.id);
      }
      if (n.type === "VariableDeclarator") {
        const names = bindingNames(n.id);
        return names[0];
      }
    }
    return undefined;
  };

  walk(ast, (node, stack) => {
    // Compatibility: Map Yuku attached comments to leadingComments/trailingComments
    const yukuNode = node as any;

    // Track local variable and function-parameter types from annotations.
    // Member analysis uses this map to associate `value.userId` with the
    // exported type of `value`, including when the value is a local parameter.
    const recordTypeAnnotation = (identifier: any) => {
      if (!identifier || identifier.type !== "Identifier") return;
      const annotation = identifier.typeAnnotation;
      if (
        annotation?.type !== "TSTypeAnnotation" ||
        annotation.typeAnnotation?.type !== "TSTypeReference"
      )
        return;
      const typeName = nodeIdentifierName(annotation.typeAnnotation.typeName);
      if (typeName) localTypeMap[identifier.name] = typeName;
    };

    if (node.type === "VariableDeclarator") {
      recordTypeAnnotation(yukuNode.id);
      if (yukuNode.id?.type === "Identifier" && yukuNode.id.name === "require") {
        topLevelRequireShadowed = stack.every(
          (ancestor) => ancestor.type === "Program" || ancestor.type === "File",
        );
      }
      if (
        yukuNode.id?.type === "Identifier" &&
        createRequireAliases.has(yukuNode.id.name) &&
        !isCreateRequireCall(yukuNode.init)
      ) {
        const scope = [...stack]
          .reverse()
          .find((ancestor) => isFunctionScope(ancestor) || ancestor.type === "BlockStatement");
        if (scope) {
          if (!createRequireAliasShadows.has(scope))
            createRequireAliasShadows.set(scope, new Set());
          createRequireAliasShadows.get(scope)!.add(yukuNode.id.name);
        }
      }
    }

    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      for (const parameter of yukuNode.params ?? []) {
        recordTypeAnnotation(parameter);
        if (parameter?.type === "Identifier" && createRequireAliases.has(parameter.name)) {
          if (!createRequireAliasShadows.has(node)) createRequireAliasShadows.set(node, new Set());
          createRequireAliasShadows.get(node)!.add(parameter.name);
        }
      }
    }

    if (Array.isArray(yukuNode.comments)) {
      yukuNode.leadingComments = yukuNode.comments
        .filter((c: any) => c.position === "before")
        .map((c: any) => ({
          type: c.type === "Line" ? "CommentLine" : "CommentBlock",
          value: c.value,
        }));
      yukuNode.trailingComments = yukuNode.comments
        .filter((c: any) => c.position === "after")
        .map((c: any) => ({
          type: c.type === "Line" ? "CommentLine" : "CommentBlock",
          value: c.value,
        }));
    }

    // Fix 3: Track local references
    if (node.type === "Identifier" || node.type === "JSXIdentifier") {
      const parent = stack[stack.length - 1];
      if (parent) {
        let isRef =
          node.type === "Identifier" ||
          ((parent.type === "JSXOpeningElement" || parent.type === "JSXClosingElement") &&
            (parent as any).name === node) ||
          (parent.type === "JSXMemberExpression" && (parent as any).object === node);
        // Definitions/Names of exports are NOT references to other symbols

        if (
          parent.type === "ExportSpecifier" &&
          (parent.local === node || parent.exported === node)
        ) {
          if (parent.local === node && typeof node.name === "string") {
            exportedLocals.add(node.name);
          }
          isRef = false;
        }
        if (parent.type === "ExportDefaultDeclaration" && parent.declaration === node)
          isRef = false;
        if (
          parent.type === "ImportSpecifier" ||
          parent.type === "ImportDefaultSpecifier" ||
          parent.type === "ImportNamespaceSpecifier"
        )
          isRef = false;

        // Property keys are not references to top-level symbols
        if (parent.type === "MemberExpression" && parent.property === node && !parent.computed)
          isRef = false;
        if (parent.type === "ObjectProperty" && parent.key === node && !parent.computed)
          isRef = false;
        if (parent.type === "TSPropertySignature" && parent.key === node) isRef = false;
        if (parent.type === "TSMethodSignature" && parent.key === node) isRef = false;

        // Definitions are NOT references to the symbol itself
        if (
          (parent.type === "FunctionDeclaration" ||
            parent.type === "ClassDeclaration" ||
            parent.type === "TSInterfaceDeclaration" ||
            parent.type === "TSTypeAliasDeclaration" ||
            parent.type === "TSEnumDeclaration" ||
            parent.type === "VariableDeclarator") &&
          parent.id === node
        )
          isRef = false;

        if (isRef) {
          const active = getActiveDeclaration(stack);
          if (active) {
            if (active !== node.name) {
              if (!localSymbolDeps.has(active)) localSymbolDeps.set(active, new Set());
              localSymbolDeps.get(active)!.add(node.name as string);
            }
          } else {
            // Top-level usage (code not inside a function/class)
            // Use empty string as the key for top-level references
            if (!localSymbolDeps.has("")) localSymbolDeps.set("", new Set());
            localSymbolDeps.get("")!.add(node.name as string);
          }
          const name = node.name as string;
          const isShadowed = hasLexicalShadow(stack, name);
          if (!isShadowed) {
            localReferences.add(name);
            referencedModuleBindings.add(name);
          }
          if (parent.type === "ExportSpecifier" && parent.local === node) {
            exportedLocals.add(name);
          }
        }
      }
    }

    if (node.type === "ImportDeclaration") {
      const specifier = nodeStringValue(node.source);
      if (specifier) {
        const specifiers = asArray(node.specifiers);
        const isTypeOnly =
          node.importKind === "type" ||
          (specifiers.length > 0 &&
            specifiers.every((item) => (item as any)?.importKind === "type"));
        const bindings = importSpecifierBindings(specifiers);
        addEdge(
          edges,
          file,
          specifier,
          "import",
          node,
          bindings.names,
          isTypeOnly,
          undefined,
          bindings.locals,
        );
      }
      return;
    }

    if (node.type === "ExportNamedDeclaration") {
      if (stack.some((ancestor) => ancestor.type === "TSModuleBlock")) return;
      const specifier = nodeStringValue(node.source);
      if (specifier) {
        const specifiers = asArray(node.specifiers);
        const isTypeOnly =
          node.exportKind === "type" ||
          (specifiers.length > 0 &&
            specifiers.every((item) => (item as any)?.exportKind === "type"));
        const localNames: string[] = [];
        for (const spec of specifiers) {
          if (isNode(spec) && spec.type === "ExportSpecifier") {
            const localName = propertyKeyName(spec.local || spec.exported) ?? "*";
            const exportedName = propertyKeyName(spec.exported) ?? "*";
            const specifierIsTypeOnly =
              node.exportKind === "type" || (spec as any).exportKind === "type";
            localNames.push(localName);
            addExport(exportsList, exportedName, node, spec.exported as AstNode, {
              name: localName,
              isReExport: true,
              isTypeOnly: specifierIsTypeOnly,
            });
          } else if (isNode(spec) && spec.type === "ExportNamespaceSpecifier") {
            const exportedName = propertyKeyName(spec.exported) ?? "*";
            localNames.push("*");
            addExport(exportsList, exportedName, node, spec.exported as AstNode, {
              name: "*",
              isReExport: true,
              isWildcard: true,
              isTypeOnly: isTypeOnly,
            });
          }
        }
        addEdge(
          edges,
          file,
          specifier,
          "export-from",
          node,
          localNames,
          isTypeOnly,
          undefined,
          [],
          jsdocTagsBefore(sourceText, node),
        );
      } else if (isNode(node.declaration)) {
        const declaration = node.declaration;
        if (declaration.type === "TSModuleDeclaration" && nodeIdentifierName(declaration.id)) {
          // Collect every member (including nested namespace paths) and resolve
          // references made from within the namespace scope, so a member that a
          // sibling uses is never reported as unused.
          const drafts: NamespaceMemberDraft[] = [];
          collectNamespaceMemberDrafts(declaration, declaration, "", drafts, sourceText);
          markNamespaceMemberReferences(ast, nodeIdentifierName(declaration.id)!, drafts);
          // Overload signatures share one member; the first draft carries the
          // reference flag, so the list keeps that entry only.
          const seenMembers = new Set<string>();
          const members: ExportMember[] = [];
          for (const draft of drafts) {
            if (seenMembers.has(draft.path)) continue;
            seenMembers.add(draft.path);
            members.push({
              name: draft.name,
              path: draft.path,
              ...(draft.location && { location: draft.location }),
              tags: draft.tags,
              ...(draft.hasRefsInFile && { hasRefsInFile: true }),
            });
          }
          addExport(
            exportsList,
            nodeIdentifierName(declaration.id)!,
            node,
            declaration.id as AstNode,
            members.length > 0 ? { members } : {},
          );
        } else if (
          (declaration.type === "FunctionDeclaration" ||
            declaration.type === "ClassDeclaration" ||
            declaration.type === "TSInterfaceDeclaration" ||
            declaration.type === "TSTypeAliasDeclaration" ||
            declaration.type === "TSEnumDeclaration") &&
          nodeIdentifierName(declaration.id)
        ) {
          // TSInterfaceDeclaration and TSTypeAliasDeclaration are pure type constructs erased
          // at compile time.
          // TSEnumDeclaration: 'const enum' is erased/inlined, but regular 'enum' emits a
          // runtime IIFE object. We only mark it as type-only if it's a 'const enum'.
          const isType =
            declaration.type === "TSInterfaceDeclaration" ||
            declaration.type === "TSTypeAliasDeclaration" ||
            (declaration.type === "TSEnumDeclaration" && (declaration as any).const === true) ||
            node.exportKind === "type";

          // Member Extraction for Enums, Interfaces, and Classes
          const members: any[] = [];
          const decl = declaration as any;
          if (decl.type === "TSEnumDeclaration") {
            const enumMembers = decl.members || decl.body?.members || [];
            for (const member of asArray(enumMembers)) {
              const m = member as any;
              const name = nodeIdentifierName(m.id) || nodeStringValue(m.id);
              if (name)
                members.push({
                  name,
                  location: positionRange(m),
                  tags: jsdocTagsBefore(sourceText, m),
                });
            }
          } else if (decl.type === "TSInterfaceDeclaration") {
            const body = decl.body?.body || [];
            for (const member of asArray(body)) {
              const m = member as any;
              const name = nodeIdentifierName(m.key) || nodeStringValue(m.key);
              if (name)
                members.push({
                  name,
                  location: positionRange(m),
                  tags: jsdocTagsBefore(sourceText, m),
                });
            }
          } else if (decl.type === "ClassDeclaration") {
            const body = decl.body?.body || [];
            for (const member of asArray(body)) {
              const m = member as any;
              if (
                m.type === "MethodDefinition" ||
                m.type === "PropertyDefinition" ||
                m.type === "ClassProperty" ||
                m.type === "ClassMethod"
              ) {
                const name = nodeIdentifierName(m.key) || nodeStringValue(m.key);
                if (name && name !== "constructor")
                  members.push({
                    name,
                    location: positionRange(m),
                    tags: jsdocTagsBefore(sourceText, m),
                  });
              }
            }
          }

          addExport(
            exportsList,
            nodeIdentifierName(decl.id) ?? "unknown",
            node,
            decl.id as AstNode,
            {
              isTypeOnly: isType,
              members: members.length > 0 ? members : undefined,
            } as any,
          );
        } else if (declaration.type === "VariableDeclaration") {
          for (const declarator of asArray(declaration.declarations)) {
            if (isNode(declarator)) {
              for (const name of bindingNames(declarator.id)) {
                addExport(exportsList, name, node, declarator.id as AstNode, {
                  isTypeOnly: node.exportKind === "type",
                });
              }
            }
          }
        }
      } else {
        for (const exportedName of exportSpecifierNames(asArray(node.specifiers))) {
          addExport(exportsList, exportedName, node, undefined, {
            isTypeOnly: node.exportKind === "type",
          });
        }
      }
      return;
    }

    if (node.type === "ExportDefaultDeclaration") {
      addExport(exportsList, "default", node, undefined, {
        name: "default",
        isDefault: true,
        isTypeOnly: node.exportKind === "type",
      });
      return;
    }

    if (node.type === "ExportAllDeclaration") {
      const specifier = nodeStringValue(node.source);
      if (specifier) {
        addEdge(
          edges,
          file,
          specifier,
          "export-all",
          node,
          ["*"],
          node.exportKind === "type",
          undefined,
          [],
          jsdocTagsBefore(sourceText, node),
        );
        const namespaceName = propertyKeyName(node.exported);
        addExport(exportsList, namespaceName ?? "*", node, node.exported as AstNode, {
          name: "*",
          isReExport: true,
          isWildcard: true,
          isTypeOnly: node.exportKind === "type",
        });
      }
      return;
    }

    const isAliasedCreateRequire =
      node.type === "CallExpression" &&
      isNode(node.callee) &&
      node.callee.type === "Identifier" &&
      createRequireAliases.has(String((node.callee as any).name ?? "")) &&
      !stack.some((scope) =>
        createRequireAliasShadows.get(scope)?.has(String((node.callee as any).name ?? "")),
      );
    if (
      ((isRequireCall(node) || isRequireResolveCall(node)) &&
        !isShadowedRequire(stack, topLevelRequireShadowed)) ||
      isAliasedCreateRequire
    ) {
      const specifier = nodeStringValue(asArray(node.arguments)[0]);
      if (specifier) {
        let importedNames = ["*"];
        let importedLocals: string[] = [];
        const declaration = [...stack]
          .reverse()
          .find((ancestor) => ancestor.type === "VariableDeclarator") as any;
        if (declaration?.id?.type === "ObjectPattern") {
          importedNames = [];
          for (const property of asArray(declaration.id.properties)) {
            if (!isNode(property) || property.type === "RestElement") continue;
            const name = propertyKeyName(property.key);
            const local = nodeIdentifierName(property.value) ?? name;
            if (name) {
              importedNames.push(name);
              if (local) importedLocals.push(local);
            }
          }
          if (importedNames.length === 0) importedNames = ["*"];
        }
        addEdge(
          edges,
          file,
          specifier,
          "require",
          node,
          importedNames,
          false,
          undefined,
          importedLocals,
        );
      } else {
        const parts = dynamicPatternParts(asArray(node.arguments)[0]);
        if (parts) {
          edges.push({
            source: file,
            rawSpecifier: `${parts.prefix}${"${…}"}${parts.suffix}`,
            kind: "dynamic-pattern",
            importedNames: ["*"],
            resolution: "unknown",
            dynamicPattern: {
              prefix: parts.prefix,
              suffix: parts.suffix,
              baseDirectory: "",
              candidates: [],
            },
          });
        } else {
          hasUnknownDynamicBoundary = true;
        }
      }
      return;
    }

    if (isDynamicImportCall(node)) {
      const argument = dynamicArgument(node);
      let literal = nodeStringValue(argument) ?? staticLoaderSpecifier(argument);

      // Handle pathToFileURL(path.join(...)).href
      if (
        !literal &&
        isNode(argument) &&
        argument.type === "MemberExpression" &&
        nodeIdentifierName(argument.property) === "href"
      ) {
        const obj = argument.object;
        if (
          isNode(obj) &&
          obj.type === "CallExpression" &&
          nodeIdentifierName(obj.callee) === "pathToFileURL"
        ) {
          literal = nodeStringValue(asArray(obj.arguments)[0]);
          // Even if it's still not a literal, templateParts might handle the inner call
        }
      }

      if (literal) {
        addEdge(edges, file, literal, "dynamic-literal", node, ["*"]);
      } else {
        const parts =
          dynamicPatternParts(argument) ||
          (isNode(argument) &&
          argument.type === "CallExpression" &&
          nodeIdentifierName(argument.callee) === "pathToFileURL"
            ? dynamicPatternParts(asArray(argument.arguments)[0])
            : undefined);
        if (parts) {
          const edge: DependencyEdge = {
            source: file,
            rawSpecifier: `${parts.prefix}${"${…}"}${parts.suffix}`,
            kind: "dynamic-pattern",
            importedNames: ["*"],
            resolution: "unknown",
            dynamicPattern: {
              prefix: parts.prefix,
              suffix: parts.suffix,
              baseDirectory: "", // Would need proper calculation
              candidates: [],
            },
          };
          const location = positionRange(node);
          if (location) edge.location = location;
          edges.push(edge);
        }

        // Even if it's a pattern, we add it to dynamicImportCandidates so Layer 4
        // can try to resolve it more precisely if possible.
        {
          hasUnknownDynamicBoundary = true;
          const expressionText = sourceText.slice(node.start as number, node.end as number);
          const location = positionRange(node);
          if (location) {
            // Find the containing function or block to capture local variables
            let contextCode = "";
            const reversedStack = [...stack].reverse();
            const scopeNode = reversedStack.find(
              (n) =>
                n.type === "FunctionDeclaration" ||
                n.type === "FunctionExpression" ||
                n.type === "ArrowFunctionExpression" ||
                n.type === "ClassMethod" ||
                n.type === "ObjectMethod",
            );

            // ── TEMPLATE-STRING LOOP FIX ──────────────────────────────────────
            // When the dynamic import lives inside a forEach/map/filter callback
            // (i.e. the immediate scopeNode is an ArrowFunctionExpression/
            // FunctionExpression whose parent is a .forEach/.map call), the
            // callback parameter (e.g. `file`) is a loop variable whose value
            // is never assigned inside the callback body.  QuickJS would
            // evaluate the template with `file === undefined` and produce a
            // useless `./plugins/undefined` path.
            //
            // Fix: detect this pattern and capture the *outer* enclosing scope
            // (the block that contains the forEach call and the array
            // declaration) as the context body.  We also record the loop
            // variable names so Layer 4 can rewrite the simulation to iterate
            // over the mocked file list instead of running once with undefined.
            let loopVariableNames: string[] = [];
            let effectiveScopeNode = scopeNode;

            if (
              scopeNode &&
              (scopeNode.type === "ArrowFunctionExpression" ||
                scopeNode.type === "FunctionExpression")
            ) {
              // Check whether this function is the callback of a .forEach/.map/.filter call
              const scopeIndex = reversedStack.indexOf(scopeNode);
              const parentCallExpr = scopeIndex >= 0 ? reversedStack[scopeIndex + 1] : undefined;
              if (parentCallExpr && parentCallExpr.type === "CallExpression") {
                const callee = (parentCallExpr as any).callee;
                const isIteratorCallback =
                  callee?.type === "MemberExpression" &&
                  [
                    "forEach",
                    "map",
                    "filter",
                    "flatMap",
                    "reduce",
                    "some",
                    "every",
                    "find",
                  ].includes(callee.property?.name ?? "");
                if (isIteratorCallback) {
                  // Collect the parameter names of the callback (the loop variables)
                  const params = (scopeNode as any).params as unknown[];
                  if (Array.isArray(params)) {
                    loopVariableNames = params.flatMap((p) => bindingNames(p as AstNode));
                  }
                  // Walk up to the next enclosing function/block to get the outer scope
                  const outerScope = reversedStack
                    .slice(scopeIndex + 1)
                    .find(
                      (n) =>
                        n.type === "FunctionDeclaration" ||
                        n.type === "FunctionExpression" ||
                        n.type === "ArrowFunctionExpression" ||
                        n.type === "ClassMethod" ||
                        n.type === "ObjectMethod" ||
                        n.type === "Program",
                    );
                  if (outerScope) {
                    effectiveScopeNode = outerScope;
                  }
                }
              }
            }

            // IMPROVEMENT: Capture both the top-level definitions and the specific
            // function body to ensure variables from outer scopes are available
            // AND the import logic is actually executed.
            let topLevelCode = "";
            const program = stack[0] as any;
            if (program && program.type === "File" && program.program) {
              const topNodes = asArray(program.program.body);
              // Preserve declarations and top-level executable statements that
              // establish values used by the dynamic import. In particular,
              // `let suffix; suffix = "plugin"; import(...)` must keep the
              // assignment; declarations alone would evaluate suffix as undefined.
              topLevelCode = topNodes
                .filter(
                  (n: any) =>
                    n.type === "VariableDeclaration" ||
                    n.type === "FunctionDeclaration" ||
                    n.type === "ExportNamedDeclaration" ||
                    n.type === "ExportDefaultDeclaration" ||
                    n.type === "ExpressionStatement",
                )
                .map((n: any) => sourceText.slice(n.start, n.end))
                .join("\n");
            }

            let bodyCode = "";

            const activeScopeNode = effectiveScopeNode;
            if (activeScopeNode && isNode(activeScopeNode.body)) {
              const body = activeScopeNode.body as any;
              const start = body.start;
              if (typeof start === "number" && typeof node.start === "number") {
                const bStart = (body.type === "BlockStatement" ? start + 1 : start) as number;
                const bEnd = (body.end as number) - (body.type === "BlockStatement" ? 1 : 0);
                bodyCode = sourceText.slice(bStart, bEnd);

                // Prepend parameters of the outer scope (not the forEach callback)
                const params = (activeScopeNode as any).params;
                if (Array.isArray(params)) {
                  const paramNames = params.flatMap((p) => bindingNames(p));
                  if (paramNames.length > 0) {
                    bodyCode = `var ${paramNames.join(", ")};\n${bodyCode}`;
                  }
                }
              }
            } else if (activeScopeNode && activeScopeNode.type === "Program") {
              // Top-level module scope: the topLevelCode already covers it
              bodyCode = "";
            }

            // Attach loop variable metadata so Layer 4 knows which identifiers
            // inside the template literal are iteration variables and must be
            // replaced with a for-of loop over the mocked directory listing.
            const loopVarHint =
              loopVariableNames.length > 0
                ? `\n// __optiprune_loop_vars__: ${loopVariableNames.join(",")}`
                : "";

            contextCode = `${topLevelCode}\n\n// --- Function Body ---\n${bodyCode || expressionText}${loopVarHint}`;

            dynamicImportCandidates.push({
              file,
              line: location.start.line,
              column: location.start.column,
              expression: expressionText,
              contextCode: contextCode,
            });
          }
          if (!parts) {
            addEdge(
              edges,
              file,
              "<unknown dynamic import>",
              "unknown-dynamic",
              node,
              ["*"],
              false,
              expressionText,
            );
          }
        }
      }
      return;
    }

    if (node.type === "NewExpression" && nodeIdentifierName(node.callee) === "Worker") {
      const specifier = staticLoaderSpecifier(asArray(node.arguments)[0]);
      if (specifier) addEdge(edges, file, specifier, "dynamic-literal", node, ["*"]);
      return;
    }

    // Detect readdir / readdirSync / fs.promises.readdir with smarter path resolution
    if (node.type === "CallExpression") {
      const callee = node.callee as any;
      // Match: readdir(...), readdirSync(...), fs.readdir(...), fs.readdirSync(...),
      //        fs.promises.readdir(...), promises.readdir(...)
      const isReaddir =
        (callee.type === "Identifier" &&
          (callee.name === "readdir" || callee.name === "readdirSync")) ||
        (callee.type === "MemberExpression" &&
          (callee.property?.name === "readdir" || callee.property?.name === "readdirSync")) ||
        // fs.promises.readdir
        (callee.type === "MemberExpression" &&
          isNode(callee.object) &&
          callee.object.type === "MemberExpression" &&
          (callee.property?.name === "readdir" || callee.property?.name === "readdirSync"));

      if (isReaddir) {
        const arg = asArray(node.arguments)[0] as any;
        let dir = nodeStringValue(arg) ?? staticPathValue(arg);

        // Handle path.join(__dirname, 'plugins') or path.resolve(..., 'dir') or similar
        if (!dir && arg?.type === "CallExpression") {
          const methodName = arg.callee?.property?.name ?? arg.callee?.name;
          if (methodName === "join" || methodName === "resolve") {
            const joinArgs = asArray(arg.arguments);
            // Collect all string literal segments (skip __dirname / __filename / variables)
            const stringParts = joinArgs
              .map((a: unknown) => nodeStringValue(a))
              .filter((s): s is string => s !== undefined && !s.startsWith("/"));
            if (stringParts.length > 0) {
              // Use the relative sub-path formed by the string literals
              dir = stringParts.join("/");
            }
          }
        }

        if (dir) {
          scannedDirectories.push(
            path.isAbsolute(dir) ? path.relative(path.dirname(file), dir) : dir,
          );
        } else {
          // If we can't resolve the directory but it's a variable,
          // we mark it as a potential dynamic scan boundary.
          hasUnknownDynamicBoundary = true;
        }
      }
    }

    if (
      node.type === "AssignmentExpression" &&
      isNode(node.left) &&
      node.left.type === "MemberExpression"
    ) {
      const objectName = nodeIdentifierName(node.left.object);
      const property = node.left.computed
        ? propertyKeyName(node.left.property)
        : nodeIdentifierName(node.left.property);
      if (objectName === "exports" && property) {
        addExport(exportsList, property, node);
      } else if (objectName === "exports") {
        hasUnresolvedCommonJsExports = true;
      } else if (objectName === "module" && property === "exports") {
        hasUnresolvedCommonJsExports = true;
      } else if (isNode(node.left.object) && node.left.object.type === "MemberExpression") {
        const moduleName = nodeIdentifierName(node.left.object.object);
        const moduleProperty = nodeIdentifierName(node.left.object.property);
        if (moduleName === "module" && moduleProperty === "exports" && property) {
          addExport(exportsList, property, node);
        }
      } else if ((node.left as any).name === "exports") {
        hasUnresolvedCommonJsExports = true;
      }
    }
  });

  // An import only proves a named export is used when its local binding is
  // actually read (or re-exported). Keep module dependency edges intact.
  for (const edge of edges) {
    if ((edge.kind !== "import" && edge.kind !== "require") || !edge.importedLocals?.length) {
      continue;
    }
    const keepIndexes = edge.importedLocals
      .map((local, index) => ({ local, index }))
      .filter(({ local }) => referencedModuleBindings.has(local) || exportedLocals.has(local));
    edge.importedNames = keepIndexes.map(({ index }) => edge.importedNames[index] ?? "*");
    edge.importedLocals = keepIndexes.map(({ local }) => local);
  }

  // Attach local references to exports
  for (const exp of exportsList) {
    const deps = localSymbolDeps.get(exp.name);
    if (deps) {
      exp.localReferences = Array.from(deps);
    }
  }

  const localSymbolMap: Record<string, string[]> = {};
  for (const [name, deps] of localSymbolDeps.entries()) {
    localSymbolMap[name] = Array.from(deps);
  }

  const module: ModuleRecord = {
    id: file,
    relativePath: file,
    parseStatus: parserErrors.length > 0 ? "recovered" : "parsed",
    parseDiagnostics,
    ast,
    sourceText,
    exports: exportsList,
    edges,
    hasUnknownDynamicBoundary,
    hasParseError: parserErrors.length > 0,
    hasUnresolvedCommonJsExports,
    scannedDirectories,
    dynamicImportCandidates,
    localSymbolMap,
    localTypeMap,
    localReferences: Array.from(localReferences),
  };
  return module;
}

function fallbackExports(sourceText: string, file: string): ExportRecord[] {
  const found: ExportRecord[] = [];
  const regex =
    /\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)|\bexport\s+default\b|\bexport\s*\{([^}]+)\}/g;
  for (const match of sourceText.matchAll(regex)) {
    const location = locationAtOffset(sourceText, match.index ?? 0);
    if (match[1]) {
      found.push({
        name: match[1],
        exportedAs: match[1],
        isDefault: false,
        isReExport: false,
        isWildcard: false,
        location,
      });
    } else if (match[0].includes("export default")) {
      found.push({
        name: "default",
        exportedAs: "default",
        isDefault: true,
        isReExport: false,
        isWildcard: false,
        location,
      });
    } else if (match[2]) {
      for (const part of match[2].split(",")) {
        const exportedAs = part
          .trim()
          .split(/\s+as\s+/i)
          .at(-1)
          ?.trim();
        if (exportedAs) {
          found.push({
            name: exportedAs,
            exportedAs,
            isDefault: exportedAs === "default",
            isReExport: false,
            isWildcard: false,
            location,
          });
        }
      }
    }
  }
  return found;
}
function fallbackEdges(sourceText: string, file: string): DependencyEdge[] {
  const edges: DependencyEdge[] = [];

  // 1. Detailed Import Pattern: import { a, b as c } from '...'
  const detailedImportRegex =
    /\bimport\s+(?:\{([^}]+)\}|([a-zA-Z_$][\w$]*)(?:\s*,\s*\{([^}]+)\})?|\*\s+as\s+([a-zA-Z_$][\w$]*))\s+from\s+["']([^"'\n]+)["']/g;
  for (const match of sourceText.matchAll(detailedImportRegex)) {
    const namedImports = match[1] || match[3];
    const defaultImport = match[2];
    const namespaceImport = match[4];
    const specifier = match[5];

    if (specifier) {
      const names: string[] = [];
      if (namespaceImport) names.push("*");
      if (defaultImport) names.push("default");
      if (namedImports) {
        namedImports.split(",").forEach((n) => {
          const parts = n.trim().split(/\s+as\s+/i);
          const imported = parts[0]?.trim();
          if (imported) names.push(imported);
        });
      }

      edges.push({
        source: file,
        rawSpecifier: specifier,
        kind: "import",
        importedNames: names.length > 0 ? names : ["*"],
        resolution: "unknown",
        location: locationAtOffset(sourceText, match.index ?? 0),
      });
    }
  }

  // 2. Simple/Other Patterns
  const patterns: Array<{ regex: RegExp; kind: DependencyEdge["kind"] }> = [
    { regex: /\bimport\s+["']([^"'\n]+)["']/g, kind: "import" }, // side-effect import
    { regex: /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"'\n]+)["']/g, kind: "export-from" },
    { regex: /\brequire(?:\.resolve)?\s*\(\s*["']([^"'\n]+)["']\s*\)/g, kind: "require" },
    { regex: /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g, kind: "dynamic-literal" },
  ];
  for (const { regex, kind } of patterns) {
    for (const match of sourceText.matchAll(regex)) {
      const specifier = match[1];
      if (
        specifier &&
        !edges.some(
          (e) =>
            e.rawSpecifier === specifier &&
            e.location?.start.line === locationAtOffset(sourceText, match.index ?? 0).start.line,
        )
      ) {
        edges.push({
          source: file,
          rawSpecifier: specifier,
          kind,
          importedNames: ["*"],
          resolution: "unknown",
          location: locationAtOffset(sourceText, match.index ?? 0),
        });
      }
    }
  }
  for (const match of sourceText.matchAll(/\bimport\s*\(\s*`([^`]*)`\s*\)/g)) {
    const raw = match[1] ?? "";
    const expressionIndex = raw.indexOf("${");
    const closeIndex = raw.lastIndexOf("}");
    if (expressionIndex >= 0 && closeIndex > expressionIndex) {
      edges.push({
        source: file,
        rawSpecifier: `${raw.slice(0, expressionIndex)}${"${…}"}${raw.slice(closeIndex + 1)}`,
        kind: "dynamic-pattern",
        importedNames: ["*"],
        resolution: "unknown",
        location: locationAtOffset(sourceText, match.index ?? 0),
      });
    }
  }
  return edges;
}

function isStylesheetPath(filePath: string): boolean {
  return /\.(?:css|scss|sass|less|styl|stylus)$/i.test(filePath);
}

function parseStylesheetModule(sourceText: string, file: string): ModuleRecord {
  const edges: DependencyEdge[] = [];
  const seenOffsets = new Set<number>();

  // CSS, Sass, Less, and Stylus support quoted imports. CSS url(...) imports
  // are included, while ordinary asset URLs are intentionally ignored so
  // fonts and images do not become false unresolved-import findings.
  const quotedImport = /@(?:import|use|forward)\s+(?:(?:url\(\s*)?)["']([^"']+)["']\s*\)?/gi;
  for (const match of sourceText.matchAll(quotedImport)) {
    const specifier = match[1];
    const offset = match.index ?? 0;
    if (!specifier || seenOffsets.has(offset)) continue;
    seenOffsets.add(offset);
    edges.push({
      source: file,
      rawSpecifier: specifier,
      kind: "import",
      importedNames: ["*"],
      resolution: "unknown",
      location: locationAtOffset(sourceText, offset),
    });
  }

  const unquotedUrlImport = /@(?:import|use|forward)\s+url\(\s*([^'"\s)]+)\s*\)/gi;
  for (const match of sourceText.matchAll(unquotedUrlImport)) {
    const specifier = match[1];
    const offset = match.index ?? 0;
    if (!specifier || seenOffsets.has(offset)) continue;
    seenOffsets.add(offset);
    edges.push({
      source: file,
      rawSpecifier: specifier,
      kind: "import",
      importedNames: ["*"],
      resolution: "unknown",
      location: locationAtOffset(sourceText, offset),
    });
  }

  return {
    id: file,
    relativePath: file,
    parseStatus: "parsed",
    parseDiagnostics: [],
    sourceText,
    exports: [],
    edges,
    hasUnknownDynamicBoundary: false,
    hasParseError: false,
    hasUnresolvedCommonJsExports: false,
    scannedDirectories: [],
    dynamicImportCandidates: [],
  };
}

function fallbackModule(
  sourceText: string,
  file: string,
  reason: unknown,
  diagnostics: ParseDiagnostic[] = [],
): ModuleRecord {
  const originalMessage =
    reason instanceof Error ? reason.message : "Parser could not recover this file";
  const parseDiagnostics =
    diagnostics.length > 0
      ? diagnostics.map((diagnostic) => ({ ...diagnostic, file, recovered: false }))
      : [
          {
            message: `${originalMessage} (Module parse failed; a conservative fallback was used)`,
            file,
            code: "YukuParserError",
            recovered: false,
          },
        ];
  return {
    id: file,
    relativePath: file,
    parseStatus: "fallback",
    parserBackend: "regex",

    parseDiagnostics,
    sourceText,
    exports: fallbackExports(sourceText, file),
    edges: fallbackEdges(sourceText, file),
    hasUnknownDynamicBoundary: false, // Parse error is not necessarily a dynamic boundary
    hasParseError: true,
    hasUnresolvedCommonJsExports: false,
    scannedDirectories: [],
    dynamicImportCandidates: [],
  };
}

export function parseModule(
  sourceText: string,
  file: string,
  ignorePatterns: string[] = [],
): ModuleRecord {
  // 0. Skip parsing immediately if the file matches user ignore patterns
  if (isIgnored(file, ignorePatterns)) {
    const emptyAst = {
      type: "File",
      program: { type: "Program", body: [], sourceType: "module" },
      comments: [],
    } as unknown as AstNode;

    return {
      id: file,
      relativePath: file,
      parseStatus: "parsed",
      parseDiagnostics: [],
      ast: emptyAst,
      sourceText,
      exports: [],
      edges: [],
      hasUnknownDynamicBoundary: false,
      hasParseError: false,
      hasUnresolvedCommonJsExports: false,
      scannedDirectories: [],
      dynamicImportCandidates: [],
    };
  }

  // Stylesheets are graph modules, but not JavaScript AST modules. Parse their
  // import directives directly before attempting yuku-parser.
  if (isStylesheetPath(file)) {
    return parseStylesheetModule(sourceText, file);
  }

  try {
    // -----------------------------------------------------------------------
    // SFC pre-processing for .vue / .svelte / .astro files
    // -----------------------------------------------------------------------
    let textToParse = sourceText;
    let parserLang: "ts" | "tsx" | "jsx" | "js" | "dts";
    let sfcExtracted: SfcExtractResult | undefined;

    if (isSfcPath(file)) {
      const extracted = extractSfcScript(sourceText, file);
      sfcExtracted = extracted;
      if (
        !extracted.hasScript &&
        !extracted.scriptContent &&
        extracted.templateTags.length === 0 &&
        !(extracted.scriptSrcs && extracted.scriptSrcs.length > 0)
      ) {
        const emptyAst = {
          type: "File",
          program: { type: "Program", body: [], sourceType: "module" },
          comments: [],
        } as unknown as AstNode;
        return {
          id: file,
          relativePath: file,
          parseStatus: "parsed",
          parseDiagnostics: [],
          ast: emptyAst,
          sourceText,
          exports: [],
          edges: [],
          hasUnknownDynamicBoundary: false,
          hasParseError: false,
          hasUnresolvedCommonJsExports: false,
          scannedDirectories: [],
          dynamicImportCandidates: [],
        };
      }
      textToParse = extracted.scriptContent;
      parserLang = extracted.lang;
    } else {
      parserLang = resolveParserLang(file);
    }

    const lang = parserLang;
    const sourceType = (yukuSourceTypeFromPath(file) ?? "module") as
      | "module"
      | "script"
      | "commonjs";

    // Use the actual text being parsed for offset-to-position mapping
    setYukuSource(textToParse);
    const result = parseWithYukuBackend(textToParse, {
      lang,
      sourceType,
      semanticErrors: false,
      attachComments: true,
    });

    const parserErrors: ParseDiagnostic[] = result.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => {
        const location = d.start != null ? locationAtOffset(textToParse, d.start) : undefined;
        const excerpt = location ? excerptAtPosition(textToParse, location.start) : undefined;
        return {
          message: d.message,
          file,
          code: "YukuParserError",
          recovered: false,
          ...(location && { location }),
          ...(excerpt !== undefined && { excerpt }),
        };
      });

    if (parserErrors.length > 0) {
      const firstError = parserErrors[0]?.message ?? "Unknown parse error";
      // Even on failure, use the processed text for fallback analysis to avoid HTML tags.
      const mod = fallbackModule(
        textToParse,
        file,
        new Error("Parse failed: " + firstError),
        parserErrors,
      );
      // Requirement: Don't show parse errors for custom file endings like .astro, .svelte, .vue
      if (isSfcPath(file)) {
        mod.hasParseError = false;
        mod.parseDiagnostics = [];
      }
      return mod;
    }

    const ast = {
      type: "File",
      program: result.program,
      comments: result.comments,
    } as any;

    const mod = extractAstModule(textToParse, file, ast as unknown as AstNode, []);
    mod.parserBackend = getParserBackend() ?? "regex";

    // ── SFC post-processing ─────────────────────────────────────────────────
    if (sfcExtracted) {
      // 1. Add Vue 2/3 external `<script src="...">` edges
      for (const scriptSrc of sfcExtracted.scriptSrcs ?? []) {
        addEdge(mod.edges, file, scriptSrc, "import", {
          type: "ScriptSrc",
          start: 0,
          end: 0,
        } as any);
      }

      // 2. Add template component dependencies as local relative edges
      //    (avoiding bogus bare package edges that trigger false missing-dependency warnings)
      for (const tag of sfcExtracted.templateTags) {
        addEdge(mod.edges, file, `./${tag}`, "import", {
          type: "TemplateTag",
          start: 0,
          end: 0,
        } as any);
      }

      // 3. Ensure SFC files have a default export
      if (!mod.exports.some((e) => e.exportedAs === "default")) {
        addExport(
          mod.exports,
          "default",
          { type: "VirtualSfcExport", start: 0, end: 0 } as any,
          undefined,
          {
            name: "default",
            isDefault: true,
          },
        );
      }
    }

    return mod;
  } catch (error) {
    // A missing parser is not a syntax error. Never silently replace the AST
    // parser with regex analysis: callers need to install the optional WASM
    // peer dependency when the native binding cannot load.
    throw error;
  }
}

export function getNodeRange(node: unknown): Range | undefined {
  return isNode(node) ? positionRange(node) : undefined;
}

export function getNodeType(node: unknown): string | undefined {
  return isNode(node) ? node.type : undefined;
}

export function getNodeProperty(node: unknown, property: string): unknown {
  return isNode(node) ? node[property] : undefined;
}

export function getStringLiteral(node: unknown): string | undefined {
  return nodeStringValue(node);
}

export function getIdentifier(node: unknown): string | undefined {
  return nodeIdentifierName(node);
}

export function isAstNode(node: unknown): boolean {
  return isNode(node);
}

export function walkAst(node: unknown, visitor: (node: AstNode, stack: AstNode[]) => void): void {
  walk(node, visitor);
}

export type { AstNode };
