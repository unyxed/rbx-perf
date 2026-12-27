import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ParsedDump, ParsedFrame, ScopeMetric } from "../core/types.js";
import type { DumpParser, ParseOptions } from "./dump-parser.js";

const LOG_LEAVE = 0;
const LOG_ENTER = 1;
const LOG_LABEL = 3;

const IDLE_OR_WAIT_NAMES = new Set([
  "waitongpu",
  "wait",
  "idle",
  "sleep",
  "waitforwork",
  "waitforframe",
  "waitforvsync",
]);

interface LibMpSession {
  IsValid(): boolean;
  Dispose(): void;
}

interface LibMpRuntime {
  Session: {
    OpenFromFile(path: string): Promise<LibMpSession | null>;
  };
}

interface LibMpModule {
  create(): Promise<LibMpRuntime>;
}

interface ViewerTimer {
  name: string;
  group: number;
  max?: number;
}

interface ViewerGroup {
  name: string;
  isGpu?: boolean;
}

interface ViewerThread {
  id: number;
  name: string;
  isGpu?: boolean;
}

interface ViewerFrame {
  sourceId?: number;
  framestart: number;
  frameend: number;
  framestartgpu: number;
  frameendgpu: number;
  driverGpuTimeMs?: number;
  cpuWaitsForGpu?: number;
  cpuWaitTicks?: number;
  paused?: boolean;
  incomplete?: boolean;
  tt: number[][];
  ts: number[][];
  ti: number[][];
  tl: string[][];
}

interface ViewerModel {
  global: {
    tickToMsCpu: number;
    tickToMsGpu: number;
  };
  frames: ViewerFrame[];
  timers: ViewerTimer[];
  groups: ViewerGroup[];
  threads: ViewerThread[];
}

interface LibMpToolsModule {
  BuildViewerModel(session: LibMpSession): Promise<ViewerModel>;
}

function resolveVendorDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../vendor/libmp/1.1"),
    resolve(here, "../../../vendor/libmp/1.1"),
    resolve(process.cwd(), "vendor/libmp/1.1"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "libmp.js")) && existsSync(join(dir, "tools.js"))) {
      return dir;
    }
  }
  return candidates[0]!;
}

