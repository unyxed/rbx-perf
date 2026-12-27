import { afterEach, describe, expect, it } from "vitest";
import { IosAdapter } from "../src/adapters/ios/adapter.js";
import { LocalPcAdapter } from "../src/adapters/local-pc/adapter.js";
import {
  FakeCommandRunner,
  startMockMicroProfilerServer,
  type MockMicroProfilerServer,
} from "./helpers/fake-runner.js";

describe("IosAdapter and LocalPcAdapter", () => {
  let server: MockMicroProfilerServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("IosAdapter runs doctor checks and fetches /60 dump from mock endpoint", async () => {
    server = await startMockMicroProfilerServer(() => ({
      body: "<!doctype html><html><body>ios dump</body></html>",
    }));

    const runner = new FakeCommandRunner((cmd) => {
      if (cmd === "iproxy") return { exitCode: -1, stdout: "", stderr: "not found", notFound: true };
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const adapter = new IosAdapter({ runner, host: "127.0.0.1", port: server.port });
    const checks = await adapter.runDoctorChecks();
    expect(checks.find((c) => c.id === "ios.iproxy")?.status).toBe("warn");
    expect(checks.find((c) => c.id === "microprofiler.reachable")?.status).toBe("pass");

    const dump = await adapter.fetchMicroProfilerDump(60);
    expect(dump.html).toContain("ios dump");
    expect(server.requests).toContain("/60");
  });

  it("LocalPcAdapter reports host metadata and fetches /60 dump from mock endpoint", async () => {
    server = await startMockMicroProfilerServer(() => ({
      body: "<!doctype html><html><body>pc dump</body></html>",
    }));

    const adapter = new LocalPcAdapter({ host: "127.0.0.1", port: server.port });
    const checks = await adapter.runDoctorChecks();
    expect(checks.find((c) => c.id === "device.info")?.status).toBe("info");
    expect(checks.find((c) => c.id === "microprofiler.reachable")?.status).toBe("pass");

    const dump = await adapter.fetchMicroProfilerDump(60);
    expect(dump.html).toContain("pc dump");
  });
});
