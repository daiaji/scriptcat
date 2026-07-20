import { uuidv4 } from "@App/pkg/utils/uuid";
import { sha256OfText } from "@App/pkg/utils/crypto";
import { prepareScriptByCode } from "@App/pkg/utils/script";
import { createTempCodeEntry, getTempCode, type ScriptInfo } from "@App/pkg/utils/scriptInstall";
import { TempStorageDAO, TempStorageItemType } from "@App/app/repo/tempStorage";
import {
  type ScriptDAO,
  type ScriptCodeDAO,
  type Script,
  SCRIPT_STATUS_DISABLE,
  SCRIPT_STATUS_ENABLE,
} from "@App/app/repo/scripts";
import { McpClientDAO, McpOperationDAO, type McpOperation } from "@App/app/repo/mcp";
import type { TScriptInstallParam, TScriptInstallReturn } from "@App/app/service/service_worker/script";
import type { ValueService } from "@App/app/service/service_worker/value";
import type { ResourceService } from "@App/app/service/service_worker/resource";
import type { PermissionDAO } from "@App/app/repo/permission";
import type { ResourceType } from "@App/app/repo/resource";
import type { InstallSource } from "@App/app/service/service_worker/types";
import { openInCurrentTab } from "@App/pkg/utils/utils";
import { encodeRValue } from "@App/pkg/utils/message_value";
import { validateInstallUrl, fetchInstallSourceWithPolicy, UrlPolicyViolation } from "./url_policy";
import { McpBridgeError } from "./errors";
import type { OperationStatusResult, PendingOperationRef } from "./types";
import { applyUnifiedPatch } from "./script_tools";

// 5 分钟批准有效期，足够用户切换到弹出的确认窗口完成决定，又不至于让过期请求悬挂太久。
export const APPROVAL_TTL_MS = 5 * 60_000;
// 内联代码上限：主机→浏览器 native message 单帧硬上限 1 MiB，512 KiB 为信封开销预留余量。
export const INLINE_CODE_MAX_BYTES = 512 * 1024;
// Mirrors host LIMITS.pendingApprovalsPerClient — cap stacked prompts per client.
export const PENDING_APPROVALS_PER_CLIENT = 5;

// 窄接口：McpApprovalService 只需要 ScriptService 的三个变更入口，不依赖整个 ScriptService
// （AGENTS.md「依赖窄接口」）。批准前，这三个方法均不会被调用——这是本文件最核心的不变量。
export interface McpScriptMutator {
  installScript(param: TScriptInstallParam): Promise<TScriptInstallReturn>;
  enableScript(param: { uuid: string; enable: boolean }): Promise<unknown>;
  deleteScript(uuid: string, deleteBy?: InstallSource): Promise<unknown>;
}

function toRef(op: McpOperation): PendingOperationRef {
  return {
    operationId: op.operationId,
    status: "awaiting_user",
    kind: op.kind,
    expiresAt: new Date(op.expiresAt).toISOString(),
  };
}

function toStatusResult(op: McpOperation): OperationStatusResult {
  return {
    operationId: op.operationId,
    kind: op.kind,
    status: op.status,
    errorCode: op.errorCode as OperationStatusResult["errorCode"],
  };
}

/**
 * Owns the McpOperation lifecycle: every write the MCP bridge exposes (install, enable/disable,
 * delete, source disclosure) becomes a pending operation here rather than executing immediately.
 * The extension mutates scripts only through `decide(...)`, which is driven by an explicit human
 * action on install.html / mcp_confirm.html — never by an inbound MCP request directly. `decide`
 * re-verifies the operation's binding (content hash, target state) at the moment of approval, not
 * just at request time, so a change between request and approval surfaces as `CONFLICT` instead
 * of silently applying to something other than what the human reviewed (TOCTOU protection).
 */
export class McpApprovalService {
  // Serializes one-shot source_disclosure consumption so two concurrent scripts.source.get
  // cannot both observe status "approved" and both return the source (single-threaded await race).
  private readonly consumingSourceOps = new Set<string>();

