import { readFile } from "node:fs/promises";
import type { ParsedDump, ParsedFrame } from "../core/types.js";
import type { DumpParser, ParseOptions } from "./dump-parser.js";

/**
 * Zero-dependency fallback parser that validates MicroProfiler HTML dumps.
 * - Detects WASM-compressed mobile dumps honestly without fabricating timings.
 * - Extracts frame data if a plain JSON payload block is embedded (e.g., fixtures/future formats).
 */
export class HtmlInspectorParser implements DumpParser {
  readonly name = "html-inspector";

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async parse(htmlPath: string, options: ParseOptions = {}): Promise<ParsedDump> {
    const html = await readFile(htmlPath, "utf8");
    const looksLikeHtml = /<!doctype html|<html/i.test(html);
    if (!looksLikeHtml) {
      throw new Error("Dump file does not look like valid HTML");
    }

    const wasmCompressed =
      /WebAssembly|wasm|base64|g_MicroProfile|CalculateTimers/i.test(html);

    const jsonMatch = html.match(
      /<script[^>]*id=["']rbx-perf-frames["'][^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i,
    );

    if (jsonMatch?.[1]) {
      const parsed = JSON.parse(jsonMatch[1]) as { frames?: ParsedFrame[] };
      const limit = options.topScopes ?? 5;
      const frames: ParsedFrame[] = (parsed.frames ?? []).map((frame) => ({
        ...frame,
        topScopes: frame.topScopes.slice(0, limit),
      }));

      const peakFrame =
        frames.length > 0
          ? frames.reduce((best, cur) => (cur.totalMs > best.totalMs ? cur : best))
          : null;
      const gpuValues = frames
        .map((f) => f.gpuMs)
        .filter((v): v is number => v !== null);
      const waitValues = frames
        .map((f) => f.cpuWaitsForGpuMs)
        .filter((v): v is number => v !== null);

      return {
        parserName: this.name,
        parserVersion: "1.0.0",
        wasmCompressed: false,
        frameCount: frames.length,
        frames,
        peakFrame,
        avgGpuMs:
          gpuValues.length > 0
            ? Number((gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length).toFixed(2))
            : null,
        avgCpuWaitsForGpuMs:
          waitValues.length > 0
            ? Number((waitValues.reduce((a, b) => a + b, 0) / waitValues.length).toFixed(2))
            : null,
        note: null,
      };
    }

    return {
      parserName: this.name,
      parserVersion: "1.0.0",
      wasmCompressed,
      frameCount: null,
      frames: [],
      peakFrame: null,
      avgGpuMs: null,
      avgCpuWaitsForGpuMs: null,
      note: wasmCompressed
        ? "HTML dump appears WASM/binary-encoded. Install rbx-microprofiler or LibMP/Chromium decoder for full per-frame timings."
        : "HTML dump saved and validated, but no embedded structured frame block was recognized.",
    };
  }
}
