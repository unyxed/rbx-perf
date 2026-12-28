import type {
  CheckResult,
  CommandRunner,
  DeviceInfo,
  DumpPayload,
  FrameSample,
  ThermalSample,
} from "../../core/types.js";
import { NodeCommandRunner } from "../../core/process.js";
import type { ParserRegistry } from "../../parsers/dump-parser.js";
import type { ConnectOptions, DeviceAdapter, DoctorOptions } from "../device-adapter.js";
import {
  AdbClient,
  parseBatteryDumpsys,
  parseMemInfoTotalMb,
  parseRefreshRateHz,
} from "./adb.js";
import { getInstallHint, type HostPlatform } from "./install-hints.js";
import { PersistentAdbShell } from "./persistent-shell.js";
import {
  buildSurfaceFlingerLatencyShellCommand,
  findRobloxBlastLayer,
  parseSurfaceFlingerLatency,
  toFrameSample,
} from "./surfaceflinger.js";
import { ScrcpyVideoBuffer } from "./video-buffer.js";

const DEFAULT_MICROPROFILER_PORT = 1338;
const ROBLOX_PACKAGE = "com.roblox.client";

export interface AndroidUsbAdapterOptions {
  runner: CommandRunner;
  platform?: HostPlatform;
  microProfilerPort?: number;
  fetchImpl?: typeof fetch;
  parserRegistry?: ParserRegistry;
  usePersistentShell?: boolean;
}

export class AndroidUsbAdapter implements DeviceAdapter {
  readonly kind = "android-usb" as const;

  private readonly adb: AdbClient;
  private readonly runner: CommandRunner;
  private readonly platform: HostPlatform;
  private readonly port: number;
  private readonly fetchFn: typeof fetch;
  private readonly parserRegistry?: ParserRegistry;
  private readonly usePersistentShell: boolean;
  private persistentShell: PersistentAdbShell | null = null;
  private activeDeviceId: string | null = null;
  private sessionStartMs = Date.now();
  private cachedBlastLayer: string | null = null;
  private lastSeenPresentNs = 0n;
  private readonly videoBuffer: ScrcpyVideoBuffer;

  constructor(options: AndroidUsbAdapterOptions) {
    this.runner = options.runner;
    this.adb = new AdbClient(options.runner);
    this.platform = options.platform ?? process.platform;
    this.port = options.microProfilerPort ?? DEFAULT_MICROPROFILER_PORT;
    this.fetchFn = options.fetchImpl ?? fetch;
    this.parserRegistry = options.parserRegistry;
    this.usePersistentShell =
      options.usePersistentShell ?? options.runner instanceof NodeCommandRunner;
    this.videoBuffer = new ScrcpyVideoBuffer(options.runner);
  }

  private async readDeviceInfo(serial: string, state: DeviceInfo["state"]): Promise<DeviceInfo> {
    if (state !== "device") {
      return {
        id: serial,
        state,
        manufacturer: null,
        model: null,
        androidVersion: null,
        ramMb: null,
        refreshRateHz: null,
        soc: null,
      };
    }

    const [manufacturer, model, androidVersion, soc, memRes, displayRes] = await Promise.all([
      this.adb.getProp(serial, "ro.product.manufacturer"),
      this.adb.getProp(serial, "ro.product.model"),
      this.adb.getProp(serial, "ro.build.version.release"),
      this.adb.getProp(serial, "ro.hardware"),
      this.adb.shell(serial, ["cat", "/proc/meminfo"], 3000),
      this.adb.shell(serial, ["dumpsys", "display"], 4000),
    ]);

    return {
      id: serial,
      state,
      manufacturer,
      model,
      androidVersion,
      ramMb: memRes.exitCode === 0 ? parseMemInfoTotalMb(memRes.stdout) : null,
      refreshRateHz: displayRes.exitCode === 0 ? parseRefreshRateHz(displayRes.stdout) : null,
      soc,
    };
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const rawDevices = await this.adb.devices();
    return Promise.all(rawDevices.map((d) => this.readDeviceInfo(d.serial, d.state)));
  }

