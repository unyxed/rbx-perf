import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AssetCensusDocument,
  ExperienceConfig,
  ExperienceSummaryView,
  HitchesDocument,
  PlaceConfig,
  PlaceDefaults,
  PlaceSummaryView,
  SessionListEntry,
  SessionMeta,
  SessionSummary,
  TimelineEntry,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export const DEFAULT_EXPERIENCE = "unassigned";
export const DEFAULT_PLACE = "default";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function slugifyLabel(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 48) || "session";
}

export function generateSessionId(now: Date, label?: string): string {
  const stamp = [
    now.getUTCFullYear(),
    "-",
    pad2(now.getUTCMonth() + 1),
    "-",
    pad2(now.getUTCDate()),
    "_",
    pad2(now.getUTCHours()),
    "-",
    pad2(now.getUTCMinutes()),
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

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export interface ListSessionsOptions {
  experience?: string;
  place?: string;
  tag?: string;
  limit?: number;
}

export interface UpsertExperienceInput {
  slug?: string;
  name: string;
  universeId?: string | null;
}

export interface UpsertPlaceInput {
  slug?: string;
  name: string;
  placeId?: string | null;
  defaults?: PlaceDefaults;
}

export class SessionStore {
  private readonly dirCache = new Map<string, string>();

  constructor(public readonly rootDir: string) {}

  experienceDir(experienceSlug: string): string {
    return join(this.rootDir, slugifyLabel(experienceSlug));
  }

  placeDir(experienceSlug: string, placeSlug: string): string {
    return join(this.experienceDir(experienceSlug), slugifyLabel(placeSlug));
  }

  /**
   * Synchronously resolves a session directory path using cache, flat legacy lookup,
   * or a quick scan across `<experience>/<place>/<sessionId>`.
   */
  sessionDir(sessionId: string): string {
    const cached = this.dirCache.get(sessionId);
    if (cached && existsSync(cached)) return cached;

    const flat = join(this.rootDir, sessionId);
    if (existsSync(join(flat, "meta.json"))) {
      this.dirCache.set(sessionId, flat);
      return flat;
    }

    return flat;
  }

  async resolveSessionDir(sessionId: string): Promise<string | null> {
    const cached = this.dirCache.get(sessionId);
    if (cached && existsSync(join(cached, "meta.json"))) return cached;

    // 1. Legacy flat layout: sessions/<sessionId>/
    const flat = join(this.rootDir, sessionId);
    if (existsSync(join(flat, "meta.json"))) {
      this.dirCache.set(sessionId, flat);
      return flat;
    }

    // 2. Nested Roblox layout: sessions/<experience>/<place>/<sessionId>/
    let topEntries: string[];
    try {
      topEntries = await readdir(this.rootDir);
    } catch {
      return null;
    }

    for (const exp of topEntries) {
      const expPath = join(this.rootDir, exp);
      if (!(await isDirectory(expPath))) continue;
      let placeEntries: string[];
      try {
        placeEntries = await readdir(expPath);
      } catch {
        continue;
      }
      for (const place of placeEntries) {
        const placePath = join(expPath, place);
        if (!(await isDirectory(placePath))) continue;
        const candidate = join(placePath, sessionId);
        if (existsSync(join(candidate, "meta.json"))) {
          this.dirCache.set(sessionId, candidate);
          return candidate;
        }
      }
    }

    return null;
  }

  capturesDir(sessionId: string): string {
    return join(this.sessionDir(sessionId), "captures");
  }

  clipsDir(sessionId: string): string {
    return join(this.sessionDir(sessionId), "clips");
  }

  async readExperienceConfig(experienceSlug: string): Promise<ExperienceConfig | null> {
    return readJsonFile<ExperienceConfig>(
      join(this.experienceDir(experienceSlug), "experience.json"),
    );
  }

  async upsertExperience(input: UpsertExperienceInput): Promise<ExperienceConfig> {
    const slug = slugifyLabel(input.slug || input.name);
    const dir = this.experienceDir(slug);
    await mkdir(dir, { recursive: true });

    const existing = await this.readExperienceConfig(slug);
    const config: ExperienceConfig = {
      schemaVersion: SCHEMA_VERSION,
      slug,
      name: input.name.trim() || slug,
      universeId: input.universeId ?? existing?.universeId ?? null,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      places: existing?.places ?? {},
    };

    await writeFile(
      join(dir, "experience.json"),
      JSON.stringify(config, null, 2) + "\n",
      "utf8",
    );
    return config;
  }

  async upsertPlace(experienceSlug: string, input: UpsertPlaceInput): Promise<PlaceConfig> {
    const expSlug = slugifyLabel(experienceSlug);
    const existingExp = await this.readExperienceConfig(expSlug);
    const exp = existingExp ?? (await this.upsertExperience({ slug: expSlug, name: expSlug }));

    const placeSlug = slugifyLabel(input.slug || input.name);
    const existingPlace = exp.places[placeSlug];
    const place: PlaceConfig = {
      slug: placeSlug,
      name: input.name.trim() || placeSlug,
      placeId: input.placeId ?? existingPlace?.placeId ?? null,
      defaults: {
        ...(existingPlace?.defaults ?? {}),
        ...(input.defaults ?? {}),
      },
    };

    exp.places[placeSlug] = place;
    await mkdir(this.placeDir(expSlug, placeSlug), { recursive: true });
    await writeFile(
      join(this.experienceDir(expSlug), "experience.json"),
      JSON.stringify(exp, null, 2) + "\n",
      "utf8",
    );
    return place;
  }

  async createSession(meta: SessionMeta): Promise<string> {
    const expSlug = slugifyLabel(meta.experience || DEFAULT_EXPERIENCE);
    const placeSlug = slugifyLabel(meta.place || DEFAULT_PLACE);
    const normalized: SessionMeta = {
      ...meta,
      experience: expSlug,
      place: placeSlug,
    };

    // Ensure hierarchy metadata exists for explicit experiences
    if (expSlug !== DEFAULT_EXPERIENCE) {
      await this.upsertPlace(expSlug, {
        slug: placeSlug,
        name: meta.place && meta.place !== placeSlug ? meta.place : placeSlug,
      });
    }

    const dir = join(this.placeDir(expSlug, placeSlug), normalized.sessionId);
    await mkdir(join(dir, "captures"), { recursive: true });
    await mkdir(join(dir, "clips"), { recursive: true });
    this.dirCache.set(normalized.sessionId, dir);

    await writeFile(join(dir, "meta.json"), JSON.stringify(normalized, null, 2) + "\n", "utf8");
    await writeFile(
      join(dir, "hitches.json"),
      JSON.stringify(
        {
          schemaVersion: SCHEMA_VERSION,
          sessionId: normalized.sessionId,
          hitches: [],
          clusters: [],
        } satisfies HitchesDocument,
        null,
        2,
      ) + "\n",
      "utf8",
    );
    return dir;
  }

  async readMeta(sessionId: string): Promise<SessionMeta | null> {
    const dir = await this.resolveSessionDir(sessionId);
    if (!dir) return null;
    return readJsonFile<SessionMeta>(join(dir, "meta.json"));
  }

  async writeMeta(sessionId: string, meta: SessionMeta): Promise<void> {
    const dir = (await this.resolveSessionDir(sessionId)) ?? this.sessionDir(sessionId);
    await mkdir(dir, { recursive: true });
    this.dirCache.set(sessionId, dir);
    await writeFile(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  }

  async appendTimeline(sessionId: string, entry: TimelineEntry): Promise<void> {
    const dir = (await this.resolveSessionDir(sessionId)) ?? this.sessionDir(sessionId);
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, "timeline.jsonl"), JSON.stringify(entry) + "\n", "utf8");
  }

  async readTimeline(sessionId: string): Promise<TimelineEntry[]> {
    const dir = await this.resolveSessionDir(sessionId);
    if (!dir) return [];
    try {
      const raw = await readFile(join(dir, "timeline.jsonl"), "utf8");
      return raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as TimelineEntry);
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") return [];
      throw err;
    }
  }

  async readHitches(sessionId: string): Promise<HitchesDocument | null> {
    const dir = await this.resolveSessionDir(sessionId);
    if (!dir) return null;
    return readJsonFile<HitchesDocument>(join(dir, "hitches.json"));
  }

  async writeHitches(sessionId: string, doc: HitchesDocument): Promise<void> {
    const dir = (await this.resolveSessionDir(sessionId)) ?? this.sessionDir(sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "hitches.json"), JSON.stringify(doc, null, 2) + "\n", "utf8");
  }

  async readSummary(sessionId: string): Promise<SessionSummary | null> {
    const dir = await this.resolveSessionDir(sessionId);
    if (!dir) return null;
    return readJsonFile<SessionSummary>(join(dir, "summary.json"));
  }

  async writeSummary(sessionId: string, summary: SessionSummary): Promise<void> {
    const dir = (await this.resolveSessionDir(sessionId)) ?? this.sessionDir(sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  }

  async saveCaptureHtml(sessionId: string, hitchId: string, html: string): Promise<string> {
    const sessionPath = (await this.resolveSessionDir(sessionId)) ?? this.sessionDir(sessionId);
    const dir = join(sessionPath, "captures");
    await mkdir(dir, { recursive: true });
    this.dirCache.set(sessionId, sessionPath);
    const relativePath = `captures/${hitchId}.html`;
    await writeFile(join(dir, `${hitchId}.html`), html, "utf8");
    return relativePath;
  }

  async moveSession(
    sessionId: string,
    experienceSlug: string,
    placeSlug: string,
  ): Promise<string> {
    const expSlug = slugifyLabel(experienceSlug);
    const plSlug = slugifyLabel(placeSlug);
    const currentDir = await this.resolveSessionDir(sessionId);
    if (!currentDir) {
      throw new Error(`Session '${sessionId}' not found in ${this.rootDir}`);
    }

    const parentDir = this.placeDir(expSlug, plSlug);
    const targetDir = join(parentDir, sessionId);
    if (currentDir !== targetDir) {
      await mkdir(parentDir, { recursive: true });
      await rename(currentDir, targetDir);
      this.dirCache.set(sessionId, targetDir);
    }

    const meta = await readJsonFile<SessionMeta>(join(targetDir, "meta.json"));
    if (meta) {
      meta.experience = expSlug;
      meta.place = plSlug;
      await writeFile(join(targetDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
    }
    return targetDir;
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const dir = await this.resolveSessionDir(sessionId);
    if (!dir) return false;
    await rm(dir, { recursive: true, force: true });
    this.dirCache.delete(sessionId);
    return true;
  }

  async saveAssetCensus(sessionId: string, doc: AssetCensusDocument): Promise<void> {
    const dir = (await this.resolveSessionDir(sessionId)) ?? this.sessionDir(sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "asset-census.json"), JSON.stringify(doc, null, 2) + "\n", "utf8");
  }

  async findPlaceByPlaceId(
    placeId: string,
  ): Promise<{ experience: string; place: string } | null> {
    const target = placeId.trim();
    if (!target || target === "0") return null;
    const experiences = await this.listExperiences();
    for (const exp of experiences) {
      for (const pl of exp.places) {
        if (pl.placeId && String(pl.placeId).trim() === target) {
          return { experience: exp.slug, place: pl.slug };
        }
      }
    }
    return null;
  }

  async readAssetCensus(sessionId: string): Promise<AssetCensusDocument | null> {
    const dir = await this.resolveSessionDir(sessionId);
    if (!dir) return null;
    return readJsonFile<AssetCensusDocument>(join(dir, "asset-census.json"));
  }

  private async toListEntry(
    dir: string,
    meta: SessionMeta,
    fallbackExp: string,
    fallbackPlace: string,
  ): Promise<SessionListEntry> {
    this.dirCache.set(meta.sessionId, dir);
    const summary = await readJsonFile<SessionSummary>(join(dir, "summary.json"));
    return {
      sessionId: meta.sessionId,
      role: meta.role ?? "client",
      experience: meta.experience || fallbackExp,
      place: meta.place || fallbackPlace,
      startedAt: meta.startedAt,
      endedAt: meta.endedAt,
      adapter: meta.adapter,
      deviceModel: meta.device.model,
      tags: meta.tags,
      flags: meta.flags,
      fpsAvg: summary?.fps.avg ?? null,
      hitchesCaptured: summary?.jank.hitchesCaptured ?? null,
      avgGpuMs: summary?.profilerTotals.avgGpuMs ?? null,
    };
  }

  async listSessions(options: ListSessionsOptions = {}): Promise<SessionListEntry[]> {
    let topEntries: string[];
    try {
      topEntries = await readdir(this.rootDir);
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") return [];
      throw err;
    }

    const sessions: SessionListEntry[] = [];
    for (const top of topEntries) {
      const topPath = join(this.rootDir, top);
      if (!(await isDirectory(topPath))) continue;

      // Legacy flat session directly under sessions/
      const flatMeta = await readJsonFile<SessionMeta>(join(topPath, "meta.json"));
      if (flatMeta) {
        const entry = await this.toListEntry(topPath, flatMeta, DEFAULT_EXPERIENCE, DEFAULT_PLACE);
        sessions.push(entry);
        continue;
      }

      // Nested layout: sessions/<experience>/<place>/<sessionId>/
      let placeDirs: string[];
      try {
        placeDirs = await readdir(topPath);
      } catch {
        continue;
      }
      for (const place of placeDirs) {
        const placePath = join(topPath, place);
        if (!(await isDirectory(placePath))) continue;
        let sessionDirs: string[];
        try {
          sessionDirs = await readdir(placePath);
        } catch {
          continue;
        }
        for (const sess of sessionDirs) {
          const sessPath = join(placePath, sess);
          if (!(await isDirectory(sessPath))) continue;
          const nestedMeta = await readJsonFile<SessionMeta>(join(sessPath, "meta.json"));
          if (!nestedMeta) continue;
          sessions.push(await this.toListEntry(sessPath, nestedMeta, top, place));
        }
      }
    }

    const filtered = sessions.filter((s) => {
      if (options.experience && s.experience !== slugifyLabel(options.experience)) return false;
      if (options.place && s.place !== slugifyLabel(options.place)) return false;
      if (options.tag && !s.tags.includes(options.tag)) return false;
      return true;
    });

    filtered.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    if (options.limit && options.limit > 0) {
      return filtered.slice(0, options.limit);
    }
    return filtered;
  }

  async listExperiences(): Promise<ExperienceSummaryView[]> {
    const allSessions = await this.listSessions();
    const expMap = new Map<string, ExperienceConfig>();

    try {
      const topEntries = await readdir(this.rootDir);
      for (const top of topEntries) {
        const topPath = join(this.rootDir, top);
        if (!(await isDirectory(topPath))) continue;
        const cfg = await readJsonFile<ExperienceConfig>(join(topPath, "experience.json"));
        if (cfg) {
          expMap.set(cfg.slug, cfg);
        }
      }
    } catch {
      // sessions/ may not exist yet
    }

    // Ensure every experience/place seen in sessions appears in the tree
    for (const sess of allSessions) {
      let exp = expMap.get(sess.experience);
      if (!exp) {
        exp = {
          schemaVersion: SCHEMA_VERSION,
          slug: sess.experience,
          name: sess.experience === DEFAULT_EXPERIENCE ? "Unassigned" : sess.experience,
          universeId: null,
          createdAt: sess.startedAt,
          places: {},
        };
        expMap.set(sess.experience, exp);
      }
      if (!exp.places[sess.place]) {
        exp.places[sess.place] = {
          slug: sess.place,
          name: sess.place === DEFAULT_PLACE ? "Default" : sess.place,
          placeId: null,
          defaults: {},
        };
      }
    }

    const views: ExperienceSummaryView[] = [];
    for (const exp of expMap.values()) {
      const expSessions = allSessions.filter((s) => s.experience === exp.slug);
      const places: PlaceSummaryView[] = Object.values(exp.places).map((p) => {
        const placeSessions = expSessions.filter((s) => s.place === p.slug);
        const latest = placeSessions[0] ?? null;
        return {
          ...p,
          sessionCount: placeSessions.length,
          latestSessionId: latest?.sessionId ?? null,
          latestFpsAvg: latest?.fpsAvg ?? null,
          latestGpuMs: latest?.avgGpuMs ?? null,
          latestHitches: latest?.hitchesCaptured ?? null,
        };
      });
      places.sort((a, b) => a.name.localeCompare(b.name));
      views.push({
        slug: exp.slug,
        name: exp.name,
        universeId: exp.universeId ?? null,
        createdAt: exp.createdAt,
        sessionCount: expSessions.length,
        places,
      });
    }

    views.sort((a, b) => {
      if (a.slug === DEFAULT_EXPERIENCE) return 1;
      if (b.slug === DEFAULT_EXPERIENCE) return -1;
      return a.name.localeCompare(b.name);
    });
    return views;
  }
}
