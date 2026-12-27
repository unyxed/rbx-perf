import { describe, expect, it } from "vitest";
import { BridgeState } from "../src/bridge/bridge-server.js";

describe("BridgeState", () => {
  it("throws BRIDGE_NOT_CONNECTED when no LAB client has sent a heartbeat", async () => {
    const bridge = new BridgeState();
    expect(bridge.isConnected()).toBe(false);
    expect(() => bridge.listToggles()).toThrow(/BRIDGE_NOT_CONNECTED/);
    await expect(bridge.setToggle("shadows", false)).rejects.toThrow(/BRIDGE_NOT_CONNECTED/);
  });

  it("registers toggles via heartbeat, delivers piggybacked commands, and resolves on ack", async () => {
    const bridge = new BridgeState();
    const hb1 = bridge.handleHeartbeat({
      clientId: "12345",
      placeId: "999",
      toggles: { shadows: true, particles: true },
      stats: { renderGpuMs: 21.5, memoryMb: 820, graphicsQuality: 5 },
    });
    expect(hb1.commands).toEqual([]);
    expect(bridge.isConnected()).toBe(true);
    expect(bridge.listToggles()).toEqual({ shadows: true, particles: true });

    // Trigger toggle from PC side
    const togglePromise = bridge.setToggle("shadows", false, 2000);

    // Next client heartbeat receives queued command
    const hb2 = bridge.handleHeartbeat({ toggles: { shadows: true, particles: true } });
    expect(hb2.commands).toHaveLength(1);
    const cmd = hb2.commands[0]!;
    expect(cmd).toMatchObject({ type: "toggle", name: "shadows", value: false });

    // Client sends ack on following heartbeat
    bridge.handleHeartbeat({
      toggles: { shadows: false, particles: true },
      acks: [{ id: cmd.id, ok: true }],
    });

    const result = await togglePromise;
    expect(result).toEqual({ name: "shadows", value: false, acked: true });
    expect(bridge.listToggles().shadows).toBe(false);
  });

  it("rejects unregistered toggle names", async () => {
    const bridge = new BridgeState();
    bridge.handleHeartbeat({ toggles: { shadows: true } });
    await expect(bridge.setToggle("unknown", false)).rejects.toThrow(/UNKNOWN_TOGGLE/);
  });
});