  private async probeMicroProfiler(timeoutMs = 2500): Promise<{
    reachable: boolean;
    status?: number;
    error?: string;
    byteLength?: number;
  }> {
    const url = `http://127.0.0.1:${this.port}/1`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchFn(url, { signal: controller.signal });
      if (!response.ok) {
        return { reachable: false, status: response.status, error: `HTTP ${response.status}` };
      }
      const body = await response.text();
      return {
        reachable: body.length > 0,
        status: response.status,
        byteLength: Buffer.byteLength(body, "utf8"),
      };
    } catch (err) {
      return { reachable: false, error: (err as Error).message };
    } finally {
      clearTimeout(timer);
    }
  }

  async runDoctorChecks(options: DoctorOptions = {}): Promise<CheckResult[]> {
    const checks: CheckResult[] = [];

    // 1. adb binary
    const adbVer = await this.adb.version();
    if (adbVer.notFound || adbVer.exitCode !== 0) {
      checks.push({
        id: "adb.installed",
        status: "fail",
        summary: "adb is not installed or not in PATH",
        detail: adbVer.stderr.trim() || undefined,
        hint: getInstallHint("adb", this.platform),
      });
    } else {
      const firstLine = adbVer.stdout.split("\n")[0]?.trim() ?? "adb available";
      checks.push({
        id: "adb.installed",
        status: "pass",
        summary: firstLine,
      });
    }

    // Optional host tools: scrcpy & ffmpeg
    if (!options.noVideo) {
      const scrcpyRes = await this.runner.run("scrcpy", ["--version"], { timeoutMs: 3000 });
      if (scrcpyRes.notFound || scrcpyRes.exitCode !== 0) {
        checks.push({
          id: "scrcpy.installed",
          status: "warn",
          summary: "scrcpy is not installed (synced gameplay video unavailable)",
          hint: getInstallHint("scrcpy", this.platform),
        });
      } else {
        checks.push({
          id: "scrcpy.installed",
          status: "pass",
          summary: scrcpyRes.stdout.split("\n")[0]?.trim() ?? "scrcpy available",
        });
      }

      const ffmpegRes = await this.runner.run("ffmpeg", ["-version"], { timeoutMs: 3000 });
      if (ffmpegRes.notFound || ffmpegRes.exitCode !== 0) {
        checks.push({
          id: "ffmpeg.installed",
          status: "warn",
          summary: "ffmpeg is not installed (video clip slicing unavailable)",
          hint: getInstallHint("ffmpeg", this.platform),
        });
      } else {
        checks.push({
          id: "ffmpeg.installed",
          status: "pass",
          summary: ffmpegRes.stdout.split("\n")[0]?.trim() ?? "ffmpeg available",
        });
      }
    }

    // Dump parser availability
    if (this.parserRegistry) {
      const parsers = await this.parserRegistry.listAvailable();
      const hasPrimary = parsers.some((p) => p.name !== "html-inspector");
      checks.push({
        id: "parser.available",
        status: hasPrimary ? "pass" : "warn",
        summary: hasPrimary
          ? `Available parsers: ${parsers.map((p) => p.name).join(", ")}`
          : "Only html-inspector fallback available (install rbx-microprofiler or LibMP for full frame timings)",
        data: { parsers: parsers.map((p) => p.name) },
      });
    }

    // Stop device checks if adb is missing
    if (adbVer.notFound || adbVer.exitCode !== 0) {
      return checks;
    }

    // 2. USB device detection
    let rawDevices;
    try {
      rawDevices = await this.adb.devices();
    } catch (err) {
      checks.push({
        id: "adb.device",
        status: "fail",
        summary: "Failed to query adb devices",
        detail: (err as Error).message,
      });
      return checks;
    }

    if (rawDevices.length === 0) {
      checks.push({
        id: "adb.device",
        status: "fail",
        summary: "No Android USB device detected",
        hint: "Plug in the phone via USB, enable Developer Options → USB Debugging, and run doctor again.",
      });
      return checks;
    }

    const selected = options.deviceId
      ? rawDevices.find((d) => d.serial === options.deviceId)
      : rawDevices.length === 1
        ? rawDevices[0]
        : undefined;

    if (!selected) {
      checks.push({
        id: "adb.device",
        status: "fail",
        summary: options.deviceId
          ? `Device '${options.deviceId}' not found`
          : `Multiple devices connected (${rawDevices.length}); pass --device <serial>`,
        data: { devices: rawDevices.map((d) => ({ serial: d.serial, state: d.state })) },
      });
      return checks;
    }

    if (selected.state !== "device") {
      const hint =
        selected.state === "unauthorized"
          ? "Unlock the phone and tap 'Allow USB debugging' on the prompt."
          : selected.state === "no-permissions"
            ? getInstallHint("udev", this.platform)
            : "Reconnect the USB cable and verify the device is online.";
      checks.push({
        id: "adb.device",
        status: "fail",
        summary: `Device ${selected.serial} is '${selected.state}'`,
        hint,
        data: { serial: selected.serial, state: selected.state },
      });
      return checks;
    }

    checks.push({
      id: "adb.device",
      status: "pass",
      summary: `Connected to ${selected.serial}`,
      data: { serial: selected.serial },
    });

    // 3. Device metadata
    const info = await this.readDeviceInfo(selected.serial, selected.state);
    const label = [info.manufacturer, info.model].filter(Boolean).join(" ") || selected.serial;
    const detailParts = [
      info.androidVersion ? `Android ${info.androidVersion}` : null,
      info.ramMb ? `${info.ramMb} MB RAM` : null,
      info.refreshRateHz ? `${info.refreshRateHz} Hz` : null,
      info.soc ? `SoC ${info.soc}` : null,
    ].filter(Boolean);
    checks.push({
      id: "device.info",
      status: "info",
      summary: label,
      detail: detailParts.join(" · ") || undefined,
      data: { ...info },
    });

    // 4. Roblox package & running PID
    const pkgRes = await this.adb.shell(selected.serial, ["pm", "path", ROBLOX_PACKAGE], 4000);
    if (pkgRes.exitCode !== 0 || !pkgRes.stdout.includes("package:")) {
      checks.push({
        id: "device.roblox",
        status: "warn",
        summary: "Roblox client (com.roblox.client) is not installed",
      });
    } else {
      const pidRes = await this.adb.shell(selected.serial, ["pidof", ROBLOX_PACKAGE], 3000);
      const pid = pidRes.exitCode === 0 ? pidRes.stdout.trim().split(/\s+/)[0] : undefined;
      checks.push({
        id: "device.roblox",
        status: pid ? "pass" : "warn",
        summary: pid
          ? `Roblox is running (PID ${pid})`
          : "Roblox is installed but not currently running",
        hint: pid ? undefined : "Launch Roblox on the phone and enable Settings → MicroProfiler.",
        data: { package: ROBLOX_PACKAGE, pid: pid ?? null },
      });
    }

    // 5. Battery temperature
    const batteryRes = await this.adb.shell(selected.serial, ["dumpsys", "battery"], 4000);
    if (batteryRes.exitCode === 0) {
      const battery = parseBatteryDumpsys(batteryRes.stdout);
      if (battery.batteryTempC !== null) {
        if (battery.batteryTempC >= 42) {
          checks.push({
            id: "device.battery_temp",
            status: "warn",
            summary: `Battery temp high: ${battery.batteryTempC}°C (likely thermal throttling)`,
            hint: "Let the device cool before baseline/diff runs.",
            data: { ...battery },
          });
        } else if (battery.batteryTempC >= 38) {
          checks.push({
            id: "device.battery_temp",
            status: "warn",
            summary: `Battery temp warm: ${battery.batteryTempC}°C`,
            hint: "Consider cooling before strict A/B comparisons.",
            data: { ...battery },
          });
        } else {
          checks.push({
            id: "device.battery_temp",
            status: "pass",
            summary: `Battery temp normal: ${battery.batteryTempC}°C`,
            data: { ...battery },
          });
        }
      }
    }

    // 6. adb forward tcp:1338 tcp:1338
    const expectedLocal = `tcp:${this.port}`;
    const expectedRemote = `tcp:${this.port}`;
    let forwards = await this.adb.forwardList(selected.serial);
    let hasForward = forwards.some(
      (f) => f.serial === selected.serial && f.local === expectedLocal && f.remote === expectedRemote,
    );

    if (!hasForward && options.fix) {
      const fwdRes = await this.adb.forward(selected.serial, this.port, this.port);
      if (fwdRes.exitCode === 0) {
        forwards = await this.adb.forwardList(selected.serial);
        hasForward = forwards.some(
          (f) =>
            f.serial === selected.serial && f.local === expectedLocal && f.remote === expectedRemote,
        );
      }
    }

    checks.push({
      id: "adb.forward_1338",
      status: hasForward ? "pass" : "fail",
      summary: hasForward
        ? `USB forward active (${expectedLocal} → ${expectedRemote})`
        : `USB forward missing (${expectedLocal} → ${expectedRemote})`,
      hint: hasForward
        ? undefined
        : `Run 'rbxperf doctor --fix' or 'adb -s ${selected.serial} forward ${expectedLocal} ${expectedRemote}'.`,
    });

    // 7. MicroProfiler HTTP reachability
    if (hasForward) {
      const probe = await this.probeMicroProfiler();
      checks.push({
        id: "microprofiler.reachable",
        status: probe.reachable ? "pass" : "warn",
        summary: probe.reachable
          ? `MicroProfiler HTTP reachable on 127.0.0.1:${this.port}`
          : `MicroProfiler HTTP not responding on 127.0.0.1:${this.port}`,
        detail: probe.error,
        hint: probe.reachable
          ? undefined
          : "In Roblox on the phone, open Settings → toggle MicroProfiler ON.",
        data: { port: this.port, byteLength: probe.byteLength ?? null },
      });
    }

    return checks;
  }

  async connect(options: ConnectOptions = {}): Promise<DeviceInfo> {
    const devices = await this.listDevices();
    const readyDevices = devices.filter((d) => d.state === "device");
    const chosen = options.deviceId
      ? readyDevices.find((d) => d.id === options.deviceId)
      : readyDevices.length === 1
        ? readyDevices[0]
        : undefined;

    if (!chosen) {
      if (options.deviceId) {
        throw new Error(`Android device '${options.deviceId}' is not connected or not authorized.`);
      }
      if (readyDevices.length === 0) {
        throw new Error("No authorized Android USB device found. Run 'rbxperf doctor'.");
      }
      throw new Error(
        `Multiple Android devices connected (${readyDevices.length}). Specify --device <serial>.`,
      );
    }

    const fwd = await this.adb.forward(chosen.id, this.port, this.port);
    if (fwd.exitCode !== 0) {
      throw new Error(
        `Failed to set up adb forward tcp:${this.port} tcp:${this.port}: ${fwd.stderr.trim()}`,
      );
    }

    this.activeDeviceId = chosen.id;
    this.sessionStartMs = Date.now();
    this.cachedBlastLayer = null;
    this.lastSeenPresentNs = 0n;
    return chosen;
  }

  async disconnect(): Promise<void> {
    await this.stopVideoBuffer();
    this.persistentShell?.close();
    this.persistentShell = null;
    this.activeDeviceId = null;
    this.cachedBlastLayer = null;
    this.lastSeenPresentNs = 0n;
  }

  private async runFastShell(serial: string, command: string, timeoutMs = 4000): Promise<string | null> {
    if (this.usePersistentShell) {
      if (!this.persistentShell) {
        this.persistentShell = new PersistentAdbShell(serial);
      }
      try {
        return await this.persistentShell.exec(command, timeoutMs);
      } catch {
        this.persistentShell?.close();
        this.persistentShell = null;
      }
    }
    const res = await this.adb.shell(serial, [command], timeoutMs);
    return res.exitCode === 0 ? res.stdout : null;
  }

  private async discoverBlastLayer(serial: string): Promise<string | null> {
    const res = await this.adb.shell(serial, ["dumpsys", "SurfaceFlinger", "--list"], 4000);
    if (res.exitCode !== 0) return null;
    return findRobloxBlastLayer(res.stdout);
  }

  async sampleFrameStats(): Promise<FrameSample | null> {
    if (!this.activeDeviceId) return null;

    if (!this.cachedBlastLayer) {
      this.cachedBlastLayer = await this.discoverBlastLayer(this.activeDeviceId);
      if (!this.cachedBlastLayer) return null;
    }

    const cmd = buildSurfaceFlingerLatencyShellCommand(this.cachedBlastLayer);
    const stdout = await this.runFastShell(this.activeDeviceId, cmd, 2500);
    if (stdout === null || stdout.trim().length === 0) {
      // Layer ID may have changed (e.g., Roblox restarted); re-discover once.
      this.cachedBlastLayer = await this.discoverBlastLayer(this.activeDeviceId);
      if (!this.cachedBlastLayer) return null;
      const retryOut = await this.runFastShell(
        this.activeDeviceId,
        buildSurfaceFlingerLatencyShellCommand(this.cachedBlastLayer),
        2500,
      );
      if (retryOut === null) return null;
      const parsedRetry = parseSurfaceFlingerLatency(retryOut, this.lastSeenPresentNs);
      if (parsedRetry.newestPresentNs !== null) {
        this.lastSeenPresentNs = parsedRetry.newestPresentNs;
      }
      if (parsedRetry.frameDtsMs.length === 0) return null;
      return toFrameSample(Math.max(0, Date.now() - this.sessionStartMs), parsedRetry);
    }

    const parsed = parseSurfaceFlingerLatency(stdout, this.lastSeenPresentNs);
    if (parsed.newestPresentNs !== null) {
      this.lastSeenPresentNs = parsed.newestPresentNs;
    }
    if (parsed.frameDtsMs.length === 0) return null;
    return toFrameSample(Math.max(0, Date.now() - this.sessionStartMs), parsed);
  }

  async startVideoBuffer(): Promise<boolean> {
    if (!this.activeDeviceId) return false;
    await this.videoBuffer.start(this.activeDeviceId);
    return this.videoBuffer.isActive();
  }

  async sliceVideoClip(
    eventTimeEpochMs: number,
    preMs: number,
    postMs: number,
    outPath: string,
  ): Promise<boolean> {
    return this.videoBuffer.sliceClip(eventTimeEpochMs, preMs, postMs, outPath);
  }

  async stopVideoBuffer(): Promise<void> {
    await this.videoBuffer.stop();
  }

  async sampleThermals(): Promise<ThermalSample | null> {
    if (!this.activeDeviceId) return null;
    const tMs = Math.max(0, Date.now() - this.sessionStartMs);
    return this.adb.sampleThermals(this.activeDeviceId, tMs);
  }

  async fetchMicroProfilerDump(frameCount: number, timeoutMs = 15_000): Promise<DumpPayload> {
    const safeFrames = Math.max(1, Math.floor(frameCount));
    const url = `http://127.0.0.1:${this.port}/${safeFrames}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startMs = performance.now();

    try {
      const response = await this.fetchFn(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`MicroProfiler returned HTTP ${response.status} from ${url}`);
      }
      const html = await response.text();
      const fetchDurationMs = Math.round(performance.now() - startMs);
      if (html.trim().length === 0) {
        throw new Error(`MicroProfiler returned empty body from ${url}`);
      }
      return {
        html,
        byteLength: Buffer.byteLength(html, "utf8"),
        fetchDurationMs,
        framesRequested: safeFrames,
        fetchedAt: new Date().toISOString(),
      };
    } catch (err) {
      const msg = (err as Error).message;
      throw new Error(
        `Failed to fetch MicroProfiler dump from ${url}: ${msg}. Ensure Roblox Settings → MicroProfiler is ON.`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
