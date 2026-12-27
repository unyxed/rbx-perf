import { execFile } from "node:child_process";
import type { CommandOptions, CommandResult, CommandRunner } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export class NodeCommandRunner implements CommandRunner {
  async run(
    command: string,
    args: string[],
    options: CommandOptions = {},
  ): Promise<CommandResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    return new Promise((resolve) => {
      execFile(
        command,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER_BYTES,
          cwd: options.cwd,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const out = normalizeLineEndings(typeof stdout === "string" ? stdout : String(stdout));
          const err = normalizeLineEndings(typeof stderr === "string" ? stderr : String(stderr));

          if (!error) {
            resolve({ exitCode: 0, stdout: out, stderr: err });
            return;
          }

          const nodeErr = error as NodeJS.ErrnoException & {
            code?: string | number;
            killed?: boolean;
          };

          if (nodeErr.code === "ENOENT") {
            resolve({
              exitCode: -1,
              stdout: out,
              stderr: err || `Command not found: ${command}`,
              notFound: true,
            });
            return;
          }

          if (nodeErr.killed && error.signal) {
            resolve({
              exitCode: -1,
              stdout: out,
              stderr: err || `Command timed out after ${timeoutMs}ms`,
              timedOut: true,
            });
            return;
          }

          const exitCode = typeof nodeErr.code === "number" ? nodeErr.code : 1;
          resolve({ exitCode, stdout: out, stderr: err || error.message });
        },
      );
    });
  }
}
