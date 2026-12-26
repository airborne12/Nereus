// The Sessions, Steps, Messages, Risks and Memories pages (spec 7, 8.2, 8.8): one page of rows with
// the total, and their exports: CSV, conversations, curated RFT training sets and DPO pairs.

import type { ServerResponse } from 'node:http';
import type { Doris } from '../../db/doris.ts';
import { memoriesPage } from '../../semantics/memories/pages.ts';
import { CompileError } from '../../semantics/search/compile.ts';
import { risksPage } from '../../semantics/sequences/risks.ts';
import {
  conversationSql, conversations, dpoConversations, dpoSql, type ExportOptions, exportName,
  MAX_EXPORT_BYTES, MAX_EXPORT_ROWS, PREVIEW_MESSAGES, PREVIEW_ROWS, toCsv,
} from '../../semantics/trajectory/export.ts';
import { messagesPage, sessionsPage, stepsPage } from '../../semantics/trajectory/pages.ts';
import { type Page, type TableRequest, tableSql } from '../../semantics/trajectory/query.ts';
import { run, type Send, sendFile, tableRequest } from './request.ts';

const PAGES: Record<string, (db: string) => Page> = { sessions: sessionsPage, steps: stepsPage, messages: messagesPage, risks: risksPage, memories: memoriesPage };

async function list(doris: Doris, send: Send, res: ServerResponse, page: Page, req: TableRequest): Promise<void> {
  const { rows, total } = tableSql(page, req, 'list');
  const { results, elapsedMs } = await run(doris, [rows, total]);
  send(res, 200, {
    rows: results[0], total: Number(results[1]![0]?.total ?? 0),
    columns: page.columns.map((c) => ({ name: c.name, kind: c.kind })), sql: [rows, total], elapsedMs,
  });
}

function rowCap(n: number): string {
  return `${n} rows match; an export holds at most ${MAX_EXPORT_ROWS}. Narrow the range or the filter.`;
}

async function csv(doris: Doris, send: Send, res: ServerResponse, page: Page, req: TableRequest, sizeOnly: boolean): Promise<void> {
  const { rows, total } = tableSql(page, req, 'export', MAX_EXPORT_ROWS);
  const names = page.columns.map((c) => c.name);
  const text = new Set(page.columns.filter((c) => c.kind === 'text').map((c) => c.name));
  if (sizeOnly) {
    const peek = tableSql(page, { ...req, limit: PREVIEW_ROWS, offset: 0 }, 'list').rows;
    const { results: [sized, first], elapsedMs } = await run(doris, [total, peek]);
    send(res, 200, {
      size: { rows: Number(sized![0]?.total ?? 0), bytes: Number(sized![0]?.bytes ?? 0) }, preview: toCsv(names, first!, text), sql: [rows, total], elapsedMs,
    });
    return;
  }
  const { results: [counted] } = await run(doris, [total]);
  const n = Number(counted![0]?.total ?? 0);
  if (n > MAX_EXPORT_ROWS) throw new CompileError(rowCap(n));
  if (Number(counted![0]?.bytes ?? 0) > MAX_EXPORT_BYTES) throw new CompileError(`the export would hold more than ${MAX_EXPORT_BYTES} bytes of text. Narrow the range or the filter.`);
  const { results: [all] } = await run(doris, [rows]);
  if (all!.length > MAX_EXPORT_ROWS) throw new CompileError(rowCap(all!.length));
  sendFile(res, exportName(page.name, 'csv'), 'text/csv', toCsv(names, all!, text));
}

function exportOptions(url: URL, training: boolean): ExportOptions {
  const p = url.searchParams;
  const curation = p.get('curation');
  if (curation !== null && curation !== 'approved' && curation !== 'auto_clean') {
    throw new CompileError("curation must be 'approved' or 'auto_clean'");
  }
  return {
    training,
    curation: curation === 'auto_clean' ? 'auto_clean' : 'approved',
    includeThinking: p.get('thinking') === '1',
    includeSubagents: p.get('subagents') === '1',
    redact: p.get('redact') === '1',
  };
}

