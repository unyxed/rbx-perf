import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParserRegistry } from "../parsers/dump-parser.js";
import { clusterHitches } from "./hitch-clusterer.js";
import { resolveAndRegisterPlace } from "./roblox-place-resolver.js";
import { generateSessionId, type SessionStore } from "./session-store.js";
import type {
  CaptureResult,
  HitchesDocument,
  HitchEvent,
  SessionMeta,
  SessionSummary,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export interface ImportDumpOptions {
  role?: "client" | "server";
  experience?: string;
  place?: string;
  label?: string;
  tags?: string[];
  note?: string;
}

export async function importMicroProfilerDump(
  store: SessionStore,
  parserRegistry: ParserRegistry,
  html: string,
  options: ImportDumpOptions = {},
): Promise<CaptureResult> {
  // Parse to a temp file first so dumpMeta can auto-detect build role, placeId, and readable session name
  const tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-import-"));
  const tempFile = join(tempDir, "dump.html");
  await writeFile(tempFile, html, "utf8");
  let parsed;
  try {
    parsed = await parserRegistry.parseBest(tempFile);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  const dm = parsed.dumpMeta ?? null;
  const role: "client" | "server" = options.role ?? dm?.build ?? "server";

  let experience = options.experience;
  let place = options.place;
  if ((!experience || !place) && dm?.placeId) {
    const resolved = await resolveAndRegisterPlace(store, dm.placeId);
    if (resolved) {
      experience = experience ?? resolved.experience;
      place = place ?? resolved.place;
    }
  }

  const now = new Date();
  const baseLabel =
    options.label ??
    (place
      ? `${place}_${role}`
      : dm?.placeId
        ? `place-${dm.placeId}_${role}`
        : `${role}-dump`);
  const sessionId = generateSessionId(now, baseLabel);
  const tags = options.tags && options.tags.length > 0 ? options.tags : [role, "imported"];
  const flags: Record<string, string> = { role };
  if (dm?.placeId) flags.placeId = dm.placeId;
  if (dm?.qualityLevel) flags.graphics = dm.qualityLevel;
  if (dm?.graphicsMode) flags.graphicsMode = dm.graphicsMode;

  const meta: SessionMeta = {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    role,
    experience,
    place,
    startedAt: now.toISOString(),
    endedAt: now.toISOString(),
    adapter: "local-pc",
    mode: "zero-code",
    device: {
      id: role === "server" ? "roblox-server" : "imported-client",
      manufacturer: "Roblox",
      model: dm?.deviceName ?? (role === "server" ? "Live Server Dump" : "Imported Client Dump"),
      androidVersion: null,
      ramMb: null,
      refreshRateHz: role === "server" ? 60 : null,
      soc: dm?.gpuName ?? null,
    },
    frameSource: "imported-libmp",
    videoEnabled: false,
    estimatedVideoOffsetMs: null,
    tags,
    flags,
    note: options.note ?? `Imported ${role} MicroProfiler dump`,
    config: { hitchMs: role === "server" ? 25 : 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 0 },
    parser: { name: parsed.parserName, version: parsed.parserVersion },
  };

  await store.createSession(meta);
  const hitchId = "hitch_0001";
  const dumpPath = await store.saveCaptureHtml(sessionId, hitchId, html);

  const topScope = parsed.peakFrame?.topScopes[0];
  const signature = topScope
    ? `CPU:${topScope.name}`
    : parsed.peakFrame?.gpuMs !== null && parsed.peakFrame !== null
      ? "GPU:bound"
      : null;

  const event: HitchEvent = {
    hitchId,
    tMs: 0,
    capturedAt: now.toISOString(),
    trigger: "manual",
    triggerFrameMs: parsed.peakFrame?.totalMs ?? null,
    dumpPath,
    clipPath: null,
    fetchDurationMs: 0,
    framesRequested: parsed.frameCount ?? 0,
    parserUsed: parsed.parserName,
    peakFrame: parsed.peakFrame,
    signature,
  };

  const hitchesDoc: HitchesDocument = {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    hitches: [event],
    clusters: clusterHitches([event]),
  };
  await store.writeHitches(sessionId, hitchesDoc);

  const avgFrameMs =
    parsed.frames.length > 0
      ? Number(
          (parsed.frames.reduce((a, f) => a + f.totalMs, 0) / parsed.frames.length).toFixed(2),
        )
      : null;

  const summary: SessionSummary = {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    durationSec: 0,
    fps: {
      avg: avgFrameMs && avgFrameMs > 0 ? Number((1000 / avgFrameMs).toFixed(1)) : null,
      p50: null,
      p10: null,
      low1Pct: null,
    },
    frameMs: {
      avg: avgFrameMs,
      p90: null,
      max: parsed.peakFrame?.totalMs ?? null,
    },
    jank: {
      jankCount: 0,
      bigJankCount: 0,
      hitchesCaptured: 1,
      hitchesSuppressedCooldown: 0,
    },
    profilerTotals: {
      avgGpuMs: role === "server" ? null : parsed.avgGpuMs,
      avgCpuWaitsForGpuMs: role === "server" ? null : parsed.avgCpuWaitsForGpuMs,
      likelyBound: role === "server" ? "cpu" : "unknown",
    },
    thermal: {
      startTempC: null,
      endTempC: null,
      deltaTempC: null,
      throttlingSuspected: false,
    },
    warnings: parsed.note ? [parsed.note] : [],
    topClusters: hitchesDoc.clusters.map((c) => ({
      signature: c.signature,
      count: c.count,
      avgMs: c.avgMs,
      maxMs: c.maxMs,
    })),
  };
  await store.writeSummary(sessionId, summary);

  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    sessionCreated: true,
    hitchId,
    dumpPath,
    clipPath: null,
    byteLength: Buffer.byteLength(html, "utf8"),
    fetchDurationMs: 0,
    framesRequested: parsed.frameCount ?? 0,
    parser: {
      name: parsed.parserName,
      version: parsed.parserVersion,
      wasmCompressed: parsed.wasmCompressed,
      note: parsed.note,
    },
    peakFrame: parsed.peakFrame,
    thermal: null,
    tags,
    flags,
  };
}