  constructor(
    private readonly mutator: McpScriptMutator,
    private readonly scriptDAO: Pick<ScriptDAO, "get">,
    private readonly scriptCodeDAO: Pick<ScriptCodeDAO, "get">,
    private readonly clientDAO: Pick<McpClientDAO, "get" | "save"> = new McpClientDAO(),
    private readonly operationDAO: McpOperationDAO = new McpOperationDAO(),
    private readonly tempStorageDAO: TempStorageDAO = new TempStorageDAO(),
    private readonly valueService?: Pick<ValueService, "setValues">,
    private readonly resourceService?: Pick<ResourceService, "updateResourceByTypes">,
    private readonly permissionDAO?: Pick<PermissionDAO, "save">
  ) {}

  private async assertPendingBudget(clientId: string): Promise<void> {
    const ops = await this.operationDAO.byClient(clientId);
    const pending = ops.filter((op) => op.status === "awaiting_user" && Date.now() < op.expiresAt).length;
    if (pending >= PENDING_APPROVALS_PER_CLIENT) {
      throw new McpBridgeError("RATE_LIMITED", `at most ${PENDING_APPROVALS_PER_CLIENT} pending approvals per client`);
    }
  }

  async prepareInstall(params: {
    clientId: string;
    requestingClientName: string;
    url?: string;
    code?: string;
  }): Promise<PendingOperationRef> {
    if (!!params.url === !!params.code) {
      throw new McpBridgeError("INVALID_REQUEST", "exactly one of url or code is required");
    }

    let code: string;
    let sourceUrl: string | undefined;
    if (params.url) {
      const initialCheck = validateInstallUrl(params.url);
      if (!initialCheck.ok) {
        throw new McpBridgeError("INVALID_REQUEST", `url rejected: ${initialCheck.reason}`);
      }
      try {
        code = await fetchInstallSourceWithPolicy(params.url);
      } catch (e) {
        if (e instanceof UrlPolicyViolation) {
          const reasonCode = e.reason === "PAYLOAD_TOO_LARGE" ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST";
          throw new McpBridgeError(reasonCode, `url rejected: ${e.reason}`);
        }
        throw e;
      }
      sourceUrl = params.url;
    } else {
      code = params.code!;
      if (new TextEncoder().encode(code).length > INLINE_CODE_MAX_BYTES) {
        throw new McpBridgeError("PAYLOAD_TOO_LARGE", "inline code exceeds 512 KiB");
      }
    }

    const contentHash = sha256OfText(code);

    // Idempotency: identical (clientId, contentHash) while an install is still awaiting_user
    // returns the existing operation instead of stacking a second prompt.
    const existingOps = await this.operationDAO.byClient(params.clientId);
    const duplicate = existingOps.find(
      (op) => op.kind === "install" && op.status === "awaiting_user" && op.contentHash === contentHash
    );
    if (duplicate) {
      return toRef(duplicate);
    }
    await this.assertPendingBudget(params.clientId);

    // scripts.install.prepare carries no target uuid, so this always stages a brand-new script —
    // identical to how the browser's own webRequest-triggered install flow works (a fresh uuid
    // is generated, prepareScriptByCode never falls back to name/namespace matching because a
    // uuid is provided). There is deliberately no "update" path reachable from this action.
    const uuid = uuidv4();
    const { script } = await prepareScriptByCode(code, sourceUrl || "", uuid);
    // Staged with the record disabled — nothing has been approved yet. executeInstall() below is
    // what actually flips it to enabled, and only if the human explicitly opted in on the review
    // page; this staged value is never read as the final enabled state.
    script.status = SCRIPT_STATUS_DISABLE;

    const operationId = uuidv4();
    const now = Date.now();
    const operation: McpOperation = {
      operationId,
      clientId: params.clientId,
      kind: "install",
      status: "awaiting_user",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      sourceUrl,
      contentHash,
      stagedUuid: uuid,
      requestedEnabledState: false,
    };
    await this.operationDAO.save(operation);

    const si = (await createTempCodeEntry(false, uuid, code, sourceUrl || "", "mcp", script.metadata, {})) as [
      boolean,
      ScriptInfo,
      Record<string, unknown>,
    ];
    si[1].mcp = { operationId, requestingClientName: params.requestingClientName, contentHash };
    await this.tempStorageDAO.save({ key: uuid, value: si, savedAt: now, type: TempStorageItemType.tempCode });

    await openInCurrentTab(`/src/install.html?uuid=${uuid}`);
    return toRef(operation);
  }

