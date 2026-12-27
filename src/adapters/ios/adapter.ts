import type {
  CheckResult,
  CommandRunner,
  DeviceInfo,
  DumpPayload,
  FrameSample,
  ThermalSample,
} from "../../core/types.js";
import type { ConnectOptions, DeviceAdapter, DoctorOptions } from "../device-adapter.js";

export interface IosAdapterOptions {
  runner: CommandRunner;
  host?: string;
  port?: number;
  fetchImpl?: typeof fetch;
}

/**
 * iOS adapter (iPhone / iPad) using Roblox MicroProfiler HTTP (:1338)
 * over Wi-Fi or USB `iproxy`. External SurfaceFlinger equivalent is not
 * exposed on retail iOS without Xcode Instruments.
 */
export class IosAdapter implements DeviceAdapter {
  readonly kind = "ios" as const;

  private readonly runner: CommandRunner;
  private readonly host: string;
  private readonly port: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: IosAdapterOptions) {
    this.runner = options.runner;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 1338;
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const res = await this.runner.run("idevice_id", ["-l"], { timeoutMs: 3000 });
    if (res.notFound || res.exitCode !== 0) return [];
    const ids = res.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return ids.map((id) => ({
      id,
      state: "device",
      manufacturer: "Apple",
      model: "iOS Device",
      androidVersion: null,
      ramMb: null,
      refreshRateHz: null,
      soc: null,
    }));
  }

  async runDoctorChecks(_options: DoctorOptions = {}): Promise<CheckResult[]> {
    const checks: CheckResult[] = [];

    const iproxyRes = await this.runner.run("iproxy", ["--version"], { timeoutMs: 3000 });
    checks.push({
      id: "ios.iproxy",
      status: !iproxyRes.notFound && iproxyRes.exitCode === 0 ? "pass" : "warn",
      summary:
        !iproxyRes.notFound && iproxyRes.exitCode === 0
          ? "iproxy available for USB tunneling"
          : "iproxy not installed (use Wi-Fi IP with --host <iphone-ip>)",
      hint:
        iproxyRes.notFound
          ? "Install libimobiledevice / usbmuxd for USB tunneling, or pass --host <iphone-wifi-ip>."
          : undefined,
    });

    const url = `http://${this.host}:${this.port}/1`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await this.fetchFn(url, { signal: controller.signal });
      checks.push({
        id: "microprofiler.reachable",
        status: response.ok ? "pass" : "fail",
        summary: response.ok
          ? `MicroProfiler HTTP reachable at ${this.host}:${this.port}`
          : `MicroProfiler returned HTTP ${response.status} at ${this.host}:${this.port}`,
      });
    } catch (err) {
      checks.push({
        id: "microprofiler.reachable",
        status: "fail",
        summary: `MicroProfiler HTTP not reachable at ${this.host}:${this.port}`,
        detail: (err as Error).message,
        hint: "Enable Settings → MicroProfiler ON in Roblox on iOS and pass --host <ip> (or run iproxy 1338 1338).",
      });
    } finally {
      clearTimeout(timer);
    }

    return checks;
  }

  async connect(_options: ConnectOptions = {}): Promise<DeviceInfo> {
    return {
      id: `ios:${this.host}:${this.port}`,
      state: "device",
      manufacturer: "Apple",
      model: "iOS Device",
      androidVersion: null,
      ramMb: null,
      refreshRateHz: null,
      soc: null,
    };
  }

  async disconnect(): Promise<void> {}

  async sampleFrameStats(): Promise<FrameSample | null> {
    return null;
  }

  async sampleThermals(): Promise<ThermalSample | null> {
    return null;
  }

  async fetchMicroProfilerDump(frameCount: number, timeoutMs = 15_000): Promise<DumpPayload> {
    const safeFrames = Math.max(1, Math.floor(frameCount));
    const url = `http://${this.host}:${this.port}/${safeFrames}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startMs = performance.now();
    try {
      const response = await this.fetchFn(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`MicroProfiler returned HTTP ${response.status} from ${url}`);
      }
      const html = await response.text();
      return {
        html,
        byteLength: Buffer.byteLength(html, "utf8"),
        fetchDurationMs: Math.round(performance.now() - startMs),
        framesRequested: safeFrames,
        fetchedAt: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
