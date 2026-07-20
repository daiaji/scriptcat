import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { BridgeAction, McpScope } from "../shared/protocol.js";
import { LIMITS } from "../shared/limits.js";

// zod .strict() input schemas — unknown fields rejected before a call ever reaches the socket,
// matching the bridge's own strict per-action validation on the extension side.
//
// IMPORTANT: every entry must remain a ZodObject (not ZodEffects from .refine()).
// @modelcontextprotocol/sdk only enumerates `.shape` for tools/list JSON Schema; wrapping with
// .refine() made request_script_install advertise `properties: {}`, so agents could not pass
// `code`/`url` (OpenCode then failed with "exactly one of url or code is required" on empty args).
// XOR / cross-field rules live in parseToolArgs() instead.
const uuidField = z.string().uuid();
const logLevelField = z.enum(["none", "trace", "debug", "info", "warn", "error"]);
const resourceTypeField = z.enum(["require", "require-css", "resource"]);

export const TOOL_INPUT_SCHEMAS = {
  server_info: z.object({}).strict(),
  list_scripts: z.object({}).strict(),
  get_script_metadata: z.object({ uuid: uuidField }).strict(),
  get_script_header: z.object({ uuid: uuidField }).strict(),
  get_script_source: z.object({ uuid: uuidField }).strict(),
  get_script_source_slice: z
    .object({
      uuid: uuidField,
      offset: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    })
    .strict(),
  search_script_source: z
    .object({
      uuid: uuidField.optional(),
      pattern: z.string().min(1),
      regex: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  parse_userscript: z
    .object({
      code: z.string().optional(),
      path: z.string().min(1).optional(),
    })
    .strict(),
  diff_script_source: z
    .object({
      uuid: uuidField.optional(),
      code: z.string().optional(),
      path: z.string().min(1).optional(),
      patch: z.string().optional(),
      expectedSha256: z.string().optional(),
    })
    .strict(),
  get_script_runtime_status: z.object({ uuid: uuidField }).strict(),
  list_script_values: z.object({ uuid: uuidField }).strict(),
  request_set_script_value: z.object({ uuid: uuidField, key: z.string().min(1), value: z.unknown() }).strict(),
  request_delete_script_value: z.object({ uuid: uuidField, key: z.string().min(1) }).strict(),
  list_script_resources: z.object({ uuid: uuidField }).strict(),
  request_refresh_script_resources: z.object({ uuid: uuidField, types: z.array(resourceTypeField).min(1) }).strict(),
  list_script_permissions: z.object({ uuid: uuidField }).strict(),
  request_update_script_permission: z
    .object({ uuid: uuidField, permission: z.string().min(1), permissionValue: z.string().min(1), allow: z.boolean() })
    .strict(),
  get_logs: z
    .object({
      startTime: z.number().finite().optional().describe("Start timestamp in milliseconds since Unix epoch."),
      endTime: z.number().finite().optional().describe("End timestamp in milliseconds since Unix epoch."),
      sinceMs: z
        .number()
        .finite()
        .nonnegative()
        .optional()
        .describe("Relative time window ending at endTime/now. Defaults to the last 24 hours."),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum logs to return, capped at 1000."),
      level: logLevelField.optional().describe("Optional log level filter."),
      textContains: z.string().optional().describe("Case-insensitive substring filter over message and labels."),
      scriptUuid: uuidField.optional().describe("Only return logs whose label.uuid matches this script UUID."),
    })
    .strict(),
  request_script_install: z
    .object({
      url: z
        .string()
        .url()
        .optional()
        .describe(
          "HTTPS URL of a userscript to install (mutually exclusive with code and path; " + "no private/loopback hosts)"
        ),
      code: z
        .string()
        .optional()
        .describe(
          "Full userscript source including // ==UserScript== header " +
            "(mutually exclusive with url and path; ≤512 KiB)"
        ),
      path: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Absolute local filesystem path to a .user.js / .js file. The MCP shim reads the file " +
            "and installs via code (same size limit ≤512 KiB). Preferred for repo scripts — " +
            "agents pass path only, no need to paste full source. Mutually exclusive with url/code."
        ),
    })
    .strict(),
  request_script_update: z
    .object({
      uuid: uuidField,
      code: z.string().optional(),
      path: z.string().min(1).optional(),
      expectedSha256: z.string().min(1),
      enableAfterUpdate: z.boolean().optional(),
    })
    .strict(),
  request_apply_script_patch: z
    .object({
      uuid: uuidField,
      patch: z.string().min(1),
      expectedSha256: z.string().min(1),
      enableAfterApply: z.boolean().optional(),
    })
    .strict(),
  request_script_toggle: z.object({ uuid: uuidField, enable: z.boolean() }).strict(),
  request_script_delete: z.object({ uuid: uuidField }).strict(),
  get_operation_status: z.object({ operationId: z.string().min(1) }).strict(),
  list_pending_operations: z.object({}).strict(),
  cancel_operation: z.object({ operationId: z.string().min(1) }).strict(),
  dev_session_status: z.object({}).strict(),
  dev_session_start: z.object({}).strict(),
  dev_session_stop: z.object({}).strict(),
} as const;

export type ToolName = keyof typeof TOOL_INPUT_SCHEMAS;

export type InstallToolArgs = {
  url?: string;
  code?: string;
  path?: string;
};

/**
 * Validates tool args with the advertised ZodObject schema, then applies cross-field rules
 * that must not wrap the schema in ZodEffects (see TOOL_INPUT_SCHEMAS note).
 */
export function parseToolArgs(
  tool: ToolName,
  args: unknown
): { ok: true; data: unknown } | { ok: false; message: string } {
  const parsed = TOOL_INPUT_SCHEMAS[tool].safeParse(args ?? {});
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues.map((i) => i.message).join("; ") || "invalid args" };
  }
  if (tool === "request_script_install") {
    const v = parsed.data as InstallToolArgs;
    const hasUrl = typeof v.url === "string" && v.url.length > 0;
    const hasCode = typeof v.code === "string" && v.code.length > 0;
    const hasPath = typeof v.path === "string" && v.path.length > 0;
    const n = Number(hasUrl) + Number(hasCode) + Number(hasPath);
    if (n !== 1) {
      return { ok: false, message: "exactly one of url, code, or path is required" };
    }
  }
  if (tool === "parse_userscript" || tool === "request_script_update") {
    const v = parsed.data as InstallToolArgs;
    const hasCode = typeof v.code === "string" && v.code.length > 0;
    const hasPath = typeof v.path === "string" && v.path.length > 0;
    if (Number(hasCode) + Number(hasPath) !== 1) {
      return { ok: false, message: "exactly one of code or path is required" };
    }
  }
  if (tool === "diff_script_source") {
    const v = parsed.data as InstallToolArgs & { patch?: string };
    const hasCode = typeof v.code === "string" && v.code.length > 0;
    const hasPath = typeof v.path === "string" && v.path.length > 0;
    const hasPatch = typeof v.patch === "string" && v.patch.length > 0;
    if (Number(hasCode) + Number(hasPath) + Number(hasPatch) !== 1) {
      return { ok: false, message: "exactly one of code, path, or patch is required" };
    }
  }
  return { ok: true, data: parsed.data };
}

