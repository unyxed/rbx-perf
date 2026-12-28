import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { slugifyLabel } from "./session-store.js";
import type { BudgetPreset } from "./types.js";

export const DEFAULT_PRESET_SLUG = "low-end-mobile";

export const BUILTIN_PRESETS: BudgetPreset[] = [
  {
    slug: "low-end-mobile",
    name: "Low-End Mobile (30 FPS)",
    description: "Baseline budget for 2–4 GB Android phones and older tablets.",
    builtin: true,
    minFpsAvg: 30,
    minFpsLow1Pct: 20,
    maxGpuMs: 22,
    maxHitchMs: 60,
    maxHitchesPerMin: 4,
    maxTempC: 40,
    scopeBudgets: {
      ShadowMapSystem: 3.5,
      updateInvalidatedFastClusters: 4,
      Replicator_ProcessPackets: 12,
      lightingUpdateChunkLocal: 5,
    },
  },
  {
    slug: "mid-range-60fps",
    name: "Mid-Range Mobile (60 FPS)",
    description: "Smooth 60 FPS target for mid-tier Android and modern iOS devices.",
    builtin: true,
    minFpsAvg: 55,
    minFpsLow1Pct: 40,
    maxGpuMs: 14,
    maxHitchMs: 35,
    maxHitchesPerMin: 2,
    maxTempC: 39,
    scopeBudgets: {
      ShadowMapSystem: 2.5,
      updateInvalidatedFastClusters: 3,
      Replicator_ProcessPackets: 8,
      lightingUpdateChunkLocal: 3.5,
    },
  },
  {
    slug: "strict-60fps",
    name: "Strict 60 FPS",
    description: "Tight competitive frame-pacing budget with minimal stutter tolerance.",
    builtin: true,
    minFpsAvg: 58,
    minFpsLow1Pct: 50,
    maxGpuMs: 12,
    maxHitchMs: 25,
    maxHitchesPerMin: 1,
    maxTempC: 38,
    scopeBudgets: {
      ShadowMapSystem: 2,
      updateInvalidatedFastClusters: 2.5,
      Replicator_ProcessPackets: 6,
      lightingUpdateChunkLocal: 3,
    },
  },
  {
    slug: "server-60hz",
    name: "Server (60 Hz Heartbeat)",
    description: "Server-side budget for full match servers (no GPU budget).",
    builtin: true,
    minFpsAvg: 55,
    minFpsLow1Pct: 45,
    maxGpuMs: 0,
    maxHitchMs: 25,
    maxHitchesPerMin: 2,
    maxTempC: 99,
    scopeBudgets: {
      Replicator_ProcessPackets: 8,
      physicsStepped: 6,
      WaitingHybridScriptsJob: 5,
    },
  },
];

export interface UpsertPresetInput {
  slug?: string;
  name: string;
  description?: string;
  minFpsAvg: number;
  minFpsLow1Pct: number;
  maxGpuMs: number;
  maxHitchMs: number;
  maxHitchesPerMin?: number;
  maxTempC?: number;
  scopeBudgets?: Record<string, number>;
}

export class PresetStore {
  private readonly filePath: string;

  constructor(private readonly rootDir: string) {
    this.filePath = join(rootDir, "presets.json");
  }

  private async readCustom(): Promise<BudgetPreset[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as BudgetPreset[];
      if (!Array.isArray(parsed)) return [];
      return parsed.map((p) => ({ ...p, builtin: false }));
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") return [];
      throw err;
    }
  }

  private async writeCustom(presets: BudgetPreset[]): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    await writeFile(this.filePath, JSON.stringify(presets, null, 2) + "\n", "utf8");
  }

  async listPresets(): Promise<BudgetPreset[]> {
    const custom = await this.readCustom();
    return [...BUILTIN_PRESETS.map((p) => ({ ...p, scopeBudgets: { ...p.scopeBudgets } })), ...custom];
  }

  async getPreset(slug?: string): Promise<BudgetPreset> {
    const target = slug ? slugifyLabel(slug) : DEFAULT_PRESET_SLUG;
    const all = await this.listPresets();
    const found = all.find((p) => p.slug === target);
    if (!found) {
      throw new Error(`Budget preset '${slug}' not found.`);
    }
    return found;
  }

  async upsertPreset(input: UpsertPresetInput): Promise<BudgetPreset> {
    const slug = slugifyLabel(input.slug || input.name);
    if (BUILTIN_PRESETS.some((b) => b.slug === slug)) {
      throw new Error(`Cannot overwrite built-in preset '${slug}'. Choose a different name.`);
    }

    const custom = await this.readCustom();
    const next: BudgetPreset = {
      slug,
      name: input.name.trim() || slug,
      description: input.description?.trim() || "Custom performance budget preset.",
      builtin: false,
      minFpsAvg: input.minFpsAvg,
      minFpsLow1Pct: input.minFpsLow1Pct,
      maxGpuMs: input.maxGpuMs,
      maxHitchMs: input.maxHitchMs,
      maxHitchesPerMin: input.maxHitchesPerMin ?? 3,
      maxTempC: input.maxTempC ?? 40,
      scopeBudgets: input.scopeBudgets ?? {},
    };

    const idx = custom.findIndex((p) => p.slug === slug);
    if (idx >= 0) {
      custom[idx] = next;
    } else {
      custom.push(next);
    }
    await this.writeCustom(custom);
    return next;
  }

  async deletePreset(slug: string): Promise<boolean> {
    const normalized = slugifyLabel(slug);
    if (BUILTIN_PRESETS.some((b) => b.slug === normalized)) {
      throw new Error(`Cannot delete built-in preset '${normalized}'.`);
    }
    const custom = await this.readCustom();
    const filtered = custom.filter((p) => p.slug !== normalized);
    if (filtered.length === custom.length) return false;
    await this.writeCustom(filtered);
    return true;
  }
}
