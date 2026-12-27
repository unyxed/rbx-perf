import { describe, expect, it } from "vitest";
import {
  parseAdbDevices,
  parseBatteryDumpsys,
  parseCpuFreqsMhz,
  parseForwardList,
  parseMemInfoTotalMb,
  parseRefreshRateHz,
} from "../src/adapters/android-usb/adb.js";

describe("adb output parsers", () => {
  it("parses multiple devices with CRLF endings and mixed states", () => {
    const output = [
      "* daemon not running; starting now at tcp:5037",
      "* daemon started successfully",
      "List of devices attached",
      "ZY22ABC123\tdevice",
      "EMU5554\tunauthorized",
      "OFF9999\toffline",
      "NOPERM1\tno permissions (missing udev rules)",
      "",
    ].join("\r\n");

    const devices = parseAdbDevices(output);
    expect(devices).toHaveLength(4);
    expect(devices[0]).toMatchObject({ serial: "ZY22ABC123", state: "device" });
    expect(devices[1]).toMatchObject({ serial: "EMU5554", state: "unauthorized" });
    expect(devices[2]).toMatchObject({ serial: "OFF9999", state: "offline" });
    expect(devices[3]).toMatchObject({ serial: "NOPERM1", state: "no-permissions" });
  });

  it("parses battery dumpsys temperature, percent, and charging state", () => {
    const output = [
      "Current Battery Service state:",
      "  AC powered: false",
      "  USB powered: true",
      "  Wireless powered: false",
      "  level: 78",
      "  scale: 100",
      "  temperature: 346",
    ].join("\r\n");

    expect(parseBatteryDumpsys(output)).toEqual({
      batteryTempC: 34.6,
      batteryPct: 78,
      charging: true,
    });
  });

  it("returns nulls when battery fields are missing", () => {
    expect(parseBatteryDumpsys("unavailable")).toEqual({
      batteryTempC: null,
      batteryPct: null,
      charging: null,
    });
  });

  it("parses /proc/meminfo MemTotal into MB", () => {
    expect(parseMemInfoTotalMb("MemTotal:        3891200 kB\r\nMemFree: 512000 kB")).toBe(3800);
    expect(parseMemInfoTotalMb("invalid")).toBeNull();
  });

  it("parses display refresh rate from multiple Android formats", () => {
    expect(parseRefreshRateHz("mDisplayInfo=DisplayInfo{..., refreshRate=60.0}")).toBe(60);
    expect(parseRefreshRateHz("activeMode={fps=90.00Hz}")).toBe(90);
    expect(parseRefreshRateHz("nothing here")).toBeNull();
  });

  it("parses adb forward --list entries", () => {
    const out = "ZY22ABC123 tcp:1338 tcp:1338\r\nOTHER tcp:9999 tcp:9999\n";
    expect(parseForwardList(out)).toEqual([
      { serial: "ZY22ABC123", local: "tcp:1338", remote: "tcp:1338" },
      { serial: "OTHER", local: "tcp:9999", remote: "tcp:9999" },
    ]);
  });

  it("parses CPU frequencies and preserves unreadable cores as null", () => {
    const out = "1800000\ncat: Permission denied\n1400000\n";
    expect(parseCpuFreqsMhz(out)).toEqual([1800, null, 1400]);
  });
});
