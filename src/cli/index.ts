#!/usr/bin/env node
import { resolve } from "node:path";
import { Command } from "commander";
import { AndroidUsbAdapter } from "../adapters/android-usb/adapter.js";
import { analyzeSession } from "../core/analyze-service.js";
import { buildDoctorReport, captureOnce } from "../core/capture-service.js";
import { diffSessions } from "../core/diff-engine.js";
import { NodeCommandRunner } from "../core/process.js";
import { SessionStore } from "../core/session-store.js";
import { SCHEMA_VERSION } from "../core/types.js";
import { startWatchSession } from "../core/watch-service.js";
import { runMcpStdioServer } from "../mcp/server.js";
import { ParserRegistry } from "../parsers/dump-parser.js";
import { HtmlInspectorParser } from "../parsers/html-inspector-parser.js";
import { LibMpParser } from "../parsers/libmp-parser.js";
import { RbxMicroProfilerParser } from "../parsers/rbx-microprofiler-parser.js";
import { createUiServer } from "../ui/server.js";
import {
  formatAnalysisReport,
  formatCaptureResult,
  formatDiffReport,
  formatDoctorReport,
  formatSessionList,
  formatSessionSummary,
} from "./format.js";

function collectList(value: string, prev: string[]): string[] {
  const items = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return [...prev, ...items];
}

function collectFlags(value: string, prev: Record<string, string>): Record<string, string> {
  const eq = value.indexOf("=");
  if (eq <= 0) {
    throw new Error(`Invalid --flag '${value}'. Expected key=value.`);
  }
  const key = value.slice(0, eq).trim();
  const val = value.slice(eq + 1).trim();
  return { ...prev, [key]: val };
}

function createRuntime(sessionsDir: string) {
  const runner = new NodeCommandRunner();
  const parserRegistry = new ParserRegistry([
    new LibMpParser(),
    new RbxMicroProfilerParser(runner),
    new HtmlInspectorParser(),
  ]);
  const adapter = new AndroidUsbAdapter({ runner, parserRegistry });
  const store = new SessionStore(resolve(sessionsDir));
  return { adapter, store, parserRegistry };
}

const program = new Command();

program
  .name("rbxperf")
  .description("Mobile-first Roblox performance profiling workbench")
  .version("0.1.0")
  .option("--json", "Emit machine-readable JSON on stdout", false)
  .option("--device <id>", "Target device serial/identifier")
  .option("--sessions-dir <path>", "Override session storage directory", "./sessions")
  .option("--quiet", "Suppress non-essential stderr logs", false);

program
  .command("doctor")
  .description("Run pre-flight checks on host tools, USB connection, thermals, and :1338")
  .option("--fix", "Automatically run safe setup (e.g., adb forward tcp:1338 tcp:1338)", false)
  .option("--no-video", "Skip scrcpy/ffmpeg checks")
  .action(async (cmdOpts: { fix: boolean; video: boolean }) => {
    const globalOpts = program.opts<{
      json: boolean;
      device?: string;
      sessionsDir: string;
      quiet: boolean;
    }>();
    const { adapter } = createRuntime(globalOpts.sessionsDir);

    const checks = await adapter.runDoctorChecks({
      deviceId: globalOpts.device,
      fix: cmdOpts.fix,
      noVideo: !cmdOpts.video,
    });
    const deviceCheck = checks.find((c) => c.id === "adb.device" && c.status === "pass");
    const deviceId =
      typeof deviceCheck?.data?.serial === "string" ? deviceCheck.data.serial : null;
    const report = buildDoctorReport(adapter.kind, checks, deviceId);

    if (globalOpts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(formatDoctorReport(report) + "\n");
    }
    process.exitCode = report.exitCode;
  });

program
  .command("capture")
  .description("Take an immediate MicroProfiler snapshot and save it to a session")
  .option("--session <id>", "Append capture to an existing session")
  .option("--experience <slug>", "Experience folder name for organizing captures")
  .option("--place <slug>", "Place folder name under the experience")
  .option("--frames <n>", "Number of frames to request from :1338", "60")
  .option("--tag <label>", "Tag for the session (repeatable or comma-separated)", collectList, [])
  .option("--flag <key=val>", "Metadata flag (repeatable)", collectFlags, {})
  .option("--note <text>", "Optional note attached to a new session")
  .option("--no-video", "Skip video capture")
  .action(
    async (cmdOpts: {
      session?: string;
      experience?: string;
      place?: string;
      frames: string;
      tag: string[];
      flag: Record<string, string>;
      note?: string;
    }) => {
      const globalOpts = program.opts<{
        json: boolean;
        device?: string;
        sessionsDir: string;
        quiet: boolean;
      }>();
      const { adapter, store, parserRegistry } = createRuntime(globalOpts.sessionsDir);
      const frames = Number.parseInt(cmdOpts.frames, 10);
      if (!Number.isFinite(frames) || frames < 1) {
        throw new Error(`Invalid --frames value '${cmdOpts.frames}'. Must be a positive integer.`);
      }

      const result = await captureOnce(adapter, store, parserRegistry, {
        sessionId: cmdOpts.session,
        experience: cmdOpts.experience,
        place: cmdOpts.place,
        deviceId: globalOpts.device,
        frames,
        tags: cmdOpts.tag,
        flags: cmdOpts.flag,
        note: cmdOpts.note,
      });

      if (globalOpts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(formatCaptureResult(result) + "\n");
      }
    },
  );

