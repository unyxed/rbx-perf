import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AllocationSummary,
  DumpMetadata,
  MemoryCategoryNode,
  MemoryGroupKind,
  MemoryOwnership,
  MemoryOwnershipSummary,
  MemorySnapshot,
  ParsedDump,
  ParsedFrame,
  ScopeAllocationMetric,
  ScopeMetric,
  TimelineDumpData,
  TimelineFrameSummary,
  TimelineSpanTuple,
  TimelineThreadData,
  TimelineTimerInfo,
} from "../core/types.js";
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

interface LibMpLogIteratorState {
  threadId(): number;
  isEvent(): boolean;
  eventType(): number;
  isEnter(): boolean;
  isExit(): boolean;
  timerId(): number;
}

interface LibMpLogIterator {
  Configure(opts: {
    StartFrameId: number;
    EndFrameId: number;
    SkipGpuThreads: boolean;
    SkipFrameBoundaries: boolean;
  }): boolean;
  GetState(): LibMpLogIteratorState;
  Step(): boolean;
  GetCurrentEntryCount(): number;
  GetCurrentEntryPart(index: number, part: 0 | 1): number;
  Dispose(): void;
}

interface LibMpSession {
  IsValid(): boolean;
  Dispose(): void;
  FetchTimerIds(): number[];
  FetchTimerDesc(id: number): { timerName?: string } | null;
  GetFrameIdMin(): number;
  GetFrameIdMax(): number;
  CreateLogIterator(): LibMpLogIterator;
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
  color?: string | number;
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

interface ViewerCounter {
  name?: string;
  path?: string;
  value?: number;
  history?: number[];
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
  counters?: ViewerCounter[];
  captureTime?: string;
  placeId?: number | string;
  platformInfo?: string;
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

const BYTES_PER_MB = 1024 * 1024;

function bytesToMb(bytes: number | null | undefined): number | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  return round2(bytes / BYTES_PER_MB);
}

const MEMORY_LABELS: Array<{
  pattern: RegExp;
  label: string;
  group: MemoryGroupKind;
  ownership: MemoryOwnership;
  description: string;
  checkFirst: string;
}> = [
  {
    pattern: /^memorygpu\/render\/texture\/asset$/,
    label: "3D Asset Textures",
    group: "gpu",
    ownership: "game",
    description: "Streamed GPU VRAM for SurfaceAppearances, Decals, MeshPart textures, and UI images.",
    checkFirst: "Reduce unique textures, keep UI images at displayed size (UI is not streamed), and prefer 512² maps.",
  },
  {
    pattern: /^memorygpu\/render\/gpu_geom_mgr$/,
    label: "Mesh & Geometry Buffers",
    group: "gpu",
    ownership: "game",
    description: "GPU vertex/index buffers for MeshParts, Unions, and BaseParts.",
    checkFirst: "Reuse shared MeshIds so Roblox instances them; simplify high-triangle unions.",
  },
  {
    pattern: /^memorygpu\/render\/texture\/composit$/,
    label: "Composite / Avatar Textures",
    group: "gpu",
    ownership: "game",
    description: "Runtime-composited textures for characters, clothing, and layered rigs.",
    checkFirst: "Reduce simultaneous unique character rigs or use simpler NPC textures.",
  },
  {
    pattern: /^memorygpu\/render\/shadowmap$/,
    label: "Shadow Maps",
    group: "gpu",
    ownership: "game",
    description: "GPU render targets allocated for shadow mapping.",
    checkFirst: "Disable GlobalShadows on low-end presets or limit shadow-casting lights/parts.",
  },
  {
    pattern: /^memorygpu\/render\/swapchain$/,
    label: "Swapchain Framebuffers",
    group: "gpu",
    ownership: "roblox",
    description: "Display back-buffers allocated by the mobile GPU driver.",
    checkFirst: "Baseline display overhead proportional to screen resolution.",
  },
  {
    pattern: /^memorygpu\/render\/fonts$/,
    label: "Font Atlases (GPU)",
    group: "gpu",
    ownership: "game",
    description: "Rasterized glyph atlases uploaded to GPU memory.",
    checkFirst: "Limit the number of distinct custom font families used in UI.",
  },
  {
    pattern: /^memorygpu\/render\/envmap$/,
    label: "Environment / Reflection Map",
    group: "gpu",
    ownership: "game",
    description: "Cubemap reflections used for PBR materials and EnvironmentSpecularScale.",
    checkFirst: "Lower reflection intensity/detail if GPU memory is tight.",
  },
  {
    pattern: /^memorygpu\/render\/system$/,
    label: "Render System Buffers",
    group: "gpu",
    ownership: "roblox",
    description: "Internal GPU shader/pipeline state and render bookkeeping buffers.",
    checkFirst: "Scales with active materials, shaders, and draw-call complexity.",
  },
  {
    pattern: /^memorygpu\/render\/target$/,
    label: "Render Targets",
    group: "gpu",
    ownership: "roblox",
    description: "Offscreen post-FX and scene rendering targets.",
    checkFirst: "Post-processing effects (Bloom, DepthOfField, Blur) increase target memory.",
  },
  {
    pattern: /^memorygpu\/render\/perform\/terrain\/texture$/,
    label: "Terrain Textures",
    group: "gpu",
    ownership: "game",
    description: "GPU texture arrays for Roblox Terrain materials.",
    checkFirst: "Reduce distinct Terrain materials where possible.",
  },
  {
    pattern: /^memorygpu\/render\/perform\/terrain\/mesh$/,
    label: "Terrain Meshes",
    group: "gpu",
    ownership: "game",
    description: "GPU geometry buffers for loaded Terrain chunks.",
    checkFirst: "Enable StreamingEnabled and reduce Terrain voxel complexity.",
  },
  {
    pattern: /^memorygpu\/render\/texture\/local$/,
    label: "Local / Procedural Textures",
    group: "gpu",
    ownership: "game",
    description: "Locally generated or EditableImage textures in GPU memory.",
    checkFirst: "Destroy unused EditableImages and keep dimensions minimal.",
  },
  {
    pattern: /^memorygpu\/render\/particles$/,
    label: "Particles (GPU)",
    group: "gpu",
    ownership: "game",
    description: "GPU buffers for ParticleEmitters, Beams, and Trails.",
    checkFirst: "Lower emitter rates/lifetimes and cull distant ambient effects.",
  },
  {
    pattern: /^memorygpu\/render\/lightgrid$/,
    label: "Light Grid",
    group: "gpu",
    ownership: "game",
    description: "3D voxel lighting grid stored on GPU.",
    checkFirst: "Limit dynamic Light ranges and counts.",
  },
  {
    pattern: /^memorygpu\/render\/peffects$/,
    label: "Post-Processing Effects",
    group: "gpu",
    ownership: "game",
    description: "Buffers for SunRays, Bloom, ColorCorrection, and DepthOfField.",
    checkFirst: "Turn off optional post-FX on low-end mobile quality tiers.",
  },
  {
    pattern: /^script\/experience\/default\/total_bytes$/,
    label: "Your Experience Luau Heap",
    group: "scripts",
    ownership: "game",
    description: "Memory allocated by your game's scripts (tables, closures, strings, buffers).",
    checkFirst: "Growing steadily over time = leak (disconnect connections, clear player tables on leave).",
  },
  {
    pattern: /^script\/experience\/core\/total_bytes$/,
    label: "Roblox Core Scripts (Experience)",
    group: "scripts",
    ownership: "roblox",
    description: "Roblox's built-in CoreScripts running inside the experience VM.",
    checkFirst: "Mostly fixed engine baseline — compare deltas rather than absolute value.",
  },
  {
    pattern: /^script\/app\/core\/total_bytes$/,
    label: "Roblox App Shell (Luau)",
    group: "scripts",
    ownership: "roblox",
    description: "LuaApp / universal menu UI memory managed by the Roblox client.",
    checkFirst: "Fixed Roblox client overhead — not controlled by your experience.",
  },
  {
    pattern: /^memory\/gui\/FontData$/,
    label: "Font Data (CPU)",
    group: "engine",
    ownership: "game",
    description: "Raw font files cached in CPU memory.",
    checkFirst: "Reduce distinct font assets loaded at once.",
  },
  {
    pattern: /^memory\/default$/,
    label: "Engine Default Pool",
    group: "engine",
    ownership: "roblox",
    description: "General C++ engine allocations without a narrower memory category.",
    checkFirst: "Watch monotonic growth across 10-minute diffs.",
  },
  {
    pattern: /^memory\/instance\/signal$/,
    label: "Instance Signal Connections",
    group: "engine",
    ownership: "game",
    description: "Memory held by RBXScriptConnection / Signal listeners.",
    checkFirst: "Rising counts point to leaked :Connect() handlers not disconnected on Destroy/leave.",
  },
  {
    pattern: /^memory\/openssl$/,
    label: "TLS / OpenSSL",
    group: "engine",
    ownership: "roblox",
    description: "Network encryption buffers.",
    checkFirst: "Normal networking baseline.",
  },
];

// Exclude parent rollups, duplicate Vulkan allocators, and non-memory metrics so treemap never double-counts.
const EXCLUDED_MEMORY_PATHS = new Set([
  "memory/total",
  "memorygpu/total",
  "memorygpu/vulkan/deviceMemory",
  "memorygpu/vulkan/pages",
  "memorygpu/vulkan/pagesUsed",
  "microprofiler/memory_used_bytes",
  "memory/telemetry",
  "memory/profiler",
]);

function describeMemoryPath(path: string): {
  label: string;
  group: MemoryGroupKind;
  ownership: MemoryOwnership;
  description: string;
  checkFirst: string;
} {
  for (const entry of MEMORY_LABELS) {
    if (entry.pattern.test(path)) {
      return {
        label: entry.label,
        group: entry.group,
        ownership: entry.ownership,
        description: entry.description,
        checkFirst: entry.checkFirst,
      };
    }
  }
  const group: MemoryGroupKind = path.startsWith("memorygpu/")
    ? "gpu"
    : path.startsWith("script/")
      ? "scripts"
      : "engine";
  const ownership: MemoryOwnership = path.startsWith("script/experience/default") ? "game" : "roblox";
  const tail = path.split("/").slice(-1)[0] ?? path;
  return {
    label: tail,
    group,
    ownership,
    description: `Engine memory counter (${path}).`,
    checkFirst: "Compare across two captures with Memory Leak Diff to spot unexpected growth.",
  };
}

const EVENT_MEM_SCOPE_STATS = 20;
const EVENT_DATA_MASK = 0x0003ffffffffffffn;
const EVENT_DEPENDENT_DATA_MASK = 0x000000ffffffffffn;

export function extractDumpMetadata(model: ViewerModel): DumpMetadata {
  const rawPlaceId = model.placeId;
  const placeId =
    rawPlaceId !== undefined && rawPlaceId !== null && String(rawPlaceId) !== "0" && String(rawPlaceId) !== ""
      ? String(rawPlaceId)
      : null;

  let build: DumpMetadata["build"] = null;
  let platform: string | null = null;
  let deviceName: string | null = null;
  let gpuName: string | null = null;
  let qualityLevel: string | null = null;
  let graphicsMode: DumpMetadata["graphicsMode"] = null;

  if (typeof model.platformInfo === "string" && model.platformInfo.trim().length > 0) {
    try {
      const parsed = JSON.parse(model.platformInfo) as Record<string, unknown>;
      const rawBuild = typeof parsed.Build === "string" ? parsed.Build.toLowerCase() : "";
      if (rawBuild.includes("server")) build = "server";
      else if (rawBuild.includes("client")) build = "client";

      if (typeof parsed.Platform === "string" && parsed.Platform) platform = parsed.Platform;
      if (typeof parsed.DeviceName === "string" && parsed.DeviceName) deviceName = parsed.DeviceName;
      if (typeof parsed.GpuName === "string" && parsed.GpuName) gpuName = parsed.GpuName;
      if (typeof parsed.QualityLevel === "string" && parsed.QualityLevel) {
        const qlMatch = /^(\d+)/.exec(parsed.QualityLevel.trim());
        qualityLevel = qlMatch ? qlMatch[1]! : parsed.QualityLevel.trim();
        const lowerQl = parsed.QualityLevel.toLowerCase();
        if (lowerQl.includes("manual")) graphicsMode = "manual";
        else if (lowerQl.includes("auto")) graphicsMode = "auto";
      }
    } catch {
      // Ignore malformed platformInfo JSON
    }
  }

  return {
    placeId,
    build,
    platform,
    deviceName,
    gpuName,
    qualityLevel,
    graphicsMode,
  };
}

function extractScopeAllocations(session: LibMpSession): ScopeAllocationMetric[] {
  const timers = new Map<number, string>();
  for (const id of session.FetchTimerIds()) {
    const desc = session.FetchTimerDesc(id);
    if (desc?.timerName) timers.set(id, desc.timerName);
  }

  const iterator = session.CreateLogIterator();
  try {
    if (
      !iterator.Configure({
        StartFrameId: session.GetFrameIdMin(),
        EndFrameId: session.GetFrameIdMax(),
        SkipGpuThreads: true,
        SkipFrameBoundaries: true,
      })
    ) {
      return [];
    }

    const st = iterator.GetState();
    const threadStates = new Map<
      number,
      {
        stack: Array<{
          id: number;
          startAllocCount: number;
          startAllocSize: number;
          childAllocSize: number;
        }>;
        allocCount: number;
        allocSize: number;
      }
    >();
    const totals = new Map<
      string,
      { allocCount: number; allocBytes: number; selfAllocBytes: number; calls: number }
    >();

    while (iterator.Step()) {
      const tid = st.threadId();
      let ts = threadStates.get(tid);
      if (!ts) {
        ts = { stack: [], allocCount: 0, allocSize: 0 };
        threadStates.set(tid, ts);
      }

      if (st.isEvent()) {
        if (st.eventType() !== EVENT_MEM_SCOPE_STATS) continue;
        const count = iterator.GetCurrentEntryCount();
        if (count > 0) {
          const w0 =
            BigInt(iterator.GetCurrentEntryPart(0, 0)) |
            (BigInt(iterator.GetCurrentEntryPart(0, 1)) << 32n);
          const counts = w0 & EVENT_DATA_MASK;
          ts.allocCount += Number((counts >> 24n) & 0xffffffn);
          if (count >= 3) {
            const w1 =
              BigInt(iterator.GetCurrentEntryPart(1, 0)) |
              (BigInt(iterator.GetCurrentEntryPart(1, 1)) << 32n);
            const w2 =
              BigInt(iterator.GetCurrentEntryPart(2, 0)) |
              (BigInt(iterator.GetCurrentEntryPart(2, 1)) << 32n);
            const sizes = (w1 & EVENT_DEPENDENT_DATA_MASK) | ((w2 & 0xffffffn) << 40n);
            ts.allocSize += Number((sizes >> 32n) & 0xffffffffn);
          }
        }
      } else if (st.isEnter()) {
        ts.stack.push({
          id: st.timerId(),
          startAllocCount: ts.allocCount,
          startAllocSize: ts.allocSize,
          childAllocSize: 0,
        });
      } else if (st.isExit()) {
        const id = st.timerId();
        let match = ts.stack.length - 1;
        while (match >= 0 && ts.stack[match]!.id !== id) match -= 1;
        if (match < 0) continue;
        if (match + 1 < ts.stack.length) ts.stack.length = match + 1;
        const entry = ts.stack.pop()!;
        const dc = Math.max(0, ts.allocCount - entry.startAllocCount);
        const ds = Math.max(0, ts.allocSize - entry.startAllocSize);
        const selfBytes = Math.max(0, ds - entry.childAllocSize);
        if (ts.stack.length > 0) {
          ts.stack[ts.stack.length - 1]!.childAllocSize += ds;
        }
        if (dc > 0 || ds > 0) {
          const name = timers.get(id) ?? `#${id}`;
          const prev = totals.get(name) ?? { allocCount: 0, allocBytes: 0, selfAllocBytes: 0, calls: 0 };
          prev.allocCount += dc;
          prev.allocBytes += ds;
          prev.selfAllocBytes += selfBytes;
          prev.calls += 1;
          totals.set(name, prev);
        }
      }
    }

    return [...totals.entries()]
      .map(([name, t]) => ({
        name,
        allocCount: t.allocCount,
        allocBytes: t.allocBytes,
        allocMb: round2(t.allocBytes / BYTES_PER_MB),
        selfAllocBytes: t.selfAllocBytes,
        selfAllocMb: round2(t.selfAllocBytes / BYTES_PER_MB),
        calls: t.calls,
      }))
      .sort((a, b) => b.selfAllocBytes - a.selfAllocBytes || b.allocBytes - a.allocBytes)
      .slice(0, 20);
  } finally {
    iterator.Dispose();
  }
}

export function extractMemorySnapshot(
  model: ViewerModel,
  topAllocScopes: ScopeAllocationMetric[] = [],
): MemorySnapshot {
  const counters = model.counters ?? [];
  const byPath = new Map<string, ViewerCounter>();
  for (const c of counters) {
    if (c.path) byPath.set(c.path, c);
  }

  const processUsedMb = bytesToMb(byPath.get("frame_stats/basic/memory_used_bytes")?.value);
  const processFreeMb = bytesToMb(byPath.get("frame_stats/basic/memory_free_bytes")?.value);
  const microprofilerBufferMb = bytesToMb(byPath.get("microprofiler/memory_used_bytes")?.value);
  const gameAppEstimatedMb =
    processUsedMb !== null
      ? round2(Math.max(0, processUsedMb - (microprofilerBufferMb ?? 0)))
      : null;

  const gpuTotalMb = bytesToMb(byPath.get("memorygpu/total")?.value);
  const cpuTrackedMb = bytesToMb(byPath.get("memory/total")?.value);
  const experienceScriptMb = bytesToMb(byPath.get("script/experience/default/total_bytes")?.value);
  const coreScriptMb = bytesToMb(byPath.get("script/experience/core/total_bytes")?.value);

  const instVal = byPath.get("instance_count/instance")?.value;
  const partVal = byPath.get("instance_count/part")?.value;
  const instanceCount = typeof instVal === "number" ? instVal : null;
  const partCount = typeof partVal === "number" ? partVal : null;

  const rawItems: Array<{ path: string; bytes: number }> = [];
  for (const c of counters) {
    const path = c.path;
    const val = c.value;
    if (!path || typeof val !== "number" || val < 64 * 1024) continue;
    if (EXCLUDED_MEMORY_PATHS.has(path)) continue;

    const isMemPath =
      path.startsWith("memorygpu/") ||
      path.startsWith("memory/") ||
      (path.startsWith("script/") && path.endsWith("/total_bytes"));
    if (!isMemPath) continue;

    rawItems.push({ path, bytes: val });
  }

  // Deduplicate exact paths (keep latest/largest)
  const dedup = new Map<string, number>();
  for (const item of rawItems) {
    dedup.set(item.path, Math.max(dedup.get(item.path) ?? 0, item.bytes));
  }

  const totalBytes = [...dedup.values()].reduce((a, b) => a + b, 0);
  const categories: MemoryCategoryNode[] = [...dedup.entries()]
    .map(([path, bytes]) => {
      const info = describeMemoryPath(path);
      return {
        path,
        label: info.label,
        group: info.group,
        ownership: info.ownership,
        bytes,
        mb: round2(bytes / BYTES_PER_MB),
        sharePct: totalBytes > 0 ? round2((bytes / totalBytes) * 100) : 0,
        description: info.description,
        checkFirst: info.checkFirst,
      };
    })
    .sort((a, b) => b.bytes - a.bytes);

  const gameBytes = categories
    .filter((c) => c.ownership === "game")
    .reduce((sum, c) => sum + c.bytes, 0);
  const robloxBytes = categories
    .filter((c) => c.ownership === "roblox")
    .reduce((sum, c) => sum + c.bytes, 0);
  const gameControllableMb = round2(gameBytes / BYTES_PER_MB);
  const robloxTrackedMb = round2(robloxBytes / BYTES_PER_MB);
  const observerBufferMb = microprofilerBufferMb ?? 0;
  const untrackedOsDriverMb =
    processUsedMb !== null
      ? round2(Math.max(0, processUsedMb - (gameControllableMb + robloxTrackedMb + observerBufferMb)))
      : null;
  const ownershipSummary: MemoryOwnershipSummary = {
    gameControllableMb,
    robloxTrackedMb,
    observerBufferMb,
    untrackedOsDriverMb,
  };

  const allocHistory = byPath.get("frame_stats/basic/alloc_count")?.history ?? [];
  let totalAllocCount = 0;
  let peakAllocCount = 0;
  let peakAllocFrameIndex: number | null = null;
  allocHistory.forEach((count, idx) => {
    totalAllocCount += count;
    if (count > peakAllocCount) {
      peakAllocCount = count;
      peakAllocFrameIndex = idx;
    }
  });
  const allocations: AllocationSummary = {
    perFrameCounts: allocHistory,
    totalAllocCount,
    peakAllocCount,
    peakAllocFrameIndex,
  };

  return {
    capturedAt: model.captureTime ?? null,
    processUsedMb,
    processFreeMb,
    microprofilerBufferMb,
    gameAppEstimatedMb,
    gpuTotalMb,
    cpuTrackedMb,
    experienceScriptMb,
    coreScriptMb,
    instanceCount,
    partCount,
    ownershipSummary,
    categories,
    allocations,
    topAllocScopes,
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

      const dumpMeta = extractDumpMetadata(model);
      const topAllocScopes = extractScopeAllocations(session);
      const memory = extractMemorySnapshot(model, topAllocScopes);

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
        dumpMeta,
        memory,
      };
    } finally {
      session.Dispose();
    }
  }

  async extractTimeline(htmlPath: string): Promise<TimelineDumpData> {
    const { runtime, tools } = await this.loadRuntime();
    const session = await runtime.Session.OpenFromFile(resolve(htmlPath));
    if (!session || !session.IsValid()) {
      session?.Dispose();
      throw new Error(`LibMP could not open capture file: ${htmlPath}`);
    }

    try {
      const model = await tools.BuildViewerModel(session);
      const completeFrames = model.frames.filter((f) => !f.incomplete);
      const originMs = completeFrames[0]?.framestart ?? 0;
      const cpuScale = model.global.tickToMsCpu;
      const gpuScale = model.global.tickToMsGpu;
      const hasGpuThread = model.threads.some((t) => Boolean(t.isGpu));

      const GROUP_PALETTE: Record<string, string> = {
        render: "#4f86c6",
        gpu: "#3b9d8f",
        scripts: "#c88a3b",
        script: "#c88a3b",
        physics: "#7c6ec4",
        network: "#5c9e6e",
        replication: "#5c9e6e",
        audio: "#b56a8e",
        ui: "#5f9ea0",
        gui: "#5f9ea0",
        streaming: "#8f8564",
        animation: "#a378b5",
      };

      const timers: TimelineTimerInfo[] = model.timers.map((t) => {
        const groupName = model.groups[t.group]?.name ?? "";
        let color = "#5f7490";
        if (typeof t.color === "string" && /^#[0-9a-fA-F]{6}$/.test(t.color)) {
          color = t.color;
        } else if (typeof t.color === "number" && Number.isFinite(t.color)) {
          const hex = (t.color & 0xffffff).toString(16).padStart(6, "0");
          color = `#${hex}`;
        } else {
          const lower = groupName.toLowerCase();
          for (const [key, val] of Object.entries(GROUP_PALETTE)) {
            if (lower.includes(key)) {
              color = val;
              break;
            }
          }
        }
        return { name: t.name || "unnamed", groupName, color };
      });

      const labelIndexMap = new Map<string, number>();
      const labels: string[] = [];
      const internLabel = (text: string): number => {
        if (!text || text === "<unresolved_label>") return -1;
        const existing = labelIndexMap.get(text);
        if (existing !== undefined) return existing;
        const idx = labels.length;
        labels.push(text);
        labelIndexMap.set(text, idx);
        return idx;
      };

      const threadCount = model.threads.length;
      const threadSpans: TimelineSpanTuple[][] = Array.from({ length: threadCount }, () => []);
      const threadMaxDepth: number[] = Array.from({ length: threadCount }, () => 0);

      const frames: TimelineFrameSummary[] = [];
      let peakFrameIndex = 0;
      let peakFrameMs = -1;

      for (let fIdx = 0; fIdx < completeFrames.length; fIdx += 1) {
        const f = completeFrames[fIdx]!;
        const startMs = round2(f.framestart - originMs);
        const endMs = round2(f.frameend - originMs);
        const totalMs = round2(Math.max(0, endMs - startMs));
        const rawGpuMs = f.frameendgpu - f.framestartgpu;
        const gpuMs =
          typeof f.driverGpuTimeMs === "number" && f.driverGpuTimeMs > 0
            ? round2(f.driverGpuTimeMs)
            : hasGpuThread && rawGpuMs >= 0
              ? round2(rawGpuMs)
              : null;
        const cpuWaitsForGpuMs =
          typeof f.cpuWaitsForGpu === "number" && f.cpuWaitsForGpu >= 0
            ? round2(f.cpuWaitsForGpu)
            : null;
        const allocCount =
          typeof (f as unknown as { allocationCount?: number }).allocationCount === "number"
            ? (f as unknown as { allocationCount: number }).allocationCount
            : 0;

        if (totalMs > peakFrameMs) {
          peakFrameMs = totalMs;
          peakFrameIndex = fIdx;
        }

        frames.push({
          index: fIdx,
          startMs,
          endMs,
          totalMs,
          gpuMs,
          cpuWaitsForGpuMs,
          allocCount,
        });

        for (let t = 0; t < f.tt.length && t < threadCount; t += 1) {
          const isGpu = Boolean(model.threads[t]?.isGpu);
          const scale = isGpu ? gpuScale : cpuScale;
          if (!scale || scale <= 0) continue;
          const types = f.tt[t];
          const times = f.ts[t];
          const indexes = f.ti[t];
          const threadLabels = f.tl[t];
          if (!types || !times || !indexes) continue;

          const stack: Array<{ timerIdx: number; startMs: number; labelIdx: number }> = [];
          const spans = threadSpans[t]!;

          for (let i = 0; i < types.length; i += 1) {
            const entryType = types[i];
            const tick = times[i] ?? 0;
            const idx = indexes[i] ?? -1;

            if (entryType === LOG_LABEL) {
              const rawLbl = threadLabels?.[idx];
              if (rawLbl && stack.length > 0) {
                stack[stack.length - 1]!.labelIdx = internLabel(rawLbl);
              }
              continue;
            }

            if (entryType === LOG_ENTER) {
              if (idx >= 0 && idx < timers.length) {
                stack.push({
                  timerIdx: idx,
                  startMs: tick * scale - originMs,
                  labelIdx: -1,
                });
              }
            } else if (entryType === LOG_LEAVE) {
              if (idx < 0 || idx >= timers.length || stack.length === 0) continue;
              const entry = stack.pop()!;
              const end = tick * scale - originMs;
              const spanStart = Math.max(0, entry.startMs);
              const spanEnd = Math.max(spanStart, end);
              const depth = stack.length;
              if (depth > threadMaxDepth[t]!) {
                threadMaxDepth[t] = depth;
              }
              spans.push([
                Number(spanStart.toFixed(3)),
                Number(spanEnd.toFixed(3)),
                depth,
                entry.timerIdx,
                entry.labelIdx,
              ]);
            }
          }
        }
      }

      const threads: TimelineThreadData[] = model.threads
        .map((meta, idx) => ({
          id: meta.id,
          name: meta.name || `Thread ${meta.id}`,
          isGpu: Boolean(meta.isGpu),
          maxDepth: threadMaxDepth[idx] ?? 0,
          spans: (threadSpans[idx] ?? []).sort((a, b) => a[0] - b[0] || a[2] - b[2]),
        }))
        .filter((t) => t.spans.length > 0)
        .sort((a, b) => {
          if (a.isGpu !== b.isGpu) return a.isGpu ? -1 : 1;
          return b.spans.length - a.spans.length;
        });

      const totalStartMs = frames[0]?.startMs ?? 0;
      const totalEndMs = frames[frames.length - 1]?.endMs ?? 0;
      const dumpMeta = extractDumpMetadata(model);

      return {
        placeId: dumpMeta.placeId,
        totalStartMs,
        totalEndMs,
        peakFrameIndex,
        frames,
        timers,
        labels,
        threads,
      };
    } finally {
      session.Dispose();
    }
  }
}
