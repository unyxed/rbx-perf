export const SCHEMA_VERSION = "1.0.0";

export type AdapterKind = "android-usb" | "ios" | "local-pc";

export type CheckStatus = "pass" | "warn" | "fail" | "info";

export interface CommandOptions {
  timeoutMs?: number;
  cwd?: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  notFound?: boolean;
  timedOut?: boolean;
}

export interface CommandRunner {
  run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;
}

export interface CheckResult {
  id: string;
  status: CheckStatus;
  summary: string;
  detail?: string;
  hint?: string;
  data?: Record<string, unknown>;
}

export interface DoctorSummary {
  pass: number;
  warn: number;
  fail: number;
  info: number;
}

export interface DoctorReport {
  schemaVersion: string;
  adapter: AdapterKind;
  deviceId: string | null;
  ready: boolean;
  exitCode: 0 | 1 | 2;
  checkedAt: string;
  checks: CheckResult[];
  summary: DoctorSummary;
}

export interface DeviceInfo {
  id: string;
  state: "device" | "unauthorized" | "offline" | "no-permissions" | "unknown";
  manufacturer: string | null;
  model: string | null;
  androidVersion: string | null;
  ramMb: number | null;
  refreshRateHz: number | null;
  soc: string | null;
}

export interface FrameSample {
  tMs: number;
  fps: number | null;
  frameMsAvg: number | null;
  frameMsMax: number | null;
  jank: number;
  bigJank: number;
  source: string;
}

export interface ThermalSample {
  tMs: number;
  batteryTempC: number | null;
  batteryPct: number | null;
  charging: boolean | null;
  cpuFreqMhz: Array<number | null>;
}

export interface DumpPayload {
  html: string;
  byteLength: number;
  fetchDurationMs: number;
  framesRequested: number;
  fetchedAt: string;
}

export interface ScopeMetric {
  name: string;
  inclusiveMs: number;
  selfMs: number | null;
}

export interface ParsedFrame {
  frameIndex: number;
  totalMs: number;
  gpuMs: number | null;
  cpuWaitsForGpuMs: number | null;
  topScopes: ScopeMetric[];
  labels: string[];
}

export interface DumpMetadata {
  placeId: string | null;
  build: "client" | "server" | null;
  platform: string | null;
  deviceName: string | null;
  gpuName: string | null;
  qualityLevel: string | null;
  graphicsMode: "manual" | "auto" | null;
}

export interface ParsedDump {
  parserName: string;
  parserVersion: string | null;
  wasmCompressed: boolean;
  frameCount: number | null;
  frames: ParsedFrame[];
  peakFrame: ParsedFrame | null;
  avgGpuMs: number | null;
  avgCpuWaitsForGpuMs: number | null;
  note: string | null;
  dumpMeta?: DumpMetadata | null;
  memory?: MemorySnapshot | null;
}

export type MemoryGroupKind = "gpu" | "scripts" | "engine";
export type MemoryOwnership = "game" | "roblox" | "observer";

export interface MemoryCategoryNode {
  path: string;
  label: string;
  group: MemoryGroupKind;
  ownership: MemoryOwnership;
  bytes: number;
  mb: number;
  sharePct: number;
  description: string;
  checkFirst: string;
}

export interface MemoryOwnershipSummary {
  gameControllableMb: number;
  robloxTrackedMb: number;
  observerBufferMb: number;
  untrackedOsDriverMb: number | null;
}

export interface ScopeAllocationMetric {
  name: string;
  allocCount: number;
  allocBytes: number;
  allocMb: number;
  selfAllocBytes: number;
  selfAllocMb: number;
  calls: number;
}

export interface AllocationSummary {
  perFrameCounts: number[];
  totalAllocCount: number;
  peakAllocCount: number;
  peakAllocFrameIndex: number | null;
}