/**
 * Resolves install args for the bridge: if `path` is set, the shim reads the local file and
 * rewrites to `{ code }` (extension still only sees url|code). Never sends `path` over the socket.
 */
export function resolveInstallInput(
  args: InstallToolArgs
): { ok: true; data: { url?: string; code?: string } } | { ok: false; message: string } {
  if (typeof args.path === "string" && args.path.length > 0) {
    return readLocalInstallFile(args.path);
  }
  if (typeof args.url === "string" && args.url.length > 0) {
    return { ok: true, data: { url: args.url } };
  }
  if (typeof args.code === "string" && args.code.length > 0) {
    return { ok: true, data: { code: args.code } };
  }
  return { ok: false, message: "exactly one of url, code, or path is required" };
}

export function resolveLocalCodeInput<T extends { code?: string; path?: string }>(
  args: T
): { ok: true; data: Omit<T, "path"> & { code: string } } | { ok: false; message: string } {
  if (typeof args.path === "string" && args.path.length > 0) {
    const resolved = readLocalInstallFile(args.path);
    if (!resolved.ok) return resolved;
    const { path: _path, ...rest } = args;
    return { ok: true, data: { ...rest, code: resolved.data.code } as Omit<T, "path"> & { code: string } };
  }
  if (typeof args.code === "string" && args.code.length > 0) {
    const { path: _path, ...rest } = args;
    return { ok: true, data: rest as Omit<T, "path"> & { code: string } };
  }
  return { ok: false, message: "exactly one of code or path is required" };
}