export function isIdleOrWaitScope(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (IDLE_OR_WAIT_NAMES.has(lower)) return true;
  return /^wait(ing|for)?/i.test(name) || /idle$/i.test(name) || /sleep$/i.test(name);
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function extractFrameMetrics(
  frame: ViewerFrame,
  frameIndex: number,
  model: ViewerModel,
  topLimit: number,
): ParsedFrame {
  const totalMs = round2(Math.max(0, frame.frameend - frame.framestart));
  const rawGpuMs = frame.frameendgpu - frame.framestartgpu;
  const hasGpuThread = model.threads.some((t) => Boolean(t.isGpu));
  const gpuMs =
    typeof frame.driverGpuTimeMs === "number" && frame.driverGpuTimeMs > 0
      ? round2(frame.driverGpuTimeMs)
      : hasGpuThread && rawGpuMs >= 0
        ? round2(rawGpuMs)
        : null;

  const cpuScale = model.global.tickToMsCpu;
  const gpuScale = model.global.tickToMsGpu;

  const timerSums = new Map<number, { inclusive: number; exclusive: number }>();
  const labelsSet = new Set<string>();

  for (let thread = 0; thread < frame.tt.length; thread += 1) {
    const isGpu = Boolean(model.threads[thread]?.isGpu);
    const timeScale = isGpu ? gpuScale : cpuScale;
    const types = frame.tt[thread];
    const times = frame.ts[thread];
    const indexes = frame.ti[thread];
    const threadLabels = frame.tl[thread];
    if (!types || !times || !indexes) continue;

    if (threadLabels) {
      for (const lbl of threadLabels) {
        if (lbl && lbl !== "<unresolved_label>" && lbl.startsWith("PERF:")) {
          labelsSet.add(lbl);
        }
      }
    }

    if (isGpu || !timeScale || timeScale <= 0) continue;

    const stack: Array<{ timerIndex: number; startTick: number; childMs: number }> = [];
    const frameStartTick = frame.framestart / timeScale;

    for (let i = 0; i < types.length; i += 1) {
      const entryType = types[i];
      const tick = times[i] ?? 0;
      const idx = indexes[i] ?? -1;

      if (entryType === LOG_LABEL) {
        const lbl = threadLabels?.[idx];
        if (lbl && lbl !== "<unresolved_label>" && lbl.startsWith("PERF:")) {
          labelsSet.add(lbl);
        }
        continue;
      }

      if (entryType === LOG_ENTER) {
        if (idx >= 0 && model.timers[idx]) {
          stack.push({ timerIndex: idx, startTick: tick, childMs: 0 });
        }
      } else if (entryType === LOG_LEAVE) {
        if (idx < 0 || !model.timers[idx]) continue;
        const entry =
          stack.length > 0 ? stack.pop()! : { timerIndex: idx, startTick: frameStartTick, childMs: 0 };
        const elapsedMs = Math.max(0, tick - entry.startTick) * timeScale;
        const exclusiveMs = Math.max(0, elapsedMs - entry.childMs);
        if (stack.length > 0) {
          stack[stack.length - 1]!.childMs += elapsedMs;
        }
        const prev = timerSums.get(idx) ?? { inclusive: 0, exclusive: 0 };
        prev.inclusive += elapsedMs;
        prev.exclusive += exclusiveMs;
        timerSums.set(idx, prev);
      }
    }
  }

  const waitTimerIdx = model.timers.findIndex(
    (t) =>
      t.name.toLowerCase() === "waitongpu" &&
      model.groups[t.group]?.name.toLowerCase() === "render",
  );
  const cpuWaitsForGpuMs =
    typeof frame.cpuWaitsForGpu === "number" && frame.cpuWaitsForGpu >= 0
      ? round2(frame.cpuWaitsForGpu)
      : waitTimerIdx >= 0
        ? round2(timerSums.get(waitTimerIdx)?.inclusive ?? 0)
        : frame.cpuWaitTicks && cpuScale > 0
          ? round2(frame.cpuWaitTicks * cpuScale)
          : null;

  const scopes: ScopeMetric[] = [];
  for (const [idx, stats] of timerSums.entries()) {
    const timer = model.timers[idx];
    if (!timer || !timer.name) continue;
    if (stats.inclusive < 0.05) continue;
    scopes.push({
      name: timer.name,
      inclusiveMs: round2(stats.inclusive),
      selfMs: round2(stats.exclusive),
    });
  }

  scopes.sort((a, b) => {
    const aIdle = isIdleOrWaitScope(a.name) ? 1 : 0;
    const bIdle = isIdleOrWaitScope(b.name) ? 1 : 0;
    if (aIdle !== bIdle) return aIdle - bIdle;
    return (b.selfMs ?? b.inclusiveMs) - (a.selfMs ?? a.inclusiveMs);
  });

  return {
    frameIndex,
    totalMs,
    gpuMs,
    cpuWaitsForGpuMs,
    topScopes: scopes.slice(0, topLimit),
    labels: [...labelsSet],
  };
}

/**
 * Decodes modern Roblox MicroProfiler captures (LibMP 1.1 HTML/GPRX) directly
 * in Node.js using Roblox's official vendored LibMP WebAssembly runtime.
 */
export class LibMpParser implements DumpParser {
  readonly name = "libmp";
  private readonly vendorDir: string;
  private runtimePromise: Promise<{ runtime: LibMpRuntime; tools: LibMpToolsModule }> | null = null;

  constructor(vendorDir?: string) {
    this.vendorDir = vendorDir ?? resolveVendorDir();
  }

  async isAvailable(): Promise<boolean> {
    return (
      existsSync(join(this.vendorDir, "libmp.js")) &&
      existsSync(join(this.vendorDir, "tools.js"))
    );
  }

  private async loadRuntime(): Promise<{ runtime: LibMpRuntime; tools: LibMpToolsModule }> {
    if (!this.runtimePromise) {
      this.runtimePromise = (async () => {
        const req = createRequire(import.meta.url);
        const libmpMod = req(join(this.vendorDir, "libmp.js")) as LibMpModule;
        const toolsMod = req(join(this.vendorDir, "tools.js")) as LibMpToolsModule;
        // Expose LibMP on globalThis only if needed by tools.js
        const runtime = await libmpMod.create();
        return { runtime, tools: toolsMod };
      })();
    }
    return this.runtimePromise;
  }

  async parse(htmlPath: string, options: ParseOptions = {}): Promise<ParsedDump> {
    const { runtime, tools } = await this.loadRuntime();
    const session = await runtime.Session.OpenFromFile(resolve(htmlPath));
    if (!session || !session.IsValid()) {
      session?.Dispose();
      throw new Error(`LibMP could not open capture file: ${htmlPath}`);
    }

    try {
      const model = await tools.BuildViewerModel(session);
      const topLimit = options.topScopes ?? 5;
      const frames: ParsedFrame[] = model.frames
        .filter((f) => !f.incomplete)
        .map((f, idx) => extractFrameMetrics(f, idx, model, topLimit));

      const peakFrame =
        frames.length > 0
          ? frames.reduce((best, cur) => (cur.totalMs > best.totalMs ? cur : best))
          : null;

      const gpuValues = frames.map((f) => f.gpuMs).filter((v): v is number => v !== null);
      const waitValues = frames
        .map((f) => f.cpuWaitsForGpuMs)
        .filter((v): v is number => v !== null);

      return {
        parserName: this.name,
        parserVersion: "1.1",
        wasmCompressed: false,
        frameCount: frames.length,
        frames,
        peakFrame,
        avgGpuMs:
          gpuValues.length > 0
            ? round2(gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length)
            : null,
        avgCpuWaitsForGpuMs:
          waitValues.length > 0
            ? round2(waitValues.reduce((a, b) => a + b, 0) / waitValues.length)
            : null,
        note:
          frames.length === 0
            ? "LibMP opened the dump, but no complete frames were found."
            : null,
      };
    } finally {
      session.Dispose();
    }
  }
}
