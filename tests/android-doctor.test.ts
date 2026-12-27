import { afterEach, describe, expect, it } from "vitest";
import { AndroidUsbAdapter } from "../src/adapters/android-usb/adapter.js";
import { buildDoctorReport } from "../src/core/capture-service.js";
import { ParserRegistry } from "../src/parsers/dump-parser.js";
import { HtmlInspectorParser } from "../src/parsers/html-inspector-parser.js";
import {
  FakeCommandRunner,
  startMockMicroProfilerServer,
  type MockMicroProfilerServer,
} from "./helpers/fake-runner.js";

function createStandardRunner(overrides?: {
  batteryTempTenths?: number;
  forwarded?: boolean;
  port?: number;
  robloxRunning?: boolean;
  scrcpyMissing?: boolean;
}) {
  let forwarded = overrides?.forwarded ?? true;
  const port = overrides?.port ?? 1338;
  const temp = overrides?.batteryTempTenths ?? 340;
  const robloxRunning = overrides?.robloxRunning ?? true;

  const runner = new FakeCommandRunner((command, args) => {
    if (command === "adb") {
      if (args[0] === "version") {
        return { exitCode: 0, stdout: "Android Debug Bridge version 1.0.41", stderr: "" };
      }
      if (args[0] === "devices") {
        return { exitCode: 0, stdout: "List of devices attached\nZY22TEST\tdevice\n", stderr: "" };
      }
      if (args.includes("forward") && args.includes("--list")) {
        const line = forwarded ? `ZY22TEST tcp:${port} tcp:${port}\n` : "";
        return { exitCode: 0, stdout: line, stderr: "" };
      }
      if (args.includes("forward") && args[3] === `tcp:${port}`) {
        forwarded = true;
        return { exitCode: 0, stdout: `${port}\n`, stderr: "" };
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
      if (args.includes("pm") && args.includes("path")) {
        return { exitCode: 0, stdout: "package:/data/app/com.roblox.client/base.apk\n", stderr: "" };
      }
      if (args.includes("pidof")) {
        return robloxRunning
          ? { exitCode: 0, stdout: "12345\n", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "" };
      }
      if (args.includes("battery")) {
        return {
          exitCode: 0,
          stdout: `USB powered: true\nlevel: 80\nscale: 100\ntemperature: ${temp}\n`,
          stderr: "",
        };
      }
    }
    if (command === "scrcpy") {
      return overrides?.scrcpyMissing
        ? { exitCode: -1, stdout: "", stderr: "not found", notFound: true }
        : { exitCode: 0, stdout: "scrcpy 3.0\n", stderr: "" };
    }
    if (command === "ffmpeg") {
      return { exitCode: 0, stdout: "ffmpeg version 7.0\n", stderr: "" };
    }
    if (command === "rbx-microprofiler") {
      return { exitCode: -1, stdout: "", stderr: "not found", notFound: true };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected: ${command} ${args.join(" ")}` };
  });

  return runner;
}

describe("AndroidUsbAdapter.runDoctorChecks", () => {
  let server: MockMicroProfilerServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("returns exitCode 0 when all checks pass with --no-video", async () => {
    server = await startMockMicroProfilerServer(() => ({
      body: "<!doctype html><html><body>ok</body></html>",
    }));

    const adapter = new AndroidUsbAdapter({
      runner: createStandardRunner({ port: server.port }),
      platform: "linux",
      microProfilerPort: server.port,
    });

    const checks = await adapter.runDoctorChecks({ noVideo: true });
    const report = buildDoctorReport(adapter.kind, checks, "ZY22TEST");

    expect(report.ready).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.checks.find((c) => c.id === "microprofiler.reachable")?.status).toBe("pass");
  });

  it("fails with OS-specific install hints when adb is missing", async () => {
    const runner = new FakeCommandRunner((command) => {
      if (command === "adb" || command === "scrcpy") {
        return { exitCode: -1, stdout: "", stderr: "ENOENT", notFound: true };
      }
      return { exitCode: 0, stdout: "ffmpeg 7.0", stderr: "" };
    });

    const adapter = new AndroidUsbAdapter({
      runner,
      platform: "darwin",
      parserRegistry: new ParserRegistry([new HtmlInspectorParser()]),
    });

    const checks = await adapter.runDoctorChecks();
    const report = buildDoctorReport(adapter.kind, checks);

    expect(report.ready).toBe(false);
    expect(report.exitCode).toBe(1);
    const adbCheck = checks.find((c) => c.id === "adb.installed");
    expect(adbCheck?.status).toBe("fail");
    expect(adbCheck?.hint).toContain("brew install android-platform-tools");
  });

  it("fails cleanly when device is unauthorized", async () => {
    const runner = new FakeCommandRunner((command, args) => {
      if (command === "adb" && args[0] === "version") {
        return { exitCode: 0, stdout: "adb 1.0.41", stderr: "" };
      }
      if (command === "adb" && args[0] === "devices") {
        return {
          exitCode: 0,
          stdout: "List of devices attached\nZY22UNAUTH\tunauthorized\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "ok", stderr: "" };
    });

    const adapter = new AndroidUsbAdapter({ runner, platform: "linux" });
    const checks = await adapter.runDoctorChecks({ noVideo: true });
    const report = buildDoctorReport(adapter.kind, checks);

    expect(report.ready).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(checks.find((c) => c.id === "adb.device")?.hint).toContain("Allow USB debugging");
  });

  it("auto-forwards when --fix is enabled and flags warm battery temp as warn (exitCode 2)", async () => {
    server = await startMockMicroProfilerServer(() => ({
      body: "<!doctype html><html><body>dump</body></html>",
    }));

    const adapterWithFix = new AndroidUsbAdapter({
      runner: createStandardRunner({
        forwarded: false,
        port: server.port,
        batteryTempTenths: 432,
        scrcpyMissing: true,
      }),
      platform: "linux",
      microProfilerPort: server.port,
    });

    const checks = await adapterWithFix.runDoctorChecks({ fix: true, noVideo: true });
    const report = buildDoctorReport(adapterWithFix.kind, checks, "ZY22TEST");

    expect(report.ready).toBe(true);
    expect(report.exitCode).toBe(2);
    expect(checks.find((c) => c.id === "adb.forward_1338")?.status).toBe("pass");
    expect(checks.find((c) => c.id === "device.battery_temp")?.summary).toContain("43.2°C");
  });

  it("warns when MicroProfiler HTTP is unreachable", async () => {
    const adapter = new AndroidUsbAdapter({
      runner: new FakeCommandRunner((cmd, args) => {
        if (cmd === "adb" && args.includes("forward") && args.includes("--list")) {
          return { exitCode: 0, stdout: "ZY22TEST tcp:1 tcp:1\n", stderr: "" };
        }
        return createStandardRunner().run(cmd, args);
      }),
      platform: "linux",
      microProfilerPort: 1, // unreachable local port
    });

    const checks = await adapter.runDoctorChecks({ noVideo: true });
    const report = buildDoctorReport(adapter.kind, checks, "ZY22TEST");
    expect(report.ready).toBe(true);
    expect(report.exitCode).toBe(2);
    expect(checks.find((c) => c.id === "microprofiler.reachable")?.status).toBe("warn");
  });
});
