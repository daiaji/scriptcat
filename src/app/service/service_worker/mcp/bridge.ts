import { uuidv4 } from "@App/pkg/utils/uuid";
import { sha256OfText } from "@App/pkg/utils/crypto";
import { parseMetadata } from "@App/pkg/utils/script";
import {
  type ScriptDAO,
  type ScriptCodeDAO,
  type Script,
  type SCRIPT_TYPE,
  SCRIPT_TYPE_CRONTAB,
  SCRIPT_TYPE_BACKGROUND,
  SCRIPT_STATUS_ENABLE,
} from "@App/app/repo/scripts";
import type { McpClientDAO } from "@App/app/repo/mcp";
import { McpAuditDAO, type McpClient } from "@App/app/repo/mcp";
import { LoggerDAO, type Logger as LogEntry } from "@App/app/repo/logger";
import { ValueDAO } from "@App/app/repo/value";
import { ResourceDAO } from "@App/app/repo/resource";
import { PermissionDAO } from "@App/app/repo/permission";
import { getStorageName } from "@App/pkg/utils/utils";
import type { McpApprovalService } from "./approval";
import { McpBridgeError } from "./errors";
import {
  ACTION_REQUIRED_SCOPE,
  WRITE_ACTIONS,
  type BridgeAction,
  type McpBridgeRequest,
  type McpBridgeResponse,
  type ScriptSummary,
  type ScriptType,
} from "./types";
import {
  applyUnifiedPatch,
  buildScriptDiff,
  extractUserscriptHeader,
  parseUserscriptForMcp,
  searchSource,
  sourceSlice,
  toPlainMetadata,
} from "./script_tools";

// Chrome hard-caps native-messaging frames at 1 MiB host->browser; 2 MiB is the extension-local
// cap on how much source `scripts.source.get` will return in one call.
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOG_SINCE_MS = 24 * 60 * 60 * 1000;
export const MAX_LOG_LIMIT = 1000;

// operations.get/list/cancel are gated by ownership (checked inside McpApprovalService), not by
// a single fixed scope — any write scope that could have created an operation is sufficient to
// poll/cancel it. ACTION_REQUIRED_SCOPE still names a scope for these actions (used for MCP
// catalog-visibility filtering on the host/shim side), but the extension bridge does not gate on
// it here.
const OWNERSHIP_GATED_ACTIONS: readonly BridgeAction[] = ["operations.get", "operations.list", "operations.cancel"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKeys(input: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new McpBridgeError("INVALID_REQUEST", `unexpected field: ${key}`);
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOG_LEVELS = new Set(["none", "trace", "debug", "info", "warn", "error"]);
const RESOURCE_TYPES = new Set(["require", "require-css", "resource"]);

function assertUuidField(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new McpBridgeError("INVALID_REQUEST", `${field} must be a UUID`);
  }
  return value;
}

function assertStringField(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new McpBridgeError("INVALID_REQUEST", `${field} must be a non-empty string`);
  }
  return value;
}

function assertOptionalNumberField(input: Record<string, unknown>, field: string): void {
  if (input[field] !== undefined && (typeof input[field] !== "number" || !Number.isFinite(input[field] as number))) {
    throw new McpBridgeError("INVALID_REQUEST", `${field} must be a finite number`);
  }
}

function assertOptionalStringField(input: Record<string, unknown>, field: string): void {
  if (input[field] !== undefined && typeof input[field] !== "string") {
    throw new McpBridgeError("INVALID_REQUEST", `${field} must be a string`);
  }
}

