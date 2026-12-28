import { join } from "node:path";
import type { DeviceAdapter } from "../adapters/device-adapter.js";
import type { ParserRegistry } from "../parsers/dump-parser.js";
import { resolveAndRegisterPlace } from "./roblox-place-resolver.js";
import { DEFAULT_EXPERIENCE, generateSessionId, type SessionStore } from "./session-store.js";
import type {
  CaptureResult,
  CheckResult,
  DoctorReport,
  HitchEvent,
  SessionMeta,
  SessionSummary,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export function buildDoctorReport(
  adapter: DeviceAdapter["kind"],
  checks: CheckResult[],
  deviceId: string | null = null,
): DoctorReport {
  const summary = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const check of checks) {
    summary[check.status] += 1;
  }

  const exitCode: 0 | 1 | 2 = summary.fail > 0 ? 1 : summary.warn > 0 ? 2 : 0;
  return {
    schemaVersion: SCHEMA_VERSION,
    adapter,
    deviceId,
    ready: summary.fail === 0,
    exitCode,
    checkedAt: new Date().toISOString(),
    checks,
    summary,
  };
}

export interface CaptureOnceOptions {
  sessionId?: string;
  experience?: string;
  place?: string;
  deviceId?: string;
  frames?: number;
  tags?: string[];
  flags?: Record<string, string>;
  note?: string;
  timeoutMs?: number;
}

export async function captureOnce(
  adapter: DeviceAdapter,
  store: SessionStore,
  parserRegistry: ParserRegistry,
  options: CaptureOnceOptions = {},
): Promise<CaptureResult> {
  const frames = options.frames ?? 60;
  const tags = options.tags ?? [];
  const flags = options.flags ?? {};

  const device = await adapter.connect({ deviceId: options.deviceId, fix: true });

  let sessionId = options.sessionId;
  let sessionCreated = false;
  let meta: SessionMeta | null = null;

  if (sessionId) {
    meta = await store.readMeta(sessionId);
    if (!meta) {
      throw new Error(`Session '${sessionId}' not found in ${store.rootDir}`);
    }
  } else {
    const now = new Date();
    const shortModel = device.model
      ? device.model.replace(/^SM-/i, "").toLowerCase().slice(0, 8)
      : adapter.kind;
    const labelParts = [options.place ?? tags[0] ?? "capture", "client", shortModel];
    sessionId = generateSessionId(now, labelParts.join("_"));
    meta = {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      experience: options.experience,
      place: options.place,
      startedAt: now.toISOString(),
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
      frameSource: null,
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags,
      flags,
      note: options.note ?? null,
      config: {
        hitchMs: 45,
        relativeSpike: 2.0,
        cooldownMs: 4000,
        captureFrames: frames,
      },
      parser: { name: "pending", version: null },
    };
    await store.createSession(meta);
    sessionCreated = true;
  }

  try {
    const thermal = await adapter.sampleThermals();
    const dump = await adapter.fetchMicroProfilerDump(frames, options.timeoutMs);

    const hitchesDoc = (await store.readHitches(sessionId)) ?? {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      hitches: [],
      clusters: [],
    };
    const nextNum = hitchesDoc.hitches.length + 1;
    const hitchId = `hitch_${String(nextNum).padStart(4, "0")}`;

    const dumpPath = await store.saveCaptureHtml(sessionId, hitchId, dump.html);
    const fullDumpPath = join(store.sessionDir(sessionId), dumpPath);
    const parsed = await parserRegistry.parseBest(fullDumpPath);

    const startTime = Date.parse(meta.startedAt);
    const tMs = Math.max(0, Date.now() - startTime);

    const topScope = parsed.peakFrame?.topScopes[0];
    const signature = topScope
      ? `CPU:${topScope.name}`
      : parsed.peakFrame?.gpuMs != null && parsed.peakFrame.totalMs > 0
        ? "GPU:bound"
        : null;

    const event: HitchEvent = {
      hitchId,
      tMs,
      capturedAt: dump.fetchedAt,
      trigger: "manual",
      triggerFrameMs: parsed.peakFrame?.totalMs ?? null,
      dumpPath,
      clipPath: null,
      fetchDurationMs: dump.fetchDurationMs,
      framesRequested: dump.framesRequested,
      parserUsed: parsed.parserName,
      peakFrame: parsed.peakFrame,
      signature,
    };

    hitchesDoc.hitches.push(event);
    await store.writeHitches(sessionId, hitchesDoc);

    if (thermal) {
      await store.appendTimeline(sessionId, { type: "thermal", ...thermal, tMs });
    }
    await store.appendTimeline(sessionId, {
      type: "capture",
      tMs,
      hitchId,
      trigger: "manual",
      fetchDurationMs: dump.fetchDurationMs,
      framesRequested: dump.framesRequested,
      byteLength: dump.byteLength,
    });

    meta.parser = { name: parsed.parserName, version: parsed.parserVersion };
    meta.endedAt = dump.fetchedAt;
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
    }
    await store.writeMeta(sessionId, meta);

    if (
      parsed.dumpMeta?.placeId &&
      (!meta.experience || meta.experience === DEFAULT_EXPERIENCE)
    ) {
      const resolved = await resolveAndRegisterPlace(store, parsed.dumpMeta.placeId);
      if (resolved) {
        await store.moveSession(sessionId, resolved.experience, resolved.place);
        meta.experience = resolved.experience;
        meta.place = resolved.place;
      }
    }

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

    const existingSummary = await store.readSummary(sessionId);
    const startTempC = existingSummary?.thermal.startTempC ?? thermal?.batteryTempC ?? null;
    const endTempC = thermal?.batteryTempC ?? existingSummary?.thermal.endTempC ?? null;
    const deltaTempC =
      startTempC !== null && endTempC !== null
        ? Number((endTempC - startTempC).toFixed(1))
        : null;

    const summary: SessionSummary = {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      durationSec: Number((tMs / 1000).toFixed(2)),
      fps: { avg: null, p50: null, p10: null, low1Pct: null },
      frameMs: { avg: null, p90: null, max: parsed.peakFrame?.totalMs ?? null },
      jank: {
        jankCount: 0,
        bigJankCount: 0,
        hitchesCaptured: hitchesDoc.hitches.length,
        hitchesSuppressedCooldown: 0,
      },
      profilerTotals: {
        avgGpuMs,
        avgCpuWaitsForGpuMs,
        likelyBound: "unknown",
      },
      thermal: {
        startTempC,
        endTempC,
        deltaTempC,
        throttlingSuspected: endTempC !== null ? endTempC >= 42 : false,
      },
      warnings: parsed.note ? [parsed.note] : [],
      topClusters: [],
    };
    await store.writeSummary(sessionId, summary);

    return {
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      sessionCreated,
      hitchId,
      dumpPath,
      clipPath: null,
      byteLength: dump.byteLength,
      fetchDurationMs: dump.fetchDurationMs,
      framesRequested: dump.framesRequested,
      parser: {
        name: parsed.parserName,
        version: parsed.parserVersion,
        wasmCompressed: parsed.wasmCompressed,
        note: parsed.note,
      },
      peakFrame: parsed.peakFrame,
      thermal,
      tags: meta.tags,
      flags: meta.flags,
    };
  } finally {
    await adapter.disconnect();
  }
}
