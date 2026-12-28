import { join } from "node:path";
import type { ParserRegistry } from "../parsers/dump-parser.js";
import type { SessionStore } from "./session-store.js";
import type {
  AssetCensusDocument,
  MemoryDiffReport,
  MemoryDiffRow,
  MemorySnapshot,
} from "./types.js";
import { SCHEMA_VERSION } from "./types.js";

export interface RamGauge {
  tierMb: number;
  label: string;
  usedPct: number;
  status: "safe" | "warn" | "danger";
}

export interface SessionMemoryView {
  schemaVersion: string;
  sessionId: string;
  role: "client" | "server";
  hitchId: string;
  memory: MemorySnapshot;
  ramGauges: RamGauge[];
  assetCensus: AssetCensusDocument | null;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function diffOrNull(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  return round2(b - a);
}

export function buildRamGauges(gameAppEstimatedMb: number | null): RamGauge[] {
  if (gameAppEstimatedMb === null) return [];
  const tiers = [
    { tierMb: 2048, label: "2 GB Phone" },
    { tierMb: 3072, label: "3 GB Phone" },
    { tierMb: 4096, label: "4 GB Phone" },
  ];
  return tiers.map(({ tierMb, label }) => {
    const usedPct = round2((gameAppEstimatedMb / tierMb) * 100);
    const status: RamGauge["status"] =
      usedPct >= 65 ? "danger" : usedPct >= 45 ? "warn" : "safe";
    return { tierMb, label, usedPct, status };
  });
}

export async function getSessionMemory(
  store: SessionStore,
  parserRegistry: ParserRegistry,
  sessionId: string,
): Promise<SessionMemoryView> {
  const meta = await store.readMeta(sessionId);
  if (!meta) {
    throw new Error(`Session '${sessionId}' not found in ${store.rootDir}`);
  }

  const hitchesDoc = await store.readHitches(sessionId);
  const hitches = hitchesDoc?.hitches ?? [];
  const lastHitch = hitches[hitches.length - 1];
  if (!lastHitch) {
    throw new Error(`Session '${sessionId}' has no captured HTML dumps yet.`);
  }

  const sessionPath = (await store.resolveSessionDir(sessionId)) ?? store.sessionDir(sessionId);
  const fullDumpPath = join(sessionPath, lastHitch.dumpPath);
  const parsed = await parserRegistry.parseBest(fullDumpPath);

  if (!parsed.memory) {
    throw new Error(
      `Parser '${parsed.parserName}' did not return memory counters for '${sessionId}'. Ensure the capture is a LibMP 1.1 dump.`,
    );
  }

  const assetCensus = await store.readAssetCensus(sessionId);

  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    role: meta.role ?? "client",
    hitchId: lastHitch.hitchId,
    memory: parsed.memory,
    ramGauges: buildRamGauges(parsed.memory.gameAppEstimatedMb),
    assetCensus,
  };
}

export function compareMemorySnapshots(
  baselineId: string,
  baseline: MemorySnapshot,
  candidateId: string,
  candidate: MemorySnapshot,
): MemoryDiffReport {
  const baseCats = new Map(baseline.categories.map((c) => [c.path, c]));
  const candCats = new Map(candidate.categories.map((c) => [c.path, c]));
  const allPaths = new Set([...baseCats.keys(), ...candCats.keys()]);

  const categoryChanges: MemoryDiffRow[] = [...allPaths]
    .map((path) => {
      const b = baseCats.get(path);
      const c = candCats.get(path);
      const baselineMb = b?.mb ?? 0;
      const candidateMb = c?.mb ?? 0;
      const deltaMb = round2(candidateMb - baselineMb);
      const deltaPct = baselineMb > 0 ? round2((deltaMb / baselineMb) * 100) : null;
      return {
        path,
        label: c?.label ?? b?.label ?? path,
        baselineMb,
        candidateMb,
        deltaMb,
        deltaPct,
      };
    })
    .filter((row) => Math.abs(row.deltaMb) >= 0.1)
    .sort((a, b) => Math.abs(b.deltaMb) - Math.abs(a.deltaMb));

  const deltas = {
    processUsedMb: diffOrNull(baseline.processUsedMb, candidate.processUsedMb),
    gpuTotalMb: diffOrNull(baseline.gpuTotalMb, candidate.gpuTotalMb),
    experienceScriptMb: diffOrNull(baseline.experienceScriptMb, candidate.experienceScriptMb),
    instanceCount: diffOrNull(baseline.instanceCount, candidate.instanceCount),
    partCount: diffOrNull(baseline.partCount, candidate.partCount),
  };

  const reasons: string[] = [];
  let verdict: MemoryDiffReport["verdict"] = "STABLE";

  const scriptGrowth = deltas.experienceScriptMb ?? 0;
  const instGrowth = deltas.instanceCount ?? 0;
  const procGrowth = deltas.processUsedMb ?? 0;
  const gpuGrowth = deltas.gpuTotalMb ?? 0;

  if (scriptGrowth >= 10 || (instGrowth >= 2000 && procGrowth >= 15)) {
    verdict = "LEAK_SUSPECTED";
    if (scriptGrowth >= 10) {
      reasons.push(`Your Experience Luau heap grew +${scriptGrowth} MB — check for retained tables or leaked connections.`);
    }
    if (instGrowth >= 2000) {
      reasons.push(`Instance count grew +${instGrowth} — check for un-destroyed clones or characters.`);
    }
  } else if (procGrowth >= 20 || gpuGrowth >= 20) {
    verdict = "GROWTH";
    if (procGrowth >= 20) reasons.push(`Process memory rose +${procGrowth} MB.`);
    if (gpuGrowth >= 20) reasons.push(`GPU memory rose +${gpuGrowth} MB.`);
  } else if (procGrowth <= -20 || gpuGrowth <= -20) {
    verdict = "IMPROVED";
    if (procGrowth <= -20) reasons.push(`Process memory dropped ${procGrowth} MB.`);
    if (gpuGrowth <= -20) reasons.push(`GPU memory dropped ${gpuGrowth} MB.`);
  } else {
    verdict = "STABLE";
    reasons.push("Memory stayed within normal variance (±20 MB) between the two captures.");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    baselineId,
    candidateId,
    verdict,
    reasons,
    deltas,
    categoryChanges,
  };
}

export async function diffSessionMemory(
  store: SessionStore,
  parserRegistry: ParserRegistry,
  baselineId: string,
  candidateId: string,
): Promise<MemoryDiffReport> {
  const [baseView, candView] = await Promise.all([
    getSessionMemory(store, parserRegistry, baselineId),
    getSessionMemory(store, parserRegistry, candidateId),
  ]);
  return compareMemorySnapshots(baselineId, baseView.memory, candidateId, candView.memory);
}
