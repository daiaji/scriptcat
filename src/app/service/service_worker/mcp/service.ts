import type { Group } from "@Packages/message/server";
import { McpClientDAO, McpAuditDAO, type McpClient, type McpAuditEvent, type McpOperation } from "@App/app/repo/mcp";
import { uuidv4 } from "@App/pkg/utils/uuid";
import type { McpApprovalService } from "./approval";
import type { OperationStatusResult, McpBridgeStatus, McpScope } from "./types";
import type { PendingPairing } from "./controller";

// Narrow surface McpUIService needs from McpController — status + write-session + pairing +
// the two destructive actions the settings page can trigger. Does not depend on connect()/
// stop() internals or the native-message routing McpController owns.
export interface McpControllerFacade {
  getStatus(): McpBridgeStatus;
  setWriteSessionActive(active: boolean): void;
  /** Prefer the async rehydrate path for UI — memory alone can be stale after SW restart. */
  readWriteSessionActive(): Promise<boolean>;
  stop(): void;
  notifyClientRevoked(clientId: string): void;
  updateClientScopes(clientId: string, scopes: McpScope[]): void;
  getPendingPairing(): PendingPairing | undefined;
  decidePairing(pairingId: string, approved: boolean, grantedScopes: McpScope[]): void;
}

/**
 * Page-facing MCP endpoints, registered under the `mcp` Group. Deliberately does NOT include
 * `setEnabled` or `auditExport`: `mcp_enabled` already flows through the generic SystemConfig
 * get/set plumbing every other device-local setting uses, and audit export is a client-side
 * JSON.stringify + download over the same data `audit` already returns — adding a second
 * endpoint for it would just duplicate `audit` (AGENTS.md: no dead/duplicate code).
 */
export class McpUIService {
  constructor(
    private readonly group: Group,
    private readonly controller: McpControllerFacade,
    private readonly approval: McpApprovalService,
    private readonly clientDAO: Pick<McpClientDAO, "all" | "get" | "save"> = new McpClientDAO(),
    private readonly auditDAO: Pick<McpAuditDAO, "all" | "clear" | "append"> = new McpAuditDAO()
  ) {}

  init(): void {
    this.group.on("status", this.getStatus.bind(this));
    this.group.on("setWriteSession", this.setWriteSession.bind(this));
    this.group.on("getWriteSession", this.getWriteSession.bind(this));
    this.group.on("clients", this.getClients.bind(this));
    this.group.on("revokeClient", this.revokeClient.bind(this));
    this.group.on("updateClientScopes", this.updateClientScopes.bind(this));
    this.group.on("revokeAllAndStop", this.revokeAllAndStop.bind(this));
    this.group.on("operation", this.getOperation.bind(this));
    this.group.on("operationDecision", this.decideOperation.bind(this));
    this.group.on("audit", this.getAudit.bind(this));
    this.group.on("auditClear", this.clearAudit.bind(this));
    this.group.on("pendingPairing", this.getPendingPairing.bind(this));
    this.group.on("pairingDecision", this.decidePairing.bind(this));
  }

  getPendingPairing(): PendingPairing | undefined {
    return this.controller.getPendingPairing();
  }

  decidePairing(param: { pairingId: string; approved: boolean; grantedScopes: McpScope[] }): void {
    const pending = this.controller.getPendingPairing();
    this.controller.decidePairing(param.pairingId, param.approved, param.grantedScopes);
    void this.auditDAO.append({
      eventId: uuidv4(),
      timestamp: Date.now(),
      clientId: param.pairingId,
      clientName: pending?.clientName ?? "",
      action: param.approved ? "pair.approve" : "pair.reject",
      decision: param.approved ? "approved" : "rejected",
      result: "success",
      correlationId: param.pairingId,
    });
  }

  getStatus(): McpBridgeStatus {
    return this.controller.getStatus();
  }

  setWriteSession(active: boolean): void {
    this.controller.setWriteSessionActive(active);
  }

  // Mirror of the session-only write flag so the Tools page can rehydrate after leave/refresh
  // without treating a remount as "user turned writes off". Re-reads chrome.storage.session so a
  // service-worker restart does not falsely report "off". Still dies with the browser session.
  getWriteSession(): Promise<boolean> {
    return this.controller.readWriteSessionActive();
  }

  getClients(): Promise<McpClient[]> {
    return this.clientDAO.all();
  }

  async revokeClient(clientId: string): Promise<void> {
    const client = await this.clientDAO.get(clientId);
    if (!client) return;
    await this.clientDAO.save({ ...client, revoked: true });
    this.controller.notifyClientRevoked(clientId);
    await this.auditDAO.append({
      eventId: uuidv4(),
      timestamp: Date.now(),
      clientId,
      clientName: client.displayName,
      action: "client.revoke",
      decision: "allowed",
      result: "success",
      correlationId: clientId,
    });
  }

  async updateClientScopes(param: { clientId: string; scopes: McpScope[] }): Promise<void> {
    const client = await this.clientDAO.get(param.clientId);
    if (!client || client.revoked) return;
    await this.clientDAO.save({ ...client, scopes: param.scopes });
    this.controller.updateClientScopes(param.clientId, param.scopes);
    await this.auditDAO.append({
      eventId: uuidv4(),
      timestamp: Date.now(),
      clientId: param.clientId,
      clientName: client.displayName,
      action: "client.update_scopes",
      decision: "allowed",
      result: "success",
      correlationId: param.clientId,
    });
  }

  async revokeAllAndStop(): Promise<void> {
    const clients = await this.clientDAO.all();
    const active = clients.filter((c) => !c.revoked);
    await Promise.all(active.map((c) => this.clientDAO.save({ ...c, revoked: true })));
    for (const c of active) {
      this.controller.notifyClientRevoked(c.clientId);
    }
    this.controller.stop();
    await this.auditDAO.append({
      eventId: uuidv4(),
      timestamp: Date.now(),
      clientId: "*",
      clientName: "",
      action: "client.revoke_all",
      decision: "allowed",
      result: "success",
      correlationId: uuidv4(),
    });
  }

  getOperation(operationId: string): Promise<(McpOperation & { requestingClientName?: string }) | undefined> {
    return this.approval.getOperationForUI(operationId);
  }

  decideOperation(param: {
    operationId: string;
    approved: boolean;
    enable?: boolean;
    rememberChoice?: "once" | "client";
  }): Promise<OperationStatusResult> {
    return this.approval.decide(param.operationId, param.approved, {
      enable: param.enable,
      rememberChoice: param.rememberChoice,
    });
  }

  getAudit(): Promise<McpAuditEvent[]> {
    return this.auditDAO.all();
  }

  clearAudit(): Promise<void> {
    return this.auditDAO.clear();
  }
}
