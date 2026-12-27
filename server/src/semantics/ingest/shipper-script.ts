import { readFileSync } from 'node:fs';

// Distribute a single Node 20+ module. The local CLI imports these same modules directly.
const client = readFileSync(new URL('./nereus-ship.mjs', import.meta.url), 'utf8');
const scrub = readFileSync(new URL('../trajectory/scrub.mjs', import.meta.url), 'utf8');
const inspect = readFileSync(new URL('./inspect.mjs', import.meta.url), 'utf8');
const sample = readFileSync(new URL('./sample.mjs', import.meta.url), 'utf8');
const compact = readFileSync(new URL('./compact.mjs', import.meta.url), 'utf8');
const canonical = readFileSync(new URL('../trajectory/canonical.mjs', import.meta.url), 'utf8');
export const SHIPPER_MJS = client
  .replace(/^import .* from '\.\/compact\.mjs';$/m, () => compact)
  .replace(/^import .* from '\.\.\/trajectory\/canonical\.mjs';$/m, () => canonical)
  .replace(/^import .* from '\.\/sample\.mjs';$/m, () => sample)
  .replace(/^import .* from '\.\/inspect\.mjs';$/m, () => inspect)
  .replace(/^import .* from '\.\.\/trajectory\/scrub\.mjs';$/m, () => scrub);
