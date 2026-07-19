import { generateNonce, verifyMac } from "../auth/challenge.js";
import type { TokenStore } from "../auth/token-store.js";
import type { PairingManager } from "../auth/pairing.js";
import type { AuthFailureLockout, ConcurrencyLimiter, WindowedRateLimiter } from "./rate-limit.js";
import { hasAnyWriteScope } from "../auth/scopes.js";
import {
  ACTION_REQUIRED_SCOPE,
  BRIDGE_ACTIONS,
  WRITE_ACTIONS,
  type BridgeAction,
  type McpScope,
} from "../shared/protocol.js";
import type { HostToShimMessage, ShimToHostMessage } from "./messages.js";
import { isShimToHostMessage } from "./messages.js";

export type SessionPhase = "unauthenticated" | "challenged" | "ready" | "closed";

export interface BridgeCallOutcome {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string; operationId?: string };
}

export interface SessionDeps {
  connectionId: string;
  endpointName: string;
  serverInfo: { name: string; version: string };
  tokenStore: Pick<TokenStore, "get" | "touchLastUsed">;
  pairingManager: PairingManager;
  authFailureLockout: AuthFailureLockout;
  readLimiter: WindowedRateLimiter;
  writeLimiter: WindowedRateLimiter;
  concurrencyLimiter: ConcurrencyLimiter;
  send: (message: HostToShimMessage) => void;
  // Forwards an authenticated call to the extension bridge; resolves with its response.
  dispatchBridgeCall: (clientId: string, action: BridgeAction, input: unknown) => Promise<BridgeCallOutcome>;
  // Surfaces a new pairing request to the extension (opens the pairing dialog). The actual
  // approve/reject decision arrives later, out of band, via `resolvePairing`.
  onPairingRequested: (params: {
    pairingId: string;
    clientName: string;
    requestedScopes: McpScope[];
    code: string;
  }) => void;
}

/**
 * Owns one socket connection's protocol state machine: handshake, pairing, and steady-state call
 * dispatch. Pure protocol logic — actual socket I/O (framing into lines, writing bytes) lives in
 * broker/server.ts, which feeds this class one parsed JSON message at a time via `onMessage` and
 * receives outbound messages via the injected `send`.
 */
export class SessionHandler {
  private phase: SessionPhase = "unauthenticated";
  private clientId: string | undefined;
  private scopes: McpScope[] = [];
  private pendingNonce: string | undefined;

  constructor(private readonly deps: SessionDeps) {}

  getPhase(): SessionPhase {
    return this.phase;
  }

  getClientId(): string | undefined {
    return this.clientId;
  }

  close(): void {
    this.phase = "closed";
  }

  async onMessage(raw: unknown): Promise<void> {
    if (this.phase === "closed") return;
    if (!isShimToHostMessage(raw)) {
      this.deny("INVALID_REQUEST");
      return;
    }
    const message = raw as ShimToHostMessage;

    switch (message.t) {
      case "hello":
        await this.handleHello(message);
        return;
      case "auth":
        await this.handleAuth(message);
        return;
      case "pair":
        this.handlePair(message);
        return;
      case "call":
        await this.handleCall(message);
        return;
    }
  }

  /** Called by the broker once the extension has decided a pairing request (out of band). */
  resolvePairing(params: {
    pairingId: string;
    approved: boolean;
    clientId?: string;
    token?: string;
    grantedScopes?: McpScope[];
  }): void {
    this.deps.pairingManager.resolve(params.pairingId);
    this.deps.send({
      t: "pair_result",
      approved: params.approved,
      clientId: params.clientId,
      token: params.token,
      grantedScopes: params.grantedScopes,
    });
  }

  private async handleHello(message: Extract<ShimToHostMessage, { t: "hello" }>): Promise<void> {
    if (this.deps.authFailureLockout.isLockedOut(this.deps.endpointName)) {
      this.deny("RATE_LIMITED");
      return;
    }
    if (!message.clientId) {
      // A `hello` with no clientId signals "wants pairing", but pairing actually happens via a
      // dedicated `pair` message (see handlePair) rather than continuing this handshake. A hello
      // with no clientId can't proceed down the authenticated handshake, so we guide the shim to
      // the pairing flow instead of silently hanging.
      this.deny("UNAUTHENTICATED");
      return;
    }
    this.clientId = message.clientId;
    this.pendingNonce = generateNonce();
    this.phase = "challenged";
    this.deps.send({ t: "challenge", nonce: this.pendingNonce });
  }

