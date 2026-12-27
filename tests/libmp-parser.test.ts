import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isIdleOrWaitScope, LibMpParser } from "../src/parsers/libmp-parser.js";

describe("LibMpParser", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-libmp-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reports vendored LibMP 1.1 runtime as available", async () => {
    const parser = new LibMpParser();
    expect(await parser.isAvailable()).toBe(true);
  });

  it("classifies idle/wait scopes accurately", () => {
    expect(isIdleOrWaitScope("waitOnGpu")).toBe(true);
    expect(isIdleOrWaitScope("WaitingHybridScriptsJob")).toBe(true);
    expect(isIdleOrWaitScope("Idle")).toBe(true);
    expect(isIdleOrWaitScope("ShadowMapSystem::updatePerform")).toBe(false);
    expect(isIdleOrWaitScope("Replicator_ProcessPackets")).toBe(false);
  });

  it("rejects invalid non-LibMP files cleanly", async () => {
    const badPath = join(tempDir, "invalid.html");
    await writeFile(badPath, "<html><body>not a dump</body></html>", "utf8");
    const parser = new LibMpParser();
    await expect(parser.parse(badPath)).rejects.toThrow();
  });

  const realDump = resolve("sessions/20261227-122047_validation/captures/hitch_0001.html");
  it.skipIf(!existsSync(realDump))(
    "decodes the real captured Galaxy A33 LibMP 1.1 dump accurately",
    async () => {
      const parser = new LibMpParser();
      const parsed = await parser.parse(realDump, { topScopes: 5 });
      expect(parsed.parserName).toBe("libmp");
      expect(parsed.frameCount).toBeGreaterThan(10);
      expect(parsed.peakFrame).not.toBeNull();
      expect(parsed.peakFrame!.totalMs).toBeGreaterThan(0);
      expect(parsed.peakFrame!.topScopes.length).toBeGreaterThan(0);
    },
  );
});
