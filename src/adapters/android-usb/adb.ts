import type { CommandResult, CommandRunner, DeviceInfo, ThermalSample } from "../../core/types.js";

export interface RawAdbDevice {
  serial: string;
  state: DeviceInfo["state"];
  raw: string;
}

export interface ForwardEntry {
  serial: string;
  local: string;
  remote: string;
}

export function parseAdbDevices(stdout: string): RawAdbDevice[] {
  const devices: RawAdbDevice[] = [];
  const lines = stdout.replace(/\r\n/g, "\n").split("\n");

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices attached") || line.startsWith("*")) {
      continue;
    }

    const parts = line.split(/\s+/);
    const serial = parts[0];
    const token = parts[1];
    if (!serial || !token) continue;

    let state: DeviceInfo["state"] = "unknown";
    if (token === "device") {
      state = "device";
    } else if (token === "unauthorized") {
      state = "unauthorized";
    } else if (token === "offline") {
      state = "offline";
    } else if (token === "no" && parts[2]?.startsWith("permissions")) {
      state = "no-permissions";
    }

    devices.push({ serial, state, raw: line });
  }

  return devices;
}

export function parseBatteryDumpsys(stdout: string): {
  batteryTempC: number | null;
  batteryPct: number | null;
  charging: boolean | null;
} {
  const text = stdout.replace(/\r\n/g, "\n");

  const tempMatch = text.match(/^\s*temperature:\s*(-?\d+)/m);
  const batteryTempC = tempMatch?.[1]
    ? Number((Number(tempMatch[1]) / 10).toFixed(1))
    : null;

  const levelMatch = text.match(/^\s*level:\s*(\d+)/m);
  const scaleMatch = text.match(/^\s*scale:\s*(\d+)/m);
  let batteryPct: number | null = null;
  if (levelMatch?.[1]) {
    const level = Number(levelMatch[1]);
    const scale = scaleMatch?.[1] ? Number(scaleMatch[1]) : 100;
    if (scale > 0) {
      batteryPct = Math.round((level / scale) * 100);
    }
  }

  const acMatch = text.match(/^\s*AC powered:\s*(true|false)/im);
  const usbMatch = text.match(/^\s*USB powered:\s*(true|false)/im);
  const wirelessMatch = text.match(/^\s*Wireless powered:\s*(true|false)/im);
  let charging: boolean | null = null;
  if (acMatch || usbMatch || wirelessMatch) {
    charging =
      acMatch?.[1]?.toLowerCase() === "true" ||
      usbMatch?.[1]?.toLowerCase() === "true" ||
      wirelessMatch?.[1]?.toLowerCase() === "true";
  }

  return { batteryTempC, batteryPct, charging };
}

export function parseMemInfoTotalMb(stdout: string): number | null {
  const match = stdout.replace(/\r\n/g, "\n").match(/^MemTotal:\s*(\d+)\s*kB/im);
  if (!match?.[1]) return null;
  const kb = Number(match[1]);
  if (!Number.isFinite(kb) || kb <= 0) return null;
  return Math.round(kb / 1024);
}

export function parseRefreshRateHz(stdout: string): number | null {
  const text = stdout.replace(/\r\n/g, "\n");
  const patterns = [
    /refreshRate[=:]\s*(\d+(?:\.\d+)?)/i,
    /mRefreshRate[=:]\s*(\d+(?:\.\d+)?)/i,
    /(\d{2,3}(?:\.\d+)?)\s*Hz\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const hz = Number(match[1]);
      if (Number.isFinite(hz) && hz >= 30 && hz <= 240) {
        return Math.round(hz);
      }
    }
  }
  return null;
}

export function parseForwardList(stdout: string): ForwardEntry[] {
  const entries: ForwardEntry[] = [];
  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts[0] && parts[1] && parts[2]) {
      entries.push({ serial: parts[0], local: parts[1], remote: parts[2] });
    }
  }
  return entries;
}

export function parseCpuFreqsMhz(stdout: string): Array<number | null> {
  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  const freqs: Array<number | null> = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\d+$/.test(line)) {
      freqs.push(Math.round(Number(line) / 1000));
    } else {
      freqs.push(null);
    }
  }
  return freqs;
}

export class AdbClient {
  constructor(
    private readonly runner: CommandRunner,
    private readonly binary: string = "adb",
  ) {}

  async version(): Promise<CommandResult> {
    return this.runner.run(this.binary, ["version"], { timeoutMs: 4000 });
  }

  async devices(): Promise<RawAdbDevice[]> {
    const res = await this.runner.run(this.binary, ["devices"], { timeoutMs: 5000 });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `adb devices failed (${res.exitCode})`);
    }
    return parseAdbDevices(res.stdout);
  }

  async shell(serial: string, args: string[], timeoutMs = 5000): Promise<CommandResult> {
    return this.runner.run(this.binary, ["-s", serial, "shell", ...args], { timeoutMs });
  }

  async getProp(serial: string, propName: string): Promise<string | null> {
    const res = await this.shell(serial, ["getprop", propName], 3000);
    if (res.exitCode !== 0) return null;
    const value = res.stdout.trim();
    return value.length > 0 ? value : null;
  }

  async forwardList(serial?: string): Promise<ForwardEntry[]> {
    const args = serial ? ["-s", serial, "forward", "--list"] : ["forward", "--list"];
    const res = await this.runner.run(this.binary, args, { timeoutMs: 4000 });
    if (res.exitCode !== 0) return [];
    return parseForwardList(res.stdout);
  }

  async forward(serial: string, localPort: number, remotePort: number): Promise<CommandResult> {
    return this.runner.run(
      this.binary,
      ["-s", serial, "forward", `tcp:${localPort}`, `tcp:${remotePort}`],
      { timeoutMs: 4000 },
    );
  }

  async sampleThermals(serial: string, tMs: number): Promise<ThermalSample> {
    const batteryRes = await this.shell(serial, ["dumpsys", "battery"], 4000);
    const battery =
      batteryRes.exitCode === 0
        ? parseBatteryDumpsys(batteryRes.stdout)
        : { batteryTempC: null, batteryPct: null, charging: null };

    const cpuRes = await this.shell(
      serial,
      ["cat", "/sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq"],
      3000,
    );
    const cpuFreqMhz = cpuRes.stdout.trim().length > 0 ? parseCpuFreqsMhz(cpuRes.stdout) : [];

    return {
      tMs,
      batteryTempC: battery.batteryTempC,
      batteryPct: battery.batteryPct,
      charging: battery.charging,
      cpuFreqMhz,
    };
  }
}
