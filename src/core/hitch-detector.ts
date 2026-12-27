import type { FrameSample } from "./types.js";

export interface HitchDetectorOptions {
  hitchMs: number;
  relativeSpike: number;
  cooldownMs: number;
  windowSize?: number;
}

export interface HitchDecision {
  trigger: boolean;
  suppressedByCooldown: boolean;
  reason?: string;
  triggerFrameMs?: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const a = sorted[mid - 1] ?? 0;
  const b = sorted[mid] ?? 0;
  return (a + b) / 2;
}

export class HitchDetector {
  private readonly hitchMs: number;
  private readonly relativeSpike: number;
  private readonly cooldownMs: number;
  private readonly windowSize: number;
  private readonly recentFrameMs: number[] = [];
  private lastCaptureCompletedAtMs = -Infinity;

  constructor(options: HitchDetectorOptions) {
    this.hitchMs = options.hitchMs;
    this.relativeSpike = options.relativeSpike;
    this.cooldownMs = options.cooldownMs;
    this.windowSize = options.windowSize ?? 30;
  }

  markCaptureCompleted(nowMs: number): void {
    this.lastCaptureCompletedAtMs = nowMs;
  }

  evaluate(sample: FrameSample, nowMs: number, isCapturing: boolean): HitchDecision {
    const maxMs = sample.frameMsMax;
    if (maxMs === null || maxMs <= 0) {
      return { trigger: false, suppressedByCooldown: false };
    }

    const rollingMedian = median(this.recentFrameMs);

    // Record average frame time for rolling baseline (avoid polluting median with a single huge spike)
    if (sample.frameMsAvg !== null && sample.frameMsAvg > 0) {
      this.recentFrameMs.push(sample.frameMsAvg);
      if (this.recentFrameMs.length > this.windowSize) {
        this.recentFrameMs.shift();
      }
    }

    const isAbsolute = maxMs >= this.hitchMs;
    const isRelative =
      rollingMedian !== null &&
      rollingMedian > 0 &&
      maxMs >= 25 &&
      maxMs >= this.relativeSpike * rollingMedian;

    if (!isAbsolute && !isRelative) {
      return { trigger: false, suppressedByCooldown: false };
    }

    const reason = isAbsolute
      ? `frame ${maxMs}ms >= ${this.hitchMs}ms`
      : `frame ${maxMs}ms >= ${this.relativeSpike}x median (${rollingMedian!.toFixed(1)}ms)`;

    if (isCapturing || nowMs - this.lastCaptureCompletedAtMs < this.cooldownMs) {
      return {
        trigger: false,
        suppressedByCooldown: true,
        reason,
        triggerFrameMs: maxMs,
      };
    }

    return {
      trigger: true,
      suppressedByCooldown: false,
      reason,
      triggerFrameMs: maxMs,
    };
  }
}
