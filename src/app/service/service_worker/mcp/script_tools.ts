import { sha256OfText } from "@App/pkg/utils/crypto";
import { parseMetadata, prepareScriptByCode } from "@App/pkg/utils/script";
import type { SCMetadata, Script, SCRIPT_TYPE } from "@App/app/repo/scripts";
import { SCRIPT_TYPE_BACKGROUND, SCRIPT_TYPE_CRONTAB } from "@App/app/repo/scripts";
import { McpBridgeError } from "./errors";
import type { Diagnostic, MetadataChange, ScriptDiffResult, ScriptType } from "./types";

const HEADER_BLOCK_RE = /\/\/[ \t]*==User(Script|Subscribe)==[\s\S]+?\/\/[ \t]*==\/User\1==/m;

export const DEFAULT_SOURCE_SLICE_LIMIT = 200;
export const MAX_SOURCE_SLICE_LIMIT = 1000;
export const MAX_SOURCE_SEARCH_LIMIT = 200;
export const MAX_PATCH_BYTES = 256 * 1024;

export function extractUserscriptHeader(code: string): string {
  return HEADER_BLOCK_RE.exec(code)?.[0] ?? "";
}

export function toPlainMetadata(metadata: SCMetadata | null | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!metadata) return out;
  for (const [key, value] of Object.entries(metadata)) {
    if (Array.isArray(value)) out[key] = value.map((v) => String(v));
  }
  return out;
}

export function scriptTypeToWire(type: SCRIPT_TYPE): ScriptType {
  if (type === SCRIPT_TYPE_CRONTAB) return "crontab";
  if (type === SCRIPT_TYPE_BACKGROUND) return "background";
  return "normal";
}

function uniqueKeys(a: Record<string, string[]>, b: Record<string, string[]>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
}

function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, idx) => value === b[idx]);
}

export function diffMetadata(
  before: SCMetadata | null | undefined,
  after: SCMetadata | null | undefined
): MetadataChange[] {
  const left = toPlainMetadata(before);
  const right = toPlainMetadata(after);
  return uniqueKeys(left, right)
    .filter((key) => !sameList(left[key] ?? [], right[key] ?? []))
    .map((key) => ({ key, before: left[key] ?? [], after: right[key] ?? [] }));
}

export function riskFlagsFromMetadataChanges(changes: MetadataChange[]): string[] {
  const flags = new Set<string>();
  for (const change of changes) {
    if (change.key === "grant") {
      for (const v of change.after) if (!change.before.includes(v)) flags.add("grant_added");
      for (const v of change.before) if (!change.after.includes(v)) flags.add("grant_removed");
    }
    if (change.key === "connect") {
      for (const v of change.after) {
        if (!change.before.includes(v)) flags.add(v === "*" ? "connect_wildcard_added" : "connect_added");
      }
    }
    if (change.key === "match" || change.key === "include") {
      for (const v of change.after) if (!change.before.includes(v)) flags.add(`${change.key}_added`);
    }
    if (change.key === "exclude") {
      for (const v of change.before) if (!change.after.includes(v)) flags.add("exclude_removed");
    }
    if (change.key === "require") flags.add("require_changed");
    if (change.key === "resource") flags.add("resource_changed");
    if (change.key === "run-at") flags.add("run_at_changed");
    if (change.key === "background" || change.key === "crontab") flags.add("script_type_changed");
    if (change.key === "storagename") flags.add("storage_name_changed");
  }
  return [...flags].sort();
}

export function buildDiagnostics(code: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const metadata = parseMetadata(code);
  if (!metadata) {
    diagnostics.push({
      severity: "error",
      code: "metadata_invalid",
      message: "userscript metadata block is missing or invalid",
    });
    return diagnostics;
  }
  if (metadata.grant?.includes("none") && metadata.grant.some((s) => s.startsWith("GM"))) {
    diagnostics.push({ severity: "error", code: "grant_conflict", message: "@grant none conflicts with GM_* grants" });
  }
  for (const [key, values] of Object.entries(metadata)) {
    if (Array.isArray(values) && new Set(values).size !== values.length) {
      diagnostics.push({
        severity: "warning",
        code: "metadata_duplicate",
        message: `metadata key @${key} contains duplicate values`,
      });
    }
  }
  if (
    !metadata.match?.length &&
    !metadata.include?.length &&
    metadata.background === undefined &&
    metadata.crontab === undefined
  ) {
    diagnostics.push({
      severity: "warning",
      code: "no_match",
      message: "script has no @match/@include and is not background/crontab",
    });
  }
  return diagnostics;
}

export function sourceSlice(code: string, offset = 1, limit = DEFAULT_SOURCE_SLICE_LIMIT) {
  const lines = code.split(/\r?\n/);
  const safeOffset = Math.max(1, Math.floor(offset));
  const safeLimit = Math.min(MAX_SOURCE_SLICE_LIMIT, Math.max(1, Math.floor(limit)));
  return {
    totalLines: lines.length,
    offset: safeOffset,
    limit: safeLimit,
    lines: lines
      .slice(safeOffset - 1, safeOffset - 1 + safeLimit)
      .map((text, idx) => ({ line: safeOffset + idx, text })),
  };
}

