import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceAdapter } from "../adapters/device-adapter.js";
import { analyzeSession } from "../core/analyze-service.js";
import { buildDoctorReport, captureOnce } from "../core/capture-service.js";
import { diffSessions } from "../core/diff-engine.js";
import type { SessionStore } from "../core/session-store.js";
import { SCHEMA_VERSION } from "../core/types.js";
import { startWatchSession, type WatchController, type WatchEvent } from "../core/watch-service.js";
import type { ParserRegistry } from "../parsers/dump-parser.js";

export interface UiDeps {
  adapter: DeviceAdapter;
  store: SessionStore;
  parserRegistry: ParserRegistry;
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

  let activeWatch: { controller: WatchController; sessionId: string } | null = null;
  const sseClients = new Set<ServerResponse>();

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
      if (method === "GET" && (pathname === "/styles.css" || pathname === "/app.js")) {
        const file = pathname.slice(1);
        const ext = file.endsWith(".css") ? ".css" : ".js";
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

      // API: sessions list
      if (method === "GET" && pathname === "/api/sessions") {
        const tag = reqUrl.searchParams.get("tag") ?? undefined;
        const sessions = await deps.store.listSessions({ tag });
        sendJson(res, 200, { schemaVersion: SCHEMA_VERSION, sessions });
        return;
      }

      // API: single session detail
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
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

      // API: embedded local LibMP viewer HTML
      const viewerMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/capture\/([^/]+)\/viewer$/);
      if (method === "GET" && viewerMatch?.[1] && viewerMatch?.[2]) {
        const sessionId = decodeURIComponent(viewerMatch[1]);
        const hitchId = decodeURIComponent(viewerMatch[2]);
        if (!isSafeSegment(sessionId) || !isSafeSegment(hitchId)) {
          sendJson(res, 400, { error: "Invalid path segment" });
          return;
        }
        const dumpPath = join(deps.store.capturesDir(sessionId), `${hitchId}.html`);
        if (!existsSync(dumpPath)) {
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
        const clipPath = join(deps.store.clipsDir(sessionId), `${hitchId}.mp4`);
        if (!existsSync(clipPath)) {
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
        const body = await readBodyJson(req);
        const frames = typeof body.frames === "number" ? body.frames : 60;
        const result = await captureOnce(deps.adapter, deps.store, deps.parserRegistry, {
          frames,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : ["ui"],
        });
        sendJson(res, 200, result);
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
        const body = await readBodyJson(req);
        const controller = startWatchSession(deps.adapter, deps.store, deps.parserRegistry, {
          hitchMs: typeof body.hitchMs === "number" ? body.hitchMs : 45,
          frames: typeof body.frames === "number" ? body.frames : 60,
          video: body.video !== false,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : ["live"],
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
