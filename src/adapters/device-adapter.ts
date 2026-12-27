import type {
  AdapterKind,
  CheckResult,
  DeviceInfo,
  DumpPayload,
  FrameSample,
  ThermalSample,
} from "../core/types.js";

export interface DoctorOptions {
  deviceId?: string;
  fix?: boolean;
  noVideo?: boolean;
}

export interface ConnectOptions {
  deviceId?: string;
  fix?: boolean;
}

export interface DeviceAdapter {
  readonly kind: AdapterKind;

  listDevices(): Promise<DeviceInfo[]>;
  runDoctorChecks(options?: DoctorOptions): Promise<CheckResult[]>;
  connect(options?: ConnectOptions): Promise<DeviceInfo>;
  disconnect(): Promise<void>;

  sampleFrameStats(): Promise<FrameSample | null>;
  sampleThermals(): Promise<ThermalSample | null>;

  fetchMicroProfilerDump(frameCount: number, timeoutMs?: number): Promise<DumpPayload>;

  startVideoBuffer?(): Promise<boolean>;
  sliceVideoClip?(
    eventTimeEpochMs: number,
    preMs: number,
    postMs: number,
    outPath: string,
  ): Promise<boolean>;
  stopVideoBuffer?(): Promise<void>;
}
