#!/usr/bin/env node
import { resolve } from "node:path";
import { Command } from "commander";
import { AndroidUsbAdapter } from "../adapters/android-usb/adapter.js";
import { buildDoctorReport, captureOnce } from "../core/capture-service.js";
import { NodeCommandRunner } from "../core/process.js";
import { SessionStore } from "../core/session-store.js";
import { SCHEMA_VERSION } from "../core/types.js";
import { ParserRegistry } from "../parsers/dump-parser.js";
import { HtmlInspectorParser } from "../parsers/html-inspector-parser.js";
import { RbxMicroProfilerParser } from "../parsers/rbx-microprofiler-parser.js";
import { formatCaptureResult, formatDoctorReport, formatSessionList } from "./format.js";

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
  .option("--frames <n>", "Number of frames to request from :1338", "120")
  .option("--tag <label>", "Tag for the session (repeatable or comma-separated)", collectList, [])
  .option("--flag <key=val>", "Metadata flag (repeatable)", collectFlags, {})
  .option("--note <text>", "Optional note attached to a new session")
  .option("--no-video", "Skip video capture")
  .action(
    async (cmdOpts: {
      session?: string;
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
  .command("sessions")
  .description("List stored profiling sessions")
  .option("--tag <label>", "Filter sessions by tag")
  .option("--limit <n>", "Maximum sessions to return")
  .action(async (cmdOpts: { tag?: string; limit?: string }) => {
    const globalOpts = program.opts<{
      json: boolean;
      sessionsDir: string;
    }>();
    const store = new SessionStore(resolve(globalOpts.sessionsDir));
    const limit = cmdOpts.limit ? Number.parseInt(cmdOpts.limit, 10) : undefined;
    const sessions = await store.listSessions({ tag: cmdOpts.tag, limit });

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
