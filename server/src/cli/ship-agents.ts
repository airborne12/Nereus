// The npm command and the standalone download run the same program.
export interface ShipOptions {
  url: string;
  key: string;
  source: 'claude' | 'codex' | 'gemini' | null;
  setupId: string | null;
  environment: string | null;
  check: boolean;
  sample: boolean;
  auto: boolean;
  paths: string[];
  sinceMs: number | null;
  limit: number;
  redact: boolean;
  memories: boolean;
  runRules: boolean;
  gzip: boolean;
  force: boolean;
  dryRun: boolean;
  watchSec: number;
  hook: boolean;
  owner: string;
  help?: boolean;
}

export interface ShipReport {
  discovered: number;
  imported: number;
  unchanged: number;
  failed: number;
  memoriesWritten: number;
}

interface ShipperModule {
  main: (argv?: readonly string[]) => Promise<void>;
  parseArgs: (argv: readonly string[], env?: NodeJS.ProcessEnv) => ShipOptions;
  redactText: (text: string) => string;
  discoverAll: (opts: ShipOptions, home?: string) => Promise<{ file: string; hint: string; sessionId: string; bytes: number; cursor: string }[]>;
  discoverMemories: (opts: ShipOptions, home?: string) => Promise<{ agent: string; scope: string; files: { path: string; content: string; mtimeMs: number }[] }[]>;
  shipPass: (opts: ShipOptions, home?: string, log?: (msg: string) => void) => Promise<ShipReport>;
}

export async function loadShipperModule(): Promise<ShipperModule> {
  return import(new URL('../semantics/ingest/nereus-ship.mjs', import.meta.url).href) as Promise<ShipperModule>;
}

if (import.meta.main) {
  const mod = await loadShipperModule();
  await mod.main().catch((e: Error) => { console.error(e.message); process.exitCode = 1; });
}
