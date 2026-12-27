import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../../core/types.js";

const SEGMENT_SECONDS = 2;
const RETENTION_MS = 32_000;

export class ScrcpyVideoBuffer {
  private tempDir: string | null = null;
  private scrcpyProc: ChildProcess | null = null;
  private ffmpegProc: ChildProcess | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private active = false;

  constructor(private readonly runner: CommandRunner) {}

  isActive(): boolean {
    return this.active;
  }

  async start(serial: string): Promise<void> {
    if (this.active) return;

    this.tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-video-"));
    const segmentPattern = join(this.tempDir, "seg_%05d.mkv");

    this.scrcpyProc = spawn(
      "scrcpy",
      [
        "--serial",
        serial,
        "--no-playback",
        "--no-audio",
        "--max-fps=60",
        "--record-format=mkv",
        "--record=-",
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );

    this.ffmpegProc = spawn(
      "ffmpeg",
      [
        "-loglevel",
        "error",
        "-f",
        "matroska",
        "-i",
        "pipe:0",
        "-c",
        "copy",
        "-f",
        "segment",
        "-segment_time",
        String(SEGMENT_SECONDS),
        "-reset_timestamps",
        "1",
        segmentPattern,
      ],
      { stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
    );

    if (this.scrcpyProc.stdout && this.ffmpegProc.stdin) {
      this.scrcpyProc.stdout.pipe(this.ffmpegProc.stdin);
    }

    this.scrcpyProc.on("error", () => {
      this.active = false;
    });
    this.ffmpegProc.on("error", () => {
      this.active = false;
    });

    this.active = true;
    this.pruneTimer = setInterval(() => {
      void this.pruneOldSegments();
    }, 5000);
    this.pruneTimer.unref?.();
  }

  private async pruneOldSegments(): Promise<void> {
    if (!this.tempDir) return;
    const cutoff = Date.now() - RETENTION_MS;
    try {
      const files = await readdir(this.tempDir);
      for (const file of files) {
        if (!file.endsWith(".mkv")) continue;
        const full = join(this.tempDir, file);
        const info = await stat(full);
        if (info.mtimeMs < cutoff) {
          await rm(full, { force: true });
        }
      }
    } catch {
      // Best-effort ring pruning
    }
  }

  async sliceClip(
    eventTimeEpochMs: number,
    preMs: number,
    postMs: number,
    outPath: string,
  ): Promise<boolean> {
    if (!this.tempDir || !this.active) return false;

    const waitMs = eventTimeEpochMs + postMs - Date.now();
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 4000)));
    }

    try {
      const files = (await readdir(this.tempDir))
        .filter((f) => f.endsWith(".mkv"))
        .sort();

      const startMs = eventTimeEpochMs - preMs - SEGMENT_SECONDS * 1000;
      const endMs = eventTimeEpochMs + postMs + SEGMENT_SECONDS * 1000;
      const selected: string[] = [];

      for (const file of files) {
        const full = join(this.tempDir, file);
        const info = await stat(full);
        if (info.mtimeMs >= startMs && info.mtimeMs <= endMs && info.size > 0) {
          selected.push(full);
        }
      }

      if (selected.length === 0) return false;

      const listPath = join(this.tempDir, `concat_${Date.now()}.txt`);
      const listContent = selected
        .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
        .join("\n");
      await writeFile(listPath, listContent + "\n", "utf8");

      const res = await this.runner.run(
        "ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          listPath,
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          outPath,
        ],
        { timeoutMs: 15_000 },
      );

      await rm(listPath, { force: true });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    this.active = false;
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    try {
      this.scrcpyProc?.kill("SIGTERM");
    } catch {
      // ignore
    }
    try {
      this.ffmpegProc?.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.scrcpyProc = null;
    this.ffmpegProc = null;
    if (this.tempDir) {
      const dir = this.tempDir;
      this.tempDir = null;
      await rm(dir, { recursive: true, force: true });
    }
  }
}
