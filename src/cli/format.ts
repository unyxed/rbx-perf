import type {
  AnalysisReport,
  AuditReport,
  BenchReport,
  CaptureResult,
  CheckStatus,
  DiffReport,
  DoctorReport,
  MemoryDiffReport,
  SessionListEntry,
  SessionSummary,
} from "../core/types.js";
import type { SessionMemoryView } from "../core/memory-service.js";

const STATUS_LABEL: Record<CheckStatus, string> = {
  pass: "PASS",
  warn: "WARN",
  fail: "FAIL",
  info: "INFO",
};

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `rbx-perf doctor (${report.adapter})`,
    "",
  ];

  for (const check of report.checks) {
    lines.push(`  [${STATUS_LABEL[check.status]}] ${check.id}: ${check.summary}`);
    if (check.detail) {
      lines.push(`         ${check.detail}`);
    }
    if (check.hint) {
      lines.push(`         hint: ${check.hint}`);
    }
  }

  lines.push("");
  const { pass, warn, fail } = report.summary;
  const verdict = report.ready
    ? warn > 0
      ? "READY WITH WARNINGS"
      : "READY"
    : "NOT READY";
  lines.push(`Status: ${verdict} (${pass} pass, ${warn} warn, ${fail} fail)`);
  return lines.join("\n");
}

export function formatCaptureResult(result: CaptureResult): string {
  const lines = [
    `Captured ${result.hitchId} -> ${result.sessionId}/${result.dumpPath}`,
    `  Size: ${(result.byteLength / 1024).toFixed(1)} KB (${result.framesRequested} frames requested, ${result.fetchDurationMs} ms)`,
    `  Parser: ${result.parser.name}${result.parser.version ? ` v${result.parser.version}` : ""}`,
  ];
  if (result.peakFrame) {
    const gpu = result.peakFrame.gpuMs !== null ? `, GPU ${result.peakFrame.gpuMs} ms` : "";
    lines.push(`  Peak frame: ${result.peakFrame.totalMs} ms${gpu}`);
  }
  if (result.thermal?.batteryTempC !== null && result.thermal?.batteryTempC !== undefined) {
    lines.push(`  Battery temp: ${result.thermal.batteryTempC}°C`);
  }
  if (result.parser.note) {
    lines.push(`  Note: ${result.parser.note}`);
  }
  return lines.join("\n");
}

export function formatSessionList(sessions: SessionListEntry[]): string {
  if (sessions.length === 0) {
    return "No sessions found.";
  }
  const lines = sessions.map((s) => {
    const tags = s.tags.length > 0 ? ` [${s.tags.join(", ")}]` : "";
    const device = s.deviceModel ?? "unknown device";
    const hitches = s.hitchesCaptured ?? 0;
    return `${s.sessionId}  ${device}  hitches=${hitches}${tags}`;
  });
  return lines.join("\n");
}

export function formatSessionSummary(summary: SessionSummary): string {
  const lines = [
    `Session ${summary.sessionId} (${summary.durationSec}s)`,
    `  FPS: avg=${summary.fps.avg ?? "n/a"} · p50=${summary.fps.p50 ?? "n/a"} · p10=${summary.fps.p10 ?? "n/a"} · 1% low=${summary.fps.low1Pct ?? "n/a"}`,
    `  Frame ms: avg=${summary.frameMs.avg ?? "n/a"} · p90=${summary.frameMs.p90 ?? "n/a"} · max=${summary.frameMs.max ?? "n/a"}`,
    `  Jank: ${summary.jank.jankCount} (${summary.jank.bigJankCount} big) · Hitches captured: ${summary.jank.hitchesCaptured} (${summary.jank.hitchesSuppressedCooldown} suppressed)`,
    `  Profiler: GPU avg=${summary.profilerTotals.avgGpuMs ?? "n/a"} ms · waitOnGpu=${summary.profilerTotals.avgCpuWaitsForGpuMs ?? "n/a"} ms · likely=${summary.profilerTotals.likelyBound}`,
    `  Thermal: ${summary.thermal.startTempC ?? "n/a"}°C -> ${summary.thermal.endTempC ?? "n/a"}°C (delta=${summary.thermal.deltaTempC ?? "n/a"}°C)${summary.thermal.throttlingSuspected ? " [THROTTLING SUSPECTED]" : ""}`,
  ];
  if (summary.topClusters.length > 0) {
    lines.push("  Top hitch clusters:");
    for (const c of summary.topClusters) {
      lines.push(`    - ${c.signature}: ${c.count}x (avg ${c.avgMs} ms, max ${c.maxMs} ms)`);
    }
  }
  if (summary.warnings.length > 0) {
    lines.push("  Warnings:");
    for (const w of summary.warnings) {
      lines.push(`    - ${w}`);
    }
  }
  return lines.join("\n");
}

