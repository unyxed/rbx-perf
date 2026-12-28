import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearPlaceResolverCache, resolveAndRegisterPlace } from "../src/core/roblox-place-resolver.js";
import { SessionStore } from "../src/core/session-store.js";
import { SCHEMA_VERSION } from "../src/core/types.js";

describe("SessionStore Experience -> Place -> Session hierarchy", () => {
  let tempDir: string;
  let store: SessionStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-hier-"));
    store = new SessionStore(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("creates experiences, places with defaults, and nested sessions", async () => {
    const exp = await store.upsertExperience({ name: "Sail Me!", universeId: "10335163811" });
    expect(exp.slug).toBe("sail-me");

    const place = await store.upsertPlace("sail-me", {
      name: "Blue Horizon Arena",
      placeId: "119691071998108",
      defaults: { graphics: "5", graphicsMode: "manual", hitchMs: 40, frames: 60, video: true },
    });
    expect(place.slug).toBe("blue-horizon-arena");

    const dir = await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId: "20261227-150000_arena-run",
      experience: "sail-me",
      place: "blue-horizon-arena",
      startedAt: "2026-12-27T15:00:00.000Z",
      endedAt: null,
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: "surfaceflinger-latency",
      videoEnabled: true,
      estimatedVideoOffsetMs: 60,
      tags: ["arena"],
      flags: { graphics: "5" },
      note: null,
      config: { hitchMs: 40, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });

    expect(dir).toBe(join(tempDir, "sail-me", "blue-horizon-arena", "20261227-150000_arena-run"));
    expect(existsSync(join(dir, "meta.json"))).toBe(true);

    // Resolve by bare sessionId without knowing experience/place
    const resolved = await store.resolveSessionDir("20261227-150000_arena-run");
    expect(resolved).toBe(dir);

    const byExp = await store.listSessions({ experience: "sail-me", place: "blue-horizon-arena" });
    expect(byExp).toHaveLength(1);
    expect(await store.listSessions({ experience: "other-game" })).toHaveLength(0);

    const tree = await store.listExperiences();
    expect(tree).toHaveLength(1);
    expect(tree[0]?.name).toBe("Sail Me!");
    expect(tree[0]?.places[0]?.sessionCount).toBe(1);
    expect(tree[0]?.places[0]?.defaults.hitchMs).toBe(40);

    // Delete cleanly
    expect(await store.deleteSession("20261227-150000_arena-run")).toBe(true);
    expect(await store.listSessions()).toHaveLength(0);
  });

  it("reads legacy flat sessions as unassigned / default seamlessly", async () => {
    const legacyDir = join(tempDir, "20261227-120000_legacy");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "meta.json"),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        sessionId: "20261227-120000_legacy",
        startedAt: "2026-12-27T12:00:00.000Z",
        endedAt: null,
        adapter: "android-usb",
        mode: "zero-code",
        device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
        frameSource: null,
        videoEnabled: false,
        estimatedVideoOffsetMs: null,
        tags: [],
        flags: {},
        note: null,
        config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
        parser: { name: "libmp", version: "1.1" },
      }),
    );

    const all = await store.listSessions();
    expect(all).toHaveLength(1);
    expect(all[0]?.experience).toBe("unassigned");
    expect(all[0]?.place).toBe("default");

    const tree = await store.listExperiences();
    expect(tree[0]?.slug).toBe("unassigned");
    expect(tree[0]?.places[0]?.slug).toBe("default");
  });

  it("resolves placeId via API, creates Experience/Place, and moves unassigned sessions", async () => {
    clearPlaceResolverCache();
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/universes/v1/places/139723923440999/universe")) {
        return new Response(JSON.stringify({ universeId: 10335163811 }), { status: 200 });
      }
      if (url.includes("/v2/assets/139723923440999/details")) {
        return new Response(JSON.stringify({ Name: "Main.Christmas" }), { status: 200 });
      }
      if (url.includes("/v1/games?universeIds=10335163811")) {
        return new Response(JSON.stringify({ data: [{ id: 10335163811, name: "Sail Me!" }] }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const sessionId = "2026-12-28_13-59_move-me";
    await store.createSession({
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      startedAt: "2026-12-28T13:59:00.000Z",
      endedAt: null,
      adapter: "android-usb",
      mode: "zero-code",
      device: { id: "D1", manufacturer: "samsung", model: "SM-A336E", androidVersion: "16", ramMb: 7399, refreshRateHz: 90, soc: "s5e8825" },
      frameSource: null,
      videoEnabled: false,
      estimatedVideoOffsetMs: null,
      tags: [],
      flags: { placeId: "139723923440999" },
      note: null,
      config: { hitchMs: 45, relativeSpike: 2, cooldownMs: 4000, captureFrames: 60 },
      parser: { name: "libmp", version: "1.1" },
    });

    const resolved = await resolveAndRegisterPlace(store, "139723923440999", mockFetch);
    expect(resolved).toEqual({
      experience: "sail-me",
      place: "main-christmas",
      experienceName: "Sail Me!",
      placeName: "Main.Christmas",
      universeId: "10335163811",
    });

    const movedDir = await store.moveSession(sessionId, resolved!.experience, resolved!.place);
    expect(movedDir).toBe(join(tempDir, "sail-me", "main-christmas", sessionId));
    expect((await store.readMeta(sessionId))?.experience).toBe("sail-me");
    expect((await store.readMeta(sessionId))?.place).toBe("main-christmas");
    expect(await store.resolveSessionDir(sessionId)).toBe(movedDir);
  });
});
