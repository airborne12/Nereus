import { inspectTranscript } from '../../../../server/src/semantics/ingest/inspect.mjs';
import { redactSecrets, redactTranscript, redactValue } from '../../../../server/src/semantics/trajectory/scrub.mjs';
import { MAX_EXPANDED, MAX_REQUEST, type IngestChildPayload } from '../../api/imports.ts';
import { newId } from '../browser.ts';
import { prepareJsonl, type LocalFile, type LocalResult, type WorkerMessage } from './large-file.ts';

export interface QueuedBundle {
  key: string;
  fileName: string;
  bytes: number;
  preparedBytes?: number;
  compact?: boolean;
  raw: string;
  subagents: IngestChildPayload[];
  masked: number;
  problem?: string;
}

export const scrubSecretsInBrowser = redactTranscript;
const MAX_SELECTION = 512 * 1024 * 1024;
const MAX_PREVIEW = 128 * 1024 * 1024;
const path = (f: File) => f.webkitRelativePath || f.name;
const stem = (s: string) => s.replace(/\.(?:jsonl|json)$/i, '');
const child = (f: File) => /^agent-[\w-]+\.jsonl$/i.test(f.name) || path(f).includes('/subagents/');
const meta = (f: File) => /\.meta\.json$/i.test(f.name);
const transcript = (f: File) => /\.jsonl?$/i.test(f.name) && !meta(f);

async function read(f: File): Promise<string> {
  if (!f.size) throw new Error('Empty file. Choose a transcript with at least one message.');
  if (f.size > MAX_REQUEST) throw new Error('Only Claude Code and Codex JSONL support local reduction over 32 MiB.');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer()).trim(); }
  catch { throw new Error('Cannot read this file as UTF-8. Save it in UTF-8 and try again.'); }
}

function entry(f: File, problem?: string): QueuedBundle {
  return { key: newId(), fileName: redactSecrets(f.name).text, bytes: f.size, raw: '', subagents: [], masked: 0, problem };
}

interface Selection {
  previous?: QueuedBundle[];
  signal?: AbortSignal;
  progress?: (percent: number) => void;
}

async function prepareLargeFile(input: LocalFile, { signal, progress = () => {} }: Selection) {
  signal?.throwIfAborted();
  if (typeof Worker === 'undefined') return prepareJsonl(input, progress);
  const worker = new Worker(new URL('./import.worker.ts', import.meta.url), { type: 'module' });
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<LocalResult>((resolve, reject) => {
      cancel = () => reject(signal!.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
        if ('progress' in data) progress(data.progress);
        else if ('error' in data) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.onerror = () => reject(new Error('Local processing failed. Try workstation sync with this file.'));
      worker.postMessage(input);
    });
  } finally {
    worker.terminate();
    if (cancel) signal?.removeEventListener('abort', cancel);
  }
}

/** Pair by full relative path for folder uploads. Flat selections are unambiguous with one parent. */
export async function bundleFiles(files: readonly File[], mask = true, selection: Selection = {}): Promise<QueuedBundle[]> {
  const previous = selection.previous ?? [];
  const priorBytes = previous.reduce((n, r) => n + r.bytes, 0);
  if (previous.length + files.length > 512 || files.reduce((n, f) => n + f.size, priorBytes) > MAX_SELECTION) {
    throw new Error('Select at most 512 files and 512 MiB at a time. Use workstation sync for larger folders.');
  }
  let available = MAX_PREVIEW - previous.reduce((n, r) => n + (r.raw ? r.preparedBytes ?? r.bytes : 0), 0);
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
    selection.signal?.throwIfAborted();
    const item = entry(main);
    const subs = attached.get(main) ?? [];
    const matched = subs.map((f) => metadata.filter((m) => path(m) === stem(path(f)) + '.meta.json'));
    item.bytes += [...subs, ...matched.flat()].reduce((n, f) => n + f.size, 0);
    item.compact = item.bytes > MAX_REQUEST && /\.jsonl$/i.test(main.name);
    let parentId: unknown;
    let prepared = 0;
    const load = async (file: File) => {
      selection.signal?.throwIfAborted();
      const large = item.compact
        ? await prepareLargeFile({ file, mask, limit: MAX_EXPANDED - prepared }, selection) : null;
      const raw = large?.text ?? await read(file);
      const info = large?.info ?? inspectTranscript(raw);
      if (file === main) parentId = info.id;
      else if (info.sidechain && info.id && parentId && info.id !== parentId) {
        throw new Error('A subagent belongs to another session. Choose the original project folder.');
      }
      const result = large ?? (mask ? redactTranscript(raw) : { text: raw, count: 0 });
      item.masked += result.count;
      prepared += large?.bytes ?? new Blob([result.text]).size;
      if (prepared > available) throw new Error('Preview exceeds 128 MiB. Import fewer sessions at a time.');
      return result.text;
    };
    try {
      item.raw = await load(main);
      for (const [i, f] of subs.entries()) {
        const id = stem(f.name);
        const matches = matched[i]!;
        if (item.subagents.some((s) => s.id === id) || matches.length > 1) throw new Error('Ambiguous subagent files. Choose the original project folder.');
        if (redactSecrets(id).count) throw new Error('Remove secrets from the subagent filename.');
        let info: Record<string, unknown> = {};
        if (matches.length) {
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
        prepared += new Blob([JSON.stringify(masked.value)]).size;
        item.subagents.push({ id, ...masked.value, raw: await load(f) });
      }
      item.preparedBytes = prepared;
      available -= prepared;
    } catch (e) {
      selection.signal?.throwIfAborted();
      item.raw = '';
      item.subagents = [];
      item.problem = (e as Error).message;
    }
    out.push(item);
  }
  return out;
}