export interface MemorySnapshot {
  capturedAt: string | null;
  processUsedMb: number | null;
  processFreeMb: number | null;
  microprofilerBufferMb: number | null;
  gameAppEstimatedMb: number | null;
  gpuTotalMb: number | null;
  cpuTrackedMb: number | null;
  experienceScriptMb: number | null;
  coreScriptMb: number | null;
  instanceCount: number | null;
  partCount: number | null;
  ownershipSummary: MemoryOwnershipSummary;
  categories: MemoryCategoryNode[];
  allocations: AllocationSummary;
  topAllocScopes: ScopeAllocationMetric[];
}

export interface MemoryDiffRow {
  path: string;
  label: string;
  baselineMb: number;
  candidateMb: number;
  deltaMb: number;
  deltaPct: number | null;
}

export interface MemoryDiffReport {
  schemaVersion: string;
  baselineId: string;
  candidateId: string;
  verdict: "LEAK_SUSPECTED" | "GROWTH" | "IMPROVED" | "STABLE";
  reasons: string[];
  deltas: {
    processUsedMb: number | null;
    gpuTotalMb: number | null;
    experienceScriptMb: number | null;
    instanceCount: number | null;
    partCount: number | null;
  };
  categoryChanges: MemoryDiffRow[];
}

export interface AssetCensusEntry {
  assetId: string;
  kind: "texture" | "mesh" | "sound" | "animation" | "script";
  count: number;
  samplePath: string;
  estimatedMb?: number | null;
}

export interface AssetCensusDocument {
  schemaVersion: string;
  source: "studio-scene-analysis" | "studio-command-bar";
  note: string;
  capturedAt: string;
  assets: AssetCensusEntry[];
}

export interface HitchEvent {
  hitchId: string;
  tMs: number;
  capturedAt: string;
  trigger: "auto" | "manual";
  triggerFrameMs: number | null;
  dumpPath: string;
  clipPath: string | null;
  fetchDurationMs: number;
  framesRequested: number;
  parserUsed: string;
  peakFrame: ParsedFrame | null;
  signature: string | null;
}

export interface HitchCluster {
  signature: string;
  count: number;
  avgMs: number;
  p90Ms: number;
  maxMs: number;
  severityScore: number;
  firstSeenMs: number;
  lastSeenMs: number;
  sampleHitchIds: string[];
}

export interface HitchesDocument {
  schemaVersion: string;
  sessionId: string;
  hitches: HitchEvent[];
  clusters: HitchCluster[];
}

export interface SessionConfig {
  hitchMs: number;
  relativeSpike: number;
  cooldownMs: number;
  captureFrames: number;
}

export interface PlaceDefaults {
  graphics?: string;
  graphicsMode?: "manual" | "auto";
  hitchMs?: number;
  frames?: number;
  video?: boolean;
  tags?: string[];
}

export interface PlaceConfig {
  slug: string;
  name: string;
  placeId?: string | null;
  defaults: PlaceDefaults;
}

export interface ExperienceConfig {
  schemaVersion: string;
  slug: string;
  name: string;
  universeId?: string | null;
  createdAt: string;
  places: Record<string, PlaceConfig>;
}

export interface PlaceSummaryView extends PlaceConfig {
  sessionCount: number;
  latestSessionId: string | null;
  latestFpsAvg: number | null;
  latestGpuMs: number | null;
  latestHitches: number | null;
}

export interface ExperienceSummaryView {
  slug: string;
  name: string;
  universeId: string | null;
  createdAt: string;
  sessionCount: number;
  places: PlaceSummaryView[];
}

export interface SessionMeta {
  schemaVersion: string;
  sessionId: string;
  role?: "client" | "server";
  experience?: string;
  place?: string;
  startedAt: string;
  endedAt: string | null;
  adapter: AdapterKind;
  mode: "zero-code" | "bridge";
  device: {
    id: string;
    manufacturer: string | null;
    model: string | null;
    androidVersion: string | null;
    ramMb: number | null;
    refreshRateHz: number | null;
    soc: string | null;
  };
  frameSource: string | null;
  videoEnabled: boolean;
  estimatedVideoOffsetMs: number | null;
  tags: string[];
  flags: Record<string, string>;
  note: string | null;
  config: SessionConfig;
  parser: {
    name: string;
    version: string | null;
  };
}

