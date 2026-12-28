import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { extractBeforeSentinel } from "../src/adapters/android-usb/persistent-shell.js";
import { LibMpParser } from "../src/parsers/libmp-parser.js";

describe("PersistentAdbShell helpers & LibMpParser.extractTimeline", () => {
  it("extracts command output before sentinel with CRLF normalization", () => {
    const raw = "16666666\r\n1000\t2000\t3000\r\n__RBXPERF_DONE_1__\r\n";
    expect(extractBeforeSentinel(raw, "__RBXPERF_DONE_1__")).toBe("16666666\n1000\t2000\t3000");
    expect(extractBeforeSentinel("partial output", "__RBXPERF_DONE_1__")).toBeNull();
  });

  const realDump = resolve("sessions/20261227-122047_validation/captures/hitch_0001.html");
  it.skipIf(!existsSync(realDump))(
    "extracts exact native flame-graph timeline tuples from the real Galaxy A33 LibMP 1.1 dump",
    async () => {
      const parser = new LibMpParser();
      const t0 = Date.now();
      const timeline = await parser.extractTimeline(realDump);
      const elapsedMs = Date.now() - t0;

      expect(timeline.frames.length).toBe(60);
      expect(timeline.threads.length).toBeGreaterThan(0);
      expect(timeline.timers.length).toBeGreaterThan(10);
      expect(timeline.peakFrameIndex).toBeGreaterThanOrEqual(0);
      expect(timeline.peakFrameIndex).toBeLessThan(60);
      expect(timeline.placeId).toBe("124159981366805");
      expect(elapsedMs).toBeLessThan(2000);

      // Verify span tuples are ordered and valid
      const firstThread = timeline.threads[0]!;
      expect(firstThread.spans.length).toBeGreaterThan(0);
      for (const sp of firstThread.spans.slice(0, 50)) {
        expect(sp[1]).toBeGreaterThanOrEqual(sp[0]);
        expect(sp[2]).toBeGreaterThanOrEqual(0);
        expect(sp[3]).toBeGreaterThanOrEqual(0);
        expect(sp[3]).toBeLessThan(timeline.timers.length);
      }
    },
  );
});
