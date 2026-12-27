import type { ParsedDump } from "../core/types.js";

export interface ParseOptions {
  topScopes?: number;
}

export interface DumpParser {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  parse(htmlPath: string, options?: ParseOptions): Promise<ParsedDump>;
}

export class ParserRegistry {
  constructor(private readonly parsers: DumpParser[]) {}

  async listAvailable(): Promise<DumpParser[]> {
    const available: DumpParser[] = [];
    for (const parser of this.parsers) {
      if (await parser.isAvailable()) {
        available.push(parser);
      }
    }
    return available;
  }

  async parseBest(htmlPath: string, options?: ParseOptions): Promise<ParsedDump> {
    const errors: string[] = [];
    for (const parser of this.parsers) {
      if (!(await parser.isAvailable())) continue;
      try {
        return await parser.parse(htmlPath, options);
      } catch (err) {
        errors.push(`${parser.name}: ${(err as Error).message}`);
      }
    }
    throw new Error(
      errors.length > 0
        ? `No dump parser succeeded (${errors.join("; ")})`
        : "No dump parser available",
    );
  }
}
