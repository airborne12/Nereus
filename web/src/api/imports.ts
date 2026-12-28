import { ApiError, get, parse, send } from './http.ts';

export const MAX_REQUEST = 32 * 1024 * 1024;
export const MAX_EXPANDED = 64 * 1024 * 1024;

export type Channel = 'sdk' | 'otlp' | 'cli' | 'upload' | 'http';

export interface IngestChildPayload {
  id: string;
  agentType?: string;
  description?: string;
  toolUseId?: string;
  raw: string;
}

export interface IngestRequest {
  channel: 'upload';
  setupId?: string;
  serviceName?: string;
  environment?: string;
  format: string;
  fileName: string;
  raw: string;
  subagents: IngestChildPayload[];
  clientRedactions: number;
  redact: boolean;
  runRules: boolean;
  expectedRevision?: string;
  force?: boolean;
}

export interface IngestResponse {
  status: 'imported' | 'unchanged' | 'new' | 'conflict';
  session: string;
  revision: string;
  currentRevision?: string | null;
  replaceable?: boolean;
  format: string;
  runtime: string;
  title: string | null;
  startedAt: string;
  branches: number;
  events: number;
  messages: number;
  risks: number | null;
  redactions: number;
  warnings: string[];
}

export interface Receipt {
  id: string;
  keyId?: string | null;
  receivedAt: string;
  channel: Channel;
  environment: string | null;
  status: 'verified' | 'imported' | 'unchanged' | 'rejected' | 'failed' | 'memories';
  reason: string | null;
  session: string | null;
  format: string | null;
  messages: number | null;
  events: number | null;
  branches: number | null;
  risks: number | null;
  redactions: number | null;
}

/** Enforce the actual encoded limits before either validation or a write. */
async function postSession(path: string, payload: IngestRequest, signal: AbortSignal) {
  const json = JSON.stringify(payload);
  const file = new Blob([json]);
  if (file.size > MAX_EXPANDED) throw new ApiError(413, 'The prepared request exceeds 64 MiB. No partial session was sent.');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  let body: string | Blob = json;
  if (file.size >= 1024 * 1024 && typeof CompressionStream !== 'undefined') {
    const gzip = file.stream().pipeThrough(new CompressionStream('gzip'), { signal });
    body = await new Response(gzip).blob();
    headers['content-encoding'] = 'gzip';
  }
  if ((typeof body === 'string' ? file.size : body.size) > MAX_REQUEST) {
    throw new ApiError(413, typeof body === 'string' ? 'This browser cannot compress the request. Use workstation sync.'
      : 'Compressed request exceeds 32 MiB. No partial session was sent.');
  }
  return parse<IngestResponse>(await fetch(path, { method: 'POST', headers, body, signal }));
}

export const preview = (payload: IngestRequest, signal: AbortSignal) =>
  postSession('/api/ingest/agents/validate', payload, signal);
/** The client may lose the response after a commit. Only a receipt for this precise
 * attempt and session can acknowledge the write. Don't transmit the file a second time. */
export async function ingest(payload: IngestRequest, checked: IngestResponse, signal: AbortSignal): Promise<IngestResponse> {
  try {
    const result = await postSession('/api/ingest/agents', payload, signal);
    if (!result || !['imported', 'unchanged'].includes(result.status) || result.session !== checked.session) {
      throw new Error('Missing upload response.');
    }
    return result;
  } catch (e) {
    if (signal.aborted || !payload.setupId || (e instanceof ApiError && e.status < 500)) throw e;
    const history = await recent({ channel: 'upload', setupId: payload.setupId }, signal).catch(() => null);
    const receipt = history?.items.find((r) => r.session === checked.session);
    if (receipt?.status !== 'imported' && receipt?.status !== 'unchanged') throw e;
    const warnings = [...checked.warnings, 'Confirmed by the server receipt after the connection was interrupted.'];
    if (receipt.reason === 'scan_pending') warnings.push('The risk scan has not finished. Run it again.');
    return { ...checked, status: receipt.status, risks: receipt.risks, warnings };
  }
}
export interface AgentSource { id: string; name: string; revoked: boolean; lastSessionAt: string | null }
export const recent = (params: { setupId?: string; channel?: Channel; keyId?: string; environment?: string; attention?: number }, signal: AbortSignal) =>
  get<{ items: Receipt[]; sources?: AgentSource[] }>('/api/agents/imports', params, signal);
export const createAgentKey = (name: string) =>
  send<{ id: number; key: string }>('POST', '/api/ingest-keys', { name, target: 'agents' });
