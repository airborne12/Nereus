// Remote HTTP trajectory & memory shipper CLI (`npm --prefix server run ship -- ...`).
// Executes the exact same self-contained shipper engine served at GET /sdk/nereus-ship.mjs so
// local CLI usage, remote curl|node usage and integration tests share one implementation.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SHIPPER_MJS } from '../semantics/ingest/shipper-script.ts';

export interface ShipOptions {
  url: string;
  key: string;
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
  parseArgs: (argv: readonly string[], env?: NodeJS.ProcessEnv) => ShipOptions;
  redactText: (text: string) => string;
  discoverAll: (opts: ShipOptions, home?: string) => Promise<{ file: string; hint: string; sessionId: string; bytes: number; cursor: string }[]>;
  discoverMemories: (opts: ShipOptions, home?: string) => Promise<{ agent: string; scope: string; files: { path: string; content: string; mtimeMs: number }[] }[]>;
  shipPass: (opts: ShipOptions, home?: string, log?: (msg: string) => void) => Promise<ShipReport>;
}

let cachedMod: Promise<ShipperModule> | null = null;

export function loadShipperModule(): Promise<ShipperModule> {
  if (!cachedMod) {
    cachedMod = (async () => {
      const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'nereus-shipper-mod-'));
      const file = join(dir, 'nereus-ship-lib.mjs');
      // Strip the CLI autorun block at the end when importing programmatically
      const idx = SHIPPER_MJS.lastIndexOf('if (import.meta.url ===');
      writeFileSync(file, idx > 0 ? SHIPPER_MJS.slice(0, idx) : SHIPPER_MJS, 'utf8');
      try {
        return (await import(pathToFileURL(file).href)) as ShipperModule;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    })();
  }
  return cachedMod;
}

if (import.meta.main) {
  const mod = await loadShipperModule();
  const opts = mod.parseArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    console.log('Usage: npm --prefix server run ship -- --url <http://host:port> --key <nereus_ingest_...> [--auto] [--since 7d] [--redact] [--watch 5] [paths...]');
    process.exit(0);
  }
  let stopped = false;
  process.on('SIGINT', () => { stopped = true; });
  process.on('SIGTERM', () => { stopped = true; });
  let first = true;
  do {
    const rep = await mod.shipPass({ ...opts, force: opts.force && first }, homedir());
    first = false;
    if (!opts.watchSec) {
      process.exitCode = rep.failed > 0 ? 1 : 0;
      break;
    }
    if (!stopped) await new Promise((r) => setTimeout(r, opts.watchSec * 1000));
  } while (!stopped);
}