export interface SessionSummary {
  schemaVersion: string;
  sessionId: string;
  durationSec: number;
  fps: {
    avg: number | null;
    p50: number | null;
    p10: number | null;
    low1Pct: number | null;
  };
  frameMs: {
    avg: number | null;
    p90: number | null;
    max: number | null;
  };
  jank: {
    jankCount: number;
    bigJankCount: number;
    hitchesCaptured: number;
    hitchesSuppressedCooldown: number;
  };
  profilerTotals: {
    avgGpuMs: number | null;
    avgCpuWaitsForGpuMs: number | null;
    likelyBound: "gpu" | "cpu" | "balanced" | "unknown";
  };
  thermal: {
    startTempC: number | null;
    endTempC: number | null;
    deltaTempC: number | null;
    throttlingSuspected: boolean;
  };
  warnings: string[];
  topClusters: Array<{
    signature: string;
    count: number;
    avgMs: number;
    maxMs: number;
  }>;
}

export type TimelineEntry =
  | ({ type: "frame" } & FrameSample)
  | ({ type: "thermal" } & ThermalSample)
  | {
      type: "capture";
      tMs: number;
      hitchId: string;
      trigger: "auto" | "manual";
      fetchDurationMs: number;
      framesRequested: number;
      byteLength: number;
    }
  | {
      type: "toggle";
      tMs: number;
      name: string;
      value: unknown;
    }
  | {
      type: "warning";
      tMs: number;
      code: string;
      count?: number;
      message?: string;
    };

export interface SessionListEntry {
  sessionId: string;
  role: "client" | "server";
  experience: string;
  place: string;
  startedAt: string;
  endedAt: string | null;
  adapter: AdapterKind;
  deviceModel: string | null;
  tags: string[];
  flags: Record<string, string>;
  fpsAvg: number | null;
  hitchesCaptured: number | null;
  avgGpuMs: number | null;
}

export interface CaptureResult {
  schemaVersion: string;
  sessionId: string;
  sessionCreated: boolean;
  hitchId: string;
  dumpPath: string;
  clipPath: string | null;
  byteLength: number;
  fetchDurationMs: number;
  framesRequested: number;
  parser: {
    name: string;
    version: string | null;
    wasmCompressed: boolean;
    note: string | null;
  };
  peakFrame: ParsedFrame | null;
  thermal: ThermalSample | null;
  tags: string[];
  flags: Record<string, string>;
}

export interface AggregatedScope {
  name: string;
  occurrences: number;
  avgInclusiveMs: number;
  maxInclusiveMs: number;
  avgSelfMs: number | null;
}

export interface AnalysisReport {
  schemaVersion: string;
  sessionId: string;
  reparsed: boolean;
  meta: SessionMeta;
  summary: SessionSummary;
  clusters: HitchCluster[];
  topScopes: AggregatedScope[];
  findings: string[];
}

export type DiffVerdict =
  | "IMPROVED"
  | "REGRESSED"
  | "NO_CHANGE"
  | "INCONCLUSIVE_THERMAL"
  | "INCONCLUSIVE_MISMATCH";

export interface DiffReport {
  schemaVersion: string;
  baselineId: string;
  candidateId: string;
  verdict: DiffVerdict;
  reasons: string[];
  deltas: {
    fpsAvg: number | null;
    fpsLow1Pct: number | null;
    frameMsAvg: number | null;
    gpuMsAvg: number | null;
    jankCount: number;
    hitchCount: number;
    startTempDiffC: number | null;
    endTempDiffC: number | null;
  };
  comparability: {
    sameDevice: boolean;
    graphicsFlagMatch: boolean;
    autoGraphicsDetected: boolean;
    thermalDriftExceeded: boolean;
  };
  clusterChanges: Array<{
    signature: string;
    baselineCount: number;
    candidateCount: number;
    deltaCount: number;
  }>;
}

export interface BenchWindowResult {
  label: "baselineStart" | "test" | "baselineEnd";
  durationSec: number;
  sampleCount: number;
  fpsAvg: number | null;
  fpsLow1Pct: number | null;
  frameMsAvg: number | null;
  frameMsMax: number | null;
  startTempC: number | null;
  endTempC: number | null;
}