export function formatAnalysisReport(report: AnalysisReport): string {
  const lines = [
    `Analysis for ${report.sessionId}${report.reparsed ? " (reparsed)" : ""}`,
    "",
    formatSessionSummary(report.summary),
  ];
  if (report.topScopes.length > 0) {
    lines.push("", "  Top CPU scopes (across captured peak frames):");
    for (const s of report.topScopes) {
      const self = s.avgSelfMs !== null ? `, self ${s.avgSelfMs} ms` : "";
      lines.push(`    - ${s.name}: avg ${s.avgInclusiveMs} ms${self}, max ${s.maxInclusiveMs} ms (${s.occurrences}x)`);
    }
  }
  if (report.findings.length > 0) {
    lines.push("", "  Findings:");
    for (const f of report.findings) {
      lines.push(`    • ${f}`);
    }
  }
  return lines.join("\n");
}

export function formatDiffReport(report: DiffReport): string {
  const fmt = (v: number | null, unit = "") => (v === null ? "n/a" : `${v > 0 ? "+" : ""}${v}${unit}`);
  const lines = [
    `Diff: ${report.baselineId} -> ${report.candidateId}`,
    `Verdict: ${report.verdict}`,
    "",
    "  Reasons:",
    ...report.reasons.map((r) => `    • ${r}`),
    "",
    "  Deltas:",
    `    avg FPS:       ${fmt(report.deltas.fpsAvg)}`,
    `    1% low FPS:    ${fmt(report.deltas.fpsLow1Pct)}`,
    `    avg frame ms:  ${fmt(report.deltas.frameMsAvg, " ms")}`,
    `    avg GPU ms:    ${fmt(report.deltas.gpuMsAvg, " ms")}`,
    `    jank count:    ${fmt(report.deltas.jankCount)}`,
    `    hitch count:   ${fmt(report.deltas.hitchCount)}`,
    `    temp diff:     start ${fmt(report.deltas.startTempDiffC, "°C")} / end ${fmt(report.deltas.endTempDiffC, "°C")}`,
  ];
  if (report.clusterChanges.length > 0) {
    lines.push("", "  Cluster changes:");
    for (const c of report.clusterChanges) {
      lines.push(`    - ${c.signature}: ${c.baselineCount} -> ${c.candidateCount} (${fmt(c.deltaCount)})`);
    }
  }
  return lines.join("\n");
}

export function formatBenchReport(report: BenchReport): string {
  const w = (win: BenchReport["windows"]["test"]) =>
    `${win.label.padEnd(13)} fpsAvg=${win.fpsAvg ?? "n/a"} · 1%low=${win.fpsLow1Pct ?? "n/a"} · temp=${win.startTempC ?? "n/a"}→${win.endTempC ?? "n/a"}°C`;
  return [
    `Benchmark: ${report.label} (${report.windowSec}s × 3 windows)`,
    `Verdict: ${report.verdict}`,
    `  noiseFloor=${report.noiseFloorFps ?? "n/a"} FPS · baselineDrift=${report.baselineDriftPct ?? "n/a"}% · testGain=${report.testGainFps ?? "n/a"} FPS`,
    "",
    `  ${w(report.windows.baselineStart)}`,
    `  ${w(report.windows.test)}`,
    `  ${w(report.windows.baselineEnd)}`,
    "",
    ...report.reasons.map((r) => `  • ${r}`),
  ].join("\n");
}

