import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AndroidUsbAdapter } from "../src/adapters/android-usb/adapter.js";
import { captureOnce } from "../src/core/capture-service.js";
import { SessionStore } from "../src/core/session-store.js";
import { ParserRegistry } from "../src/parsers/dump-parser.js";
import { HtmlInspectorParser } from "../src/parsers/html-inspector-parser.js";
import {
  FakeCommandRunner,
  startMockMicroProfilerServer,
  type MockMicroProfilerServer,
} from "./helpers/fake-runner.js";

function makeDeviceRunner() {
  return new FakeCommandRunner((cmd, args) => {
    if (cmd === "adb") {
      if (args[0] === "devices") {
        return { exitCode: 0, stdout: "List of devices attached\nZY22CAP\tdevice\n", stderr: "" };
      }
      if (args.includes("forward")) {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      if (args.includes("getprop")) {
        const prop = args[args.length - 1];
        const map: Record<string, string> = {
          "ro.product.manufacturer": "motorola",
          "ro.product.model": "moto g05",
          "ro.build.version.release": "15",
          "ro.hardware": "mt6769",
        };
        return { exitCode: 0, stdout: `${map[prop ?? ""] ?? ""}\n`, stderr: "" };
      }
      if (args.includes("/proc/meminfo")) {
        return { exitCode: 0, stdout: "MemTotal: 4096000 kB\n", stderr: "" };
      }
      if (args.includes("display")) {
        return { exitCode: 0, stdout: "refreshRate=60.0\n", stderr: "" };
      }
      if (args.includes("battery")) {
        return { exitCode: 0, stdout: "USB powered: true\nlevel: 75\nscale: 100\ntemperature: 350\n", stderr: "" };
      }
      if (args.includes("scaling_cur_freq")) {
        return { exitCode: 0, stdout: "1800000\n1600000\n", stderr: "" };
      }
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  });
}

describe("SessionStore + captureOnce", () => {
  let tempDir: string;
  let server: MockMicroProfilerServer | null = null;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-test-"));
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it("captures an embedded-JSON fixture dump and writes all session files", async () => {
    const html = `<!doctype html><html><body>
      <script id="rbx-perf-frames" type="application/json">${JSON.stringify({
        frames: [
          {
            frameIndex: 1,
            totalMs: 22.1,
            gpuMs: 19.0,
            cpuWaitsForGpuMs: 2.0,
            topScopes: [{ name: "ShadowMapSystem", inclusiveMs: 5.2, selfMs: 5.1 }],
            labels: ["PERF:Lobby"],
          },
          {
            frameIndex: 2,
            totalMs: 64.5,
            gpuMs: 23.4,
            cpuWaitsForGpuMs: 4.1,
            topScopes: [{ name: "Replicator_ProcessPackets", inclusiveMs: 41.2, selfMs: 39.8 }],
            labels: ["PERF:Combat"],
          },
        ],
      })}</script>
    </body></html>`;

    server = await startMockMicroProfilerServer(() => ({ body: html }));
    const store = new SessionStore(tempDir);
    const adapter = new AndroidUsbAdapter({
      runner: makeDeviceRunner(),
      microProfilerPort: server.port,
    });
    const parsers = new ParserRegistry([new HtmlInspectorParser()]);

    const first = await captureOnce(adapter, store, parsers, {
      frames: 120,
      tags: ["battle", "arena"],
      flags: { graphics: "5" },
      note: "baseline capture",
    });

    expect(server.requests).toEqual(["/120"]);
    expect(first.sessionCreated).toBe(true);
    expect(first.hitchId).toBe("hitch_0001");
    expect(first.peakFrame?.totalMs).toBe(64.5);
    expect(first.thermal?.batteryTempC).toBe(35.0);

    // Append second capture to the same session
    const second = await captureOnce(adapter, store, parsers, {
      sessionId: first.sessionId,
      frames: 60,
    });
    expect(second.sessionCreated).toBe(false);
    expect(second.hitchId).toBe("hitch_0002");
    expect(server.requests).toEqual(["/120", "/60"]);

    const meta = await store.readMeta(first.sessionId);
    expect(meta?.tags).toEqual(["battle", "arena"]);
    expect(meta?.flags).toEqual({ graphics: "5" });

    const hitches = await store.readHitches(first.sessionId);
    expect(hitches?.hitches).toHaveLength(2);
    expect(hitches?.hitches[0]?.signature).toBe("CPU:Replicator_ProcessPackets");

    const summary = await store.readSummary(first.sessionId);
    expect(summary?.jank.hitchesCaptured).toBe(2);
    expect(summary?.profilerTotals.avgGpuMs).toBe(23.4);

    const timeline = await store.readTimeline(first.sessionId);
    expect(timeline.filter((e) => e.type === "capture")).toHaveLength(2);

    const savedHtml = await readFile(join(store.sessionDir(first.sessionId), first.dumpPath), "utf8");
    expect(savedHtml).toContain("Replicator_ProcessPackets");

    const filtered = await store.listSessions({ tag: "arena" });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.sessionId).toBe(first.sessionId);
    expect(await store.listSessions({ tag: "missing" })).toHaveLength(0);
  });

  it("handles WASM-compressed HTML dumps honestly without fabricating timings", async () => {
    server = await startMockMicroProfilerServer(() => ({
      body: "<!doctype html><html><script>function CalculateTimers(){}</script></html>",
    }));

    const store = new SessionStore(tempDir);
    const adapter = new AndroidUsbAdapter({
      runner: makeDeviceRunner(),
      microProfilerPort: server.port,
    });
    const parsers = new ParserRegistry([new HtmlInspectorParser()]);

    const result = await captureOnce(adapter, store, parsers, { frames: 120 });
    expect(result.parser.name).toBe("html-inspector");
    expect(result.parser.wasmCompressed).toBe(true);
    expect(result.peakFrame).toBeNull();
    expect(result.parser.note).toContain("WASM/binary-encoded");
  });

  it("throws a clear error when MicroProfiler returns HTTP 500", async () => {
    server = await startMockMicroProfilerServer(() => ({ status: 500, body: "boom" }));
    const store = new SessionStore(tempDir);
    const adapter = new AndroidUsbAdapter({
      runner: makeDeviceRunner(),
      microProfilerPort: server.port,
    });
    const parsers = new ParserRegistry([new HtmlInspectorParser()]);

    await expect(captureOnce(adapter, store, parsers, { frames: 30 })).rejects.toThrow(/HTTP 500/);
  });
});
