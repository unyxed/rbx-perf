import { join } from "node:path";
import type { DeviceAdapter } from "../adapters/device-adapter.js";
import type { ParserRegistry } from "../parsers/dump-parser.js";
import { clusterHitches, percentile } from "./hitch-clusterer.js";
import { HitchDetector } from "./hitch-detector.js";
import { resolveAndRegisterPlace } from "./roblox-place-resolver.js";
import { DEFAULT_EXPERIENCE, generateSessionId, type SessionStore } from "./session-store.js";
import type {
  FrameSample,
  HitchesDocument,
  HitchEvent,
  SessionMeta,
  SessionSummary,
  ThermalSample,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export interface WatchOptions {
  experience?: string;
  place?: string;
  deviceId?: string;
  durationSec?: number;
  hitchMs?: number;
  relativeSpike?: number;
  cooldownMs?: number;
  frames?: number;
  maxCaptures?: number;
  tags?: string[];
  flags?: Record<string, string>;
  note?: string;
  video?: boolean;
  framePollMs?: number;
  thermalPollMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: WatchEvent) => void;
}

export type WatchEvent =
  | { type: "started"; sessionId: string; videoEnabled: boolean }
  | { type: "frame"; sample: FrameSample }
  | { type: "thermal"; sample: ThermalSample }
  | { type: "hitch_captured"; hitch: HitchEvent; reason: string }
  | { type: "hitch_suppressed"; reason: string; count: number }
  | { type: "capture_error"; message: string }
  | { type: "stopped"; summary: SessionSummary };

