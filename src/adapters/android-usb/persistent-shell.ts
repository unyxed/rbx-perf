import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

interface QueuedCommand {
  command: string;
  sentinel: string;
  resolve: (output: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Maintains a single long-lived `adb -s <serial> shell` session so high-frequency
 * reads like `SurfaceFlinger --latency` avoid spawning a new OS process every tick.
 */
export class PersistentAdbShell {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private readonly queue: QueuedCommand[] = [];
  private active: QueuedCommand | null = null;
  private closed = false;
  private seq = 0;

  constructor(
    private readonly serial: string,
    private readonly adbBinary = "adb",
  ) {}

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }
    this.closed = false;
    this.buffer = "";

    const proc = spawn(this.adbBinary, ["-s", this.serial, "shell"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      this.flushActive();
    });

    proc.on("error", (err) => {
      this.failAll(err);
      this.proc = null;
    });

    proc.on("exit", (code) => {
      if (!this.closed) {
        this.failAll(new Error(`Persistent adb shell exited unexpectedly (code=${code ?? "null"})`));
      }
      this.proc = null;
    });

    return proc;
  }

  private flushActive(): void {
    if (!this.active) return;
    const marker = `${this.active.sentinel}`;
    const idx = this.buffer.indexOf(marker);
    if (idx === -1) return;

    const output = this.buffer.slice(0, idx).trimEnd();
    const afterMarker = idx + marker.length;
    const nextNewline = this.buffer.indexOf("\n", afterMarker);
    this.buffer = nextNewline === -1 ? "" : this.buffer.slice(nextNewline + 1);

    const finished = this.active;
    this.active = null;
    clearTimeout(finished.timer);
    finished.resolve(output);
    this.pump();
  }

  private failAll(err: Error): void {
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.reject(err);
      this.active = null;
    }
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      clearTimeout(next.timer);
      next.reject(err);
    }
  }

  private pump(): void {
    if (this.active || this.queue.length === 0 || this.closed) return;
    const next = this.queue.shift()!;
    this.active = next;
    try {
      const proc = this.ensureStarted();
      proc.stdin.write(`${next.command}\necho ${next.sentinel}\n`);
    } catch (err) {
      this.active = null;
      clearTimeout(next.timer);
      next.reject(err as Error);
    }
  }

  exec(command: string, timeoutMs = 2500): Promise<string> {
    if (this.closed) {
      this.closed = false;
    }
    this.seq += 1;
    const sentinel = `__RBXPERF_DONE_${this.seq}_${Date.now()}__`;

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.active?.sentinel === sentinel) {
          this.active = null;
          reject(new Error(`Persistent adb shell timed out after ${timeoutMs}ms`));
          this.close();
          return;
        }
        const idx = this.queue.findIndex((q) => q.sentinel === sentinel);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
          reject(new Error(`Persistent adb shell command timed out in queue`));
        }
      }, timeoutMs);

      this.queue.push({ command, sentinel, resolve, reject, timer });
      this.pump();
    });
  }

  close(): void {
    this.closed = true;
    this.failAll(new Error("Persistent adb shell closed"));
    if (this.proc) {
      try {
        this.proc.stdin.end("exit\n");
      } catch {
        // ignore
      }
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.buffer = "";
  }
}

/**
 * Pure helper for unit tests: extracts output preceding a sentinel marker from
 * raw CRLF/LF stream output.
 */
export function extractBeforeSentinel(raw: string, sentinel: string): string | null {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const idx = normalized.indexOf(sentinel);
  if (idx === -1) return null;
  return normalized.slice(0, idx).trimEnd();
}
