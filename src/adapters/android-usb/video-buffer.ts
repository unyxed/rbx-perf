import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../../core/types.js";

/**
 * Pure helper for building cross-platform scrcpy recording arguments.
 * Records directly to a real MKV file path instead of `--record=-` (which
 * scrcpy 5.x treats as a literal filename rather than stdout).
 */
export function buildScrcpyArgs(serial: string, recordPath: string): string[] {
  return [
    "--serial",
    serial,
    "--no-playback",
    "--no-audio",
    "--max-fps=60",
    "--record-format=mkv",
    `--record=${recordPath}`,
  ];
}

/**
 * Pure helper for building stream-copy ffmpeg slice arguments.
 */
export function buildFfmpegSliceArgs(
  inputPath: string,
  offsetSec: number,
  durationSec: number,
  outPath: string,
): string[] {
  const safeOffset = Math.max(0, Number(offsetSec.toFixed(2)));
  const safeDuration = Math.max(0.5, Number(durationSec.toFixed(2)));
  return [
    "-y",
    "-loglevel",
    "error",
    "-ss",
    String(safeOffset),
    "-t",
    String(safeDuration),
    "-i",
    inputPath,
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    outPath,
  ];
}

export class ScrcpyVideoBuffer {
  private tempDir: string | null = null;
  private recordPath: string | null = null;
  private scrcpyProc: ChildProcess | null = null;
  private startEpochMs = 0;
  private active = false;

  constructor(private readonly runner: CommandRunner) {}

  isActive(): boolean {
    return this.active;
  }

  async start(serial: string): Promise<void> {
    if (this.active) return;

    this.tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-video-"));
    this.recordPath = join(this.tempDir, "rolling.mkv");
    this.startEpochMs = Date.now();

    this.scrcpyProc = spawn("scrcpy", buildScrcpyArgs(serial, this.recordPath), {
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });

    this.scrcpyProc.on("error", () => {
      this.active = false;
    });
    this.scrcpyProc.on("exit", () => {
      this.active = false;
    });

    this.active = true;
  }

  async sliceClip(
    eventTimeEpochMs: number,
    preMs: number,
    postMs: number,
    outPath: string,
  ): Promise<boolean> {
    if (!this.recordPath || !existsSync(this.recordPath)) return false;

    const waitMs = eventTimeEpochMs + postMs - Date.now();
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 4000)));
    }

    const offsetSec = Math.max(0, (eventTimeEpochMs - this.startEpochMs - preMs) / 1000);
    const durationSec = (preMs + postMs) / 1000;

    const res = await this.runner.run(
      "ffmpeg",
      buildFfmpegSliceArgs(this.recordPath, offsetSec, durationSec, outPath),
      { timeoutMs: 15_000 },
    );
    return res.exitCode === 0;
  }

  async stop(): Promise<void> {
    this.active = false;
    if (this.scrcpyProc) {
      const proc = this.scrcpyProc;
      this.scrcpyProc = null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill("SIGINT");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    if (this.tempDir) {
      const dir = this.tempDir;
      this.tempDir = null;
      this.recordPath = null;
      await rm(dir, { recursive: true, force: true });
    }
  }
}