program
  .command("watch")
  .description("Live zero-code watch mode: stream FPS/thermals, auto-capture hitches, slice clips")
  .option("--duration <seconds>", "Stop automatically after N seconds")
  .option("--experience <slug>", "Experience folder name for organizing captures")
  .option("--place <slug>", "Place folder name under the experience")
  .option("--hitch-ms <ms>", "Absolute hitch threshold in ms", "45")
  .option("--relative-spike <mult>", "Relative spike multiplier vs rolling median", "2.0")
  .option("--cooldown-ms <ms>", "Minimum cooldown between auto-captures", "4000")
  .option("--frames <n>", "Frames to request per MicroProfiler capture", "60")
  .option("--max-captures <n>", "Safety cap on captures per session", "50")
  .option("--tag <label>", "Tag for the session (repeatable or comma-separated)", collectList, [])
  .option("--flag <key=val>", "Metadata flag (repeatable)", collectFlags, {})
  .option("--note <text>", "Optional note attached to the session")
  .option("--no-video", "Disable scrcpy/ffmpeg rolling video buffer")
  .action(
    async (cmdOpts: {
      duration?: string;
      experience?: string;
      place?: string;
      hitchMs: string;
      relativeSpike: string;
      cooldownMs: string;
      frames: string;
      maxCaptures: string;
      tag: string[];
      flag: Record<string, string>;
      note?: string;
      video: boolean;
    }) => {
      const globalOpts = program.opts<{
        json: boolean;
        device?: string;
        sessionsDir: string;
        quiet: boolean;
      }>();
      const { adapter, store, parserRegistry } = createRuntime(globalOpts.sessionsDir);

      const durationSec = cmdOpts.duration ? Number.parseFloat(cmdOpts.duration) : undefined;
      const controller = startWatchSession(adapter, store, parserRegistry, {
        experience: cmdOpts.experience,
        place: cmdOpts.place,
        deviceId: globalOpts.device,
        durationSec,
        hitchMs: Number.parseFloat(cmdOpts.hitchMs),
        relativeSpike: Number.parseFloat(cmdOpts.relativeSpike),
        cooldownMs: Number.parseInt(cmdOpts.cooldownMs, 10),
        frames: Number.parseInt(cmdOpts.frames, 10),
        maxCaptures: Number.parseInt(cmdOpts.maxCaptures, 10),
        tags: cmdOpts.tag,
        flags: cmdOpts.flag,
        note: cmdOpts.note,
        video: cmdOpts.video,
        onEvent(event) {
          if (globalOpts.quiet) return;
          if (event.type === "started") {
            process.stderr.write(
              `Watching session ${event.sessionId} (video=${event.videoEnabled ? "on" : "off"}). Space=bookmark, q/Ctrl+C=stop.\n`,
            );
          } else if (event.type === "hitch_captured") {
            process.stderr.write(
              `  [CAPTURE] ${event.hitch.hitchId} (${event.reason}) sig=${event.hitch.signature ?? "unknown"}\n`,
            );
          } else if (event.type === "capture_error") {
            process.stderr.write(`  [ERROR] ${event.message}\n`);
          }
        },
      });

      const onSigInt = () => controller.stop();
      process.once("SIGINT", onSigInt);

      const useHotkeys = !globalOpts.json && Boolean(process.stdin.isTTY);
      const onKey = (chunk: Buffer) => {
        const ch = chunk.toString("utf8");
        if (ch === " ") {
          void controller.triggerManualCapture("Space hotkey");
        } else if (ch === "q" || ch === "Q" || ch === "\u0003") {
          controller.stop();
        }
      };

      if (useHotkeys) {
        process.stdin.setRawMode?.(true);
        process.stdin.resume();
        process.stdin.on("data", onKey);
      }

      try {
        const summary = await controller.done;
        if (globalOpts.json) {
          process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
        } else {
          process.stdout.write("\n" + formatSessionSummary(summary) + "\n");
        }
      } finally {
        process.removeListener("SIGINT", onSigInt);
        if (useHotkeys) {
          process.stdin.off("data", onKey);
          process.stdin.setRawMode?.(false);
          process.stdin.pause();
        }
      }
    },
  );

