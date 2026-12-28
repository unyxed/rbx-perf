import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceAdapter } from "../adapters/device-adapter.js";
import { BridgeState } from "../bridge/bridge-server.js";
import { analyzeSession } from "../core/analyze-service.js";
import { auditSession } from "../core/audit-service.js";
import { runBenchmarkSandwich } from "../core/bench-service.js";
import { buildDoctorReport, captureOnce } from "../core/capture-service.js";
import { diffSessions } from "../core/diff-engine.js";
import { importMicroProfilerDump } from "../core/import-service.js";
import { diffSessionMemory, getSessionMemory } from "../core/memory-service.js";
import { PresetStore } from "../core/presets.js";
import { resolveAndRegisterPlace } from "../core/roblox-place-resolver.js";
import { lookupScope } from "../core/scope-kb.js";
import { DEFAULT_EXPERIENCE, type SessionStore } from "../core/session-store.js";
import { SCHEMA_VERSION, type AssetCensusDocument, type BridgeHeartbeatPayload } from "../core/types.js";
import { startWatchSession, type WatchController, type WatchEvent } from "../core/watch-service.js";
import type { ParserRegistry } from "../parsers/dump-parser.js";
import { LibMpParser } from "../parsers/libmp-parser.js";

export interface UiDeps {
  adapter: DeviceAdapter;
  store: SessionStore;
  parserRegistry: ParserRegistry;
  presetStore?: PresetStore;
  bridge?: BridgeState;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
};

function resolveAssetDir(subpath: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, subpath),
    resolve(here, "../../src/ui", subpath),
    resolve(here, "../../", subpath),
    resolve(process.cwd(), subpath),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function isSafeSegment(value: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(value) && !value.includes("..");
}

export function rewriteLibMpViewerHtml(rawHtml: string): string {
  return rawHtml
    .replaceAll(
      "https://client-assets.roblox.com/scripts/libmp/1.1/libmp.js",
      "/vendor/libmp/1.1/libmp.js",
    )
    .replaceAll(
      "https://client-assets.roblox.com/scripts/libmp/1.1/tools.js",
      "/vendor/libmp/1.1/tools.js",
    )
    .replaceAll(
      "https://client-assets.roblox.com/scripts/libmp/1.1/viewer.js",
      "/vendor/libmp/1.1/viewer.js",
    );
}

