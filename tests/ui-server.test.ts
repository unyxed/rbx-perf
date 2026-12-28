import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeviceAdapter } from "../src/adapters/device-adapter.js";
import { SessionStore } from "../src/core/session-store.js";
import { SCHEMA_VERSION } from "../src/core/types.js";
import { ParserRegistry } from "../src/parsers/dump-parser.js";
import { HtmlInspectorParser } from "../src/parsers/html-inspector-parser.js";
import { createUiServer, rewriteLibMpViewerHtml } from "../src/ui/server.js";

const stubAdapter: DeviceAdapter = {
  kind: "android-usb",
  async listDevices() { return []; },
  async runDoctorChecks() { return []; },
  async connect() {
    return {
      id: "D1",
      state: "device",
      manufacturer: "samsung",
      model: "SM-A336E",
      androidVersion: "16",
      ramMb: 7399,
      refreshRateHz: 90,
      soc: "s5e8825",
    };
  },
  async disconnect() {},
  async sampleFrameStats() {
    return { tMs: 0, fps: 42.5, frameMsAvg: 23.5, frameMsMax: 31.2, jank: 0, bigJank: 0, source: "stub" };
  },
  async sampleThermals() {
    return { tMs: 0, batteryTempC: 31.4, batteryPct: 80, charging: false, cpuFreqMhz: [2000, 2288] };
  },
  async fetchMicroProfilerDump() { throw new Error("stub"); },
};

