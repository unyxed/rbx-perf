import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { DeviceAdapter } from "../adapters/device-adapter.js";
import { BridgeState } from "../bridge/bridge-server.js";
import { analyzeSession } from "../core/analyze-service.js";
import { auditSession } from "../core/audit-service.js";
import { buildDoctorReport, captureOnce } from "../core/capture-service.js";
import { diffSessions } from "../core/diff-engine.js";
import { diffSessionMemory, getSessionMemory } from "../core/memory-service.js";
import { PresetStore } from "../core/presets.js";
import type { SessionStore } from "../core/session-store.js";
import { SCHEMA_VERSION, type SessionSummary } from "../core/types.js";
import { startWatchSession, type WatchController } from "../core/watch-service.js";
import type { ParserRegistry } from "../parsers/dump-parser.js";

export interface McpDeps {
  adapter: DeviceAdapter;
  store: SessionStore;
  parserRegistry: ParserRegistry;
  presetStore?: PresetStore;
  bridge?: BridgeState;
}

interface ActiveWatch {
  controller: WatchController;
  sessionId: string;
  startedAt: string;
  hitchesCaptured: number;
  lastFps: number | null;
  lastTempC: number | null;
  done: boolean;
  summary: SessionSummary | null;
}

function asTextResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

export function createMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer({
    name: "rbx-perf",
    version: "0.1.0",
  });

  const activeWatches = new Map<string, ActiveWatch>();
  const bridge = deps.bridge ?? new BridgeState();
  const presetStore = deps.presetStore ?? new PresetStore(deps.store.rootDir);

  server.registerTool(
    "perf_doctor",
    {
      description:
        "Run pre-flight checks on host tools, USB connection, battery thermals, adb forward :1338, and Roblox MicroProfiler reachability.",
      inputSchema: {
        device: z.string().optional(),
        fix: z.boolean().optional(),
        noVideo: z.boolean().optional(),
      },
    },
    async ({ device, fix, noVideo }) => {
      const checks = await deps.adapter.runDoctorChecks({
        deviceId: device,
        fix: Boolean(fix),
        noVideo: Boolean(noVideo),
      });
      const devCheck = checks.find((c) => c.id === "adb.device" && c.status === "pass");
      const deviceId = typeof devCheck?.data?.serial === "string" ? devCheck.data.serial : null;
      return asTextResult(buildDoctorReport(deps.adapter.kind, checks, deviceId));
    },
  );

  server.registerTool(
    "perf_list_sessions",
    {
      description: "List stored profiling sessions and compact metadata.",
      inputSchema: {
        experience: z.string().optional(),
        place: z.string().optional(),
        tag: z.string().optional(),
        limit: z.number().int().positive().optional(),
      },
    },
    async ({ experience, place, tag, limit }) => {
      const sessions = await deps.store.listSessions({ experience, place, tag, limit });
      return asTextResult({ schemaVersion: SCHEMA_VERSION, sessions });
    },
  );

  server.registerTool(
    "perf_capture",
    {
      description: "Trigger an immediate MicroProfiler capture over USB and parse it with LibMP.",
      inputSchema: {
        sessionId: z.string().optional(),
        experience: z.string().optional(),
        place: z.string().optional(),
        device: z.string().optional(),
        frames: z.number().int().positive().optional(),
        tags: z.array(z.string()).optional(),
        flags: z.record(z.string(), z.string()).optional(),
        note: z.string().optional(),
      },
    },
    async ({ sessionId, experience, place, device, frames, tags, flags, note }) => {
      try {
        const result = await captureOnce(deps.adapter, deps.store, deps.parserRegistry, {
          sessionId,
          experience,
          place,
          deviceId: device,
          frames,
          tags,
          flags,
          note,
        });
        return asTextResult(result);
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  server.registerTool(
    "perf_watch_start",
    {
      description: "Start a background live zero-code watch session (streams SurfaceFlinger FPS/thermals and auto-captures hitches).",
      inputSchema: {
        experience: z.string().optional(),
        place: z.string().optional(),
        device: z.string().optional(),
        durationSec: z.number().positive().optional(),
        hitchMs: z.number().positive().optional(),
        cooldownMs: z.number().int().positive().optional(),
        frames: z.number().int().positive().optional(),
        tags: z.array(z.string()).optional(),
        flags: z.record(z.string(), z.string()).optional(),
        note: z.string().optional(),
        noVideo: z.boolean().optional(),
      },
    },
    async ({ experience, place, device, durationSec, hitchMs, cooldownMs, frames, tags, flags, note, noVideo }) => {
      let stateRef: ActiveWatch | null = null;
      const controller = startWatchSession(deps.adapter, deps.store, deps.parserRegistry, {
        experience,
        place,
        deviceId: device,
        durationSec,
        hitchMs,
        cooldownMs,
        frames,
        tags,
        flags,
        note,
        video: !noVideo,
        onEvent(event) {
          if (!stateRef) return;
          if (event.type === "frame") stateRef.lastFps = event.sample.fps;
          if (event.type === "thermal") stateRef.lastTempC = event.sample.batteryTempC;
          if (event.type === "hitch_captured") stateRef.hitchesCaptured += 1;
          if (event.type === "stopped") {
            stateRef.done = true;
            stateRef.summary = event.summary;
          }
        },
      });
      const sessionId = await controller.sessionId;
      stateRef = {
        controller,
        sessionId,
        startedAt: new Date().toISOString(),
        hitchesCaptured: 0,
        lastFps: null,
        lastTempC: null,
        done: false,
        summary: null,
      };
      activeWatches.set(sessionId, stateRef);
      void controller.done.catch(() => {
        if (stateRef) stateRef.done = true;
      });
      return asTextResult({ sessionId, startedAt: stateRef.startedAt, running: true });
    },
  );

  server.registerTool(
    "perf_watch_status",
    {
      description: "Check live status of a running or completed watch session.",
      inputSchema: {
        sessionId: z.string(),
      },
    },
    async ({ sessionId }) => {
      const watch = activeWatches.get(sessionId);
      if (!watch) {
        const summary = await deps.store.readSummary(sessionId);
        if (!summary) {
          return asTextResult({ ok: false, error: `Session '${sessionId}' not found.` }, true);
        }
        return asTextResult({ sessionId, running: false, summary });
      }
      return asTextResult({
        sessionId,
        running: !watch.done,
        hitchesCaptured: watch.hitchesCaptured,
        lastFps: watch.lastFps,
        lastTempC: watch.lastTempC,
        summary: watch.summary,
      });
    },
  );

  server.registerTool(
    "perf_watch_stop",
    {
      description: "Stop a running watch session and return its finalized summary.",
      inputSchema: {
        sessionId: z.string(),
      },
    },
    async ({ sessionId }) => {
      const watch = activeWatches.get(sessionId);
      if (!watch) {
        return asTextResult({ ok: false, error: `No active watch '${sessionId}'.` }, true);
      }
      watch.controller.stop();
      const summary = await watch.controller.done;
      activeWatches.delete(sessionId);
      return asTextResult(summary);
    },
  );

  server.registerTool(
    "perf_analyze",
    {
      description: "Analyze a session, cluster recurring hitches, aggregate top CPU scopes, and return factual findings.",
      inputSchema: {
        sessionId: z.string(),
        reparse: z.boolean().optional(),
        top: z.number().int().positive().optional(),
      },
    },
    async ({ sessionId, reparse, top }) => {
      try {
        const report = await analyzeSession(deps.store, deps.parserRegistry, sessionId, {
          reparse,
          top,
        });
        return asTextResult(report);
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  server.registerTool(
    "perf_get_hitch",
    {
      description: "Inspect a single hitch event (peak frame breakdown, top scopes, dump/clip paths).",
      inputSchema: {
        sessionId: z.string(),
        hitchId: z.string(),
      },
    },
    async ({ sessionId, hitchId }) => {
      const doc = await deps.store.readHitches(sessionId);
      const hitch = doc?.hitches.find((h) => h.hitchId === hitchId);
      if (!hitch) {
        return asTextResult(
          { ok: false, error: `Hitch '${hitchId}' not found in '${sessionId}'.` },
          true,
        );
      }
      return asTextResult(hitch);
    },
  );

  server.registerTool(
    "perf_diff",
    {
      description: "Compare baseline vs candidate session with noise-floor, graphics-flag, and thermal-drift verdict guards.",
      inputSchema: {
        baselineId: z.string(),
        candidateId: z.string(),
        minFpsDelta: z.number().positive().optional(),
        minPctDelta: z.number().positive().optional(),
        maxTempDelta: z.number().positive().optional(),
      },
    },
    async ({ baselineId, candidateId, minFpsDelta, minPctDelta, maxTempDelta }) => {
      try {
        const report = await diffSessions(deps.store, baselineId, candidateId, {
          minFpsDelta,
          minPctDelta,
          maxTempDelta,
        });
        return asTextResult(report);
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  server.registerTool(
    "perf_audit",
    {
      description:
        "Audit a session against a budget preset (default low-end-mobile) and diagnose GPU/CPU/hitch/thermal bottlenecks with Roblox Docs scope metadata.",
      inputSchema: {
        sessionId: z.string(),
        preset: z.string().optional(),
      },
    },
    async ({ sessionId, preset }) => {
      try {
        const chosen = await presetStore.getPreset(preset);
        const report = await auditSession(deps.store, sessionId, chosen);
        return asTextResult(report);
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  server.registerTool(
    "perf_memory",
    {
      description:
        "Inspect exact LibMP 1.1 on-device memory counters (GPU, Luau heap, instances, MicroProfiler buffer), Android RAM gauges, and X-Ray allocation counts.",
      inputSchema: {
        sessionId: z.string(),
      },
    },
    async ({ sessionId }) => {
      try {
        return asTextResult(await getSessionMemory(deps.store, deps.parserRegistry, sessionId));
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  server.registerTool(
    "perf_memory_diff",
    {
      description: "Compare memory snapshots across two sessions to detect memory leaks or regressions.",
      inputSchema: {
        baselineId: z.string(),
        candidateId: z.string(),
      },
    },
    async ({ baselineId, candidateId }) => {
      try {
        return asTextResult(
          await diffSessionMemory(deps.store, deps.parserRegistry, baselineId, candidateId),
        );
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  server.registerTool(
    "perf_list_toggles",
    {
      description: "List toggles registered by a connected LAB PerfAgent client.",
      inputSchema: {},
    },
    async () => {
      try {
        return asTextResult({ toggles: bridge.listToggles() });
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  server.registerTool(
    "perf_set_toggle",
    {
      description: "Remotely flip a registered toggle on a connected LAB PerfAgent client.",
      inputSchema: {
        name: z.string(),
        value: z.union([z.boolean(), z.string(), z.number()]),
      },
    },
    async ({ name, value }) => {
      try {
        return asTextResult(await bridge.setToggle(name, value));
      } catch (err) {
        return asTextResult({ ok: false, error: (err as Error).message }, true);
      }
    },
  );

  return server;
}

export async function runMcpStdioServer(deps: McpDeps): Promise<void> {
  const server = createMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
