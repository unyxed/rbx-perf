import type { SessionStore } from "./session-store.js";
import type { DiffReport, DiffVerdict } from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export interface DiffOptions {
  minFpsDelta?: number;
  minPctDelta?: number;
  maxTempDelta?: number;
}

function diffOrNull(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  return Number((b - a).toFixed(2));
}

export async function diffSessions(
  store: SessionStore,
  baselineId: string,
  candidateId: string,
  options: DiffOptions = {},
): Promise<DiffReport> {
  const minFpsDelta = options.minFpsDelta ?? 3;
  const minPctDelta = options.minPctDelta ?? 5;
  const maxTempDelta = options.maxTempDelta ?? 3.0;

  const [baseMeta, candMeta] = await Promise.all([
    store.readMeta(baselineId),
    store.readMeta(candidateId),
  ]);
  if (!baseMeta) throw new Error(`Baseline session '${baselineId}' not found.`);
  if (!candMeta) throw new Error(`Candidate session '${candidateId}' not found.`);

  const [baseSum, candSum, baseHitches, candHitches] = await Promise.all([
    store.readSummary(baselineId),
    store.readSummary(candidateId),
    store.readHitches(baselineId),
    store.readHitches(candidateId),
  ]);

  const sameDevice =
    (baseMeta.device.model ?? baseMeta.device.id) ===
    (candMeta.device.model ?? candMeta.device.id);
  const baseGraphics = baseMeta.flags.graphics ?? null;
  const candGraphics = candMeta.flags.graphics ?? null;
  const graphicsFlagMatch = baseGraphics === candGraphics;
  const autoGraphicsDetected =
    baseMeta.flags.graphicsMode === "auto" || candMeta.flags.graphicsMode === "auto";

  const startTempDiffC = diffOrNull(baseSum?.thermal.startTempC, candSum?.thermal.startTempC);
  const endTempDiffC = diffOrNull(baseSum?.thermal.endTempC, candSum?.thermal.endTempC);
  const maxTempDiff = Math.max(
    startTempDiffC !== null ? Math.abs(startTempDiffC) : 0,
    endTempDiffC !== null ? Math.abs(endTempDiffC) : 0,
  );
  const thermalMismatch =
    Boolean(baseSum?.thermal.throttlingSuspected) !==
    Boolean(candSum?.thermal.throttlingSuspected);
  const thermalDriftExceeded = maxTempDiff > maxTempDelta || thermalMismatch;

  const fpsAvg = diffOrNull(baseSum?.fps.avg, candSum?.fps.avg);
  const fpsLow1Pct = diffOrNull(baseSum?.fps.low1Pct, candSum?.fps.low1Pct);
  const frameMsAvg = diffOrNull(baseSum?.frameMs.avg, candSum?.frameMs.avg);
  const gpuMsAvg = diffOrNull(
    baseSum?.profilerTotals.avgGpuMs,
    candSum?.profilerTotals.avgGpuMs,
  );
  const jankCount = (candSum?.jank.jankCount ?? 0) - (baseSum?.jank.jankCount ?? 0);
  const hitchCount =
    (candSum?.jank.hitchesCaptured ?? 0) - (baseSum?.jank.hitchesCaptured ?? 0);

  // Cluster delta table
  const baseCounts = new Map<string, number>();
  const candCounts = new Map<string, number>();
  for (const c of baseHitches?.clusters ?? []) baseCounts.set(c.signature, c.count);
  for (const c of candHitches?.clusters ?? []) candCounts.set(c.signature, c.count);
  const allSigs = new Set([...baseCounts.keys(), ...candCounts.keys()]);
  const clusterChanges = [...allSigs]
    .map((signature) => {
      const baselineCount = baseCounts.get(signature) ?? 0;
      const candidateCount = candCounts.get(signature) ?? 0;
      return {
        signature,
        baselineCount,
        candidateCount,
        deltaCount: candidateCount - baselineCount,
      };
    })
    .sort((a, b) => Math.abs(b.deltaCount) - Math.abs(a.deltaCount));

  const reasons: string[] = [];
  let verdict: DiffVerdict = "NO_CHANGE";

  if (!sameDevice || !graphicsFlagMatch || autoGraphicsDetected) {
    verdict = "INCONCLUSIVE_MISMATCH";
    if (!sameDevice) {
      reasons.push(
        `Different devices: '${baseMeta.device.model ?? baseMeta.device.id}' vs '${candMeta.device.model ?? candMeta.device.id}'.`,
      );
    }
    if (!graphicsFlagMatch) {
      reasons.push(
        `Graphics flag mismatch: '${baseGraphics ?? "unset"}' vs '${candGraphics ?? "unset"}'.`,
      );
    }
    if (autoGraphicsDetected) {
      reasons.push("Automatic graphics mode detected on at least one session.");
    }
  } else if (thermalDriftExceeded) {
    verdict = "INCONCLUSIVE_THERMAL";
    if (maxTempDiff > maxTempDelta) {
      reasons.push(
        `Temperature difference (${maxTempDiff.toFixed(1)}°C) exceeds threshold (${maxTempDelta.toFixed(1)}°C).`,
      );
    }
    if (thermalMismatch) {
      reasons.push("Thermal throttling was suspected in only one of the two sessions.");
    }
  } else {
    const baseGpu = baseSum?.profilerTotals.avgGpuMs ?? null;
    const gpuPctChange =
      baseGpu && baseGpu > 0 && gpuMsAvg !== null ? (gpuMsAvg / baseGpu) * 100 : null;

    const improvedSignals: string[] = [];
    const regressedSignals: string[] = [];

    if (fpsAvg !== null && fpsAvg >= minFpsDelta) {
      improvedSignals.push(`avg FPS +${fpsAvg}`);
    } else if (fpsAvg !== null && fpsAvg <= -minFpsDelta) {
      regressedSignals.push(`avg FPS ${fpsAvg}`);
    }

    if (fpsLow1Pct !== null && fpsLow1Pct >= minFpsDelta) {
      improvedSignals.push(`1% low FPS +${fpsLow1Pct}`);
    } else if (fpsLow1Pct !== null && fpsLow1Pct <= -minFpsDelta) {
      regressedSignals.push(`1% low FPS ${fpsLow1Pct}`);
    }

    if (gpuPctChange !== null && gpuPctChange <= -minPctDelta) {
      improvedSignals.push(`avg GPU ${gpuMsAvg} ms (${gpuPctChange.toFixed(1)}%)`);
    } else if (gpuPctChange !== null && gpuPctChange >= minPctDelta) {
      regressedSignals.push(`avg GPU +${gpuMsAvg} ms (+${gpuPctChange.toFixed(1)}%)`);
    }

    if (improvedSignals.length > 0 && regressedSignals.length === 0) {
      verdict = "IMPROVED";
      reasons.push(`Improved: ${improvedSignals.join(", ")}.`);
    } else if (regressedSignals.length > 0 && improvedSignals.length === 0) {
      verdict = "REGRESSED";
      reasons.push(`Regressed: ${regressedSignals.join(", ")}.`);
    } else if (improvedSignals.length > 0 && regressedSignals.length > 0) {
      verdict = "NO_CHANGE";
      reasons.push(
        `Mixed trade-off: improved (${improvedSignals.join(", ")}) vs regressed (${regressedSignals.join(", ")}).`,
      );
    } else {
      verdict = "NO_CHANGE";
      reasons.push("All measured deltas fall inside the configured noise floor.");
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    baselineId,
    candidateId,
    verdict,
    reasons,
    deltas: {
      fpsAvg,
      fpsLow1Pct,
      frameMsAvg,
      gpuMsAvg,
      jankCount,
      hitchCount,
      startTempDiffC,
      endTempDiffC,
    },
    comparability: {
      sameDevice,
      graphicsFlagMatch,
      autoGraphicsDetected,
      thermalDriftExceeded,
    },
    clusterChanges,
  };
}