  async prepareUpdate(params: {
    clientId: string;
    requestingClientName: string;
    uuid: string;
    code: string;
    expectedSha256: string;
    enableAfterUpdate?: boolean;
  }): Promise<PendingOperationRef> {
    return this.prepareCodeChange({ ...params, kind: "update" });
  }

  async preparePatch(params: {
    clientId: string;
    requestingClientName: string;
    uuid: string;
    patch: string;
    expectedSha256: string;
    enableAfterApply?: boolean;
  }): Promise<PendingOperationRef> {
    const currentCode = await this.getExistingCodeForChange(params.uuid, params.expectedSha256);
    const nextCode = applyUnifiedPatch(currentCode, params.patch);
    return this.prepareCodeChange({
      clientId: params.clientId,
      requestingClientName: params.requestingClientName,
      uuid: params.uuid,
      code: nextCode,
      expectedSha256: params.expectedSha256,
      enableAfterUpdate: params.enableAfterApply,
      kind: "patch",
      patch: params.patch,
    });
  }

  async applyUpdateDirect(params: {
    uuid: string;
    code: string;
    expectedSha256: string;
    enableAfterUpdate?: boolean;
  }): Promise<{ uuid: string; name: string; enabled: boolean }> {
    const currentCode = await this.getExistingCodeForChange(params.uuid, params.expectedSha256);
    return this.applyCodeChangeNow(params.uuid, currentCode, params.code, params.enableAfterUpdate);
  }

  async applyPatchDirect(params: {
    uuid: string;
    patch: string;
    expectedSha256: string;
    enableAfterApply?: boolean;
  }): Promise<{ uuid: string; name: string; enabled: boolean }> {
    const currentCode = await this.getExistingCodeForChange(params.uuid, params.expectedSha256);
    return this.applyCodeChangeNow(
      params.uuid,
      currentCode,
      applyUnifiedPatch(currentCode, params.patch),
      params.enableAfterApply
    );
  }

