import { inspectTranscript } from '../../../../server/src/semantics/ingest/inspect.mjs';
import { redactSecrets, redactTranscript, redactValue } from '../../../../server/src/semantics/trajectory/scrub.mjs';
import type { IngestChildPayload } from '../../api/imports.ts';
import { newId } from '../browser.ts';

export interface QueuedBundle {
  key: string;
  fileName: string;
  bytes: number;
  raw: string;
  subagents: IngestChildPayload[];
  masked: number;
  problem?: string;
}

export const scrubSecretsInBrowser = redactTranscript;
export const MAX_REQUEST = 32 * 1024 * 1024;
export const MAX_SELECTION = 128 * 1024 * 1024;
const path = (f: File) => f.webkitRelativePath || f.name;
const stem = (s: string) => s.replace(/\.(?:jsonl|json)$/i, '');
const child = (f: File) => /^agent-[\w-]+\.jsonl$/i.test(f.name) || path(f).includes('/subagents/');
const meta = (f: File) => /\.meta\.json$/i.test(f.name);
const transcript = (f: File) => /\.jsonl?$/i.test(f.name) && !meta(f);

async function read(f: File): Promise<string> {
  if (!f.size) throw new Error('Empty file. Choose a transcript with at least one message.');
  if (f.size > MAX_REQUEST) throw new Error('Over 32 MiB. Use workstation sync with gzip or split this session.');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer()).trim(); }
  catch { throw new Error('Cannot read this file as UTF-8. Save it in UTF-8 and try again.'); }
}

function entry(f: File, problem?: string): QueuedBundle {
  return { key: newId(), fileName: redactSecrets(f.name).text, bytes: f.size, raw: '', subagents: [], masked: 0, problem };
}

/** Pair by full relative path for folder uploads. Flat selections are unambiguous with one parent. */
export async function bundleFiles(files: readonly File[], mask = true): Promise<QueuedBundle[]> {
  if (files.length > 512 || files.reduce((n, f) => n + f.size, 0) > MAX_SELECTION) {
    throw new Error('Select at most 512 files and 128 MiB at a time. Use workstation sync for larger folders.');
  }
  const mains = files.filter((f) => transcript(f) && !child(f));
  const children = files.filter((f) => transcript(f) && child(f));
  const metadata = files.filter(meta);
  const attached = new Map<File, File[]>();
  const out: QueuedBundle[] = [];
  for (const f of children) {
    const parents = f.webkitRelativePath
      ? mains.filter((m) => path(f).startsWith(stem(path(m)) + '/subagents/'))
      : mains.filter((m) => !m.webkitRelativePath);
    if (parents.length !== 1) {
      out.push(entry(f, 'Cannot identify the parent session. Select its project folder or a single parent with its subagents.'));
    } else {
      const parent = parents[0]!;
      attached.set(parent, [...(attached.get(parent) ?? []), f]);
    }
  }
  for (const f of metadata) {
    if (!children.some((c) => path(f) === stem(path(c)) + '.meta.json')) out.push(entry(f, 'Missing the matching subagent transcript.'));
  }
  for (const f of files) {
    if (!transcript(f) && !meta(f)) out.push(entry(f, 'Unsupported file. Choose a JSON or JSONL transcript.'));
  }
  for (const main of mains) {
    const item = entry(main);
    const subs = attached.get(main) ?? [];
    let parentId: unknown;
    const load = async (file: File) => {
      const raw = await read(file);
      const info = inspectTranscript(raw);
      if (file === main) parentId = info.id;
      else if (info.sidechain && info.id && parentId && info.id !== parentId) {
        throw new Error('A subagent belongs to another session. Choose the original project folder.');
      }
      if (!mask) return raw;
      const result = redactTranscript(raw);
      item.masked += result.count;
      return result.text;
    };
    try {
      item.bytes += subs.reduce((n, f) => n + f.size, 0);
      if (item.bytes > MAX_REQUEST) throw new Error('Session tree exceeds 32 MiB. Use workstation sync with gzip.');
      item.raw = await load(main);
      for (const f of subs) {
        const id = stem(f.name);
        const matches = metadata.filter((m) => path(m) === stem(path(f)) + '.meta.json');
        if (item.subagents.some((s) => s.id === id) || matches.length > 1) throw new Error('Ambiguous subagent files. Choose the original project folder.');
        if (redactSecrets(id).count) throw new Error('Remove secrets from the subagent filename.');
        let info: Record<string, unknown> = {};
        if (matches.length) {
          item.bytes += matches[0]!.size;
          if (item.bytes > MAX_REQUEST) throw new Error('Session tree exceeds 32 MiB. Use workstation sync with gzip.');
          try {
            const data = JSON.parse(await read(matches[0]!));
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
            info = data;
          } catch { throw new Error(`Invalid ${id}.meta.json. Fix the metadata or omit this file.`); }
        }
        const fields = {
          agentType: typeof info.agentType === 'string' ? info.agentType : undefined,
          description: typeof info.description === 'string' ? info.description : undefined,
          toolUseId: typeof info.toolUseId === 'string' ? info.toolUseId : undefined,
        };
        const masked = mask ? redactValue(fields) : { count: 0, value: fields };
        item.masked += masked.count;
        item.subagents.push({ id, ...masked.value, raw: await load(f) });
      }
    } catch (e) {
      item.raw = '';
      item.subagents = [];
      item.problem = (e as Error).message;
    }
    out.push(item);
  }
  return out;
}
