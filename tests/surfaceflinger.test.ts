import { describe, expect, it } from "vitest";
import {
  buildSurfaceFlingerLatencyShellCommand,
  findRobloxBlastLayer,
  parseSurfaceFlingerLatency,
} from "../src/adapters/android-usb/surfaceflinger.js";

describe("SurfaceFlinger Android 16 helpers", () => {
  it("finds the Roblox BLAST layer and preserves the required hex prefix", () => {
    const listOutput = [
      "RequestedLayerState{Background for d2f83cd SurfaceView[com.roblox.client/com.roblox.client.ActivityNativeMain]@0#181930 parentId=181928 relativeParentId=181924 z=-2147483648}",
      "RequestedLayerState{d2f83cd SurfaceView[com.roblox.client/com.roblox.client.ActivityNativeMain]@0#181928 parentId=181927 relativeParentId=181924 z=-2}",
      "RequestedLayerState{d2f83cd SurfaceView[com.roblox.client/com.roblox.client.ActivityNativeMain]@0(BLAST)#181929 parentId=181928}",
      "RequestedLayerState{com.roblox.client/com.roblox.client.ActivityNativeMain$_18894#181924 parentId=181923}",
    ].join("\r\n");

    const layer = findRobloxBlastLayer(listOutput);
    expect(layer).toBe(
      "d2f83cd SurfaceView[com.roblox.client/com.roblox.client.ActivityNativeMain]@0(BLAST)#181929",
    );
    expect(buildSurfaceFlingerLatencyShellCommand(layer!)).toBe(
      'dumpsys SurfaceFlinger --latency "d2f83cd SurfaceView[com.roblox.client/com.roblox.client.ActivityNativeMain]@0(BLAST)#181929"',
    );
  });

  it("supports legacy bare SurfaceView BLAST lines", () => {
    const listOutput =
      "SurfaceView[com.roblox.client/com.roblox.client.ActivityNativeMain](BLAST)#42\n";
    expect(findRobloxBlastLayer(listOutput)).toBe(
      "SurfaceView[com.roblox.client/com.roblox.client.ActivityNativeMain](BLAST)#42",
    );
  });

  it("returns null when Roblox layer is absent", () => {
    expect(findRobloxBlastLayer("RequestedLayerState{StatusBar#12 parentId=1}\n")).toBeNull();
  });

  it("parses 3-column nanosecond timestamps, filters INT64_MAX, and computes FPS/jank", () => {
    const output = [
      "11111111",
      "100000000\t100000000\t100000000",
      "124000000\t124000000\t124000000", // +24 ms
      "148000000\t148000000\t148000000", // +24 ms
      "208000000\t208000000\t208000000", // +60 ms (jank)
      "358000000\t358000000\t358000000", // +150 ms (bigJank)
      "9223372036854775807\t9223372036854775807\t9223372036854775807", // pending frame
    ].join("\r\n");

    const parsed = parseSurfaceFlingerLatency(output);
    expect(parsed.refreshPeriodMs).toBe(11.11);
    expect(parsed.frameDtsMs).toEqual([24, 24, 60, 150]);
    expect(parsed.frameMsMax).toBe(150);
    expect(parsed.jank).toBe(2);
    expect(parsed.bigJank).toBe(1);
    expect(parsed.newestPresentNs).toBe(358000000n);

    // Second poll with same buffer deduplicates completely
    const second = parseSurfaceFlingerLatency(output, parsed.newestPresentNs!);
    expect(second.frameDtsMs).toEqual([]);
    expect(second.fps).toBeNull();
  });
});