export function formatAuditReport(report: AuditReport): string {
  const tag = (s: string) => s.toUpperCase().padEnd(4);
  const lines = [
    `Audit: ${report.sessionId}  [preset: ${report.preset.name}]`,
    `Verdict: ${report.verdict}  ·  Bottleneck: ${report.bottleneck}`,
    `  ${report.bottleneckReason}`,
    "",
    ...report.checks.map((c) => {
      const actual = c.actual !== null ? String(c.actual) : "n/a";
      return `  [${tag(c.status)}] ${c.label.padEnd(28)} actual=${actual}  (target ${c.target})`;
    }),
  ];
  if (report.topScopes.length > 0) {
    lines.push("", "  Top Scopes (with Roblox Docs category):");
    for (const s of report.topScopes.slice(0, 6)) {
      lines.push(
        `    - ${s.name} [${s.knowledge.category}] avg ${s.avgInclusiveMs} ms · ${s.knowledge.summary}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatMemoryView(view: SessionMemoryView): string {
  const m = view.memory;
  const own = m.ownershipSummary;
  const lines = [
    `Memory: ${view.sessionId} (${view.role}, ${view.hitchId})`,
    `  Process used: ${m.processUsedMb ?? "n/a"} MB  (MicroProfiler buffer: ${m.microprofilerBufferMb ?? "n/a"} MB · Est. Game+App: ${m.gameAppEstimatedMb ?? "n/a"} MB)`,
    `  Ownership:    Your Game ${own.gameControllableMb.toFixed(2)} MB · Roblox App/Core ${own.robloxTrackedMb.toFixed(2)} MB · MP Buffer ${own.observerBufferMb.toFixed(2)} MB · Untracked OS/Driver ${own.untrackedOsDriverMb !== null ? own.untrackedOsDriverMb.toFixed(2) : "n/a"} MB`,
    `  GPU total:    ${m.gpuTotalMb ?? "n/a"} MB  ·  CPU tracked: ${m.cpuTrackedMb ?? "n/a"} MB`,
    `  Luau heap:    experience ${m.experienceScriptMb ?? "n/a"} MB  ·  core ${m.coreScriptMb ?? "n/a"} MB`,
    `  Instances:    ${m.instanceCount ?? "n/a"}  ·  Parts: ${m.partCount ?? "n/a"}`,
    `  X-Ray allocs: total=${m.allocations.totalAllocCount}  peak=${m.allocations.peakAllocCount} (frame ${m.allocations.peakAllocFrameIndex ?? "n/a"})`,
    "",
    "  Top memory categories:",
  ];
  for (const c of m.categories.slice(0, 12)) {
    lines.push(
      `    - ${c.label.padEnd(32)} ${c.mb.toFixed(2).padStart(7)} MB (${c.sharePct.toFixed(1).padStart(4)}%)  [${c.group} · ${c.ownership}]`,
    );
  }
  if (m.topAllocScopes && m.topAllocScopes.length > 0) {
    lines.push("", "  Top allocating scopes (X-Ray self bytes):");
    for (const s of m.topAllocScopes.slice(0, 10)) {
      lines.push(
        `    - ${s.name.padEnd(36)} self ${s.selfAllocMb.toFixed(2).padStart(6)} MB  (incl ${s.allocMb.toFixed(2).padStart(6)} MB, ${s.allocCount} allocs)`,
      );
    }
  }
  return lines.join("\n");
}

export function formatMemoryDiffReport(report: MemoryDiffReport): string {
  const fmt = (v: number | null, unit = " MB") =>
    v === null ? "n/a" : `${v > 0 ? "+" : ""}${v}${unit}`;
  const lines = [
    `Memory Diff: ${report.baselineId} -> ${report.candidateId}`,
    `Verdict: ${report.verdict}`,
    "",
    ...report.reasons.map((r) => `  • ${r}`),
    "",
    `  Process used: ${fmt(report.deltas.processUsedMb)}`,
    `  GPU total:    ${fmt(report.deltas.gpuTotalMb)}`,
    `  Luau heap:    ${fmt(report.deltas.experienceScriptMb)}`,
    `  Instances:    ${fmt(report.deltas.instanceCount, "")}`,
  ];
  if (report.categoryChanges.length > 0) {
    lines.push("", "  Biggest category changes:");
    for (const c of report.categoryChanges.slice(0, 10)) {
      lines.push(
        `    - ${c.label.padEnd(32)} ${c.baselineMb} -> ${c.candidateMb} MB (${fmt(c.deltaMb)})`,
      );
    }
  }
  return lines.join("\n");
}
