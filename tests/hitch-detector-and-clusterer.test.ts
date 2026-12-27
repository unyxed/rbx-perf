import { describe, expect, it } from "vitest";
import { clusterHitches, percentile } from "../src/core/hitch-clusterer.js";
import { HitchDetector } from "../src/core/hitch-detector.js";
import type { FrameSample, HitchEvent } from "../src/core/types.js";

function sample(tMs: number, avg: number, max: number): FrameSample {
  return {
    tMs,
    fps: Number((1000 / avg).toFixed(1)),
    frameMsAvg: avg,
    frameMsMax: max,
    jank: max >= 33.3 ? 1 : 0,
    bigJank: max >= 125 ? 1 : 0,
    source: "surfaceflinger-latency",
  };
}

describe("HitchDetector", () => {
  it("triggers on absolute threshold and suppresses during cooldown", () => {
    const detector = new HitchDetector({
      hitchMs: 45,
      relativeSpike: 2.0,
      cooldownMs: 4000,
    });

    expect(detector.evaluate(sample(500, 16.5, 20), 500, false).trigger).toBe(false);
    const hit = detector.evaluate(sample(1000, 20, 62), 1000, false);
    expect(hit.trigger).toBe(true);
    expect(hit.suppressedByCooldown).toBe(false);

    // Simulate capture completing at t=2500
    detector.markCaptureCompleted(2500);
    const suppressed = detector.evaluate(sample(4000, 20, 80), 4000, false);
    expect(suppressed.trigger).toBe(false);
    expect(suppressed.suppressedByCooldown).toBe(true);

    // After cooldown expires (2500 + 4000 = 6500)
    const afterCooldown = detector.evaluate(sample(7000, 20, 55), 7000, false);
    expect(afterCooldown.trigger).toBe(true);
  });

  it("triggers on relative spike above rolling median even below hitchMs", () => {
    const detector = new HitchDetector({
      hitchMs: 45,
      relativeSpike: 2.0,
      cooldownMs: 4000,
    });

    for (let i = 0; i < 6; i += 1) {
      expect(detector.evaluate(sample(i * 500, 12, 14), i * 500, false).trigger).toBe(false);
    }

    const spike = detector.evaluate(sample(4000, 13, 30), 4000, false);
    expect(spike.trigger).toBe(true);
    expect(spike.reason).toContain("2x median");
  });

  it("never triggers while a capture is already running", () => {
    const detector = new HitchDetector({ hitchMs: 45, relativeSpike: 2.0, cooldownMs: 4000 });
    const result = detector.evaluate(sample(1000, 20, 99), 1000, true);
    expect(result.trigger).toBe(false);
    expect(result.suppressedByCooldown).toBe(true);
  });
});

describe("HitchClusterer", () => {
  it("groups hitches by signature and sorts by severity", () => {
    const make = (id: string, sig: string, ms: number, tMs: number): HitchEvent => ({
      hitchId: id,
      tMs,
      capturedAt: new Date().toISOString(),
      trigger: "auto",
      triggerFrameMs: ms,
      dumpPath: `captures/${id}.html`,
      clipPath: null,
      fetchDurationMs: 2000,
      framesRequested: 60,
      parserUsed: "libmp",
      peakFrame: {
        frameIndex: 1,
        totalMs: ms,
        gpuMs: 20,
        cpuWaitsForGpuMs: 2,
        topScopes: [],
        labels: [],
      },
      signature: sig,
    });

    const clusters = clusterHitches([
      make("h1", "CPU:GC", 35, 1000),
      make("h2", "CPU:Replicator_ProcessPackets", 60, 2000),
      make("h3", "CPU:Replicator_ProcessPackets", 80, 6000),
      make("h4", "CPU:Replicator_ProcessPackets", 55, 12000),
    ]);

    expect(clusters).toHaveLength(2);
    expect(clusters[0]?.signature).toBe("CPU:Replicator_ProcessPackets");
    expect(clusters[0]?.count).toBe(3);
    expect(clusters[0]?.maxMs).toBe(80);
    expect(clusters[1]?.signature).toBe("CPU:GC");
    expect(percentile([10, 20, 30, 40, 50], 90)).toBe(50);
  });
});