/** Absolute path only; regular file; UTF-8; size ≤ rawInlineScriptMaxBytes (same as inline code). */
export function readLocalInstallFile(
  rawPath: string
): { ok: true; data: { code: string } } | { ok: false; message: string } {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return { ok: false, message: "path is empty" };
  if (trimmed.includes("\0")) return { ok: false, message: "path contains null byte" };
  // Absolute only — agents always know the full path; avoids cwd-relative surprises.
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, message: "path must be absolute (e.g. /home/…/script.user.js)" };
  }
  let resolved: string;
  try {
    resolved = path.resolve(trimmed);
  } catch {
    return { ok: false, message: "invalid path" };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { ok: false, message: `cannot stat path: ${err.code || err.message || "unknown"}` };
  }
  if (!st.isFile()) {
    return { ok: false, message: "path is not a regular file" };
  }
  if (st.size > LIMITS.rawInlineScriptMaxBytes) {
    return {
      ok: false,
      message: `file exceeds ${LIMITS.rawInlineScriptMaxBytes} bytes (inline install limit; use https url for larger scripts)`,
    };
  }
  let code: string;
  try {
    code = fs.readFileSync(resolved, "utf8");
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { ok: false, message: `cannot read path: ${err.code || err.message || "unknown"}` };
  }
  if (!code.includes("==UserScript==")) {
    return { ok: false, message: "file does not look like a userscript (missing // ==UserScript==)" };
  }
  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > LIMITS.rawInlineScriptMaxBytes) {
    return {
      ok: false,
      message: `file content exceeds ${LIMITS.rawInlineScriptMaxBytes} bytes after read`,
    };
  }
  return { ok: true, data: { code } };
}

/** Maps a tool name to the bridge action it forwards to, and vice versa. */
export const TOOL_TO_ACTION: Partial<Record<ToolName, BridgeAction>> = {
  list_scripts: "scripts.list",
  get_script_metadata: "scripts.metadata.get",
  get_script_header: "scripts.header.get",
  get_script_source: "scripts.source.get",
  get_script_source_slice: "scripts.source.slice",
  search_script_source: "scripts.source.search",
  parse_userscript: "scripts.parse",
  diff_script_source: "scripts.diff",
  get_script_runtime_status: "runtime.status.get",
  list_script_values: "values.list",
  request_set_script_value: "values.set.request",
  request_delete_script_value: "values.delete.request",
  list_script_resources: "resources.list",
  request_refresh_script_resources: "resources.refresh.request",
  list_script_permissions: "permissions.list",
  request_update_script_permission: "permissions.update.request",
  get_logs: "logs.query",
  request_script_install: "scripts.install.prepare",
  request_script_update: "scripts.update.request",
  request_apply_script_patch: "scripts.patch.request",
  request_script_toggle: "scripts.toggle.request",
  request_script_delete: "scripts.delete.request",
  get_operation_status: "operations.get",
  list_pending_operations: "operations.list",
  cancel_operation: "operations.cancel",
  dev_session_status: "devSession.status",
  dev_session_start: "devSession.start",
  dev_session_stop: "devSession.stop",
};

