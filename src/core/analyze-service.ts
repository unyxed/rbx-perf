import { join } from "node:path";
import type { ParserRegistry } from "../parsers/dump-parser.js";
import { clusterHitches } from "./hitch-clusterer.js";
import type { SessionStore } from "./session-store.js";
import type {
  AggregatedScope,
  AnalysisReport,
  HitchesDocument,
  SessionSummary,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export interface AnalyzeOptions {
  reparse?: boolean;
  top?: number;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function inferLikelyBound(
  avgFrameMs: number | null,
  avgGpuMs: number | null,
  avgWaitMs: number | null,
): SessionSummary["profilerTotals"]["likelyBound"] {
  if (avgGpuMs === null || avgFrameMs === null || avgFrameMs <= 0) return "unknown";
  if ((avgWaitMs ?? 0) >= 2.0 || avgGpuMs / avgFrameMs >= 0.78) return "gpu";
  if (avgGpuMs / avgFrameMs <= 0.5) return "cpu";
  return "balanced";
}

export async function analyzeSession(
  store: SessionStore,
  parserRegistry: ParserRegistry,
  sessionId: string,
  options: AnalyzeOptions = {},
): Promise<AnalysisReport> {
  const meta = await store.readMeta(sessionId);
  if (!meta) {
    throw new Error(`Session '${sessionId}' not found in ${store.rootDir}`);
  }

  const topLimit = options.top ?? 10;
  const hitchesDoc: HitchesDocument = (await store.readHitches(sessionId)) ?? {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    hitches: [],
    clusters: [],
  };

  let reparsed = false;
  if (options.reparse) {
    reparsed = true;
    const sessionPath = (await store.resolveSessionDir(sessionId)) ?? store.sessionDir(sessionId);
    for (const hitch of hitchesDoc.hitches) {
      const fullPath = join(sessionPath, hitch.dumpPath);
      const parsed = await parserRegistry.parseBest(fullPath, { topScopes: Math.max(5, topLimit) });
      hitch.parserUsed = parsed.parserName;
      hitch.peakFrame = parsed.peakFrame;
      hitch.triggerFrameMs = parsed.peakFrame?.totalMs ?? hitch.triggerFrameMs;

      const topScope = parsed.peakFrame?.topScopes[0];
      hitch.signature = topScope
        ? `CPU:${topScope.name}`
        : parsed.peakFrame?.gpuMs !== null && parsed.peakFrame !== null
          ? "GPU:bound"
          : null;

      meta.parser = { name: parsed.parserName, version: parsed.parserVersion };
    }
    await store.writeMeta(sessionId, meta);
  }

  hitchesDoc.clusters = clusterHitches(hitchesDoc.hitches);
  await store.writeHitches(sessionId, hitchesDoc);

  // Aggregate scopes across all parsed peak frames
  const scopeMap = new Map<
    string,
    { count: number; sumInclusive: number; maxInclusive: number; selfValues: number[] }
  >();
  for (const hitch of hitchesDoc.hitches) {
    for (const scope of hitch.peakFrame?.topScopes ?? []) {
      const entry = scopeMap.get(scope.name) ?? {
        count: 0,
        sumInclusive: 0,
        maxInclusive: 0,
        selfValues: [],
      };
      entry.count += 1;
      entry.sumInclusive += scope.inclusiveMs;
      entry.maxInclusive = Math.max(entry.maxInclusive, scope.inclusiveMs);
      if (scope.selfMs !== null) {
        entry.selfValues.push(scope.selfMs);
      }
      scopeMap.set(scope.name, entry);
    }
  }

  const topScopes: AggregatedScope[] = [...scopeMap.entries()]
    .map(([name, entry]) => ({
      name,
      occurrences: entry.count,
      avgInclusiveMs: round2(entry.sumInclusive / entry.count),
      maxInclusiveMs: round2(entry.maxInclusive),
      avgSelfMs:
        entry.selfValues.length > 0
          ? round2(entry.selfValues.reduce((a, b) => a + b, 0) / entry.selfValues.length)
          : null,
    }))
    .sort((a, b) => (b.avgSelfMs ?? b.avgInclusiveMs) - (a.avgSelfMs ?? a.avgInclusiveMs))
    .slice(0, topLimit);

  // Refresh summary profiler totals
  const existingSummary = await store.readSummary(sessionId);
  const gpuValues = hitchesDoc.hitches
    .map((h) => h.peakFrame?.gpuMs ?? null)
    .filter((v): v is number => v !== null);
  const waitValues = hitchesDoc.hitches
    .map((h) => h.peakFrame?.cpuWaitsForGpuMs ?? null)
    .filter((v): v is number => v !== null);
  const peakValues = hitchesDoc.hitches
    .map((h) => h.peakFrame?.totalMs ?? h.triggerFrameMs)
    .filter((v): v is number => v !== null && v > 0);

  const avgGpuMs =
    gpuValues.length > 0
      ? round2(gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length)
      : existingSummary?.profilerTotals.avgGpuMs ?? null;
  const avgCpuWaitsForGpuMs =
    waitValues.length > 0
      ? round2(waitValues.reduce((a, b) => a + b, 0) / waitValues.length)
      : existingSummary?.profilerTotals.avgCpuWaitsForGpuMs ?? null;
  const maxFrameMs =
    peakValues.length > 0
      ? round2(Math.max(...peakValues))
      : existingSummary?.frameMs.max ?? null;

  const avgFrameMs = existingSummary?.frameMs.avg ?? (peakValues.length > 0 ? round2(peakValues.reduce((a, b) => a + b, 0) / peakValues.length) : null);
  const likelyBound = inferLikelyBound(avgFrameMs, avgGpuMs, avgCpuWaitsForGpuMs);

  const warnings: string[] = [...(existingSummary?.warnings ?? [])];
  if (meta.flags.graphicsMode === "auto" && !warnings.some((w) => w.includes("auto"))) {
    warnings.push("Graphics mode is 'auto'; comparisons may be unreliable.");
  }

  const summary: SessionSummary = {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    durationSec: existingSummary?.durationSec ?? 0,
    fps: existingSummary?.fps ?? { avg: null, p50: null, p10: null, low1Pct: null },
    frameMs: {
      avg: existingSummary?.frameMs.avg ?? null,
      p90: existingSummary?.frameMs.p90 ?? null,
      max: maxFrameMs,
    },
    jank: {
      jankCount: existingSummary?.jank.jankCount ?? 0,
      bigJankCount: existingSummary?.jank.bigJankCount ?? 0,
      hitchesCaptured: hitchesDoc.hitches.length,
      hitchesSuppressedCooldown: existingSummary?.jank.hitchesSuppressedCooldown ?? 0,
    },
    profilerTotals: {
      avgGpuMs,
      avgCpuWaitsForGpuMs,
      likelyBound,
    },
    thermal: existingSummary?.thermal ?? {
      startTempC: null,
      endTempC: null,
      deltaTempC: null,
      throttlingSuspected: false,
    },
    warnings: warnings.filter((w) => !(reparsed && w.includes("WASM/binary-encoded"))),
    topClusters: hitchesDoc.clusters.slice(0, 5).map((c) => ({
      signature: c.signature,
      count: c.count,
      avgMs: c.avgMs,
      maxMs: c.maxMs,
    })),
  };
  await store.writeSummary(sessionId, summary);

  // Build concise, factual findings for humans and AI agents
  const findings: string[] = [];
  if (summary.profilerTotals.likelyBound === "gpu") {
    findings.push(
      `Likely GPU-bound: avg GPU ${avgGpuMs} ms, avg waitOnGpu ${avgCpuWaitsForGpuMs ?? "n/a"} ms.`,
    );
  } else if (summary.profilerTotals.likelyBound === "cpu") {
    findings.push(`Likely CPU-bound: avg GPU ${avgGpuMs} ms vs avg frame ${avgFrameMs} ms.`);
  }
  const topCluster = hitchesDoc.clusters[0];
  if (topCluster) {
    findings.push(
      `Top hitch cluster: ${topCluster.signature} (${topCluster.count}x, avg ${topCluster.avgMs} ms, max ${topCluster.maxMs} ms).`,
    );
  }
  if (summary.thermal.throttlingSuspected) {
    findings.push(
      `Thermal throttling suspected (ended at ${summary.thermal.endTempC}°C). Let device cool before A/B diffs.`,
    );
  }
  if (meta.flags.graphicsMode === "auto") {
    findings.push("Graphics mode is 'auto'; switch to Manual for clean A/B comparisons.");
  }
  if (findings.length === 0) {
    findings.push("No significant bottlenecks identified from the captured data.");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    reparsed,
    meta,
    summary,
    clusters: hitchesDoc.clusters,
    topScopes,
    findings,
  };
}
