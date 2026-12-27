import type { IngestChildPayload } from '../../api/overview.ts';

export interface QueuedBundle {
  key: string;
  fileName: string;
  bytes: number;
  raw: string;
  subagents: IngestChildPayload[];
}

const CLIENT_SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|nereus_[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_SECRET]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi, '$1[REDACTED_TOKEN]'],
  [/\b((?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\s*[:=]\s*['"]?)([^\s'",;]{8,})/gi, '$1[REDACTED]'],
];

export function scrubSecretsInBrowser(input: string): { text: string; count: number } {
  let count = 0;
  let out = input;
  for (const [re, rep] of CLIENT_SECRETS) {
    out = out.replace(re, (...args) => {
      count += 1;
      if (rep.startsWith('$1')) return `${String(args[1])}${rep.slice(2)}`;
      return rep;
    });
  }
  return { text: out, count };
}

/** Pairs dropped `agent-*.jsonl` + `agent-*.meta.json` sub-agent files under a dropped main transcript when present. */
export async function bundleFiles(files: readonly File[]): Promise<QueuedBundle[]> {
  const entries = await Promise.all(files.map(async (f) => ({
    name: f.name,
    relPath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
    bytes: f.size,
    text: await f.text(),
  })));

  const metaBySub = new Map<string, Record<string, unknown>>();
  for (const e of entries) {
    if (!e.name.endsWith('.meta.json')) continue;
    try {
      metaBySub.set(e.name.replace(/\.meta\.json$/, ''), JSON.parse(e.text) as Record<string, unknown>);
    } catch { /* ignore invalid meta */ }
  }

  const transcriptEntries = entries.filter((e) =>
    e.name.endsWith('.jsonl') || (e.name.endsWith('.json') && !e.name.endsWith('.meta.json')));

  const subEntries = transcriptEntries.filter((e) =>
    /(?:^|\/)subagents\//.test(e.relPath) || /^agent-[A-Za-z0-9_-]+\.jsonl$/.test(e.name));
  const mainEntries = transcriptEntries.filter((e) => !subEntries.includes(e));

  if (mainEntries.length === 0) {
    return subEntries.map((e) => ({ key: e.relPath, fileName: e.name, bytes: e.bytes, raw: e.text, subagents: [] }));
  }

  const attachAllToSingleMain = mainEntries.length === 1;
  return mainEntries.map((main) => {
    const stem = main.name.replace(/\.(jsonl|json)$/i, '');
    const matchedSubs = subEntries.filter((sub) =>
      attachAllToSingleMain || sub.relPath.includes(`${stem}/subagents/`));
    const subagents: IngestChildPayload[] = matchedSubs.map((sub) => {
      const id = sub.name.replace(/\.jsonl$/i, '');
      const meta = metaBySub.get(id) ?? {};
      return {
        id,
        ...(typeof meta.agentType === 'string' ? { agentType: meta.agentType } : {}),
        ...(typeof meta.description === 'string' ? { description: meta.description } : {}),
        ...(typeof meta.toolUseId === 'string' ? { toolUseId: meta.toolUseId } : {}),
        raw: sub.text,
      };
    });
    const totalBytes = main.bytes + matchedSubs.reduce((s, x) => s + x.bytes, 0);
    return { key: main.relPath, fileName: main.name, bytes: totalBytes, raw: main.text, subagents };
  });
}