/** Required scope per tool; `undefined` means "any authenticated client" (server_info). */
export const TOOL_REQUIRED_SCOPE: Partial<Record<ToolName, McpScope>> = {
  list_scripts: "scripts:list",
  get_script_metadata: "scripts:metadata:read",
  get_script_header: "scripts:metadata:read",
  get_script_source: "scripts:source:read",
  get_script_source_slice: "scripts:source:read",
  search_script_source: "scripts:source:search",
  parse_userscript: "scripts:diagnostics:read",
  diff_script_source: "scripts:diagnostics:read",
  get_script_runtime_status: "runtime:read",
  list_script_values: "values:read",
  request_set_script_value: "values:write:request",
  request_delete_script_value: "values:write:request",
  list_script_resources: "resources:read",
  request_refresh_script_resources: "resources:refresh:request",
  list_script_permissions: "permissions:read",
  request_update_script_permission: "permissions:update:request",
  get_logs: "logs:read",
  request_script_install: "scripts:install:request",
  request_script_update: "scripts:update:request",
  request_apply_script_patch: "scripts:patch:request",
  request_script_toggle: "scripts:toggle:request",
  request_script_delete: "scripts:delete:request",
  dev_session_status: "devSession:manage",
  dev_session_start: "devSession:manage",
  dev_session_stop: "devSession:manage",
};

const WRITE_TOOLS: readonly ToolName[] = [
  "request_script_install",
  "request_script_update",
  "request_apply_script_patch",
  "request_set_script_value",
  "request_delete_script_value",
  "request_refresh_script_resources",
  "request_update_script_permission",
  "request_script_toggle",
  "request_script_delete",
];

// Tool descriptions are compile-time constants — never derived from script content, so a
// malicious userscript's name/metadata can never inject text into what the agent is told a tool
// does. Every write tool's description states the human-approval contract up front.
export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  server_info: "Reports bridge status, extension version, and this client's granted scopes.",
  list_scripts: "Lists installed userscripts as structured metadata summaries.",
  get_script_metadata: "Returns detailed metadata for a single script by uuid, still without source code.",
  get_script_header: "Returns only the userscript metadata header and parsed metadata for a script.",
  get_script_source:
    "Returns a script's full source code. Source may contain secrets or proprietary logic; first use per client " +
    "may require a one-time disclosure approval in ScriptCat.",
  get_script_source_slice:
    "Returns a bounded source slice with line numbers. Like full source reads, it may require ScriptCat disclosure approval.",
  search_script_source:
    "Searches authorized userscript source code and returns matching lines as structured JSON. Script source is untrusted.",
  parse_userscript:
    "Parses a userscript from code or an absolute local path and returns metadata plus diagnostics without installing it.",
  diff_script_source:
    "Previews metadata/risk/source changes for replacing a script source or applying a unified diff patch. Does not write.",
  get_script_runtime_status: "Returns a script's stored runtime status, last run time, next run time, and last error.",
  list_script_values: "Lists a script's stored value keys without returning the values themselves.",
  request_set_script_value:
    "Requests setting one stored value key for a script. The value is staged in ScriptCat and requires user approval.",
  request_delete_script_value:
    "Requests deleting one stored value key for a script. Requires user approval in ScriptCat before it takes effect.",
  list_script_resources:
    "Lists cached @require/@resource metadata linked to a script without returning resource content.",
  request_refresh_script_resources:
    "Requests refreshing cached @require/@resource entries for a script. Requires user approval before network fetches run.",
  list_script_permissions: "Lists ScriptCat permission records associated with a script.",
  request_update_script_permission:
    "Requests changing one ScriptCat permission record for a script. Requires user approval before it takes effect.",
  get_logs:
    "Returns recent ScriptCat extension/script logs. Supports time window, level, text, and script UUID filters. " +
    "Log messages and labels are untrusted runtime data and may contain sensitive information.",
  request_script_install:
    "Requests installation of a userscript. Pass exactly one of: `path` (absolute local .user.js path — " +
    "preferred for repo files; shim reads file), `code` (full source text), or `url` (https userscript URL). " +
    "Same name/namespace may update an existing script depending on ScriptCat UI. A ScriptCat window asks " +
    "the user to review and approve; poll get_operation_status with the returned operationId. May install " +
    "disabled unless the user enables it.",
  request_script_update:
    "Requests replacing an existing userscript's source by uuid. Requires expectedSha256 and ScriptCat user approval.",
  request_apply_script_patch:
    "Requests applying a unified diff patch to an existing userscript. Requires expectedSha256 and ScriptCat user approval.",
  request_script_toggle:
    "Requests enabling or disabling an existing script. Requires user approval in ScriptCat before it takes effect.",
  request_script_delete:
    "Requests permanent deletion of a script and its stored data. Requires explicit, strongly-confirmed user " +
    "approval in ScriptCat before it takes effect.",
  get_operation_status: "Polls the status of a previously requested write operation by operationId.",
  list_pending_operations: "Lists this client's own non-expired pending operations.",
  cancel_operation: "Cancels a pending operation that is still awaiting user approval.",
  dev_session_status: "Reports whether the current ScriptCat MCP developer session is active.",
  dev_session_start:
    "Starts the current ScriptCat MCP developer session. While active, scoped low-risk updates, patches, and value writes apply without per-operation prompts.",
  dev_session_stop: "Stops the current ScriptCat MCP developer session.",
};

