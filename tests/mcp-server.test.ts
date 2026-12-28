import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeviceAdapter } from "../src/adapters/device-adapter.js";
import { SessionStore } from "../src/core/session-store.js";
import { SCHEMA_VERSION } from "../src/core/types.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ParserRegistry } from "../src/parsers/dump-parser.js";
import { HtmlInspectorParser } from "../src/parsers/html-inspector-parser.js";

const stubAdapter: DeviceAdapter = {
  kind: "android-usb",
  async listDevices() { return []; },
  async runDoctorChecks() {
    return [{ id: "adb.installed", status: "pass", summary: "adb ok" }];
  },
  async connect() { throw new Error("stub"); },
  async disconnect() {},
  async sampleFrameStats() { return null; },
  async sampleThermals() { return null; },
  async fetchMicroProfilerDump() { throw new Error("stub"); },
};

describe("MCP server", () => {
  let tempDir: string;
  let store: SessionStore;
  let client: Client;
  let closeAll: () => Promise<void>;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-mcp-"));
    store = new SessionStore(tempDir);
    const server = createMcpServer({
      adapter: stubAdapter,
      store,
      parserRegistry: new ParserRegistry([new HtmlInspectorParser()]),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    closeAll = async () => {
      await client.close();
      await server.close();
    };
  });

  afterEach(async () => {
    await closeAll();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("registers all 14 MCP tools and serves doctor + list_sessions", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "perf_analyze",
      "perf_audit",
      "perf_capture",
      "perf_diff",
      "perf_doctor",
      "perf_get_hitch",
      "perf_list_sessions",
      "perf_list_toggles",
      "perf_memory",
      "perf_memory_diff",
      "perf_set_toggle",
      "perf_watch_start",
      "perf_watch_status",
      "perf_watch_stop",
    ]);

    const doctorRes = await client.callTool({ name: "perf_doctor", arguments: {} });
    const doctorText = (doctorRes.content as Array<{ text: string }>)[0]!.text;
    const doctorJson = JSON.parse(doctorText) as { ready: boolean };
    expect(doctorJson.ready).toBe(true);

    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "s1",
      startedAt: "2026-12-27T12:00:00.000Z",
      endedAt: null,
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: null,
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: ["mcp-test"],
      flags: {},
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });

    const listRes = await client.callTool({ name: "perf_list_sessions", arguments: { tag: "mcp-test" } });
    const listText = (listRes.content as Array<{ text: string }>)[0]!.text;
    const listJson = JSON.parse(listText) as { sessions: Array<{ sessionId: string }> };
    expect(listJson.sessions[0]?.sessionId).toBe("s1");
  });
});