async function jsonl(doris: Doris, send: Send, res: ServerResponse, db: string, req: TableRequest, sizeOnly: boolean, opts: ExportOptions): Promise<void> {
  const whole = conversationSql(db, req, false, opts);
  const { results: [sized], elapsedMs } = await run(doris, [whole.size]);
  const size = sized![0];
  if (sizeOnly) {
    const peek = conversationSql(db, req, true, opts);
    const { results: [parts, blocks], elapsedMs: more } = await run(doris, [peek.parts, peek.blocks]);
    const preview = conversations(parts!, blocks!, PREVIEW_MESSAGES, opts);
    send(res, 200, {
      size, preview, sql: [whole.size, whole.parts, whole.blocks], elapsedMs: elapsedMs + more,
    });
    return;
  }
  if (Number(size?.bytes ?? 0) > MAX_EXPORT_BYTES) throw new CompileError(`the export would hold more than ${MAX_EXPORT_BYTES} bytes of text. Narrow the range or the filter.`);
  const { results: [parts, blocks] } = await run(doris, [whole.parts, whole.blocks]);
  const lines = conversations(parts!, blocks!, Infinity, opts).map((l) => JSON.stringify(l));
  const file = lines.length ? `${lines.join('\n')}\n` : '';
  if (Buffer.byteLength(file) > MAX_EXPORT_BYTES) throw new CompileError('The file exceeds 128 MiB. Narrow the range or the filter.');
  sendFile(res, exportName(opts.training ? 'training' : 'conversations', 'jsonl'), 'application/x-ndjson', file);
}

async function dpo(doris: Doris, send: Send, res: ServerResponse, db: string, req: TableRequest, sizeOnly: boolean, opts: ExportOptions): Promise<void> {
  const autoPair = opts.curation === 'auto_clean';
  const whole = dpoSql(db, req, false, autoPair);
  const { results: [sized], elapsedMs } = await run(doris, [whole.size]);
  const size = sized![0];
  if (sizeOnly) {
    const peek = dpoSql(db, req, true, autoPair);
    const { results: [pairs, parts, blocks], elapsedMs: more } = await run(doris, [peek.pairs, peek.parts, peek.blocks]);
    const preview = dpoConversations(pairs!, parts!, blocks!, PREVIEW_MESSAGES, opts);
    send(res, 200, {
      size, preview, sql: [whole.size, whole.pairs, whole.parts, whole.blocks], elapsedMs: elapsedMs + more,
    });
    return;
  }
  if (Number(size?.bytes ?? 0) > MAX_EXPORT_BYTES) throw new CompileError(`the export would hold more than ${MAX_EXPORT_BYTES} bytes of text. Narrow the range or the filter.`);
  const { results: [pairs, parts, blocks] } = await run(doris, [whole.pairs, whole.parts, whole.blocks]);
  const lines = dpoConversations(pairs!, parts!, blocks!, Infinity, opts).map((l) => JSON.stringify(l));
  const file = lines.length ? `${lines.join('\n')}\n` : '';
  if (Buffer.byteLength(file) > MAX_EXPORT_BYTES) throw new CompileError('The file exceeds 128 MiB. Narrow the range or the filter.');
  sendFile(res, exportName('dpo-pairs', 'jsonl'), 'application/x-ndjson', file);
}

/** Answers a table page or its export; false when the path is not one. */
export async function tables(doris: Doris, db: string, send: Send, res: ServerResponse, url: URL): Promise<boolean> {
  const m = /^\/api\/agents\/(sessions|steps|messages|risks|memories)$/.exec(url.pathname);
  if (!m) return false;
  const page = PAGES[m[1]!]!(db);
  const req = tableRequest(url);
  const format = url.searchParams.get('format');
  const sizeOnly = url.searchParams.get('size') === '1';
  if (format === null) await list(doris, send, res, page, req);
  else if (format === 'csv') await csv(doris, send, res, page, req, sizeOnly);
  else if ((format === 'jsonl' || format === 'training') && page.name === 'sessions') {
    await jsonl(doris, send, res, db, req, sizeOnly, exportOptions(url, format === 'training'));
  } else if (format === 'dpo' && page.name === 'sessions') {
    await dpo(doris, send, res, db, req, sizeOnly, exportOptions(url, true));
  } else throw new CompileError(`format must be csv${page.name === 'sessions' ? ', jsonl, training or dpo' : ''}`);
  return true;
}