// Strict, manual allow-list validation per action — any field not explicitly named here is
// rejected as INVALID_REQUEST. Every entry both rejects unexpected fields and asserts the ones
// it accepts.
const VALIDATORS: Record<BridgeAction, (input: unknown) => void> = {
  "scripts.list": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, []);
  },
  "scripts.metadata.get": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "scripts.header.get": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "scripts.source.get": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "scripts.source.slice": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "offset", "limit"]);
    assertUuidField(input, "uuid");
    assertOptionalNumberField(input, "offset");
    assertOptionalNumberField(input, "limit");
  },
  "scripts.source.search": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "pattern", "regex", "limit"]);
    if (input.uuid !== undefined) assertUuidField(input, "uuid");
    assertStringField(input, "pattern");
    if (input.regex !== undefined && typeof input.regex !== "boolean") {
      throw new McpBridgeError("INVALID_REQUEST", "regex must be a boolean");
    }
    assertOptionalNumberField(input, "limit");
  },
  "scripts.parse": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["code"]);
    assertStringField(input, "code");
  },
  "scripts.diff": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "code", "patch", "expectedSha256"]);
    if (input.uuid !== undefined) assertUuidField(input, "uuid");
    if (input.code !== undefined && typeof input.code !== "string")
      throw new McpBridgeError("INVALID_REQUEST", "code must be a string");
    if (input.patch !== undefined && typeof input.patch !== "string")
      throw new McpBridgeError("INVALID_REQUEST", "patch must be a string");
    if (!!input.code === !!input.patch)
      throw new McpBridgeError("INVALID_REQUEST", "exactly one of code or patch is required");
    if (input.patch !== undefined && typeof input.uuid !== "string")
      throw new McpBridgeError("INVALID_REQUEST", "uuid is required for patch diff");
    assertOptionalStringField(input, "expectedSha256");
  },
  "runtime.status.get": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "values.list": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "values.set.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "key", "value"]);
    assertUuidField(input, "uuid");
    assertStringField(input, "key");
    if (!Object.prototype.hasOwnProperty.call(input, "value")) {
      throw new McpBridgeError("INVALID_REQUEST", "value is required");
    }
  },
  "values.delete.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "key"]);
    assertUuidField(input, "uuid");
    assertStringField(input, "key");
  },
  "resources.list": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "resources.refresh.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "types"]);
    assertUuidField(input, "uuid");
    if (!Array.isArray(input.types) || input.types.length === 0) {
      throw new McpBridgeError("INVALID_REQUEST", "types must be a non-empty array");
    }
    for (const type of input.types) {
      if (typeof type !== "string" || !RESOURCE_TYPES.has(type)) {
        throw new McpBridgeError("INVALID_REQUEST", "types must contain only require, require-css, or resource");
      }
    }
  },
  "permissions.list": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "permissions.update.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "permission", "permissionValue", "allow"]);
    assertUuidField(input, "uuid");
    assertStringField(input, "permission");
    assertStringField(input, "permissionValue");
    if (typeof input.allow !== "boolean") {
      throw new McpBridgeError("INVALID_REQUEST", "allow must be a boolean");
    }
  },
  "logs.query": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["startTime", "endTime", "sinceMs", "limit", "level", "textContains", "scriptUuid"]);
    assertOptionalNumberField(input, "startTime");
    assertOptionalNumberField(input, "endTime");
    assertOptionalNumberField(input, "sinceMs");
    assertOptionalNumberField(input, "limit");
    assertOptionalStringField(input, "textContains");
    if (input.scriptUuid !== undefined) assertUuidField(input, "scriptUuid");
    if (input.level !== undefined && (typeof input.level !== "string" || !LOG_LEVELS.has(input.level))) {
      throw new McpBridgeError("INVALID_REQUEST", "level must be one of none, trace, debug, info, warn, error");
    }
  },
  "scripts.install.prepare": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["url", "code"]);
    if (input.url !== undefined && typeof input.url !== "string") {
      throw new McpBridgeError("INVALID_REQUEST", "url must be a string");
    }
    if (input.code !== undefined && typeof input.code !== "string") {
      throw new McpBridgeError("INVALID_REQUEST", "code must be a string");
    }
    if (!!input.url === !!input.code) {
      throw new McpBridgeError("INVALID_REQUEST", "exactly one of url or code is required");
    }
  },
  "scripts.update.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "code", "expectedSha256", "enableAfterUpdate"]);
    assertUuidField(input, "uuid");
    assertStringField(input, "code");
    assertStringField(input, "expectedSha256");
    if (input.enableAfterUpdate !== undefined && typeof input.enableAfterUpdate !== "boolean") {
      throw new McpBridgeError("INVALID_REQUEST", "enableAfterUpdate must be a boolean");
    }
  },
  "scripts.patch.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "patch", "expectedSha256", "enableAfterApply"]);
    assertUuidField(input, "uuid");
    assertStringField(input, "patch");
    assertStringField(input, "expectedSha256");
    if (input.enableAfterApply !== undefined && typeof input.enableAfterApply !== "boolean") {
      throw new McpBridgeError("INVALID_REQUEST", "enableAfterApply must be a boolean");
    }
  },
  "scripts.toggle.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid", "enable"]);
    assertUuidField(input, "uuid");
    if (typeof input.enable !== "boolean") {
      throw new McpBridgeError("INVALID_REQUEST", "enable must be a boolean");
    }
  },
  "scripts.delete.request": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["uuid"]);
    assertUuidField(input, "uuid");
  },
  "operations.get": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["operationId"]);
    assertStringField(input, "operationId");
  },
  "operations.list": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, []);
  },
  "operations.cancel": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, ["operationId"]);
    assertStringField(input, "operationId");
  },
  "devSession.status": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, []);
  },
  "devSession.start": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, []);
  },
  "devSession.stop": (input) => {
    if (!isPlainObject(input)) throw new McpBridgeError("INVALID_REQUEST", "input must be an object");
    assertKeys(input, []);
  },
};

