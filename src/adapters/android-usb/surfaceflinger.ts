import type { FrameSample } from "../../core/types.js";

const INT64_MAX = 9223372036854775807n;

export interface SurfaceFlingerParseResult {
  refreshPeriodNs: bigint | null;
  refreshPeriodMs: number | null;
  frameDtsMs: number[];
  newestPresentNs: bigint | null;
  fps: number | null;
  frameMsAvg: number | null;
  frameMsMax: number | null;
  jank: number;
  bigJank: number;
}

/**
 * Finds the active Roblox BLAST SurfaceView layer from `dumpsys SurfaceFlinger --list`.
 * Handles both Android 16 `RequestedLayerState{<hex> SurfaceView[...]@0(BLAST)#<id> ...}`
 * and older bare layer-name lines. Preserves the hex prefix required on Android 16.
 */
export function findRobloxBlastLayer(listStdout: string): string | null {
  const lines = listStdout.replace(/\r\n/g, "\n").split("\n");
  let fallbackLayer: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.includes("com.roblox.client") || !line.includes("SurfaceView")) continue;

    // Android 16 format: RequestedLayerState{<layerName> parentId=...}
    let layerName: string | null = null;
    if (line.startsWith("RequestedLayerState{") && line.endsWith("}")) {
      const inner = line.slice("RequestedLayerState{".length, -1);
      const cutMatch = inner.match(/\s+(?:parentId|relativeParentId|z)=/);
      layerName = (cutMatch?.index !== undefined ? inner.slice(0, cutMatch.index) : inner).trim();
    } else {
      layerName = line;
    }

    if (!layerName || layerName.startsWith("Background for")) continue;

    if (layerName.includes("(BLAST)")) {
      return layerName;
    }
    if (!fallbackLayer) {
      fallbackLayer = layerName;
    }
  }

  return fallbackLayer;
}

/**
 * Safely wraps a layer name for Android's remote `/system/bin/sh` used by `adb shell`.
 */
export function buildSurfaceFlingerLatencyShellCommand(layerName: string): string {
  const escaped = layerName.replace(/"/g, '\\"');
  return `dumpsys SurfaceFlinger --latency "${escaped}"`;
}

/**
 * Parses 3-column tab-separated nanosecond output from `dumpsys SurfaceFlinger --latency`.
 * Column 1: appDesiredPresent, Column 2: actualPresent, Column 3: frameReady.
 */
export function parseSurfaceFlingerLatency(
  stdout: string,
  lastSeenPresentNs: bigint = 0n,
): SurfaceFlingerParseResult {
  const lines = stdout
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return {
      refreshPeriodNs: null,
      refreshPeriodMs: null,
      frameDtsMs: [],
      newestPresentNs: lastSeenPresentNs > 0n ? lastSeenPresentNs : null,
      fps: null,
      frameMsAvg: null,
      frameMsMax: null,
      jank: 0,
      bigJank: 0,
    };
  }

  const first = lines[0]!;
  const refreshPeriodNs = /^\d+$/.test(first) ? BigInt(first) : null;
  const refreshPeriodMs =
    refreshPeriodNs !== null && refreshPeriodNs > 0n
      ? Number(refreshPeriodNs) / 1_000_000
      : null;

  const presentTimestamps: bigint[] = [];
  for (let i = refreshPeriodNs !== null ? 1 : 0; i < lines.length; i += 1) {
    const parts = lines[i]!.split(/\s+/);
    if (parts.length < 3) continue;
    const actualStr = parts[1];
    if (!actualStr || !/^\d+$/.test(actualStr)) continue;
    const actualNs = BigInt(actualStr);
    if (actualNs <= 0n || actualNs >= INT64_MAX) continue;
    presentTimestamps.push(actualNs);
  }

  presentTimestamps.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const frameDtsMs: number[] = [];
  let prevNs: bigint | null = null;
  let newestPresentNs = lastSeenPresentNs;

  for (const ts of presentTimestamps) {
    if (prevNs !== null && ts > prevNs) {
      if (ts > lastSeenPresentNs) {
        const dtMs = Number(ts - prevNs) / 1_000_000;
        // Ignore multi-second pauses (e.g., app backgrounded) when computing frame dt stats
        if (dtMs > 0 && dtMs < 5000) {
          frameDtsMs.push(Number(dtMs.toFixed(2)));
        }
      }
    }
    prevNs = ts;
    if (ts > newestPresentNs) {
      newestPresentNs = ts;
    }
  }

  if (frameDtsMs.length === 0) {
    return {
      refreshPeriodNs,
      refreshPeriodMs,
      frameDtsMs,
      newestPresentNs: newestPresentNs > 0n ? newestPresentNs : null,
      fps: null,
      frameMsAvg: null,
      frameMsMax: null,
      jank: 0,
      bigJank: 0,
    };
  }

  const sum = frameDtsMs.reduce((a, b) => a + b, 0);
  const avg = sum / frameDtsMs.length;
  const max = Math.max(...frameDtsMs);
  const fps = avg > 0 ? 1000 / avg : null;

  const jankThresholdMs = Math.max(refreshPeriodMs ? refreshPeriodMs * 2.0 : 33.3, 33.3);
  let jank = 0;
  let bigJank = 0;
  for (const dt of frameDtsMs) {
    if (dt >= 125) {
      bigJank += 1;
      jank += 1;
    } else if (dt >= jankThresholdMs) {
      jank += 1;
    }
  }

  return {
    refreshPeriodNs,
    refreshPeriodMs: refreshPeriodMs !== null ? Number(refreshPeriodMs.toFixed(2)) : null,
    frameDtsMs,
    newestPresentNs: newestPresentNs > 0n ? newestPresentNs : null,
    fps: fps !== null ? Number(fps.toFixed(1)) : null,
    frameMsAvg: Number(avg.toFixed(2)),
    frameMsMax: Number(max.toFixed(2)),
    jank,
    bigJank,
  };
}

export function toFrameSample(tMs: number, parsed: SurfaceFlingerParseResult): FrameSample {
  return {
    tMs,
    fps: parsed.fps,
    frameMsAvg: parsed.frameMsAvg,
    frameMsMax: parsed.frameMsMax,
    jank: parsed.jank,
    bigJank: parsed.bigJank,
    source: "surfaceflinger-latency",
  };
}
