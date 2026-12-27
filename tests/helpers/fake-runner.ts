import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { CommandOptions, CommandResult, CommandRunner } from "../../src/core/types.js";

export type MockHandler = (
  command: string,
  args: string[],
  options?: CommandOptions,
) => CommandResult | Promise<CommandResult>;

export class FakeCommandRunner implements CommandRunner {
  public readonly calls: Array<{ command: string; args: string[] }> = [];

  constructor(private readonly handler: MockHandler) {}

  async run(
    command: string,
    args: string[],
    options?: CommandOptions,
  ): Promise<CommandResult> {
    this.calls.push({ command, args });
    return this.handler(command, args, options);
  }
}

export interface MockMicroProfilerServer {
  port: number;
  requests: string[];
  close(): Promise<void>;
}

export async function startMockMicroProfilerServer(
  handler: (url: string) => { status?: number; body: string },
): Promise<MockMicroProfilerServer> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    requests.push(reqUrl);
    const reply = handler(reqUrl);
    res.writeHead(reply.status ?? 200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(reply.body);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
