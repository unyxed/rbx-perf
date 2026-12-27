import type { HitchCluster, HitchEvent } from "./types.js";

const TARGET_FRAME_MS = 16.67;

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

export function clusterHitches(hitches: HitchEvent[]): HitchCluster[] {
  const groups = new Map<string, HitchEvent[]>();

  for (const hitch of hitches) {
    const sig = hitch.signature ?? "UNKNOWN";
    const list = groups.get(sig) ?? [];
    list.push(hitch);
    groups.set(sig, list);
  }

  const clusters: HitchCluster[] = [];
  for (const [signature, events] of groups.entries()) {
    const durations = events
      .map((e) => e.peakFrame?.totalMs ?? e.triggerFrameMs)
      .filter((v): v is number => v !== null && v > 0);

    const avgMs =
      durations.length > 0
        ? Number((durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(2))
        : 0;
    const maxMs = durations.length > 0 ? Number(Math.max(...durations).toFixed(2)) : 0;
    const p90Ms = percentile(durations, 90) ?? avgMs;
    const excessMs = Math.max(1, avgMs - TARGET_FRAME_MS);
    const severityScore = Number((events.length * excessMs).toFixed(1));

    const times = events.map((e) => e.tMs);
    clusters.push({
      signature,
      count: events.length,
      avgMs,
      p90Ms,
      maxMs,
      severityScore,
      firstSeenMs: Math.min(...times),
      lastSeenMs: Math.max(...times),
      sampleHitchIds: events.slice(0, 5).map((e) => e.hitchId),
    });
  }

  clusters.sort((a, b) => b.severityScore - a.severityScore);
  return clusters;
}