export interface WatchController {
  readonly sessionId: Promise<string>;
  triggerManualCapture(reason?: string): Promise<void>;
  stop(): void;
  readonly done: Promise<SessionSummary>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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

export function startWatchSession(
  adapter: DeviceAdapter,
  store: SessionStore,
  parserRegistry: ParserRegistry,
  options: WatchOptions = {},
): WatchController {
  const internalAbort = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, internalAbort.signal])
    : internalAbort.signal;

  let manualQueue: Array<string> = [];
  let resolveSessionId!: (id: string) => void;
  const sessionIdPromise = new Promise<string>((resolve) => {
    resolveSessionId = resolve;
  });

  const done = (async (): Promise<SessionSummary> => {
    const framesToCapture = options.frames ?? 60;
    const hitchMs = options.hitchMs ?? 45;
    const relativeSpike = options.relativeSpike ?? 2.0;
    const cooldownMs = options.cooldownMs ?? 4000;
    const maxCaptures = options.maxCaptures ?? 50;
    const framePollMs = options.framePollMs ?? 500;
    const thermalPollMs = options.thermalPollMs ?? 2000;
    const tags = options.tags ?? [];
    const flags = options.flags ?? {};
    const wantVideo = options.video ?? true;

    const device = await adapter.connect({ deviceId: options.deviceId, fix: true });

    const startTime = new Date();
    const startEpochMs = startTime.getTime();
    const sessionId = generateSessionId(startTime, tags[0] ?? "watch");
    resolveSessionId(sessionId);

    let videoEnabled = false;
    if (wantVideo && adapter.startVideoBuffer) {
      try {
        videoEnabled = await adapter.startVideoBuffer();
      } catch {
        videoEnabled = false;
      }
    }

    const meta: SessionMeta = {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      experience: options.experience,
      place: options.place,
      startedAt: startTime.toISOString(),
      endedAt: null,
      adapter: adapter.kind,
      mode: "zero-code",
      device: {
        id: device.id,
        manufacturer: device.manufacturer,
        model: device.model,
        androidVersion: device.androidVersion,
        ramMb: device.ramMb,
        refreshRateHz: device.refreshRateHz,
        soc: device.soc,
      },
      frameSource: adapter.kind === "android-usb" ? "surfaceflinger-latency" : null,
      videoEnabled,
      estimatedVideoOffsetMs: videoEnabled ? 60 : null,
      tags,
      flags,
      note: options.note ?? null,
      config: {
        hitchMs,
        relativeSpike,
        cooldownMs,
        captureFrames: framesToCapture,
      },
      parser: { name: "pending", version: null },
    };
    await store.createSession(meta);
    options.onEvent?.({ type: "started", sessionId, videoEnabled });

    const detector = new HitchDetector({ hitchMs, relativeSpike, cooldownMs });
    const hitchesDoc: HitchesDocument = {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      hitches: [],
      clusters: [],
    };

    const fpsSamples: number[] = [];
    const frameAvgSamples: number[] = [];
    const frameMaxSamples: number[] = [];
    const thermalTemps: number[] = [];
    let jankCount = 0;
    let bigJankCount = 0;
    let suppressedCount = 0;
    let isCapturing = false;
    let lastThermalMs = -Infinity;
    const warnings: string[] = [];

    const runCapture = async (trigger: "auto" | "manual", triggerFrameMs: number | null, reason: string) => {
      if (isCapturing || hitchesDoc.hitches.length >= maxCaptures) return;
      isCapturing = true;
      const eventEpochMs = Date.now();
      const tMs = Math.max(0, eventEpochMs - startEpochMs);
      try {
        const dump = await adapter.fetchMicroProfilerDump(framesToCapture);
        const hitchId = `hitch_${String(hitchesDoc.hitches.length + 1).padStart(4, "0")}`;
        const dumpPath = await store.saveCaptureHtml(sessionId, hitchId, dump.html);
        const fullDumpPath = join(store.sessionDir(sessionId), dumpPath);

        let clipPath: string | null = null;
        if (videoEnabled && adapter.sliceVideoClip) {
          const relativeClip = `clips/${hitchId}.mp4`;
          const ok = await adapter.sliceVideoClip(
            eventEpochMs,
            4000,
            2000,
            join(store.sessionDir(sessionId), relativeClip),
          );
          if (ok) clipPath = relativeClip;
        }

        const parsed = await parserRegistry.parseBest(fullDumpPath);
        const topScope = parsed.peakFrame?.topScopes[0];
        const signature = topScope
          ? `CPU:${topScope.name}`
          : parsed.peakFrame?.gpuMs !== null && parsed.peakFrame !== null
            ? "GPU:bound"
            : null;

        const hitch: HitchEvent = {
          hitchId,
          tMs,
          capturedAt: dump.fetchedAt,
          trigger,
          triggerFrameMs,
          dumpPath,
          clipPath,
          fetchDurationMs: dump.fetchDurationMs,
          framesRequested: dump.framesRequested,
          parserUsed: parsed.parserName,
          peakFrame: parsed.peakFrame,
          signature,
        };

        hitchesDoc.hitches.push(hitch);
        hitchesDoc.clusters = clusterHitches(hitchesDoc.hitches);
        await store.writeHitches(sessionId, hitchesDoc);

        await store.appendTimeline(sessionId, {
          type: "capture",
          tMs,
          hitchId,
          trigger,
          fetchDurationMs: dump.fetchDurationMs,
          framesRequested: dump.framesRequested,
          byteLength: dump.byteLength,
        });

        meta.parser = { name: parsed.parserName, version: parsed.parserVersion };
        if (parsed.dumpMeta) {
          if (parsed.dumpMeta.placeId && !meta.flags.placeId) {
            meta.flags.placeId = parsed.dumpMeta.placeId;
          }
          if (parsed.dumpMeta.qualityLevel && !meta.flags.graphics) {
            meta.flags.graphics = parsed.dumpMeta.qualityLevel;
          }
          if (parsed.dumpMeta.graphicsMode && !meta.flags.graphicsMode) {
            meta.flags.graphicsMode = parsed.dumpMeta.graphicsMode;
          }
          if (parsed.dumpMeta.build) {
            meta.role = parsed.dumpMeta.build;
          }
          if (
            parsed.dumpMeta.placeId &&
            (!meta.experience || meta.experience === DEFAULT_EXPERIENCE)
          ) {
            const resolved = await resolveAndRegisterPlace(store, parsed.dumpMeta.placeId);
            if (resolved) {
              await store.moveSession(sessionId, resolved.experience, resolved.place);
              meta.experience = resolved.experience;
              meta.place = resolved.place;
            }
          }
          await store.writeMeta(sessionId, meta);
        }
        if (parsed.note && !warnings.includes(parsed.note)) {
          warnings.push(parsed.note);
        }
        options.onEvent?.({ type: "hitch_captured", hitch, reason });
      } catch (err) {
        const msg = (err as Error).message;
        warnings.push(`Capture failed: ${msg}`);
        options.onEvent?.({ type: "capture_error", message: msg });
      } finally {
        detector.markCaptureCompleted(Date.now() - startEpochMs);
        isCapturing = false;
      }
    };

    try {
      const endAtEpochMs = options.durationSec
        ? startEpochMs + options.durationSec * 1000
        : Infinity;

      while (!signal.aborted && Date.now() < endAtEpochMs) {
        const nowMs = Date.now() - startEpochMs;

        // Manual hotkey capture
        if (manualQueue.length > 0 && !isCapturing) {
          const reason = manualQueue.shift() ?? "manual bookmark";
          await runCapture("manual", null, reason);
        }

        // Thermal poll
        if (nowMs - lastThermalMs >= thermalPollMs) {
          lastThermalMs = nowMs;
          const thermal = await adapter.sampleThermals();
          if (thermal) {
            if (thermal.batteryTempC !== null) {
              thermalTemps.push(thermal.batteryTempC);
            }
            await store.appendTimeline(sessionId, { type: "thermal", ...thermal, tMs: nowMs });
            options.onEvent?.({ type: "thermal", sample: thermal });
          }
        }

        // External frame poll
        const frame = await adapter.sampleFrameStats();
        if (frame) {
          if (frame.fps !== null) fpsSamples.push(frame.fps);
          if (frame.frameMsAvg !== null) frameAvgSamples.push(frame.frameMsAvg);
          if (frame.frameMsMax !== null) frameMaxSamples.push(frame.frameMsMax);
          jankCount += frame.jank;
          bigJankCount += frame.bigJank;

          await store.appendTimeline(sessionId, { type: "frame", ...frame });
          options.onEvent?.({ type: "frame", sample: frame });

          const decision = detector.evaluate(frame, nowMs, isCapturing);
          if (decision.trigger) {
            await runCapture("auto", decision.triggerFrameMs ?? null, decision.reason ?? "hitch");
          } else if (decision.suppressedByCooldown) {
            suppressedCount += 1;
            await store.appendTimeline(sessionId, {
              type: "warning",
              tMs: nowMs,
              code: "SUPPRESSED_HITCH_COOLDOWN",
              count: suppressedCount,
            });
            options.onEvent?.({
              type: "hitch_suppressed",
              reason: decision.reason ?? "cooldown",
              count: suppressedCount,
            });
          }
        }

        await sleep(framePollMs, signal);
      }
    } finally {
      if (videoEnabled && adapter.stopVideoBuffer) {
        await adapter.stopVideoBuffer();
      }
      await adapter.disconnect();
    }

    const endedAt = new Date();
    const durationSec = Number(((endedAt.getTime() - startEpochMs) / 1000).toFixed(2));
    meta.endedAt = endedAt.toISOString();
    await store.writeMeta(sessionId, meta);

    const avgFps =
      fpsSamples.length > 0
        ? Number((fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length).toFixed(1))
        : null;
    const avgFrameMs =
      frameAvgSamples.length > 0
        ? Number((frameAvgSamples.reduce((a, b) => a + b, 0) / frameAvgSamples.length).toFixed(2))
        : null;
    const maxFrameMs = frameMaxSamples.length > 0 ? Math.max(...frameMaxSamples) : null;

    const gpuValues = hitchesDoc.hitches
      .map((h) => h.peakFrame?.gpuMs ?? null)
      .filter((v): v is number => v !== null);
    const waitValues = hitchesDoc.hitches
      .map((h) => h.peakFrame?.cpuWaitsForGpuMs ?? null)
      .filter((v): v is number => v !== null);
    const avgGpuMs =
      gpuValues.length > 0
        ? Number((gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length).toFixed(2))
        : null;
    const avgCpuWaitsForGpuMs =
      waitValues.length > 0
        ? Number((waitValues.reduce((a, b) => a + b, 0) / waitValues.length).toFixed(2))
        : null;

    const startTempC = thermalTemps.length > 0 ? thermalTemps[0]! : null;
    const endTempC = thermalTemps.length > 0 ? thermalTemps[thermalTemps.length - 1]! : null;
    const deltaTempC =
      startTempC !== null && endTempC !== null
        ? Number((endTempC - startTempC).toFixed(1))
        : null;

    if (flags.graphicsMode === "auto") {
      warnings.push("Graphics mode is 'auto'; comparisons may be unreliable.");
    }
    if (endTempC !== null && endTempC >= 42) {
      warnings.push(`High ending battery temperature (${endTempC}°C); throttling suspected.`);
    }

    hitchesDoc.clusters = clusterHitches(hitchesDoc.hitches);
    await store.writeHitches(sessionId, hitchesDoc);

    const summary: SessionSummary = {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      durationSec,
      fps: {
        avg: avgFps,
        p50: percentile(fpsSamples, 50),
        p10: percentile(fpsSamples, 10),
        low1Pct: percentile(fpsSamples, 1),
      },
      frameMs: {
        avg: avgFrameMs,
        p90: percentile(frameMaxSamples, 90),
        max: maxFrameMs,
      },
      jank: {
        jankCount,
        bigJankCount,
        hitchesCaptured: hitchesDoc.hitches.length,
        hitchesSuppressedCooldown: suppressedCount,
      },
      profilerTotals: {
        avgGpuMs,
        avgCpuWaitsForGpuMs,
        likelyBound: inferLikelyBound(avgFrameMs, avgGpuMs, avgCpuWaitsForGpuMs),
      },
      thermal: {
        startTempC,
        endTempC,
        deltaTempC,
        throttlingSuspected: endTempC !== null ? endTempC >= 42 : false,
      },
      warnings,
      topClusters: hitchesDoc.clusters.slice(0, 5).map((c) => ({
        signature: c.signature,
        count: c.count,
        avgMs: c.avgMs,
        maxMs: c.maxMs,
      })),
    };
    await store.writeSummary(sessionId, summary);
    options.onEvent?.({ type: "stopped", summary });
    return summary;
  })();

  return {
    sessionId: sessionIdPromise,
    async triggerManualCapture(reason = "manual bookmark") {
      manualQueue.push(reason);
    },
    stop() {
      internalAbort.abort();
    },
    done,
  };
}
