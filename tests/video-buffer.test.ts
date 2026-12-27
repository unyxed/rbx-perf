import { describe, expect, it } from "vitest";
import { buildFfmpegSliceArgs, buildScrcpyArgs } from "../src/adapters/android-usb/video-buffer.js";

describe("ScrcpyVideoBuffer command builders (regression)", () => {
  it("writes directly to a real MKV file path and never passes --record=-", () => {
    const args = buildScrcpyArgs("RFCW10HD25J", "/tmp/rbx-perf-video/rolling.mkv");
    expect(args).not.toContain("--record=-");
    expect(args).toContain("--record=/tmp/rbx-perf-video/rolling.mkv");
    expect(args).toContain("--record-format=mkv");
    expect(args).toContain("--no-playback");
    expect(args).toContain("--no-audio");
  });

  it("builds fast stream-copy ffmpeg slice arguments", () => {
    const args = buildFfmpegSliceArgs("/tmp/rolling.mkv", 12.345, 6, "/tmp/hitch_0001.mp4");
    expect(args).toEqual([
      "-y",
      "-loglevel",
      "error",
      "-ss",
      "12.35",
      "-t",
      "6",
      "-i",
      "/tmp/rolling.mkv",
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      "/tmp/hitch_0001.mp4",
    ]);
  });

  it("clamps negative offsets to 0", () => {
    const args = buildFfmpegSliceArgs("/tmp/rolling.mkv", -3.2, 6, "/tmp/out.mp4");
    expect(args[args.indexOf("-ss") + 1]).toBe("0");
  });
});