export function createUiServer(deps: UiDeps): Server {
  const publicDir = resolveAssetDir("public");
  const vendorDir = resolveAssetDir("vendor/libmp/1.1");
  const bridge = deps.bridge ?? new BridgeState();
  const presetStore = deps.presetStore ?? new PresetStore(deps.store.rootDir);

  let activeWatch: { controller: WatchController; sessionId: string } | null = null;
  let livePreviewConnected = false;
  const sseClients = new Set<ServerResponse>();
  const liveSseClients = new Set<ServerResponse>();
  let liveFrameTimer: NodeJS.Timeout | null = null;
  let liveThermalTimer: NodeJS.Timeout | null = null;
  let liveFrameInFlight = false;
  let liveThermalInFlight = false;
  const timelineParser = new LibMpParser();
  const timelineCache = new Map<string, string>();

  const broadcastLive = (payload: unknown) => {
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of liveSseClients) {
      try {
        client.write(data);
      } catch {
        liveSseClients.delete(client);
      }
    }
  };

  const stopLiveTimers = () => {
    if (liveFrameTimer) {
      clearInterval(liveFrameTimer);
      liveFrameTimer = null;
    }
    if (liveThermalTimer) {
      clearInterval(liveThermalTimer);
      liveThermalTimer = null;
    }
  };

  const startLiveTimers = () => {
    if (liveFrameTimer || activeWatch || liveSseClients.size === 0) return;

    const tickFrame = async () => {
      if (liveFrameInFlight || activeWatch || liveSseClients.size === 0) return;
      liveFrameInFlight = true;
      try {
        if (!livePreviewConnected) {
          await deps.adapter.connect({ fix: false });
          livePreviewConnected = true;
        }
        const frame = await deps.adapter.sampleFrameStats();
        if (frame) broadcastLive({ type: "frame", sample: frame });
      } catch (err) {
        livePreviewConnected = false;
        broadcastLive({ type: "error", message: (err as Error).message });
      } finally {
        liveFrameInFlight = false;
      }
    };

    const tickThermal = async () => {
      if (liveThermalInFlight || activeWatch || liveSseClients.size === 0 || !livePreviewConnected) {
        return;
      }
      liveThermalInFlight = true;
      try {
        const thermal = await deps.adapter.sampleThermals();
        if (thermal) broadcastLive({ type: "thermal", sample: thermal });
      } catch {
        // ignore transient thermal read failures
      } finally {
        liveThermalInFlight = false;
      }
    };

    liveFrameTimer = setInterval(() => void tickFrame(), 100);
    liveThermalTimer = setInterval(() => void tickThermal(), 2000);
    void tickFrame().then(() => void tickThermal());
  };

  const broadcast = (event: WatchEvent) => {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(data);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;
      const method = req.method ?? "GET";

      // Static UI files
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = await readFile(join(publicDir, "index.html"), "utf8");
        res.writeHead(200, { "Content-Type": MIME[".html"] });
        res.end(html);
        return;
      }
      if (
        method === "GET" &&
        (pathname === "/styles.css" ||
          pathname === "/app.js" ||
          pathname === "/flamegraph.js" ||
          pathname === "/favicon.svg")
      ) {
        const file = pathname.slice(1);
        const ext = file.endsWith(".css") ? ".css" : file.endsWith(".svg") ? ".svg" : ".js";
        const content = await readFile(join(publicDir, file), "utf8");
        res.writeHead(200, { "Content-Type": MIME[ext] });
        res.end(content);
        return;
      }

      // Vendored LibMP 1.1 assets (for embedded flame-graph iframe)
      const vendorMatch = pathname.match(/^\/vendor\/libmp\/1\.1\/(libmp\.js|tools\.js|viewer\.js)$/);
      if (method === "GET" && vendorMatch?.[1]) {
        const filePath = join(vendorDir, vendorMatch[1]);
        const content = await readFile(filePath, "utf8");
        res.writeHead(200, {
          "Content-Type": MIME[".js"],
          "Cache-Control": "public, max-age=86400",
        });
        res.end(content);
        return;
      }

      // API: doctor
      if (method === "GET" && pathname === "/api/doctor") {
        const fix = reqUrl.searchParams.get("fix") === "1";
        const checks = await deps.adapter.runDoctorChecks({ fix });
        const devCheck = checks.find((c) => c.id === "adb.device" && c.status === "pass");
        const deviceId = typeof devCheck?.data?.serial === "string" ? devCheck.data.serial : null;
        sendJson(res, 200, buildDoctorReport(deps.adapter.kind, checks, deviceId));
        return;
      }

      // API: budget presets CRUD
      if (method === "GET" && pathname === "/api/presets") {
        const presets = await presetStore.listPresets();
        sendJson(res, 200, { schemaVersion: SCHEMA_VERSION, presets });
        return;
      }
      if (method === "POST" && pathname === "/api/presets") {
        const body = await readBodyJson(req);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) {
          sendJson(res, 400, { error: "Field 'name' is required." });
          return;
        }
        const preset = await presetStore.upsertPreset({
          slug: typeof body.slug === "string" ? body.slug : undefined,
          name,
          description: typeof body.description === "string" ? body.description : undefined,
          minFpsAvg: typeof body.minFpsAvg === "number" ? body.minFpsAvg : 30,
          minFpsLow1Pct: typeof body.minFpsLow1Pct === "number" ? body.minFpsLow1Pct : 20,
          maxGpuMs: typeof body.maxGpuMs === "number" ? body.maxGpuMs : 22,
          maxHitchMs: typeof body.maxHitchMs === "number" ? body.maxHitchMs : 60,
          maxHitchesPerMin: typeof body.maxHitchesPerMin === "number" ? body.maxHitchesPerMin : 4,
          maxTempC: typeof body.maxTempC === "number" ? body.maxTempC : 40,
          scopeBudgets:
            body.scopeBudgets && typeof body.scopeBudgets === "object"
              ? (body.scopeBudgets as Record<string, number>)
              : {},
        });
        sendJson(res, 200, preset);
        return;
      }
      const presetDeleteMatch = pathname.match(/^\/api\/presets\/([^/]+)$/);
      if (method === "DELETE" && presetDeleteMatch?.[1]) {
        const slug = decodeURIComponent(presetDeleteMatch[1]);
        if (!isSafeSegment(slug)) {
          sendJson(res, 400, { error: "Invalid preset slug" });
          return;
        }
        const deleted = await presetStore.deletePreset(slug);
        if (!deleted) {
          sendJson(res, 404, { error: "Preset not found" });
          return;
        }
        sendJson(res, 200, { ok: true, deleted: slug });
        return;
      }

      // API: scope knowledge lookup
      if (method === "GET" && pathname === "/api/scopes/lookup") {
        const name = reqUrl.searchParams.get("name") ?? "";
        sendJson(res, 200, lookupScope(name));
        return;
      }

      // API: memory treemap & X-Ray allocations
      const memMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/memory$/);
      if (method === "GET" && memMatch?.[1]) {
        const sessionId = decodeURIComponent(memMatch[1]);
        if (!isSafeSegment(sessionId)) {
          sendJson(res, 400, { error: "Invalid session ID" });
          return;
        }
        const view = await getSessionMemory(deps.store, deps.parserRegistry, sessionId);
        sendJson(res, 200, view);
        return;
      }

      // API: memory leak diff
      if (method === "GET" && pathname === "/api/memory-diff") {
        const baselineId = reqUrl.searchParams.get("baseline");
        const candidateId = reqUrl.searchParams.get("candidate");
        if (!baselineId || !candidateId) {
          sendJson(res, 400, { error: "Query params 'baseline' and 'candidate' are required." });
          return;
        }
        const report = await diffSessionMemory(deps.store, deps.parserRegistry, baselineId, candidateId);
        sendJson(res, 200, report);
        return;
      }

      // API: import server/client MicroProfiler HTML dump
      if (method === "POST" && pathname === "/api/import-dump") {
        const body = await readBodyJson(req);
        const html = typeof body.html === "string" ? body.html : "";
        if (!html.trim()) {
          sendJson(res, 400, { error: "Field 'html' is required." });
          return;
        }
        const role = body.role === "client" ? "client" : "server";
        const result = await importMicroProfilerDump(deps.store, deps.parserRegistry, html, {
          role,
          experience: typeof body.experience === "string" ? body.experience : undefined,
          place: typeof body.place === "string" ? body.place : undefined,
          label: typeof body.label === "string" ? body.label : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      // API: attach Studio asset-ID census JSON
      const censusMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/asset-census$/);
      if (method === "POST" && censusMatch?.[1]) {
        const sessionId = decodeURIComponent(censusMatch[1]);
        if (!isSafeSegment(sessionId)) {
          sendJson(res, 400, { error: "Invalid session ID" });
          return;
        }
        const doc = (await readBodyJson(req)) as unknown as AssetCensusDocument;
        if (!doc || !Array.isArray(doc.assets)) {
          sendJson(res, 400, { error: "Invalid asset census JSON (expected 'assets' array)." });
          return;
        }
        await deps.store.saveAssetCensus(sessionId, doc);
        sendJson(res, 200, { ok: true, sessionId, count: doc.assets.length });
        return;
      }

      // API: automated session audit against preset
      const auditMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/audit$/);
      if (method === "GET" && auditMatch?.[1]) {
        const sessionId = decodeURIComponent(auditMatch[1]);
        if (!isSafeSegment(sessionId)) {
          sendJson(res, 400, { error: "Invalid session ID" });
          return;
        }
        const presetSlug = reqUrl.searchParams.get("preset") ?? undefined;
        const preset = await presetStore.getPreset(presetSlug);
        const report = await auditSession(deps.store, sessionId, preset);
        sendJson(res, 200, report);
        return;
      }

      // API: auto-organize unassigned sessions by resolving placeId from metadata or LibMP dump
      if (method === "POST" && pathname === "/api/sessions/auto-organize") {
        const all = await deps.store.listSessions();
        const moved: Array<{ sessionId: string; experience: string; place: string; placeId: string }> = [];
        for (const s of all) {
          if (s.experience !== DEFAULT_EXPERIENCE) continue;
          let placeId = s.flags?.placeId ?? null;
          if (!placeId) {
            const sessionPath =
              (await deps.store.resolveSessionDir(s.sessionId)) ?? deps.store.sessionDir(s.sessionId);
            const firstDump = join(sessionPath, "captures", "hitch_0001.html");
            if (existsSync(firstDump)) {
              try {
                const parsed = await deps.parserRegistry.parseBest(firstDump);
                placeId = parsed.dumpMeta?.placeId ?? null;
                if (placeId) {
                  const meta = await deps.store.readMeta(s.sessionId);
                  if (meta) {
                    meta.flags.placeId = placeId;
                    if (parsed.dumpMeta?.qualityLevel && !meta.flags.graphics) {
                      meta.flags.graphics = parsed.dumpMeta.qualityLevel;
                    }
                    if (parsed.dumpMeta?.graphicsMode && !meta.flags.graphicsMode) {
                      meta.flags.graphicsMode = parsed.dumpMeta.graphicsMode;
                    }
                    await deps.store.writeMeta(s.sessionId, meta);
                  }
                }
              } catch {
                // skip unreadable capture
              }
            }
          }
          if (!placeId) continue;
          const resolved = await resolveAndRegisterPlace(deps.store, placeId);
          if (!resolved) continue;
          await deps.store.moveSession(s.sessionId, resolved.experience, resolved.place);
          moved.push({
            sessionId: s.sessionId,
            experience: resolved.experience,
            place: resolved.place,
            placeId,
          });
        }
        sendJson(res, 200, { ok: true, movedCount: moved.length, moved });
        return;
      }

      // API: experiences list
      if (method === "GET" && pathname === "/api/experiences") {
        const experiences = await deps.store.listExperiences();
        sendJson(res, 200, { schemaVersion: SCHEMA_VERSION, experiences });
        return;
      }

      // API: create/update experience
      if (method === "POST" && pathname === "/api/experiences") {
        const body = await readBodyJson(req);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) {
          sendJson(res, 400, { error: "Field 'name' is required." });
          return;
        }
        const exp = await deps.store.upsertExperience({
          name,
          slug: typeof body.slug === "string" ? body.slug : undefined,
          universeId: typeof body.universeId === "string" ? body.universeId : null,
        });
        sendJson(res, 200, exp);
        return;
      }

      // API: create/update place under an experience
      const placeMatch = pathname.match(/^\/api\/experiences\/([^/]+)\/places$/);
      if (method === "POST" && placeMatch?.[1]) {
        const expSlug = decodeURIComponent(placeMatch[1]);
        if (!isSafeSegment(expSlug)) {
          sendJson(res, 400, { error: "Invalid experience slug" });
          return;
        }
        const body = await readBodyJson(req);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) {
          sendJson(res, 400, { error: "Field 'name' is required." });
          return;
        }
        const defaults =
          body.defaults && typeof body.defaults === "object"
            ? (body.defaults as Record<string, unknown>)
            : {};
        const place = await deps.store.upsertPlace(expSlug, {
          name,
          slug: typeof body.slug === "string" ? body.slug : undefined,
          placeId: typeof body.placeId === "string" ? body.placeId : null,
          defaults: {
            graphics: typeof defaults.graphics === "string" ? defaults.graphics : undefined,
            graphicsMode:
              defaults.graphicsMode === "auto" || defaults.graphicsMode === "manual"
                ? defaults.graphicsMode
                : undefined,
            hitchMs: typeof defaults.hitchMs === "number" ? defaults.hitchMs : undefined,
            frames: typeof defaults.frames === "number" ? defaults.frames : undefined,
            video: typeof defaults.video === "boolean" ? defaults.video : undefined,
            tags: Array.isArray(defaults.tags) ? defaults.tags.map(String) : undefined,
          },
        });
        sendJson(res, 200, place);
        return;
      }

      // API: sessions list
      if (method === "GET" && pathname === "/api/sessions") {
        const experience = reqUrl.searchParams.get("experience") ?? undefined;
        const place = reqUrl.searchParams.get("place") ?? undefined;
        const tag = reqUrl.searchParams.get("tag") ?? undefined;
        const sessions = await deps.store.listSessions({ experience, place, tag });
        sendJson(res, 200, { schemaVersion: SCHEMA_VERSION, sessions });
        return;
      }

      // API: delete session
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === "DELETE" && sessionMatch?.[1]) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        if (!isSafeSegment(sessionId)) {
          sendJson(res, 400, { error: "Invalid session ID" });
          return;
        }
        const deleted = await deps.store.deleteSession(sessionId);
        if (!deleted) {
          sendJson(res, 404, { error: "Session not found" });
          return;
        }
        sendJson(res, 200, { ok: true, deleted: sessionId });
        return;
      }

      // API: single session detail
      if (method === "GET" && sessionMatch?.[1]) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        if (!isSafeSegment(sessionId)) {
          sendJson(res, 400, { error: "Invalid session ID" });
          return;
        }
        const meta = await deps.store.readMeta(sessionId);
        if (!meta) {
          sendJson(res, 404, { error: "Session not found" });
          return;
        }
        const [summary, hitches, timeline] = await Promise.all([
          deps.store.readSummary(sessionId),
          deps.store.readHitches(sessionId),
          deps.store.readTimeline(sessionId),
        ]);
        sendJson(res, 200, { meta, summary, hitches, timeline });
        return;
      }

      // API: analyze session
      const analyzeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/analyze$/);
      if (method === "POST" && analyzeMatch?.[1]) {
        const sessionId = decodeURIComponent(analyzeMatch[1]);
        if (!isSafeSegment(sessionId)) {
          sendJson(res, 400, { error: "Invalid session ID" });
          return;
        }
        const body = await readBodyJson(req);
        const report = await analyzeSession(deps.store, deps.parserRegistry, sessionId, {
          reparse: Boolean(body.reparse),
          top: typeof body.top === "number" ? body.top : 10,
        });
        sendJson(res, 200, report);
        return;
      }

      // API: native flame-graph timeline JSON (exact official LibMP 1.1 data)
      const timelineMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/capture\/([^/]+)\/timeline$/);
      if (method === "GET" && timelineMatch?.[1] && timelineMatch?.[2]) {
        const sessionId = decodeURIComponent(timelineMatch[1]);
        const hitchId = decodeURIComponent(timelineMatch[2]);
        if (!isSafeSegment(sessionId) || !isSafeSegment(hitchId)) {
          sendJson(res, 400, { error: "Invalid identifier" });
          return;
        }
        const cacheKey = `${sessionId}::${hitchId}`;
        const cached = timelineCache.get(cacheKey);
        if (cached) {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(cached);
          return;
        }
        const sessionPath = (await deps.store.resolveSessionDir(sessionId)) ?? deps.store.sessionDir(sessionId);
        const filePath = join(sessionPath, "captures", `${hitchId}.html`);
        if (!existsSync(filePath)) {
          sendJson(res, 404, { error: `Capture '${hitchId}' not found in '${sessionId}'` });
          return;
        }
        const data = await timelineParser.extractTimeline(filePath);
        const body = JSON.stringify(data);
        if (timelineCache.size >= 4) {
          const oldest = timelineCache.keys().next().value;
          if (oldest) timelineCache.delete(oldest);
        }
        timelineCache.set(cacheKey, body);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(body);
        return;
      }

      // API: embedded local LibMP viewer HTML
      const viewerMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/capture\/([^/]+)\/viewer$/);
      if (method === "GET" && viewerMatch?.[1] && viewerMatch?.[2]) {
        const sessionId = decodeURIComponent(viewerMatch[1]);
        const hitchId = decodeURIComponent(viewerMatch[2]);
        if (!isSafeSegment(sessionId) || !isSafeSegment(hitchId)) {
          sendJson(res, 400, { error: "Invalid path segment" });
          return;
        }
        const sessionPath = await deps.store.resolveSessionDir(sessionId);
        const dumpPath = sessionPath ? join(sessionPath, "captures", `${hitchId}.html`) : null;
        if (!dumpPath || !existsSync(dumpPath)) {
          sendJson(res, 404, { error: "Capture dump not found" });
          return;
        }
        const rawHtml = await readFile(dumpPath, "utf8");
        const rewritten = rewriteLibMpViewerHtml(rawHtml);
        res.writeHead(200, { "Content-Type": MIME[".html"] });
        res.end(rewritten);
        return;
      }

      // API: synced gameplay video clip (supports HTTP Range scrubbing)
      const clipMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/clip\/([^/]+)$/);
      if (method === "GET" && clipMatch?.[1] && clipMatch?.[2]) {
        const sessionId = decodeURIComponent(clipMatch[1]);
        const hitchId = decodeURIComponent(clipMatch[2]);
        if (!isSafeSegment(sessionId) || !isSafeSegment(hitchId)) {
          sendJson(res, 400, { error: "Invalid path segment" });
          return;
        }
        const sessionPath = await deps.store.resolveSessionDir(sessionId);
        const clipPath = sessionPath ? join(sessionPath, "clips", `${hitchId}.mp4`) : null;
        if (!clipPath || !existsSync(clipPath)) {
          sendJson(res, 404, { error: "Video clip not found" });
          return;
        }
        const fileStat = await stat(clipPath);
        const range = req.headers.range;
        if (range) {
          const parts = range.replace(/bytes=/, "").split("-");
          const start = Number.parseInt(parts[0] ?? "0", 10);
          const end = parts[1] ? Number.parseInt(parts[1], 10) : fileStat.size - 1;
          const chunkSize = end - start + 1;
          res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${fileStat.size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": chunkSize,
            "Content-Type": MIME[".mp4"],
          });
          createReadStream(clipPath, { start, end }).pipe(res);
          return;
        }
        res.writeHead(200, {
          "Content-Length": fileStat.size,
          "Content-Type": MIME[".mp4"],
        });
        createReadStream(clipPath).pipe(res);
        return;
      }

      // API: diff
      if (method === "GET" && pathname === "/api/diff") {
        const baselineId = reqUrl.searchParams.get("baseline");
        const candidateId = reqUrl.searchParams.get("candidate");
        if (!baselineId || !candidateId) {
          sendJson(res, 400, { error: "Query params 'baseline' and 'candidate' are required." });
          return;
        }
        const report = await diffSessions(deps.store, baselineId, candidateId);
        sendJson(res, 200, report);
        return;
      }

      // API: manual capture
      if (method === "POST" && pathname === "/api/capture") {
        if (activeWatch) {
          await activeWatch.controller.triggerManualCapture("Web UI bookmark");
          sendJson(res, 200, { ok: true, queuedInWatch: activeWatch.sessionId });
          return;
        }
        livePreviewConnected = false;
        const body = await readBodyJson(req);
        const frames = typeof body.frames === "number" ? body.frames : 60;
        const flags: Record<string, string> = {};
        if (typeof body.graphics === "string" && body.graphics) flags.graphics = body.graphics;
        if (typeof body.graphicsMode === "string" && body.graphicsMode) flags.graphicsMode = body.graphicsMode;
        const result = await captureOnce(deps.adapter, deps.store, deps.parserRegistry, {
          experience: typeof body.experience === "string" ? body.experience : undefined,
          place: typeof body.place === "string" ? body.place : undefined,
          frames,
          flags,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : ["ui"],
          note: typeof body.note === "string" ? body.note : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      // API: PerfAgent LAB bridge
      if (method === "POST" && pathname === "/api/bridge/heartbeat") {
        const body = (await readBodyJson(req)) as BridgeHeartbeatPayload;
        sendJson(res, 200, bridge.handleHeartbeat(body));
        return;
      }
      if (method === "GET" && pathname === "/api/bridge/status") {
        sendJson(res, 200, bridge.getStatus());
        return;
      }
      if (method === "POST" && pathname === "/api/bridge/toggle") {
        const body = await readBodyJson(req);
        const name = typeof body.name === "string" ? body.name : "";
        if (!name) {
          sendJson(res, 400, { error: "Field 'name' is required." });
          return;
        }
        const value = body.value as boolean | string | number;
        const result = await bridge.setToggle(name, value);
        sendJson(res, 200, result);
        return;
      }

      // API: Guided 3-window benchmark sandwich
      if (method === "POST" && pathname === "/api/bench") {
        const body = await readBodyJson(req);
        const windowSec = typeof body.windowSec === "number" ? body.windowSec : 10;
        const toggleName = typeof body.toggleName === "string" && body.toggleName ? body.toggleName : null;
        const toggleValue = body.toggleValue as boolean | string | number | undefined;
        let previousValue: boolean | string | number | undefined;

        livePreviewConnected = false;
        await deps.adapter.connect({ fix: true });
        try {
          const report = await runBenchmarkSandwich(deps.adapter, {
            label: typeof body.label === "string" ? body.label : toggleName ? `toggle:${toggleName}` : "bench",
            windowSec,
            onBeforeTest: async () => {
              if (toggleName && bridge.isConnected() && toggleValue !== undefined) {
                previousValue = bridge.getStatus().toggles[toggleName];
                await bridge.setToggle(toggleName, toggleValue);
              }
            },
            onAfterTest: async () => {
              if (toggleName && bridge.isConnected() && previousValue !== undefined) {
                await bridge.setToggle(toggleName, previousValue);
              }
            },
          });
          sendJson(res, 200, report);
        } finally {
          await deps.adapter.disconnect();
        }
        return;
      }

      // API: live preview sample (zero-cost polling when Live Monitor is open before Start Watch)
      if (method === "GET" && pathname === "/api/live/sample") {
        if (activeWatch) {
          sendJson(res, 200, { watching: true, frame: null, thermal: null });
          return;
        }
        try {
          if (!livePreviewConnected) {
            await deps.adapter.connect({ fix: false });
            livePreviewConnected = true;
          }
          const [frame, thermal] = await Promise.all([
            deps.adapter.sampleFrameStats(),
            deps.adapter.sampleThermals(),
          ]);
          sendJson(res, 200, { watching: false, frame, thermal });
        } catch (err) {
          livePreviewConnected = false;
          sendJson(res, 200, {
            watching: false,
            frame: null,
            thermal: null,
            error: (err as Error).message,
          });
        }
        return;
      }

      // API: live 10 Hz SSE stream (frame stats every 100ms via persistent shell; thermals every 2s)
      if (method === "GET" && pathname === "/api/live/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        liveSseClients.add(res);
        startLiveTimers();
        req.on("close", () => {
          liveSseClients.delete(res);
          if (liveSseClients.size === 0) {
            stopLiveTimers();
          }
        });
        return;
      }

      // API: watch start/stop/status/events
      if (method === "GET" && pathname === "/api/watch/status") {
        sendJson(res, 200, { running: activeWatch !== null, sessionId: activeWatch?.sessionId ?? null });
        return;
      }
      if (method === "POST" && pathname === "/api/watch/start") {
        if (activeWatch) {
          sendJson(res, 409, { error: "A watch session is already running.", sessionId: activeWatch.sessionId });
          return;
        }
        stopLiveTimers();
        livePreviewConnected = false;
        const body = await readBodyJson(req);
        const flags: Record<string, string> = {};
        if (typeof body.graphics === "string" && body.graphics) flags.graphics = body.graphics;
        if (typeof body.graphicsMode === "string" && body.graphicsMode) flags.graphicsMode = body.graphicsMode;
        const controller = startWatchSession(deps.adapter, deps.store, deps.parserRegistry, {
          experience: typeof body.experience === "string" ? body.experience : undefined,
          place: typeof body.place === "string" ? body.place : undefined,
          hitchMs: typeof body.hitchMs === "number" ? body.hitchMs : 45,
          frames: typeof body.frames === "number" ? body.frames : 60,
          video: body.video !== false,
          flags,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : ["live"],
          note: typeof body.note === "string" ? body.note : undefined,
          onEvent: (event) => {
            broadcast(event);
            if (event.type === "stopped") {
              activeWatch = null;
            }
          },
        });
        const sessionId = await controller.sessionId;
        activeWatch = { controller, sessionId };
        void controller.done.catch(() => {
          activeWatch = null;
        });
        sendJson(res, 200, { running: true, sessionId });
        return;
      }
      if (method === "POST" && pathname === "/api/watch/stop") {
        if (!activeWatch) {
          sendJson(res, 200, { running: false });
          return;
        }
        const current = activeWatch;
        current.controller.stop();
        const summary = await current.controller.done;
        activeWatch = null;
        sendJson(res, 200, { running: false, summary });
        return;
      }
      if (method === "GET" && pathname === "/api/watch/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });

  return server;
}
