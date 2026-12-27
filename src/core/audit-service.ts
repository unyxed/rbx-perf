import { lookupScope } from "./scope-kb.js";
import type { SessionStore } from "./session-store.js";
import type {
  AuditCheck,
  AuditReport,
  BottleneckKind,
  BudgetPreset,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

function round2(n: number): number {
  return Number(n.toFixed(2));
}

export async function auditSession(
  store: SessionStore,
  sessionId: string,
  preset: BudgetPreset,
): Promise<AuditReport> {
  const meta = await store.readMeta(sessionId);
  if (!meta) {
    throw new Error(`Session '${sessionId}' not found in ${store.rootDir}`);
  }
  const [summary, hitchesDoc] = await Promise.all([
    store.readSummary(sessionId),
    store.readHitches(sessionId),
  ]);

  const hitches = hitchesDoc?.hitches ?? [];
  const durationSec = summary?.durationSec ?? 0;
  const fpsAvg = summary?.fps.avg ?? null;
  const fpsLow1Pct = summary?.fps.low1Pct ?? null;
  const avgGpuMs = summary?.profilerTotals.avgGpuMs ?? null;
  const avgWaitMs = summary?.profilerTotals.avgCpuWaitsForGpuMs ?? null;
  const endTempC = summary?.thermal.endTempC ?? null;

  const peakValues = hitches
    .map((h) => h.peakFrame?.totalMs ?? h.triggerFrameMs)
    .filter((v): v is number => v !== null && v > 0);
  const peakMs =
    peakValues.length > 0 ? round2(Math.max(...peakValues)) : summary?.frameMs.max ?? null;

  const hitchesPerMin =
    durationSec >= 5 ? round2((hitches.length / durationSec) * 60) : null;

  // Aggregate scopes across captured peak frames
  const scopeStats = new Map<
    string,
    { count: number; sumInclusive: number; maxInclusive: number }
  >();
  for (const hitch of hitches) {
    for (const s of hitch.peakFrame?.topScopes ?? []) {
      const cur = scopeStats.get(s.name) ?? { count: 0, sumInclusive: 0, maxInclusive: 0 };
      cur.count += 1;
      cur.sumInclusive += s.inclusiveMs;
      cur.maxInclusive = Math.max(cur.maxInclusive, s.inclusiveMs);
      scopeStats.set(s.name, cur);
    }
  }

  const topScopes = [...scopeStats.entries()]
    .map(([name, st]) => ({
      name,
      avgInclusiveMs: round2(st.sumInclusive / st.count),
      maxInclusiveMs: round2(st.maxInclusive),
      occurrences: st.count,
      knowledge: lookupScope(name),
    }))
    .sort((a, b) => b.avgInclusiveMs - a.avgInclusiveMs)
    .slice(0, 10);

  const checks: AuditCheck[] = [];

  // 1. Avg FPS
  checks.push(
    fpsAvg === null
      ? {
          id: "fps.avg",
          label: "Average FPS",
          status: "skip",
          actual: null,
          target: `>= ${preset.minFpsAvg} FPS`,
          detail: "No live SurfaceFlinger FPS samples (use `watch` to collect).",
        }
      : {
          id: "fps.avg",
          label: "Average FPS",
          status: fpsAvg >= preset.minFpsAvg ? "pass" : "fail",
          actual: fpsAvg,
          target: `>= ${preset.minFpsAvg} FPS`,
        },
  );

  // 2. 1% Low FPS
  checks.push(
    fpsLow1Pct === null
      ? {
          id: "fps.low1Pct",
          label: "1% Low FPS",
          status: "skip",
          actual: null,
          target: `>= ${preset.minFpsLow1Pct} FPS`,
        }
      : {
          id: "fps.low1Pct",
          label: "1% Low FPS",
          status: fpsLow1Pct >= preset.minFpsLow1Pct ? "pass" : "fail",
          actual: fpsLow1Pct,
          target: `>= ${preset.minFpsLow1Pct} FPS`,
        },
  );

  // 3. Avg GPU ms
  checks.push(
    avgGpuMs === null
      ? {
          id: "gpu.avgMs",
          label: "Average GPU Time",
          status: "skip",
          actual: null,
          target: `<= ${preset.maxGpuMs} ms`,
        }
      : {
          id: "gpu.avgMs",
          label: "Average GPU Time",
          status:
            avgGpuMs <= preset.maxGpuMs
              ? "pass"
              : avgGpuMs <= preset.maxGpuMs * 1.15
                ? "warn"
                : "fail",
          actual: `${avgGpuMs} ms`,
          target: `<= ${preset.maxGpuMs} ms`,
        },
  );

  // 4. Peak hitch frame
  checks.push(
    peakMs === null
      ? {
          id: "hitch.peakMs",
          label: "Peak Frame Time",
          status: "skip",
          actual: null,
          target: `<= ${preset.maxHitchMs} ms`,
        }
      : {
          id: "hitch.peakMs",
          label: "Peak Frame Time",
          status: peakMs <= preset.maxHitchMs ? "pass" : "warn",
          actual: `${peakMs} ms`,
          target: `<= ${preset.maxHitchMs} ms`,
        },
  );

  // 5. Hitch rate per minute
  checks.push(
    hitchesPerMin === null
      ? {
          id: "hitch.ratePerMin",
          label: "Hitch Rate",
          status: "skip",
          actual: null,
          target: `<= ${preset.maxHitchesPerMin}/min`,
          detail: "Session shorter than 5s.",
        }
      : {
          id: "hitch.ratePerMin",
          label: "Hitch Rate",
          status: hitchesPerMin <= preset.maxHitchesPerMin ? "pass" : "fail",
          actual: `${hitchesPerMin}/min`,
          target: `<= ${preset.maxHitchesPerMin}/min`,
        },
  );

  // 6. Battery temperature
  checks.push(
    endTempC === null
      ? {
          id: "thermal.endTempC",
          label: "Battery Temp",
          status: "skip",
          actual: null,
          target: `<= ${preset.maxTempC}°C`,
        }
      : {
          id: "thermal.endTempC",
          label: "Battery Temp",
          status:
            endTempC <= preset.maxTempC
              ? "pass"
              : endTempC >= 42
                ? "fail"
                : "warn",
          actual: `${endTempC}°C`,
          target: `<= ${preset.maxTempC}°C`,
        },
  );

  // 7. Per-scope budgets (checked against observed scopes matching by substring)
  for (const [pattern, maxMs] of Object.entries(preset.scopeBudgets)) {
    const matched = topScopes.find((s) =>
      s.name.toLowerCase().includes(pattern.toLowerCase()),
    );
    if (!matched) continue;
    checks.push({
      id: `scope.${pattern}`,
      label: `Scope: ${pattern}`,
      status: matched.maxInclusiveMs <= maxMs ? "pass" : "warn",
      actual: `${matched.maxInclusiveMs} ms`,
      target: `<= ${maxMs} ms`,
      detail: matched.name !== pattern ? `Matched '${matched.name}'` : undefined,
    });
  }

  // Primary bottleneck classification
  let bottleneck: BottleneckKind = "insufficient-data";
  let bottleneckReason = "Run a live watch or capture with LibMP to classify bottlenecks.";

  if (summary?.thermal.throttlingSuspected || (endTempC !== null && endTempC >= 42)) {
    bottleneck = "thermal-throttled";
    bottleneckReason = `Device reached ${endTempC}°C — thermal throttling likely reduced clocks.`;
  } else if (
    (avgGpuMs !== null && avgGpuMs >= preset.maxGpuMs) ||
    (avgWaitMs !== null && avgWaitMs >= 4) ||
    summary?.profilerTotals.likelyBound === "gpu"
  ) {
    bottleneck = "gpu-bound";
    bottleneckReason = `GPU work averages ${avgGpuMs ?? "n/a"} ms with waitOnGpu ${avgWaitMs ?? "n/a"} ms — rendering/pixel-fill dominates frame time.`;
  } else if (
    fpsAvg !== null &&
    fpsAvg >= preset.minFpsAvg &&
    fpsLow1Pct !== null &&
    fpsLow1Pct < preset.minFpsLow1Pct
  ) {
    bottleneck = "hitch-bound";
    bottleneckReason = `Average FPS (${fpsAvg}) passes, but 1% low (${fpsLow1Pct}) dips — bursty spikes dominate feel.`;
  } else if (
    (fpsAvg !== null && fpsAvg < preset.minFpsAvg) ||
    summary?.profilerTotals.likelyBound === "cpu"
  ) {
    bottleneck = "cpu-bound";
    bottleneckReason = `Frame time exceeds budget without high GPU wait — CPU scripts, physics, or replication dominate.`;
  } else if (fpsAvg !== null || avgGpuMs !== null) {
    bottleneck = "healthy";
    bottleneckReason = `Measured metrics are within the '${preset.name}' budget.`;
  }

  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) counts[c.status] += 1;
  const verdict: AuditReport["verdict"] =
    counts.fail > 0 ? "FAIL" : counts.warn > 0 ? "WARN" : "PASS";
  const exitCode: 0 | 1 | 2 = verdict === "FAIL" ? 1 : verdict === "WARN" ? 2 : 0;

  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    preset,
    verdict,
    exitCode,
    bottleneck,
    bottleneckReason,
    checks,
    summary: counts,
    topScopes,
  };
}
