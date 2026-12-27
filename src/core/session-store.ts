import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  HitchesDocument,
  SessionListEntry,
  SessionMeta,
  SessionSummary,
  TimelineEntry,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function slugifyLabel(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 32) || "session";
}

export function generateSessionId(now: Date, label?: string): string {
  const stamp = [
    now.getUTCFullYear(),
    pad2(now.getUTCMonth() + 1),
    pad2(now.getUTCDate()),
    "-",
    pad2(now.getUTCHours()),
    pad2(now.getUTCMinutes()),
    pad2(now.getUTCSeconds()),
  ].join("");
  const slug = label ? slugifyLabel(label) : "capture";
  return `${stamp}_${slug}`;
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export interface ListSessionsOptions {
  tag?: string;
  limit?: number;
}

export class SessionStore {
  constructor(public readonly rootDir: string) {}

  sessionDir(sessionId: string): string {
    return join(this.rootDir, sessionId);
  }

  capturesDir(sessionId: string): string {
    return join(this.sessionDir(sessionId), "captures");
  }

  clipsDir(sessionId: string): string {
    return join(this.sessionDir(sessionId), "clips");
  }

  async createSession(meta: SessionMeta): Promise<string> {
    const dir = this.sessionDir(meta.sessionId);
    await mkdir(this.capturesDir(meta.sessionId), { recursive: true });
    await mkdir(this.clipsDir(meta.sessionId), { recursive: true });
    await this.writeMeta(meta.sessionId, meta);
    await this.writeHitches(meta.sessionId, {
      schemaVersion: SCHEMA_VERSION,
      sessionId: meta.sessionId,
      hitches: [],
      clusters: [],
    });
    return dir;
  }

  async readMeta(sessionId: string): Promise<SessionMeta | null> {
    return readJsonFile<SessionMeta>(join(this.sessionDir(sessionId), "meta.json"));
  }

  async writeMeta(sessionId: string, meta: SessionMeta): Promise<void> {
    await mkdir(this.sessionDir(sessionId), { recursive: true });
    await writeFile(
      join(this.sessionDir(sessionId), "meta.json"),
      JSON.stringify(meta, null, 2) + "\n",
      "utf8",
    );
  }

  async appendTimeline(sessionId: string, entry: TimelineEntry): Promise<void> {
    await mkdir(this.sessionDir(sessionId), { recursive: true });
    await appendFile(
      join(this.sessionDir(sessionId), "timeline.jsonl"),
      JSON.stringify(entry) + "\n",
      "utf8",
    );
  }

  async readTimeline(sessionId: string): Promise<TimelineEntry[]> {
    try {
      const raw = await readFile(join(this.sessionDir(sessionId), "timeline.jsonl"), "utf8");
      return raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as TimelineEntry);
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") {
        return [];
      }
      throw err;
    }
  }

  async readHitches(sessionId: string): Promise<HitchesDocument | null> {
    return readJsonFile<HitchesDocument>(join(this.sessionDir(sessionId), "hitches.json"));
  }

  async writeHitches(sessionId: string, doc: HitchesDocument): Promise<void> {
    await mkdir(this.sessionDir(sessionId), { recursive: true });
    await writeFile(
      join(this.sessionDir(sessionId), "hitches.json"),
      JSON.stringify(doc, null, 2) + "\n",
      "utf8",
    );
  }

  async readSummary(sessionId: string): Promise<SessionSummary | null> {
    return readJsonFile<SessionSummary>(join(this.sessionDir(sessionId), "summary.json"));
  }

  async writeSummary(sessionId: string, summary: SessionSummary): Promise<void> {
    await mkdir(this.sessionDir(sessionId), { recursive: true });
    await writeFile(
      join(this.sessionDir(sessionId), "summary.json"),
      JSON.stringify(summary, null, 2) + "\n",
      "utf8",
    );
  }

  async saveCaptureHtml(sessionId: string, hitchId: string, html: string): Promise<string> {
    const dir = this.capturesDir(sessionId);
    await mkdir(dir, { recursive: true });
    const relativePath = `captures/${hitchId}.html`;
    await writeFile(join(dir, `${hitchId}.html`), html, "utf8");
    return relativePath;
  }

  async listSessions(options: ListSessionsOptions = {}): Promise<SessionListEntry[]> {
    let entries: string[];
    try {
      entries = await readdir(this.rootDir);
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const sessions: SessionListEntry[] = [];
    for (const entry of entries) {
      const meta = await this.readMeta(entry);
      if (!meta) continue;
      if (options.tag && !meta.tags.includes(options.tag)) continue;

      const summary = await this.readSummary(entry);
      sessions.push({
        sessionId: meta.sessionId,
        startedAt: meta.startedAt,
        endedAt: meta.endedAt,
        adapter: meta.adapter,
        deviceModel: meta.device.model,
        tags: meta.tags,
        flags: meta.flags,
        hitchesCaptured: summary?.jank.hitchesCaptured ?? null,
        avgGpuMs: summary?.profilerTotals.avgGpuMs ?? null,
      });
    }

    sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    if (options.limit && options.limit > 0) {
      return sessions.slice(0, options.limit);
    }
    return sessions;
  }
}