  private async getExistingCodeForChange(uuid: string, expectedSha256: string): Promise<string> {
    const target = await this.scriptDAO.get(uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    const existingCode = await this.scriptCodeDAO.get(uuid);
    if (!existingCode) throw new McpBridgeError("NOT_FOUND", "script source not found");
    const currentHash = sha256OfText(existingCode.code);
    if (currentHash !== expectedSha256) {
      throw new McpBridgeError("CONFLICT", "target script changed since the agent read it");
    }
    return existingCode.code;
  }

  private async prepareCodeChange(params: {
    clientId: string;
    requestingClientName: string;
    uuid: string;
    code: string;
    expectedSha256: string;
    enableAfterUpdate?: boolean;
    kind: "update" | "patch";
    patch?: string;
  }): Promise<PendingOperationRef> {
    await this.getExistingCodeForChange(params.uuid, params.expectedSha256);
    if (new TextEncoder().encode(params.code).length > INLINE_CODE_MAX_BYTES) {
      throw new McpBridgeError("PAYLOAD_TOO_LARGE", "inline code exceeds 512 KiB");
    }
    await this.assertPendingBudget(params.clientId);

    const target = await this.scriptDAO.get(params.uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    const contentHash = sha256OfText(params.code);
    const stagedUuid = uuidv4();
    const { script } = await prepareScriptByCode(params.code, target.origin || "", params.uuid, true);
    const operationId = uuidv4();
    const now = Date.now();
    const operation: McpOperation = {
      operationId,
      clientId: params.clientId,
      kind: params.kind,
      status: "awaiting_user",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      contentHash,
      stagedUuid,
      targetUuid: params.uuid,
      existingCodeHash: params.expectedSha256,
      requestedEnabledState: !!params.enableAfterUpdate,
      patch: params.patch,
    };
    await this.operationDAO.save(operation);

    const si = (await createTempCodeEntry(
      true,
      stagedUuid,
      params.code,
      target.origin || "",
      "mcp",
      script.metadata,
      {}
    )) as [boolean, ScriptInfo, Record<string, unknown>];
    si[1].uuid = params.uuid;
    si[1].mcp = { operationId, requestingClientName: params.requestingClientName, contentHash };
    await this.tempStorageDAO.save({ key: stagedUuid, value: si, savedAt: now, type: TempStorageItemType.tempCode });
    await openInCurrentTab(`/src/mcp_confirm.html?op=${operationId}`);
    return toRef(operation);
  }

  async requestToggle(params: { clientId: string; uuid: string; enable: boolean }): Promise<PendingOperationRef> {
    return this.requestExistingScriptOperation(params.clientId, params.uuid, params.enable ? "enable" : "disable");
  }

  async requestDelete(params: { clientId: string; uuid: string }): Promise<PendingOperationRef> {
    return this.requestExistingScriptOperation(params.clientId, params.uuid, "delete");
  }

  async requestSetValue(params: {
    clientId: string;
    uuid: string;
    key: string;
    value: unknown;
  }): Promise<PendingOperationRef> {
    return this.requestValueOperation(params.clientId, params.uuid, "values_set", params.key, params.value);
  }

  async requestDeleteValue(params: { clientId: string; uuid: string; key: string }): Promise<PendingOperationRef> {
    return this.requestValueOperation(params.clientId, params.uuid, "values_delete", params.key, undefined);
  }

  async setValueDirect(params: { uuid: string; key: string; value: unknown }): Promise<{ uuid: string; name: string }> {
    const target = await this.scriptDAO.get(params.uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    await this.writeValue(params.uuid, params.key, params.value);
    return { uuid: target.uuid, name: target.name };
  }

  async deleteValueDirect(params: { uuid: string; key: string }): Promise<{ uuid: string; name: string }> {
    const target = await this.scriptDAO.get(params.uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    await this.writeValue(params.uuid, params.key, undefined);
    return { uuid: target.uuid, name: target.name };
  }

  async requestRefreshResources(params: {
    clientId: string;
    uuid: string;
    types: ResourceType[];
  }): Promise<PendingOperationRef> {
    const target = await this.scriptDAO.get(params.uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    await this.assertPendingBudget(params.clientId);
    const operationId = uuidv4();
    const now = Date.now();
    const operation: McpOperation = {
      operationId,
      clientId: params.clientId,
      kind: "resources_refresh",
      status: "awaiting_user",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      targetUuid: params.uuid,
      resourceTypes: params.types,
      requestedEnabledState: false,
    };
    await this.operationDAO.save(operation);
    await openInCurrentTab(`/src/mcp_confirm.html?op=${operationId}`);
    return toRef(operation);
  }

  async requestUpdatePermission(params: {
    clientId: string;
    uuid: string;
    permission: string;
    permissionValue: string;
    allow: boolean;
  }): Promise<PendingOperationRef> {
    const target = await this.scriptDAO.get(params.uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    await this.assertPendingBudget(params.clientId);
    const operationId = uuidv4();
    const now = Date.now();
    const operation: McpOperation = {
      operationId,
      clientId: params.clientId,
      kind: "permissions_update",
      status: "awaiting_user",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      targetUuid: params.uuid,
      permission: params.permission,
      permissionValue: params.permissionValue,
      permissionAllow: params.allow,
      requestedEnabledState: false,
    };
    await this.operationDAO.save(operation);
    await openInCurrentTab(`/src/mcp_confirm.html?op=${operationId}`);
    return toRef(operation);
  }

  private async requestValueOperation(
    clientId: string,
    uuid: string,
    kind: "values_set" | "values_delete",
    key: string,
    value: unknown
  ): Promise<PendingOperationRef> {
    const target = await this.scriptDAO.get(uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    await this.assertPendingBudget(clientId);
    const tempValueKey = uuidv4();
    const operationId = uuidv4();
    const now = Date.now();
    await this.tempStorageDAO.save({
      key: tempValueKey,
      value,
      savedAt: now,
      type: TempStorageItemType.tempValue,
    });
    const operation: McpOperation = {
      operationId,
      clientId,
      kind,
      status: "awaiting_user",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      targetUuid: uuid,
      valueKey: key,
      tempValueKey,
      requestedEnabledState: false,
    };
    await this.operationDAO.save(operation);
    await openInCurrentTab(`/src/mcp_confirm.html?op=${operationId}`);
    return toRef(operation);
  }

  private async requestExistingScriptOperation(
    clientId: string,
    uuid: string,
    kind: "enable" | "disable" | "delete"
  ): Promise<PendingOperationRef> {
    const target = await this.scriptDAO.get(uuid);
    if (!target) {
      throw new McpBridgeError("NOT_FOUND", "script not found");
    }
    await this.assertPendingBudget(clientId);
    const existingCode = await this.scriptCodeDAO.get(uuid);

    const operationId = uuidv4();
    const now = Date.now();
    const operation: McpOperation = {
      operationId,
      clientId,
      kind,
      status: "awaiting_user",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      targetUuid: uuid,
      existingCodeHash: existingCode ? sha256OfText(existingCode.code) : undefined,
      requestedEnabledState: false,
    };
    await this.operationDAO.save(operation);
    await openInCurrentTab(`/src/mcp_confirm.html?op=${operationId}`);
    return toRef(operation);
  }

  /**
   * First-use-per-client source disclosure gate. Returns `"allowed"`
   * when the client already holds a permanent "allow for this client" grant or has just consumed
   * a freshly-approved one-shot operation for this exact (clientId, uuid) pair — the caller
   * (McpBridge) may proceed to read and return the source. Returns a `PendingOperationRef` when a
   * new approval prompt was opened (or an identical one was already awaiting_user) — the caller
   * must surface `USER_APPROVAL_REQUIRED` with that operationId instead of reading source.
   */
  async checkSourceDisclosure(params: {
    clientId: string;
    uuid: string;
    requestingClientName: string;
  }): Promise<"allowed" | PendingOperationRef> {
    const client = await this.clientDAO.get(params.clientId);
    if (client?.sourceDisclosureAllowed?.includes(params.uuid)) {
      return "allowed";
    }

    const existingOps = await this.operationDAO.byClient(params.clientId);
    const approvedUnconsumed = existingOps.find(
      (op) =>
        op.kind === "source_disclosure" &&
        op.targetUuid === params.uuid &&
        op.status === "approved" &&
        !this.consumingSourceOps.has(op.operationId)
    );
    if (approvedUnconsumed) {
      // One-shot consumption: claim the op in-process first so concurrent scripts.source.get
      // cannot both observe "approved", then expire it for durable single-use semantics.
      this.consumingSourceOps.add(approvedUnconsumed.operationId);
      try {
        const fresh = await this.operationDAO.get(approvedUnconsumed.operationId);
        if (fresh?.status === "approved") {
          await this.operationDAO.update(approvedUnconsumed.operationId, { status: "expired" });
          return "allowed";
        }
      } finally {
        this.consumingSourceOps.delete(approvedUnconsumed.operationId);
      }
    }

    // Idempotency, mirroring prepareInstall above: don't stack a second prompt for the same
    // (clientId, uuid) while one is already awaiting_user.
    const pending = existingOps.find(
      (op) => op.kind === "source_disclosure" && op.targetUuid === params.uuid && op.status === "awaiting_user"
    );
    if (pending) {
      return toRef(pending);
    }

    const target = await this.scriptDAO.get(params.uuid);
    if (!target) {
      throw new McpBridgeError("NOT_FOUND", "script not found");
    }
    await this.assertPendingBudget(params.clientId);

    const operationId = uuidv4();
    const now = Date.now();
    const operation: McpOperation = {
      operationId,
      clientId: params.clientId,
      kind: "source_disclosure",
      status: "awaiting_user",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      targetUuid: params.uuid,
      requestedEnabledState: false,
    };
    await this.operationDAO.save(operation);
    await openInCurrentTab(`/src/mcp_confirm.html?op=${operationId}`);
    return toRef(operation);
  }

  /**
   * Approve or reject a pending operation. `options.enable` only applies to installs: whether
   * the user flipped the enable switch on install.html. `options.rememberChoice` only applies to
   * source_disclosure: "client" persists a permanent per-client allow-list entry, "once"/undefined
   * approves only the single pending read.
   */
  async decide(
    operationId: string,
    approved: boolean,
    options: { enable?: boolean; rememberChoice?: "once" | "client" } = {}
  ): Promise<OperationStatusResult> {
    const op = await this.sweepAndGet(operationId);
    if (!op) {
      throw new McpBridgeError("NOT_FOUND", "operation not found", operationId);
    }
    // Single-shot: a decided/expired operation can never re-enter awaiting_user. This is the
    // replay defense — without it, a stale approved/rejected record could be reused to authorize
    // a second, unreviewed mutation.
    if (op.status !== "awaiting_user") {
      throw new McpBridgeError("OPERATION_EXPIRED", `operation already ${op.status}`, operationId);
    }

    const client = await this.clientDAO.get(op.clientId);
    if (!client || client.revoked) {
      await this.operationDAO.update(op.operationId, {
        status: "rejected",
        decidedAt: Date.now(),
        errorCode: "UNAUTHENTICATED",
      });
      throw new McpBridgeError("UNAUTHENTICATED", "client revoked", operationId);
    }

    if (!approved) {
      await this.operationDAO.update(op.operationId, { status: "rejected", decidedAt: Date.now() });
      return toStatusResult({ ...op, status: "rejected" });
    }

    try {
      const resultSummary = await this.executeApproved(op, options);
      await this.operationDAO.update(op.operationId, { status: "approved", decidedAt: Date.now() });
      return { operationId: op.operationId, kind: op.kind, status: "approved", resultSummary };
    } catch (e) {
      const errorCode = e instanceof McpBridgeError ? e.code : "INTERNAL_ERROR";
      await this.operationDAO.update(op.operationId, { status: "failed", decidedAt: Date.now(), errorCode });
      throw e;
    }
  }

  private async executeApproved(
    op: McpOperation,
    options: { enable?: boolean; rememberChoice?: "once" | "client" }
  ): Promise<{ uuid?: string; name?: string; enabled?: boolean }> {
    switch (op.kind) {
      case "install":
        return this.executeInstall(op, options);
      case "update":
      case "patch":
        return this.executeCodeChange(op, options);
      case "enable":
      case "disable":
        return this.executeToggle(op, op.kind === "enable");
      case "delete":
        return this.executeDelete(op);
      case "source_disclosure":
        return this.executeSourceDisclosure(op, options);
      case "values_set":
      case "values_delete":
        return this.executeValueOperation(op);
      case "resources_refresh":
        return this.executeResourceRefresh(op);
      case "permissions_update":
        return this.executePermissionUpdate(op);
      default:
        throw new McpBridgeError("INTERNAL_ERROR", `unsupported operation kind ${op.kind}`, op.operationId);
    }
  }

  private async executeSourceDisclosure(op: McpOperation, options: { rememberChoice?: "once" | "client" }) {
    if (options.rememberChoice === "client") {
      const client = await this.clientDAO.get(op.clientId);
      if (client) {
        const allowed = new Set(client.sourceDisclosureAllowed ?? []);
        allowed.add(op.targetUuid!);
        await this.clientDAO.save({ ...client, sourceDisclosureAllowed: [...allowed] });
      }
    }
    // decide() sets status "approved" right after this returns; the bridge's very next
    // scripts.source.get call consumes (and expires) it via checkSourceDisclosure above.
    return { uuid: op.targetUuid };
  }

  private async executeInstall(op: McpOperation, options: { enable?: boolean }) {
    const stagedUuid = op.stagedUuid!;
    const entry = await this.tempStorageDAO.get(stagedUuid);
    if (!entry) {
      throw new McpBridgeError("CONFLICT", "staged install missing or expired", op.operationId);
    }
    const stagedCode = await getTempCode(stagedUuid);
    // Re-verify the staged code hash immediately before mutation — this is the TOCTOU check:
    // staging and approval are separated by human reaction time, during which the staged entry
    // could in principle have been overwritten by a second request.
    if (!stagedCode || sha256OfText(stagedCode) !== op.contentHash) {
      throw new McpBridgeError("CONFLICT", "staged code changed since request", op.operationId);
    }

    const { script } = await prepareScriptByCode(stagedCode, op.sourceUrl || "", stagedUuid, true);
    script.status = options.enable ? SCRIPT_STATUS_ENABLE : SCRIPT_STATUS_DISABLE;
    await this.mutator.installScript({ script, code: stagedCode, upsertBy: "mcp" });
    return { uuid: script.uuid, name: script.name, enabled: script.status === SCRIPT_STATUS_ENABLE };
  }

  private async executeCodeChange(op: McpOperation, options: { enable?: boolean }) {
    const target = await this.assertTargetUnchanged(op);
    const stagedUuid = op.stagedUuid!;
    const stagedCode = await getTempCode(stagedUuid);
    if (!stagedCode || sha256OfText(stagedCode) !== op.contentHash) {
      throw new McpBridgeError("CONFLICT", "staged code changed since request", op.operationId);
    }
    const { script } = await prepareScriptByCode(stagedCode, target.origin || "", op.targetUuid!, true);
    if (options.enable !== undefined) {
      script.status = options.enable ? SCRIPT_STATUS_ENABLE : SCRIPT_STATUS_DISABLE;
    }
    await this.mutator.installScript({ script, code: stagedCode, upsertBy: "mcp" });
    return { uuid: script.uuid, name: script.name, enabled: script.status === SCRIPT_STATUS_ENABLE };
  }

  private async applyCodeChangeNow(uuid: string, currentCode: string, nextCode: string, enable?: boolean) {
    if (new TextEncoder().encode(nextCode).length > INLINE_CODE_MAX_BYTES) {
      throw new McpBridgeError("PAYLOAD_TOO_LARGE", "inline code exceeds 512 KiB");
    }
    const target = await this.scriptDAO.get(uuid);
    if (!target) throw new McpBridgeError("NOT_FOUND", "script not found");
    if (sha256OfText(currentCode) !== sha256OfText((await this.scriptCodeDAO.get(uuid))?.code ?? "")) {
      throw new McpBridgeError("CONFLICT", "target script changed since the agent read it");
    }
    const { script } = await prepareScriptByCode(nextCode, target.origin || "", uuid, true);
    if (enable !== undefined) {
      script.status = enable ? SCRIPT_STATUS_ENABLE : SCRIPT_STATUS_DISABLE;
    }
    await this.mutator.installScript({ script, code: nextCode, upsertBy: "mcp" });
    return { uuid: script.uuid, name: script.name, enabled: script.status === SCRIPT_STATUS_ENABLE };
  }

  private async assertTargetUnchanged(op: McpOperation): Promise<Script> {
    const target = await this.scriptDAO.get(op.targetUuid!);
    if (!target) {
      throw new McpBridgeError("CONFLICT", "target script no longer exists", op.operationId);
    }
    const code = await this.scriptCodeDAO.get(op.targetUuid!);
    const currentHash = code ? sha256OfText(code.code) : undefined;
    // Re-verify the target's current code hash immediately before mutation — catches the target
    // having changed between request and decide.
    if (currentHash !== op.existingCodeHash) {
      throw new McpBridgeError("CONFLICT", "target script changed since request", op.operationId);
    }
    return target;
  }

  private async executeToggle(op: McpOperation, enable: boolean) {
    const target = await this.assertTargetUnchanged(op);
    await this.mutator.enableScript({ uuid: op.targetUuid!, enable });
    return { uuid: op.targetUuid, name: target.name, enabled: enable };
  }

  private async executeDelete(op: McpOperation) {
    const target = await this.assertTargetUnchanged(op);
    await this.mutator.deleteScript(op.targetUuid!, "mcp");
    return { uuid: op.targetUuid, name: target.name };
  }

  private async executeValueOperation(op: McpOperation) {
    const target = await this.scriptDAO.get(op.targetUuid!);
    if (!target) throw new McpBridgeError("CONFLICT", "target script no longer exists", op.operationId);
    const rawValue =
      op.kind === "values_delete" ? undefined : await this.tempStorageDAO.getValue<unknown>(op.tempValueKey!);
    if (op.kind === "values_set" && rawValue === undefined) {
      throw new McpBridgeError("CONFLICT", "staged value missing or expired", op.operationId);
    }
    await this.writeValue(op.targetUuid!, op.valueKey!, rawValue);
    return { uuid: op.targetUuid, name: target.name };
  }

  private async writeValue(uuid: string, key: string, value: unknown) {
    if (!this.valueService) {
      throw new McpBridgeError("INTERNAL_ERROR", "value service unavailable");
    }
    await this.valueService.setValues({
      uuid,
      keyValuePairs: [[key, encodeRValue(value)]],
      isReplace: false,
      valueSender: { runFlag: "mcp", tabId: -2 },
    });
  }

  private async executeResourceRefresh(op: McpOperation) {
    if (!this.resourceService) {
      throw new McpBridgeError("INTERNAL_ERROR", "resource service unavailable", op.operationId);
    }
    const target = await this.scriptDAO.get(op.targetUuid!);
    if (!target) throw new McpBridgeError("CONFLICT", "target script no longer exists", op.operationId);
    await this.resourceService.updateResourceByTypes(target, (op.resourceTypes ?? []) as ResourceType[]);
    return { uuid: target.uuid, name: target.name };
  }

  private async executePermissionUpdate(op: McpOperation) {
    if (!this.permissionDAO) {
      throw new McpBridgeError("INTERNAL_ERROR", "permission DAO unavailable", op.operationId);
    }
    const target = await this.scriptDAO.get(op.targetUuid!);
    if (!target) throw new McpBridgeError("CONFLICT", "target script no longer exists", op.operationId);
    const now = Date.now();
    await this.permissionDAO.save({
      uuid: target.uuid,
      permission: op.permission!,
      permissionValue: op.permissionValue!,
      allow: op.permissionAllow!,
      createtime: now,
      updatetime: now,
    });
    return { uuid: target.uuid, name: target.name };
  }

  // Used by the human-facing approval pages (install.html / mcp_confirm.html), which are
  // reached only via an operationId the extension itself generated and opened a tab with — the
  // human viewing that tab is the authority, so unlike getOperation() there is no clientId gate.
  async getOperationForUI(
    operationId: string
  ): Promise<(McpOperation & { requestingClientName?: string }) | undefined> {
    const op = await this.sweepAndGet(operationId);
    if (!op) return undefined;
    const client = await this.clientDAO.get(op.clientId);
    return { ...op, requestingClientName: client?.displayName };
  }

  async getOperation(clientId: string, operationId: string): Promise<OperationStatusResult> {
    const op = await this.sweepAndGet(operationId);
    // NOT_FOUND (not INSUFFICIENT_SCOPE) for another client's operation — don't leak existence.
    if (!op || op.clientId !== clientId) {
      throw new McpBridgeError("NOT_FOUND", "operation not found", operationId);
    }
    return toStatusResult(op);
  }

  async listOperations(clientId: string): Promise<OperationStatusResult[]> {
    const ops = await this.operationDAO.byClient(clientId);
    const swept: McpOperation[] = [];
    for (const op of ops) {
      const current = await this.sweepAndGet(op.operationId);
      if (current) swept.push(current);
    }
    // Only the caller's own non-expired operations — expired ones are dropped rather than
    // reported, since the agent has nothing useful to do with a dead operationId.
    return swept.filter((op) => op.status !== "expired").map(toStatusResult);
  }

  async cancelOperation(clientId: string, operationId: string): Promise<{ operationId: string; status: "cancelled" }> {
    const op = await this.sweepAndGet(operationId);
    if (!op || op.clientId !== clientId) {
      throw new McpBridgeError("NOT_FOUND", "operation not found", operationId);
    }
    if (op.status !== "awaiting_user") {
      throw new McpBridgeError("CONFLICT", `cannot cancel operation in status ${op.status}`, operationId);
    }
    await this.operationDAO.update(operationId, { status: "cancelled", decidedAt: Date.now() });
    return { operationId, status: "cancelled" };
  }

  // Lazy expiry sweep: expiry is enforced on every read, not by a background timer — an
  // operation transitions to "expired" the moment something notices its TTL has passed.
  private async sweepAndGet(operationId: string): Promise<McpOperation | undefined> {
    const op = await this.operationDAO.get(operationId);
    if (!op) return undefined;
    if (op.status === "awaiting_user" && Date.now() >= op.expiresAt) {
      const expired: McpOperation = { ...op, status: "expired" };
      await this.operationDAO.save(expired);
      return expired;
    }
    return op;
  }
}
