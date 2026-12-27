import type {
  BridgeClientStats,
  BridgeCommand,
  BridgeHeartbeatPayload,
  BridgeStatus,
} from "../core/types.js";

const CONNECTED_TTL_MS = 10_000;

interface PendingAck {
  resolve: (value: { ok: boolean; error?: string }) => void;
  timer: NodeJS.Timeout;
}

/**
 * In-memory coordinator for the optional LAB-only PerfAgent Luau bridge.
 * Roblox servers poll POST /api/bridge/heartbeat (~5 Hz while attached);
 * queued PC->mobile toggle commands piggyback directly in the HTTP response.
 */
export class BridgeState {
  private lastHeartbeatMs = 0;
  private clientId: string | null = null;
  private placeId: string | null = null;
  private toggles: Record<string, boolean | string | number> = {};
  private stats: BridgeClientStats | null = null;
  private commandQueue: BridgeCommand[] = [];
  private pendingAcks = new Map<string, PendingAck>();
  private nextCommandId = 1;

  isConnected(nowMs = Date.now()): boolean {
    return this.lastHeartbeatMs > 0 && nowMs - this.lastHeartbeatMs <= CONNECTED_TTL_MS;
  }

  getStatus(nowMs = Date.now()): BridgeStatus {
    const connected = this.isConnected(nowMs);
    return {
      connected,
      lastHeartbeatAt: this.lastHeartbeatMs > 0 ? new Date(this.lastHeartbeatMs).toISOString() : null,
      clientId: this.clientId,
      placeId: this.placeId,
      toggles: { ...this.toggles },
      stats: this.stats ? { ...this.stats } : null,
    };
  }

  listToggles(): Record<string, boolean | string | number> {
    if (!this.isConnected()) {
      throw new Error("BRIDGE_NOT_CONNECTED: No LAB PerfAgent client is currently connected.");
    }
    return { ...this.toggles };
  }

  handleHeartbeat(payload: BridgeHeartbeatPayload): { commands: BridgeCommand[] } {
    this.lastHeartbeatMs = Date.now();
    if (payload.clientId) this.clientId = payload.clientId;
    if (payload.placeId !== undefined && payload.placeId !== null) {
      this.placeId = String(payload.placeId);
    }
    if (payload.toggles && typeof payload.toggles === "object") {
      this.toggles = { ...this.toggles, ...payload.toggles };
    }
    if (payload.stats && typeof payload.stats === "object") {
      this.stats = payload.stats;
    }

    if (Array.isArray(payload.acks)) {
      for (const ack of payload.acks) {
        const pending = this.pendingAcks.get(ack.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAcks.delete(ack.id);
          pending.resolve({ ok: Boolean(ack.ok), error: ack.error });
        }
      }
    }

    const commands = this.commandQueue.splice(0, this.commandQueue.length);
    return { commands };
  }

  async setToggle(
    name: string,
    value: boolean | string | number,
    timeoutMs = 5000,
  ): Promise<{ name: string; value: boolean | string | number; acked: boolean }> {
    if (!this.isConnected()) {
      throw new Error("BRIDGE_NOT_CONNECTED: No LAB PerfAgent client is currently connected.");
    }
    if (Object.keys(this.toggles).length > 0 && !(name in this.toggles)) {
      throw new Error(
        `UNKNOWN_TOGGLE: '${name}' is not registered. Available: ${Object.keys(this.toggles).join(", ")}`,
      );
    }

    const id = `cmd_${this.nextCommandId++}`;
    this.commandQueue.push({ id, type: "toggle", name, value });

    const ack = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(id);
        resolve({ ok: false, error: `Timed out waiting for client ack after ${timeoutMs}ms` });
      }, timeoutMs);
      this.pendingAcks.set(id, { resolve, timer });
    });

    if (!ack.ok) {
      throw new Error(ack.error || `Toggle '${name}' was rejected by client.`);
    }

    this.toggles[name] = value;
    return { name, value, acked: true };
  }
}