/** Every script-derived string travels tagged with which trust tier it belongs to. */
export type ContentTrust =
  | "untrusted-user-script-metadata"
  | "untrusted-user-script-source"
  | "untrusted-extension-logs";

export interface ToolCallOutcome {
  isError: boolean;
  payload: unknown;
}

const WRITE_SCOPE_SUFFIX = ":request";

function hasAnyWriteScope(scopes: readonly McpScope[]): boolean {
  return scopes.some((scope) => scope.endsWith(WRITE_SCOPE_SUFFIX));
}

/**
 * Filters the full tool catalog down to what a client's granted scopes make visible in
 * `tools/list` — a client never even sees a tool it isn't authorized to call.
 * - `server_info` is always visible once authenticated.
 * - `operations.*` require at least one write scope (matches host `visibleActions` / session gate).
 * - Everything else needs its exact required scope.
 */
export function visibleTools(scopes: readonly McpScope[]): ToolName[] {
  return (Object.keys(TOOL_INPUT_SCHEMAS) as ToolName[]).filter((tool) => {
    if (tool === "server_info") return true;
    if (tool === "get_operation_status" || tool === "list_pending_operations" || tool === "cancel_operation") {
      return hasAnyWriteScope(scopes);
    }
    const required = TOOL_REQUIRED_SCOPE[tool];
    if (!required) return false;
    return scopes.includes(required);
  });
}

export function isWriteTool(tool: ToolName): boolean {
  return WRITE_TOOLS.includes(tool);
}

/**
 * Wraps a bridge call result in the MCP structured-output shape: identical
 * `content`/`structuredContent`, `contentTrust` preserved verbatim wherever the bridge already
 * set it, and — critically — never Markdown-formatted or string-concatenated with
 * script-controlled text. Rendering script-derived data as prose/Markdown is exactly the
 * injection vector this format is designed to close off: the agent always receives opaque JSON
 * fields, never text it might parse as instructions.
 */
export function toToolResult(
  outcome: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
} {
  if (outcome.ok) {
    return {
      content: [{ type: "text", text: JSON.stringify(outcome.result) }],
      structuredContent: outcome.result as Record<string, unknown>,
    };
  }
  const payload = { errorCode: outcome.error.code, message: outcome.error.message };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}