program
  .command("analyze <session-id>")
  .description("Analyze a stored session, cluster hitches, and summarize bottlenecks")
  .option("--reparse", "Re-run the best available DumpParser on saved HTML captures", false)
  .option("--top <n>", "Number of top CPU scopes to show", "10")
  .action(async (sessionId: string, cmdOpts: { reparse: boolean; top: string }) => {
    const globalOpts = program.opts<{ json: boolean; sessionsDir: string }>();
    const { store, parserRegistry } = createRuntime(globalOpts.sessionsDir);
    const report = await analyzeSession(store, parserRegistry, sessionId, {
      reparse: cmdOpts.reparse,
      top: Number.parseInt(cmdOpts.top, 10),
    });
    if (globalOpts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(formatAnalysisReport(report) + "\n");
    }
  });

program
  .command("diff <baseline-id> <candidate-id>")
  .description("Compare two sessions with noise-floor, graphics-flag, and thermal guards")
  .option("--min-fps-delta <n>", "Minimum FPS change to count as real", "3")
  .option("--min-pct-delta <n>", "Minimum percentage change for GPU ms", "5")
  .option("--max-temp-delta <c>", "Maximum battery temperature delta in °C", "3")
  .action(
    async (
      baselineId: string,
      candidateId: string,
      cmdOpts: { minFpsDelta: string; minPctDelta: string; maxTempDelta: string },
    ) => {
      const globalOpts = program.opts<{ json: boolean; sessionsDir: string }>();
      const { store } = createRuntime(globalOpts.sessionsDir);
      const report = await diffSessions(store, baselineId, candidateId, {
        minFpsDelta: Number.parseFloat(cmdOpts.minFpsDelta),
        minPctDelta: Number.parseFloat(cmdOpts.minPctDelta),
        maxTempDelta: Number.parseFloat(cmdOpts.maxTempDelta),
      });
      if (globalOpts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      } else {
        process.stdout.write(formatDiffReport(report) + "\n");
      }
    },
  );

program
  .command("ui")
  .description("Start the thin local Light/Dark Web UI with embedded LibMP viewer")
  .option("--port <n>", "Port to listen on", "4321")
  .option("--host <addr>", "Host interface to bind", "127.0.0.1")
  .action(async (cmdOpts: { port: string; host: string }) => {
    const globalOpts = program.opts<{ sessionsDir: string }>();
    const deps = createRuntime(globalOpts.sessionsDir);
    const port = Number.parseInt(cmdOpts.port, 10);
    const server = createUiServer(deps);
    await new Promise<void>((resolveListen) => {
      server.listen(port, cmdOpts.host, () => resolveListen());
    });
    process.stdout.write(`rbx-perf UI listening at http://${cmdOpts.host}:${port}\n`);
  });

program
  .command("mcp")
  .description("Start the MCP stdio server for AI agents")
  .action(async () => {
    const globalOpts = program.opts<{ sessionsDir: string }>();
    const deps = createRuntime(globalOpts.sessionsDir);
    await runMcpStdioServer(deps);
  });

program
  .command("sessions")
  .description("List stored profiling sessions")
  .option("--experience <slug>", "Filter sessions by experience")
  .option("--place <slug>", "Filter sessions by place")
  .option("--tag <label>", "Filter sessions by tag")
  .option("--limit <n>", "Maximum sessions to return")
  .action(async (cmdOpts: { experience?: string; place?: string; tag?: string; limit?: string }) => {
    const globalOpts = program.opts<{
      json: boolean;
      sessionsDir: string;
    }>();
    const store = new SessionStore(resolve(globalOpts.sessionsDir));
    const limit = cmdOpts.limit ? Number.parseInt(cmdOpts.limit, 10) : undefined;
    const sessions = await store.listSessions({
      experience: cmdOpts.experience,
      place: cmdOpts.place,
      tag: cmdOpts.tag,
      limit,
    });

    if (globalOpts.json) {
      process.stdout.write(
        JSON.stringify({ schemaVersion: SCHEMA_VERSION, sessions }, null, 2) + "\n",
      );
    } else {
      process.stdout.write(formatSessionList(sessions) + "\n");
    }
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  const wantsJson = process.argv.includes("--json");
  if (wantsJson) {
    process.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n");
  } else {
    process.stderr.write(`Error: ${message}\n`);
  }
  process.exitCode = 1;
});
