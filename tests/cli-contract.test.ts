import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve("src/cli/index.ts");
const TSX_BIN = resolve("node_modules/.bin/tsx");

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(TSX_BIN, [CLI_ENTRY, ...args], { timeout: 10_000 });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

describe("CLI --json contract", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rbx-perf-cli-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("emits pure valid JSON on stdout for doctor --json", async () => {
    const res = await runCli(["--json", "--sessions-dir", tempDir, "doctor"]);
    expect([0, 1, 2]).toContain(res.exitCode);

    const parsed = JSON.parse(res.stdout) as {
      schemaVersion: string;
      adapter: string;
      exitCode: number;
      checks: Array<{ id: string; status: string }>;
    };
    expect(parsed.schemaVersion).toBe("1.0.0");
    expect(parsed.adapter).toBe("android-usb");
    expect(parsed.exitCode).toBe(res.exitCode);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(parsed.checks.some((c) => c.id === "adb.installed")).toBe(true);
  });

  it("emits pure valid JSON on stdout for sessions --json when empty", async () => {
    const res = await runCli(["--json", "--sessions-dir", tempDir, "sessions"]);
    expect(res.exitCode).toBe(0);

    const parsed = JSON.parse(res.stdout) as {
      schemaVersion: string;
      sessions: unknown[];
    };
    expect(parsed.schemaVersion).toBe("1.0.0");
    expect(parsed.sessions).toEqual([]);
  });
});