export interface BenchReport {
  schemaVersion: string;
  label: string;
  windowSec: number;
  verdict: "IMPROVED" | "REGRESSED" | "NO_CHANGE" | "INCONCLUSIVE_THERMAL";
  reasons: string[];
  noiseFloorFps: number | null;
  baselineDriftPct: number | null;
  testGainFps: number | null;
  windows: {
    baselineStart: BenchWindowResult;
    test: BenchWindowResult;
    baselineEnd: BenchWindowResult;
  };
}

export interface BridgeCommand {
  id: string;
  type: "toggle";
  name: string;
  value: boolean | string | number;
}

export interface BridgeClientStats {
  renderCpuMs?: number | null;
  renderGpuMs?: number | null;
  memoryMb?: number | null;
  dataReceiveKbps?: number | null;
  dataSendKbps?: number | null;
  graphicsQuality?: number | null;
  phase?: string | null;
  serverHeartbeatHz?: number | null;
  physicsFps?: number | null;
  serverMemoryMb?: number | null;
  playerCount?: number | null;
}

export interface BridgeHeartbeatPayload {
  clientId?: string;
  placeId?: string | number | null;
  toggles?: Record<string, boolean | string | number>;
  stats?: BridgeClientStats;
  acks?: Array<{ id: string; ok: boolean; error?: string }>;
}

export interface BridgeStatus {
  connected: boolean;
  lastHeartbeatAt: string | null;
  clientId: string | null;
  placeId: string | null;
  toggles: Record<string, boolean | string | number>;
  stats: BridgeClientStats | null;
}

export interface BudgetPreset {
  slug: string;
  name: string;
  description: string;
  builtin: boolean;
  minFpsAvg: number;
  minFpsLow1Pct: number;
  maxGpuMs: number;
  maxHitchMs: number;
  maxHitchesPerMin: number;
  maxTempC: number;
  scopeBudgets: Record<string, number>;
}

export interface ScopeKnowledge {
  matched: boolean;
  name: string;
  category: string;
  summary: string;
  checkFirst: string;
  docsUrl: string;
}

export type BottleneckKind =
  | "thermal-throttled"
  | "gpu-bound"
  | "hitch-bound"
  | "cpu-bound"
  | "healthy"
  | "insufficient-data";

export interface AuditCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail" | "skip";
  actual: number | string | null;
  target: string;
  detail?: string;
}

export interface TimelineFrameSummary {
  index: number;
  startMs: number;
  endMs: number;
  totalMs: number;
  gpuMs: number | null;
  cpuWaitsForGpuMs: number | null;
  allocCount: number;
}

export interface TimelineTimerInfo {
  name: string;
  groupName: string;
  color: string;
}

/** Tuple: [startMs, endMs, depth, timerIdx, labelIdx] (labelIdx = -1 when none) */
export type TimelineSpanTuple = [number, number, number, number, number];

export interface TimelineThreadData {
  id: number;
  name: string;
  isGpu: boolean;
  maxDepth: number;
  spans: TimelineSpanTuple[];
}

export interface TimelineDumpData {
  placeId: string | null;
  totalStartMs: number;
  totalEndMs: number;
  peakFrameIndex: number;
  frames: TimelineFrameSummary[];
  timers: TimelineTimerInfo[];
  labels: string[];
  threads: TimelineThreadData[];
}

export interface AuditReport {
  schemaVersion: string;
  sessionId: string;
  preset: BudgetPreset;
  verdict: "PASS" | "WARN" | "FAIL";
  exitCode: 0 | 1 | 2;
  bottleneck: BottleneckKind;
  bottleneckReason: string;
  checks: AuditCheck[];
  summary: {
    pass: number;
    warn: number;
    fail: number;
    skip: number;
  };
  topScopes: Array<{
    name: string;
    avgInclusiveMs: number;
    maxInclusiveMs: number;
    occurrences: number;
    knowledge: ScopeKnowledge;
  }>;
}
