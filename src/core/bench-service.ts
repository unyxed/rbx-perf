import type { DeviceAdapter } from "../adapters/device-adapter.js";
import { percentile } from "./hitch-clusterer.js";
import type { BenchReport, BenchWindowResult } from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export interface BenchOptions {
  label?: string;
  windowSec?: number;
  pollMs?: number;
  minFpsDelta?: number;
  maxTempDelta?: number;
  maxBaselineDriftPct?: number;
  onPhase?: (phase: BenchWindowResult["label"]) => void | Promise<void>;
  onBeforeTest?: () => void | Promise<void>;
  onAfterTest?: () => void | Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWindow(
  adapter: DeviceAdapter,
  label: BenchWindowResult["label"],
  windowSec: number,
  pollMs: number,
): Promise<BenchWindowResult> {
  const startMs = Date.now();
  const endAt = startMs + windowSec * 1000;
  const fpsValues: number[] = [];
  const avgMsValues: number[] = [];
  const maxMsValues: number[] = [];
  const temps: number[] = [];

  const startThermal = await adapter.sampleThermals();
  if (startThermal?.batteryTempC != null) temps.push(startThermal.batteryTempC);

  while (Date.now() < endAt) {
    const sample = await adapter.sampleFrameStats();
    if (sample) {
      if (sample.fps !== null) fpsValues.push(sample.fps);
      if (sample.frameMsAvg !== null) avgMsValues.push(sample.frameMsAvg);
      if (sample.frameMsMax !== null) maxMsValues.push(sample.frameMsMax);
    }
    const remaining = endAt - Date.now();
    if (remaining > 0) {
      await sleep(Math.min(pollMs, remaining));
    }
  }

  const endThermal = await adapter.sampleThermals();
  if (endThermal?.batteryTempC != null) temps.push(endThermal.batteryTempC);

  const avg = (arr: number[]) =>
    arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : null;

  return {
    label,
    durationSec: Number(((Date.now() - startMs) / 1000).toFixed(2)),
    sampleCount: fpsValues.length,
    fpsAvg: avg(fpsValues),
    fpsLow1Pct: percentile(fpsValues, 1),
    frameMsAvg: avg(avgMsValues),
    frameMsMax: maxMsValues.length > 0 ? Number(Math.max(...maxMsValues).toFixed(2)) : null,
    startTempC: temps.length > 0 ? temps[0]! : null,
    endTempC: temps.length > 0 ? temps[temps.length - 1]! : null,
  };
}

/**
 * Runs a 3-window baseline sandwich benchmark:
 *   baselineStart -> test -> baselineEnd
 * Compares baselineEnd vs baselineStart to detect thermal drift / noise floor.
 */
export async function runBenchmarkSandwich(
  adapter: DeviceAdapter,
  options: BenchOptions = {},
): Promise<BenchReport> {
  const label = options.label ?? "benchmark";
  const windowSec = options.windowSec ?? 10;
  const pollMs = options.pollMs ?? 500;
  const minFpsDelta = options.minFpsDelta ?? 3;
  const maxTempDelta = options.maxTempDelta ?? 3.0;
  const maxBaselineDriftPct = options.maxBaselineDriftPct ?? 10;

  await options.onPhase?.("baselineStart");
  const baselineStart = await runWindow(adapter, "baselineStart", windowSec, pollMs);

  await options.onBeforeTest?.();
  await options.onPhase?.("test");
  const test = await runWindow(adapter, "test", windowSec, pollMs);
  await options.onAfterTest?.();

  await options.onPhase?.("baselineEnd");
  const baselineEnd = await runWindow(adapter, "baselineEnd", windowSec, pollMs);

  const startFps = baselineStart.fpsAvg;
  const testFps = test.fpsAvg;
  const endFps = baselineEnd.fpsAvg;

  const noiseFloorFps =
    startFps !== null && endFps !== null
      ? Number(Math.abs(endFps - startFps).toFixed(2))
      : null;
  const baselineDriftPct =
    startFps !== null && startFps > 0 && endFps !== null
      ? Number(((Math.abs(endFps - startFps) / startFps) * 100).toFixed(1))
      : null;
  const baselineAvg =
    startFps !== null && endFps !== null ? (startFps + endFps) / 2 : startFps ?? endFps;
  const testGainFps =
    baselineAvg !== null && testFps !== null
      ? Number((testFps - baselineAvg).toFixed(2))
      : null;

  const tempDelta =
    baselineStart.startTempC !== null && baselineEnd.endTempC !== null
      ? Math.abs(baselineEnd.endTempC - baselineStart.startTempC)
      : 0;

  const reasons: string[] = [];
  let verdict: BenchReport["verdict"] = "NO_CHANGE";

  if (
    (baselineDriftPct !== null && baselineDriftPct > maxBaselineDriftPct) ||
    tempDelta > maxTempDelta
  ) {
    verdict = "INCONCLUSIVE_THERMAL";
    if (baselineDriftPct !== null && baselineDriftPct > maxBaselineDriftPct) {
      reasons.push(
        `Baseline drifted ${baselineDriftPct}% (${startFps} -> ${endFps} FPS), above ${maxBaselineDriftPct}% limit.`,
      );
    }
    if (tempDelta > maxTempDelta) {
      reasons.push(
        `Battery temp changed ${tempDelta.toFixed(1)}°C, above ${maxTempDelta.toFixed(1)}°C limit.`,
      );
    }
  } else if (testGainFps !== null) {
    const threshold = Math.max(noiseFloorFps ?? 0, minFpsDelta);
    if (testGainFps > threshold) {
      verdict = "IMPROVED";
      reasons.push(`Test gained +${testGainFps} FPS (threshold ${threshold.toFixed(2)} FPS).`);
    } else if (testGainFps < -threshold) {
      verdict = "REGRESSED";
      reasons.push(`Test dropped ${testGainFps} FPS (threshold ${threshold.toFixed(2)} FPS).`);
    } else {
      verdict = "NO_CHANGE";
      reasons.push(
        `Delta ${testGainFps >= 0 ? "+" : ""}${testGainFps} FPS is inside noise/threshold (${threshold.toFixed(2)} FPS).`,
      );
    }
  } else {
    reasons.push("Insufficient FPS samples collected during benchmark.");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    label,
    windowSec,
    verdict,
    reasons,
    noiseFloorFps,
    baselineDriftPct,
    testGainFps,
    windows: { baselineStart, test, baselineEnd },
  };
}