function toScriptType(type: SCRIPT_TYPE): ScriptType {
  if (type === SCRIPT_TYPE_CRONTAB) return "crontab";
  if (type === SCRIPT_TYPE_BACKGROUND) return "background";
  return "normal";
}

function toSummary(script: Script): ScriptSummary {
  return {
    uuid: script.uuid,
    name: script.name,
    namespace: script.namespace,
    version: script.metadata.version?.[0],
    author: script.author,
    description: script.metadata.description?.[0],
    type: toScriptType(script.type),
    enabled: script.status === SCRIPT_STATUS_ENABLE,
    updatedAt: new Date(script.updatetime || script.createtime).toISOString(),
    // Metadata tier withholds the actual URL (may embed tokens) — only whether one exists.
    hasUpdateUrl: !!(script.checkUpdateUrl || script.downloadUrl),
  };
}

function normalizeLogQuery(input: Record<string, unknown>) {
  const now = Date.now();
  const endTime = Math.floor(typeof input.endTime === "number" ? input.endTime : now);
  const sinceMsRaw = typeof input.sinceMs === "number" ? input.sinceMs : DEFAULT_LOG_SINCE_MS;
  const sinceMs = Math.max(0, Math.floor(sinceMsRaw));
  const startTime = Math.floor(typeof input.startTime === "number" ? input.startTime : endTime - sinceMs);
  if (startTime > endTime) throw new McpBridgeError("INVALID_REQUEST", "startTime must be <= endTime");
  const limitRaw = typeof input.limit === "number" ? input.limit : 200;
  const limit = Math.min(MAX_LOG_LIMIT, Math.max(1, Math.floor(limitRaw)));
  return { startTime, endTime, limit };
}

