import type { CommandRunner, ParsedDump, ParsedFrame, ScopeMetric } from "../core/types.js";
import type { DumpParser, ParseOptions } from "./dump-parser.js";

interface RawRbxMpScope {
  name?: string;
  inclusiveMs?: number;
  inclusive_ms?: number;
  selfMs?: number;
  self_ms?: number;
  totalMs?: number;
}

interface RawRbxMpSummary {
  version?: string;
  frameCount?: number;
  frame_count?: number;
  avgGpuMs?: number;
  avg_gpu_ms?: number;
  frames?: Array<{
    frameIndex?: number;
    frame_index?: number;
    totalMs?: number;
    total_ms?: number;
    gpuMs?: number;
    gpu_ms?: number;
    cpuWaitsForGpuMs?: number;
    cpu_waits_for_gpu_ms?: number;
    topScopes?: RawRbxMpScope[];
    top_scopes?: RawRbxMpScope[];
    labels?: string[];
  }>;
  topScopes?: RawRbxMpScope[];
  top_scopes?: RawRbxMpScope[];
}

function mapScope(raw: RawRbxMpScope): ScopeMetric {
  return {
    name: raw.name ?? "unknown",
    inclusiveMs: raw.inclusiveMs ?? raw.inclusive_ms ?? raw.totalMs ?? 0,
    selfMs: raw.selfMs ?? raw.self_ms ?? null,
  };
}

export class RbxMicroProfilerParser implements DumpParser {
  readonly name = "rbx-microprofiler";

  constructor(private readonly runner: CommandRunner) {}

  async isAvailable(): Promise<boolean> {
    const res = await this.runner.run("rbx-microprofiler", ["--version"], {
      timeoutMs: 3000,
    });
    return !res.notFound && res.exitCode === 0;
  }

  async parse(htmlPath: string, options: ParseOptions = {}): Promise<ParsedDump> {
    const res = await this.runner.run("rbx-microprofiler", ["summary", htmlPath], {
      timeoutMs: 30_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `rbx-microprofiler exited with ${res.exitCode}`);
    }

    const raw = JSON.parse(res.stdout) as RawRbxMpSummary;
    const limit = options.topScopes ?? 5;
    const frames: ParsedFrame[] = (raw.frames ?? []).map((f, idx) => ({
      frameIndex: f.frameIndex ?? f.frame_index ?? idx,
      totalMs: f.totalMs ?? f.total_ms ?? 0,
      gpuMs: f.gpuMs ?? f.gpu_ms ?? null,
      cpuWaitsForGpuMs: f.cpuWaitsForGpuMs ?? f.cpu_waits_for_gpu_ms ?? null,
      topScopes: (f.topScopes ?? f.top_scopes ?? []).slice(0, limit).map(mapScope),
      labels: f.labels ?? [],
    }));

    const peakFrame =
      frames.length > 0
        ? frames.reduce((best, cur) => (cur.totalMs > best.totalMs ? cur : best))
        : null;

    const gpuValues = frames
      .map((f) => f.gpuMs)
      .filter((v): v is number => v !== null);
    const waitValues = frames
      .map((f) => f.cpuWaitsForGpuMs)
      .filter((v): v is number => v !== null);

    return {
      parserName: this.name,
      parserVersion: raw.version ?? null,
      wasmCompressed: false,
      frameCount: raw.frameCount ?? raw.frame_count ?? (frames.length > 0 ? frames.length : null),
      frames,
      peakFrame,
      avgGpuMs:
        raw.avgGpuMs ??
        raw.avg_gpu_ms ??
        (gpuValues.length > 0
          ? Number((gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length).toFixed(2))
          : null),
      avgCpuWaitsForGpuMs:
        waitValues.length > 0
          ? Number((waitValues.reduce((a, b) => a + b, 0) / waitValues.length).toFixed(2))
          : null,
      note: null,
    };
  }
}