export function searchSource(params: { code: string; pattern: string; regex?: boolean; limit?: number }) {
  const limit = Math.min(MAX_SOURCE_SEARCH_LIMIT, Math.max(1, Math.floor(params.limit ?? 50)));
  let matcher: (line: string) => boolean;
  if (params.regex) {
    let re: RegExp;
    try {
      re = new RegExp(params.pattern);
    } catch {
      throw new McpBridgeError("INVALID_REQUEST", "pattern is not a valid regular expression");
    }
    matcher = (line) => re.test(line);
  } else {
    const needle = params.pattern.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(needle);
  }
  const matches: Array<{ line: number; text: string }> = [];
  const lines = params.code.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    if (matcher(lines[idx])) {
      matches.push({ line: idx + 1, text: lines[idx] });
      if (matches.length >= limit) break;
    }
  }
  return { matches, total: matches.length, truncated: matches.length >= limit };
}

export function simpleLineDiff(before: string, after: string) {
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  const max = Math.max(oldLines.length, newLines.length);
  let addedLines = 0;
  let removedLines = 0;
  for (let i = 0; i < max; i++) {
    if (oldLines[i] === newLines[i]) continue;
    if (oldLines[i] !== undefined) removedLines += 1;
    if (newLines[i] !== undefined) addedLines += 1;
  }
  return { addedLines, removedLines, changedLines: addedLines + removedLines };
}

export async function buildScriptDiff(params: {
  uuid?: string;
  currentCode?: string;
  nextCode: string;
  currentScript?: Script;
}): Promise<ScriptDiffResult> {
  const nextMetadata = parseMetadata(params.nextCode);
  const diagnostics = buildDiagnostics(params.nextCode);
  const metadataChanges = diffMetadata(params.currentScript?.metadata, nextMetadata);
  return {
    uuid: params.uuid,
    currentSha256: params.currentCode === undefined ? undefined : sha256OfText(params.currentCode),
    nextSha256: sha256OfText(params.nextCode),
    metadataChanges,
    riskFlags: riskFlagsFromMetadataChanges(metadataChanges),
    diagnostics,
    preview: simpleLineDiff(params.currentCode ?? "", params.nextCode),
    contentTrust: "untrusted-user-script-source",
  };
}

export function applyUnifiedPatch(source: string, patch: string): string {
  if (new TextEncoder().encode(patch).length > MAX_PATCH_BYTES) {
    throw new McpBridgeError("PAYLOAD_TOO_LARGE", "patch exceeds 256 KiB");
  }
  const sourceLines = source.split(/\r?\n/);
  const out: string[] = [];
  const patchLines = patch.split(/\r?\n/);
  let srcIdx = 0;
  let i = 0;
  while (i < patchLines.length) {
    const line = patchLines[i];
    if (!line.startsWith("@@")) {
      i += 1;
      continue;
    }
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (!m) throw new McpBridgeError("INVALID_REQUEST", "invalid patch hunk header");
    const oldStart = Number(m[1]) - 1;
    if (oldStart < srcIdx) throw new McpBridgeError("CONFLICT", "patch hunks overlap or are out of order");
    out.push(...sourceLines.slice(srcIdx, oldStart));
    srcIdx = oldStart;
    i += 1;
    while (i < patchLines.length && !patchLines[i].startsWith("@@")) {
      const h = patchLines[i];
      const marker = h[0];
      const text = h.slice(1);
      if (h === "\\ No newline at end of file") {
        i += 1;
        continue;
      }
      if (marker === " ") {
        if (sourceLines[srcIdx] !== text) throw new McpBridgeError("CONFLICT", "patch context does not match source");
        out.push(sourceLines[srcIdx]);
        srcIdx += 1;
      } else if (marker === "-") {
        if (sourceLines[srcIdx] !== text) throw new McpBridgeError("CONFLICT", "patch removal does not match source");
        srcIdx += 1;
      } else if (marker === "+") {
        out.push(text);
      } else if (h.length === 0) {
        // Empty context lines in unified diff are represented as a single leading space; a bare
        // empty line is tolerated for compatibility with hand-authored patches.
        if (sourceLines[srcIdx] !== "") throw new McpBridgeError("CONFLICT", "patch context does not match source");
        out.push(sourceLines[srcIdx]);
        srcIdx += 1;
      } else {
        throw new McpBridgeError("INVALID_REQUEST", "invalid patch line");
      }
      i += 1;
    }
  }
  out.push(...sourceLines.slice(srcIdx));
  return out.join("\n");
}

export async function parseUserscriptForMcp(code: string) {
  const diagnostics = buildDiagnostics(code);
  try {
    const { script } = await prepareScriptByCode(code, "", undefined, true, undefined, { byEditor: true });
    return {
      ok: true as const,
      result: {
        metadata: toPlainMetadata(script.metadata),
        scriptType: scriptTypeToWire(script.type),
        name: script.name,
        namespace: script.namespace,
        version: script.metadata.version?.[0],
        grants: script.metadata.grant ?? [],
        connects: script.metadata.connect ?? [],
        matches: script.metadata.match ?? [],
        includes: script.metadata.include ?? [],
        excludes: script.metadata.exclude ?? [],
        requires: script.metadata.require ?? [],
        resources: script.metadata.resource ?? [],
        diagnostics,
        contentTrust: "untrusted-user-script-metadata" as const,
      },
    };
  } catch (e) {
    return {
      ok: false as const,
      diagnostics: [
        ...diagnostics,
        { severity: "error" as const, code: "parse_failed", message: e instanceof Error ? e.message : "parse failed" },
      ],
    };
  }
}