describe("UI server", () => {
  let tempDir: string;
  let store: SessionStore;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-ui-"));
    store = new SessionStore(tempDir);
    const server = createUiServer({
      adapter: stubAdapter,
      store,
      parserRegistry: new ParserRegistry([new HtmlInspectorParser()]),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  afterEach(async () => {
    await closeServer();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("rewrites Roblox CDN LibMP URLs to local vendor paths", () => {
    const raw = `<!DOCTYPE html><html>
      <script src="https://client-assets.roblox.com/scripts/libmp/1.1/libmp.js"></script>
      <script src="https://client-assets.roblox.com/scripts/libmp/1.1/tools.js"></script>
      <script src="https://client-assets.roblox.com/scripts/libmp/1.1/viewer.js"></script>
    </html>`;
    const rewritten = rewriteLibMpViewerHtml(raw);
    expect(rewritten).not.toContain("client-assets.roblox.com");
    expect(rewritten).toContain("/vendor/libmp/1.1/libmp.js");
    expect(rewritten).toContain("/vendor/libmp/1.1/tools.js");
    expect(rewritten).toContain("/vendor/libmp/1.1/viewer.js");
  });

  it("serves static UI, vendored LibMP JS, sessions API, and rewritten viewer HTML", async () => {
    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s1",
      startedAt: "2026-12-27T12:00:00.000Z",
      endedAt: null,
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: "surfaceflinger-latency",
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: ["lobby"],
      flags: { graphics: "5" },
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });
    await store.saveCaptureHtml(
      "s1",
      "hitch_0001",
      `<!DOCTYPE html><html><script src="https://client-assets.roblox.com/scripts/libmp/1.1/viewer.js"></script></html>`,
    );

    const indexRes = await fetch(`${baseUrl}/`);
    expect(indexRes.status).toBe(200);
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain("rbx-perf");
    expect(indexHtml).toContain('data-role="client"');
    expect(indexHtml).toContain('data-role="server"');
    expect(indexHtml).toContain('data-view="memory"');
    expect(indexHtml).toContain('id="mem-alloc-scopes"');
    expect(indexHtml).toContain('src="/flamegraph.js"');
    expect(indexHtml).toContain('data-renderer="native"');
    expect(indexHtml).toContain('data-renderer="raw"');
    expect(indexHtml).not.toContain('data-view="server"');

    const fgRes = await fetch(`${baseUrl}/flamegraph.js`);
    expect(fgRes.status).toBe(200);
    expect(await fgRes.text()).toContain("RbxFlameGraph");

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    expect(cssRes.status).toBe(200);
    const cssText = await cssRes.text();
    expect(cssText).toContain('data-theme="light"');
    expect(cssText).toContain(".scope-popover::after");
    expect(cssText).toContain(".scope-name-wrap.pinned");

    const vendorRes = await fetch(`${baseUrl}/vendor/libmp/1.1/libmp.js`);
    expect(vendorRes.status).toBe(200);
    expect((await vendorRes.text()).length).toBeGreaterThan(1000);

    const sessionsRes = await fetch(`${baseUrl}/api/sessions`);
    expect(sessionsRes.status).toBe(200);
    const listJson = (await sessionsRes.json()) as { sessions: Array<{ sessionId: string }> };
    expect(listJson.sessions[0]?.sessionId).toBe("s1");

    const viewerRes = await fetch(`${baseUrl}/api/sessions/s1/capture/hitch_0001/viewer`);
    expect(viewerRes.status).toBe(200);
    const viewerHtml = await viewerRes.text();
    expect(viewerHtml).toContain("/vendor/libmp/1.1/viewer.js");
    expect(viewerHtml).not.toContain("client-assets.roblox.com");
  });

  it("supports experience/place CRUD and session deletion via HTTP API", async () => {
    const expRes = await fetch(`${baseUrl}/api/experiences`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Sail Me!", universeId: "10335163811" }),
    });
    expect(expRes.status).toBe(200);

    const placeRes = await fetch(`${baseUrl}/api/experiences/sail-me/places`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Lobby",
        defaults: { graphics: "5", hitchMs: 45, frames: 60, video: true },
      }),
    });
    expect(placeRes.status).toBe(200);

    const treeRes = await fetch(`${baseUrl}/api/experiences`);
    const treeJson = (await treeRes.json()) as {
      experiences: Array<{ slug: string; places: Array<{ slug: string }> }>;
    };
    expect(treeJson.experiences[0]?.slug).toBe("sail-me");
    expect(treeJson.experiences[0]?.places[0]?.slug).toBe("lobby");

    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "nested-1",
      experience: "sail-me",
      place: "lobby",
      startedAt: "2026-12-27T12:00:00.000Z",
      endedAt: null,
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: null,
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: [],
      flags: {},
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });

    const delRes = await fetch(`${baseUrl}/api/sessions/nested-1`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await store.listSessions()).toHaveLength(0);
  });

  it("serves favicon.svg, budget preset CRUD, and audit endpoint", async () => {
    const iconRes = await fetch(`${baseUrl}/favicon.svg`);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toContain("image/svg+xml");

    const createPreset = await fetch(`${baseUrl}/api/presets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Test Preset",
        minFpsAvg: 45,
        minFpsLow1Pct: 30,
        maxGpuMs: 16,
        maxHitchMs: 40,
      }),
    });
    expect(createPreset.status).toBe(200);

    const listPresets = await fetch(`${baseUrl}/api/presets`);
    const presetJson = (await listPresets.json()) as { presets: Array<{ slug: string }> };
    expect(presetJson.presets.some((p) => p.slug === "test-preset")).toBe(true);

    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "audit-s1",
      startedAt: "2026-12-27T12:00:00.000Z",
      endedAt: null,
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: null,
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: [],
      flags: {},
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });

    const auditRes = await fetch(`${baseUrl}/api/sessions/audit-s1/audit?preset=test-preset`);
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as { preset: { slug: string } };
    expect(auditJson.preset.slug).toBe("test-preset");

    const delPreset = await fetch(`${baseUrl}/api/presets/test-preset`, { method: "DELETE" });
    expect(delPreset.status).toBe(200);
  });

  it("serves /api/live/sample with frame and thermal preview metrics", async () => {
    const res = await fetch(`${baseUrl}/api/live/sample`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      watching: boolean;
      frame: { fps: number; frameMsMax: number } | null;
      thermal: { batteryTempC: number; cpuFreqMhz: number[] } | null;
    };
    expect(json.watching).toBe(false);
    expect(json.frame?.fps).toBe(42.5);
    expect(json.thermal?.batteryTempC).toBe(31.4);
  });

  it("streams /api/live/stream as SSE with frame events", async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/live/stream`, { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    try {
      for (let i = 0; i < 4; i += 1) {
        const { value, done } = await reader.read();
        if (done) break;
        collected += decoder.decode(value, { stream: true });
        if (collected.includes('"type":"frame"')) break;
      }
    } finally {
      controller.abort();
      reader.cancel().catch(() => {});
    }
    expect(collected).toContain('"type":"frame"');
    expect(collected).toContain('"fps":42.5');
  });
});
