import { cpus, hostname, platform, release, totalmem } from "node:os";
import type {
  CheckResult,
  DeviceInfo,
  DumpPayload,
  FrameSample,
  ThermalSample,
} from "../../core/types.js";
import type { ConnectOptions, DeviceAdapter, DoctorOptions } from "../device-adapter.js";

export interface LocalPcAdapterOptions {
  host?: string;
  port?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Local PC adapter for profiling a desktop Roblox client listening on :1338.
 */
export class LocalPcAdapter implements DeviceAdapter {
  readonly kind = "local-pc" as const;

  private readonly host: string;
  private readonly port: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: LocalPcAdapterOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 1338;
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  private hostInfo(): DeviceInfo {
    const cpuModel = cpus()[0]?.model ?? null;
    return {
      id: `pc:${hostname()}`,
      state: "device",
      manufacturer: platform(),
      model: `${hostname()} (${release()})`,
      androidVersion: null,
      ramMb: Math.round(totalmem() / (1024 * 1024)),
      refreshRateHz: null,
      soc: cpuModel,
    };
  }

  async listDevices(): Promise<DeviceInfo[]> {
    return [this.hostInfo()];
  }

  async runDoctorChecks(_options: DoctorOptions = {}): Promise<CheckResult[]> {
    const info = this.hostInfo();
    const checks: CheckResult[] = [
      {
        id: "device.info",
        status: "info",
        summary: info.model ?? "Local PC",
        detail: `${info.ramMb ?? 0} MB RAM${info.soc ? ` · ${info.soc}` : ""}`,
        data: { ...info },
      },
    ];

    const url = `http://${this.host}:${this.port}/1`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await this.fetchFn(url, { signal: controller.signal });
      checks.push({
        id: "microprofiler.reachable",
        status: response.ok ? "pass" : "fail",
        summary: response.ok
          ? `Local MicroProfiler HTTP reachable at ${this.host}:${this.port}`
          : `Local MicroProfiler returned HTTP ${response.status}`,
      });
    } catch (err) {
      checks.push({
        id: "microprofiler.reachable",
        status: "fail",
        summary: `Local MicroProfiler HTTP not reachable at ${this.host}:${this.port}`,
        detail: (err as Error).message,
        hint: "Enable Settings → MicroProfiler ON in the local Roblox client.",
      });
    } finally {
      clearTimeout(timer);
    }

    return checks;
  }

  async connect(_options: ConnectOptions = {}): Promise<DeviceInfo> {
    return this.hostInfo();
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