function filterLogs(logs: LogEntry[], input: Record<string, unknown>): LogEntry[] {
  const level = typeof input.level === "string" ? input.level : "";
  const needle = typeof input.textContains === "string" ? input.textContains.trim().toLowerCase() : "";
  const scriptUuid = typeof input.scriptUuid === "string" ? input.scriptUuid : "";
  return logs.filter((log) => {
    if (level && log.level !== level) return false;
    if (scriptUuid && String(log.label?.uuid || "") !== scriptUuid) return false;
    if (needle) {
      const hay = `${log.message}\n${JSON.stringify(log.label ?? {})}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

/**
 * Routes an already-received McpBridgeRequest to the extension's script/approval services,
 * re-checking scope from McpClientDAO on every call regardless of what the native host already
 * checked before forwarding it — this is defense in depth, since the extension never trusts the
 * host's claim about a client's scopes alone; a compromised or buggy host can't grant a scope the
 * extension's own record doesn't have. Writes exactly one audit event per request.
 */
export class McpBridge {
  constructor(
    private readonly scriptDAO: Pick<ScriptDAO, "all" | "get">,
    private readonly scriptCodeDAO: Pick<ScriptCodeDAO, "get">,
    private readonly clientDAO: Pick<McpClientDAO, "get">,
    private readonly approval: McpApprovalService,
    private readonly auditDAO: Pick<McpAuditDAO, "append"> = new McpAuditDAO(),
    private isWriteSessionActive: () => boolean = () => false,
    private setWriteSessionActive: (active: boolean) => void = () => undefined,
    private readonly logDAO: Pick<LoggerDAO, "queryLogs"> = new LoggerDAO(),
    private readonly valueDAO: Pick<ValueDAO, "get"> = new ValueDAO(),
    private readonly resourceDAO: Pick<ResourceDAO, "find"> = new ResourceDAO(),
    private readonly permissionDAO: Pick<PermissionDAO, "find"> = new PermissionDAO()
  ) {}

  // Lets the caller wire the write-session predicate after both McpBridge and McpController
  // exist, avoiding a circular construction dependency between the two (McpController needs a
  // constructed McpBridge; McpBridge's write-session check needs to read McpController's state).
  setWriteSessionChecker(checker: () => boolean): void {
    this.isWriteSessionActive = checker;
  }

  setWriteSessionController(controller: { isActive: () => boolean; setActive: (active: boolean) => void }): void {
    this.isWriteSessionActive = controller.isActive;
    this.setWriteSessionActive = controller.setActive;
  }

  async handle(request: McpBridgeRequest): Promise<McpBridgeResponse> {
    let client: McpClient | undefined;
    try {
      client = await this.clientDAO.get(request.clientId);
      if (!client || client.revoked) {
        throw new McpBridgeError("UNAUTHENTICATED", "unknown or revoked client");
      }
      if (!OWNERSHIP_GATED_ACTIONS.includes(request.action)) {
        const requiredScope = ACTION_REQUIRED_SCOPE[request.action];
        if (!client.scopes.includes(requiredScope)) {
          throw new McpBridgeError("INSUFFICIENT_SCOPE", `missing scope ${requiredScope}`);
        }
      }
      if (WRITE_ACTIONS.includes(request.action) && !this.isWriteSessionActive()) {
        throw new McpBridgeError("WRITE_MODE_DISABLED", "write mode is off for this session");
      }

      const result = await this.dispatch(request, client);
      await this.recordAudit(request, client, "allowed", "success");
      return { requestId: request.requestId, ok: true, result };
    } catch (e) {
      const bridgeError = e instanceof McpBridgeError ? e : new McpBridgeError("INTERNAL_ERROR", "internal error");
      await this.recordAudit(request, client, "denied", "failure", bridgeError.code);
      return {
        requestId: request.requestId,
        ok: false,
        error: { code: bridgeError.code, message: bridgeError.message, operationId: bridgeError.operationId },
      };
    }
  }

  private async dispatch(request: McpBridgeRequest, client: McpClient): Promise<unknown> {
    VALIDATORS[request.action](request.input);
    const input = request.input as Record<string, unknown>;

    switch (request.action) {
      case "scripts.list": {
        const scripts = await this.scriptDAO.all();
        return { scripts: scripts.map(toSummary), contentTrust: "untrusted-user-script-metadata" };
      }
      case "scripts.metadata.get": {
        const script = await this.scriptDAO.get(input.uuid as string);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");
        return {
          ...toSummary(script),
          matches: script.metadata.match ?? [],
          includes: script.metadata.include ?? [],
          excludes: script.metadata.exclude ?? [],
          grants: script.metadata.grant ?? [],
          connects: script.metadata.connect ?? [],
          requires: script.metadata.require ?? [],
          resources: script.metadata.resource ?? [],
          runAt: script.metadata["run-at"]?.[0],
          crontab: script.metadata.crontab?.[0],
          contentTrust: "untrusted-user-script-metadata",
        };
      }
      case "scripts.header.get": {
        const uuid = input.uuid as string;
        const script = await this.scriptDAO.get(uuid);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");
        const scriptCode = await this.scriptCodeDAO.get(uuid);
        if (!scriptCode) throw new McpBridgeError("NOT_FOUND", "script source not found");
        return {
          uuid,
          name: script.name,
          header: extractUserscriptHeader(scriptCode.code),
          sha256: sha256OfText(scriptCode.code),
          metadata: toPlainMetadata(parseMetadata(scriptCode.code) ?? script.metadata),
          contentTrust: "untrusted-user-script-metadata",
        };
      }
      case "scripts.source.get": {
        const uuid = input.uuid as string;
        const script = await this.scriptDAO.get(uuid);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");

        // First-use-per-client disclosure gate: source may contain secrets, so unlike
        // scripts.list/metadata.get this read isn't unconditionally granted by the scope alone —
        // the human must approve it once per client per script (or forever, via "Allow for this
        // client").
        const disclosure = await this.approval.checkSourceDisclosure({
          clientId: request.clientId,
          uuid,
          requestingClientName: client.displayName,
        });
        if (disclosure !== "allowed") {
          throw new McpBridgeError(
            "USER_APPROVAL_REQUIRED",
            "reading script source requires a one-time disclosure approval",
            disclosure.operationId
          );
        }

        const scriptCode = await this.scriptCodeDAO.get(uuid);
        if (!scriptCode) throw new McpBridgeError("NOT_FOUND", "script source not found");
        if (new TextEncoder().encode(scriptCode.code).length > MAX_SOURCE_BYTES) {
          throw new McpBridgeError("PAYLOAD_TOO_LARGE", "script source exceeds 2 MiB");
        }
        return {
          uuid: script.uuid,
          name: script.name,
          version: script.metadata.version?.[0],
          code: scriptCode.code,
          sha256: sha256OfText(scriptCode.code),
          contentTrust: "untrusted-user-script-source",
        };
      }
      case "scripts.source.slice": {
        const uuid = input.uuid as string;
        const script = await this.scriptDAO.get(uuid);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");
        const disclosure = await this.approval.checkSourceDisclosure({
          clientId: request.clientId,
          uuid,
          requestingClientName: client.displayName,
        });
        if (disclosure !== "allowed") {
          throw new McpBridgeError(
            "USER_APPROVAL_REQUIRED",
            "reading script source requires a one-time disclosure approval",
            disclosure.operationId
          );
        }
        const scriptCode = await this.scriptCodeDAO.get(uuid);
        if (!scriptCode) throw new McpBridgeError("NOT_FOUND", "script source not found");
        const slice = sourceSlice(
          scriptCode.code,
          input.offset as number | undefined,
          input.limit as number | undefined
        );
        return {
          uuid,
          name: script.name,
          ...slice,
          sha256: sha256OfText(scriptCode.code),
          contentTrust: "untrusted-user-script-source",
        };
      }
      case "scripts.source.search": {
        const scripts = input.uuid ? [await this.scriptDAO.get(input.uuid as string)] : await this.scriptDAO.all();
        const results: Array<{ uuid: string; name: string; line: number; text: string }> = [];
        const limit = typeof input.limit === "number" ? input.limit : 50;
        for (const script of scripts) {
          if (!script) continue;
          const disclosure = await this.approval.checkSourceDisclosure({
            clientId: request.clientId,
            uuid: script.uuid,
            requestingClientName: client.displayName,
          });
          if (disclosure !== "allowed") {
            if (input.uuid)
              throw new McpBridgeError(
                "USER_APPROVAL_REQUIRED",
                "searching script source requires disclosure approval",
                disclosure.operationId
              );
            continue;
          }
          const scriptCode = await this.scriptCodeDAO.get(script.uuid);
          if (!scriptCode) continue;
          const searched = searchSource({
            code: scriptCode.code,
            pattern: input.pattern as string,
            regex: input.regex as boolean | undefined,
            limit,
          });
          for (const match of searched.matches) results.push({ uuid: script.uuid, name: script.name, ...match });
          if (results.length >= limit) break;
        }
        return {
          matches: results.slice(0, limit),
          truncated: results.length >= limit,
          contentTrust: "untrusted-user-script-source",
        };
      }
      case "scripts.parse": {
        const parsed = await parseUserscriptForMcp(input.code as string);
        if (!parsed.ok) {
          throw new McpBridgeError(
            "INVALID_REQUEST",
            parsed.diagnostics.map((d) => d.message).join("; ") || "parse failed"
          );
        }
        return parsed.result;
      }
      case "scripts.diff": {
        let currentCode: string | undefined;
        let currentScript: Script | undefined;
        let nextCode = input.code as string | undefined;
        if (input.uuid) {
          currentScript = await this.scriptDAO.get(input.uuid as string);
          if (!currentScript) throw new McpBridgeError("NOT_FOUND", "script not found");
          const scriptCode = await this.scriptCodeDAO.get(input.uuid as string);
          if (!scriptCode) throw new McpBridgeError("NOT_FOUND", "script source not found");
          currentCode = scriptCode.code;
          if (input.expectedSha256 && sha256OfText(currentCode) !== input.expectedSha256) {
            throw new McpBridgeError("CONFLICT", "target script changed since the agent read it");
          }
          if (input.patch) nextCode = applyUnifiedPatch(currentCode, input.patch as string);
        }
        return buildScriptDiff({
          uuid: input.uuid as string | undefined,
          currentCode,
          nextCode: nextCode!,
          currentScript,
        });
      }
      case "runtime.status.get": {
        const script = await this.scriptDAO.get(input.uuid as string);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");
        return {
          uuid: script.uuid,
          name: script.name,
          enabled: script.status === SCRIPT_STATUS_ENABLE,
          type: toScriptType(script.type),
          runStatus: script.runStatus,
          error: script.error,
          lastRunTime: script.lastruntime,
          nextRunTime: script.nextruntime,
          updatedAt: new Date(script.updatetime || script.createtime).toISOString(),
          contentTrust: "untrusted-user-script-metadata",
        };
      }
      case "values.list": {
        const script = await this.scriptDAO.get(input.uuid as string);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");
        const storageName = getStorageName(script);
        const value = await this.valueDAO.get(storageName);
        const keys = Object.keys(value?.data ?? {}).sort();
        return {
          uuid: script.uuid,
          storageName,
          keys,
          valueCount: keys.length,
          updatedAt: value?.updatetime,
          contentTrust: "untrusted-script-values",
        };
      }
      case "resources.list": {
        const script = await this.scriptDAO.get(input.uuid as string);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");
        const resources = await this.resourceDAO.find((_key, value) => !!value.link?.[script.uuid]);
        return {
          uuid: script.uuid,
          resources: resources.map((resource) => ({
            url: resource.url,
            type: resource.type,
            contentType: resource.contentType,
            hash: resource.hash,
            updatedAt: resource.updatetime,
          })),
          contentTrust: "untrusted-user-script-metadata",
        };
      }
      case "permissions.list": {
        const script = await this.scriptDAO.get(input.uuid as string);
        if (!script) throw new McpBridgeError("NOT_FOUND", "script not found");
        const permissions = await this.permissionDAO.find((_key, value) => value.uuid === script.uuid);
        return {
          uuid: script.uuid,
          permissions: permissions.map((permission) => ({
            permission: permission.permission,
            permissionValue: permission.permissionValue,
            allow: permission.allow,
            updatedAt: permission.updatetime,
          })),
          contentTrust: "untrusted-user-script-metadata",
        };
      }
      case "logs.query": {
        const { startTime, endTime, limit } = normalizeLogQuery(input);
        const allLogs = await this.logDAO.queryLogs(startTime, endTime);
        const filtered = filterLogs(allLogs, input);
        const logs = filtered.slice(0, limit);
        return {
          logs,
          total: filtered.length,
          truncated: filtered.length > logs.length,
          startTime,
          endTime,
          contentTrust: "untrusted-extension-logs",
        };
      }
      case "scripts.install.prepare":
        return this.approval.prepareInstall({
          clientId: request.clientId,
          requestingClientName: client.displayName,
          url: input.url as string | undefined,
          code: input.code as string | undefined,
        });
      case "scripts.update.request":
        if (this.isWriteSessionActive()) {
          return this.approval.applyUpdateDirect({
            uuid: input.uuid as string,
            code: input.code as string,
            expectedSha256: input.expectedSha256 as string,
            enableAfterUpdate: input.enableAfterUpdate as boolean | undefined,
          });
        }
        return this.approval.prepareUpdate({
          clientId: request.clientId,
          requestingClientName: client.displayName,
          uuid: input.uuid as string,
          code: input.code as string,
          expectedSha256: input.expectedSha256 as string,
          enableAfterUpdate: input.enableAfterUpdate as boolean | undefined,
        });
      case "scripts.patch.request":
        if (this.isWriteSessionActive()) {
          return this.approval.applyPatchDirect({
            uuid: input.uuid as string,
            patch: input.patch as string,
            expectedSha256: input.expectedSha256 as string,
            enableAfterApply: input.enableAfterApply as boolean | undefined,
          });
        }
        return this.approval.preparePatch({
          clientId: request.clientId,
          requestingClientName: client.displayName,
          uuid: input.uuid as string,
          patch: input.patch as string,
          expectedSha256: input.expectedSha256 as string,
          enableAfterApply: input.enableAfterApply as boolean | undefined,
        });
      case "scripts.toggle.request":
        return this.approval.requestToggle({
          clientId: request.clientId,
          uuid: input.uuid as string,
          enable: input.enable as boolean,
        });
      case "scripts.delete.request":
        return this.approval.requestDelete({ clientId: request.clientId, uuid: input.uuid as string });
      case "values.set.request":
        if (this.isWriteSessionActive()) {
          return this.approval.setValueDirect({
            uuid: input.uuid as string,
            key: input.key as string,
            value: input.value,
          });
        }
        return this.approval.requestSetValue({
          clientId: request.clientId,
          uuid: input.uuid as string,
          key: input.key as string,
          value: input.value,
        });
      case "values.delete.request":
        if (this.isWriteSessionActive()) {
          return this.approval.deleteValueDirect({ uuid: input.uuid as string, key: input.key as string });
        }
        return this.approval.requestDeleteValue({
          clientId: request.clientId,
          uuid: input.uuid as string,
          key: input.key as string,
        });
      case "resources.refresh.request":
        return this.approval.requestRefreshResources({
          clientId: request.clientId,
          uuid: input.uuid as string,
          types: input.types as Array<"require" | "require-css" | "resource">,
        });
      case "permissions.update.request":
        return this.approval.requestUpdatePermission({
          clientId: request.clientId,
          uuid: input.uuid as string,
          permission: input.permission as string,
          permissionValue: input.permissionValue as string,
          allow: input.allow as boolean,
        });
      case "operations.get":
        return this.approval.getOperation(request.clientId, input.operationId as string);
      case "operations.list":
        return { operations: await this.approval.listOperations(request.clientId) };
      case "operations.cancel":
        return this.approval.cancelOperation(request.clientId, input.operationId as string);
      case "devSession.status":
        return { active: this.isWriteSessionActive() };
      case "devSession.start":
        this.setWriteSessionActive(true);
        return { active: true };
      case "devSession.stop":
        this.setWriteSessionActive(false);
        return { active: false };
    }
  }

  private async recordAudit(
    request: McpBridgeRequest,
    client: McpClient | undefined,
    decision: "allowed" | "denied",
    result: "success" | "failure",
    errorCode?: string
  ): Promise<void> {
    await this.auditDAO.append({
      eventId: uuidv4(),
      timestamp: Date.now(),
      clientId: request.clientId,
      clientName: client?.displayName ?? "",
      action: request.action,
      decision,
      result,
      errorCode,
      correlationId: request.requestId,
    });
  }
}
