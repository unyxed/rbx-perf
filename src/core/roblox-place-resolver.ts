import type { SessionStore } from "./session-store.js";

export interface ResolvedPlaceInfo {
  experience: string;
  place: string;
  experienceName: string;
  placeName: string;
  universeId: string | null;
}

const memoryCache = new Map<string, ResolvedPlaceInfo>();

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs = 4000,
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves a Roblox PlaceId to its Experience (Universe) and Place display names
 * via Roblox's public APIs, auto-registers both in SessionStore, and caches locally.
 * Always fails gracefully to `null` when offline or unreachable.
 */
export async function resolveAndRegisterPlace(
  store: SessionStore,
  rawPlaceId: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedPlaceInfo | null> {
  const placeId = rawPlaceId ? String(rawPlaceId).trim() : "";
  if (!placeId || placeId === "0") return null;

  // 1. Check local SessionStore first (works offline and preserves user renames)
  const localMatch = await store.findPlaceByPlaceId(placeId);
  if (localMatch) {
    const expCfg = await store.readExperienceConfig(localMatch.experience);
    const placeCfg = expCfg?.places[localMatch.place];
    return {
      experience: localMatch.experience,
      place: localMatch.place,
      experienceName: expCfg?.name ?? localMatch.experience,
      placeName: placeCfg?.name ?? localMatch.place,
      universeId: expCfg?.universeId ?? null,
    };
  }

  // 2. Check in-process cache
  const cached = memoryCache.get(placeId);
  if (cached) {
    const exp = await store.upsertExperience({
      slug: cached.experience,
      name: cached.experienceName,
      universeId: cached.universeId,
    });
    const pl = await store.upsertPlace(exp.slug, {
      slug: cached.place,
      name: cached.placeName,
      placeId,
    });
    return {
      experience: exp.slug,
      place: pl.slug,
      experienceName: exp.name,
      placeName: pl.name,
      universeId: exp.universeId ?? null,
    };
  }

  // 3. Query public unauthenticated Roblox endpoints in parallel
  const [universeJson, assetJson] = await Promise.all([
    fetchJsonWithTimeout(
      fetchImpl,
      `https://apis.roblox.com/universes/v1/places/${encodeURIComponent(placeId)}/universe`,
    ),
    fetchJsonWithTimeout(
      fetchImpl,
      `https://economy.roblox.com/v2/assets/${encodeURIComponent(placeId)}/details`,
    ),
  ]);

  const universeId =
    universeJson?.universeId !== undefined && universeJson?.universeId !== null
      ? String(universeJson.universeId)
      : null;
  const placeName =
    typeof assetJson?.Name === "string" && assetJson.Name.trim().length > 0
      ? assetJson.Name.trim()
      : null;

  let experienceName: string | null = null;
  if (universeId) {
    const gamesJson = await fetchJsonWithTimeout(
      fetchImpl,
      `https://games.roblox.com/v1/games?universeIds=${encodeURIComponent(universeId)}`,
    );
    const data = Array.isArray(gamesJson?.data)
      ? (gamesJson.data as Array<Record<string, unknown>>)
      : [];
    const first = data[0];
    if (typeof first?.name === "string" && first.name.trim().length > 0) {
      experienceName = first.name.trim();
    }
  }

  if (!experienceName && !placeName) {
    return null;
  }

  const finalExpName = experienceName ?? placeName!;
  const finalPlaceName = placeName ?? `Place ${placeId}`;

  const exp = await store.upsertExperience({
    name: finalExpName,
    universeId,
  });
  const pl = await store.upsertPlace(exp.slug, {
    name: finalPlaceName,
    placeId,
  });

  const resolved: ResolvedPlaceInfo = {
    experience: exp.slug,
    place: pl.slug,
    experienceName: exp.name,
    placeName: pl.name,
    universeId: exp.universeId ?? null,
  };
  memoryCache.set(placeId, resolved);
  return resolved;
}

export function clearPlaceResolverCache(): void {
  memoryCache.clear();
}
