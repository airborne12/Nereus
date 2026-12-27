import { type Risk, type Row, sessionPath, type Statement } from './agents.ts';
import { get, send } from './http.ts';

export const filters = ['all', 'pending', 'suspect', 'failed', 'success', 'clean', 'errors', 'flags', 'lessons', 'training'] as const;
export type Filter = (typeof filters)[number];
export type Ranking = 'tool' | 'model' | 'tokens' | 'errors' | 'cache';
export type Outcome = 'success' | 'failed' | 'unknown';

export interface CohortFilter {
  model?: string;
  version?: string;
  prompt?: string;
}

interface QueryResult { sql: Statement[]; elapsedMs: number }
export interface Overview extends QueryResult {
  counts: Row;
  sessions: Row[];
  cohorts: Row[];
  pairs: Row[];
  memories: Row[];
  pageSize: number;
}
export interface Runtime extends QueryResult { totals: Row; trend: Row[]; buckets: number; calls: Row[]; tools: Row[] }
export interface Signals extends QueryResult {
  failures: Row[]; violations: Row[]; last: Row | null;
  flags: Pick<Risk, 'session_id' | 'rule' | 'first_seq' | 'rule_name' | 'rule_version' | 'judgment'>[];
}
export interface Timeline extends QueryResult { events: Row[]; pageSize: number }
export interface Telemetry extends QueryResult { spans: Row[]; logs: Row[] }
export interface ContextLoss extends QueryResult { query: string; dropped: Row[]; repeats: Row[] }

export interface Review {
  sourceVersion: string;
  previous: string | null;
  outcome: Outcome;
  taskKey: string;
  evidence: { session: string; seq: number } | null;
  reason: string;
  lesson: string;
  training: boolean;
}

const interval = (from: number, to: number) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
const cohortParams = (c?: CohortFilter) => ({
  model: c?.model || undefined,
  version: c?.version || undefined,
  prompt: c?.prompt || undefined,
});

export const overview = (from: number, to: number, view: Filter, offset: number, q: string, signal: AbortSignal, cohort?: CohortFilter) =>
  get<Overview>('/api/agents/overview', { ...interval(from, to), view, offset, q: q || undefined, ...cohortParams(cohort) }, signal);
export const runtime = (from: number, to: number, sort: Ranking, signal: AbortSignal, cohort?: CohortFilter) =>
  get<Runtime>('/api/agents/runtime', { ...interval(from, to), sort, ...cohortParams(cohort) }, signal);
export const signals = (id: string, signal: AbortSignal) =>
  get<Signals>(`${sessionPath(id)}/signals`, {}, signal);
export const timeline = (id: string, turn: number, offset: number, focus: number, signal: AbortSignal) =>
  get<Timeline>(`${sessionPath(id)}/timeline`, { turn, offset, focus }, signal);
export const contextLoss = (id: string, q: string, signal: AbortSignal) =>
  get<ContextLoss>(`${sessionPath(id)}/context-loss`, { q: q || undefined }, signal);
export const telemetry = (traces: readonly string[], signal: AbortSignal) =>
  get<Telemetry>('/api/agents/telemetry', { traces: traces.join(',') }, signal);
export const history = (id: string, signal: AbortSignal) =>
  get<QueryResult & { reviews: Row[] }>(`${sessionPath(id)}/reviews`, {}, signal);
export const saveReview = (id: string, review: Review) =>
  send<{ review: Row }>('POST', `${sessionPath(id)}/reviews`, review);

export interface IngestChildPayload {
  id: string;
  agentType?: string;
  description?: string;
  toolUseId?: string;
  raw: string;
}

export interface IngestRequest {
  format?: string;
  sessionId?: string;
  fileName?: string;
  raw: string;
  subagents?: IngestChildPayload[];
  redact?: boolean;
  runRules?: boolean;
  force?: boolean;
}

export interface IngestResponse {
  ok: boolean;
  status: 'imported' | 'unchanged';
  session: string;
  format: string;
  runtime?: string;
  title?: string | null;
  branches: number;
  events: number;
  messages: number;
  risks?: number | null;
  redactions?: number;
}

export const ingestTrajectory = (payload: IngestRequest) =>
  send<IngestResponse>('POST', '/api/ingest/agents', payload);

export const createIngestKey = (name: string) =>
  send<{ id: number; name: string; key: string }>('POST', '/api/ingest-keys', { name });