  private async handleAuth(message: Extract<ShimToHostMessage, { t: "auth" }>): Promise<void> {
    if (this.phase !== "challenged" || !this.pendingNonce || message.clientId !== this.clientId) {
      this.deny("INVALID_REQUEST");
      return;
    }
    const stored = this.deps.tokenStore.get(message.clientId);
    if (!stored || stored.revoked) {
      this.recordAuthFailure();
      this.deny("UNAUTHENTICATED");
      return;
    }
    const valid = verifyMac(stored.tokenHash, this.pendingNonce, this.deps.endpointName, message.mac);
    if (!valid) {
      this.recordAuthFailure();
      this.deny("UNAUTHENTICATED");
      return;
    }

    this.deps.authFailureLockout.recordSuccess(this.deps.endpointName);
    this.scopes = stored.scopes;
    this.phase = "ready";
    await this.deps.tokenStore.touchLastUsed(this.clientId!);
    this.deps.send({
      t: "ready",
      scopes: this.scopes,
      serverInfo: this.deps.serverInfo,
    });
  }

  private recordAuthFailure(): void {
    this.deps.authFailureLockout.recordFailure(this.deps.endpointName);
  }

  private handlePair(message: Extract<ShimToHostMessage, { t: "pair" }>): void {
    // Pairing is only for a fresh unauthenticated connection. An already-ready session must
    // disconnect and re-pair (or the user revokes) rather than stacking a second identity.
    if (this.phase === "ready" || this.phase === "challenged") {
      this.deny("INVALID_REQUEST");
      return;
    }
    const result = this.deps.pairingManager.requestPairing({
      clientName: message.clientName,
      requestedScopes: message.requestedScopes,
      connectionId: this.deps.connectionId,
    });
    if (!result.ok) {
      this.deny(result.reason === "RATE_LIMITED" ? "RATE_LIMITED" : "INVALID_REQUEST");
      return;
    }
    this.deps.send({ t: "pair_pending", pairingId: result.pairing.pairingId, code: result.pairing.code });
    this.deps.onPairingRequested({
      pairingId: result.pairing.pairingId,
      clientName: result.pairing.clientName,
      requestedScopes: result.pairing.requestedScopes,
      code: result.pairing.code,
    });
  }

  private async handleCall(message: Extract<ShimToHostMessage, { t: "call" }>): Promise<void> {
    if (this.phase !== "ready" || !this.clientId) {
      this.sendResult(message.id, { ok: false, error: { code: "UNAUTHENTICATED", message: "not authenticated" } });
      return;
    }

    // Defense in depth: reject unknown actions and missing scopes here, not only in the extension
    // or the shim's tools/list filter (a hand-written socket client can bypass tools/list).
    if (!(BRIDGE_ACTIONS as readonly string[]).includes(message.action)) {
      this.sendResult(message.id, {
        ok: false,
        error: { code: "INVALID_REQUEST", message: `unknown action: ${String(message.action)}` },
      });
      return;
    }
    const action = message.action as BridgeAction;
    if (action.startsWith("operations.")) {
      if (!hasAnyWriteScope(this.scopes)) {
        this.sendResult(message.id, {
          ok: false,
          error: { code: "INSUFFICIENT_SCOPE", message: "operations require a write scope" },
        });
        return;
      }
    } else {
      const required = ACTION_REQUIRED_SCOPE[action];
      if (!this.scopes.includes(required)) {
        this.sendResult(message.id, {
          ok: false,
          error: { code: "INSUFFICIENT_SCOPE", message: `missing scope ${required}` },
        });
        return;
      }
    }

    const isWrite = WRITE_ACTIONS.includes(action);
    const limiter = isWrite ? this.deps.writeLimiter : this.deps.readLimiter;
    const rate = limiter.check(this.clientId);
    if (!rate.allowed) {
      this.sendResult(message.id, {
        ok: false,
        error: { code: "RATE_LIMITED", message: `retry after ${rate.retryAfterSeconds}s` },
      });
      return;
    }

    if (!this.deps.concurrencyLimiter.tryAcquire(this.clientId)) {
      this.sendResult(message.id, { ok: false, error: { code: "RATE_LIMITED", message: "too many concurrent calls" } });
      return;
    }

    try {
      const outcome = await this.deps.dispatchBridgeCall(this.clientId, action, message.input);
      // Refresh lastUsed on every successful call so the settings UI is not stuck at auth time.
      if (outcome.ok) {
        void this.deps.tokenStore.touchLastUsed(this.clientId);
      }
      this.sendResult(message.id, outcome);
    } finally {
      this.deps.concurrencyLimiter.release(this.clientId);
    }
  }

  private sendResult(id: string, outcome: BridgeCallOutcome): void {
    if (outcome.ok) {
      this.deps.send({ t: "result", id, ok: true, result: outcome.result });
    } else {
      this.deps.send({
        t: "result",
        id,
        ok: false,
        error: outcome.error ?? { code: "INTERNAL_ERROR", message: "unknown error" },
      });
    }
  }

  private deny(code: string): void {
    this.deps.send({ t: "deny", code });
  }
}
