export interface NereusOptions {
  apiKey?: string;
  baseUrl?: string;
  serviceName?: string;
  environment?: string;
  setupId?: string;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  fetch?: typeof fetch;
}

export interface SessionMeta {
  sessionId?: string;
  traceId?: string;
  userId?: string;
  title?: string;
  toolCallId?: string;
}

export interface ObserveOptions {
  name?: string;
  kind?: 'agent' | 'tool' | 'subagent';
  sessionId?: string;
  userId?: string;
  title?: string;
  toolCallId?: string;
  spawnToolCallId?: string;
}

export interface CompactionOptions {
  sessionId?: string;
  preTokens?: number;
  postTokens?: number;
  trigger?: string;
}

export declare class NereusClient {
  constructor(options?: NereusOptions);
  configure(options?: NereusOptions): this;
  withSession<T>(meta: SessionMeta, fn: (ctx: Required<Pick<SessionMeta, 'sessionId' | 'traceId'>>) => T): T;
  observe<F extends (...args: any[]) => any>(fn: F): F;
  observe<F extends (...args: any[]) => any>(options: ObserveOptions, fn: F): F;
  recordCompaction(options?: CompactionOptions): void;
  wrapOpenAI<T extends object>(client: T, options?: Pick<SessionMeta, 'sessionId' | 'userId' | 'title'>): T;
  wrapAnthropic<T extends object>(client: T, options?: Pick<SessionMeta, 'sessionId' | 'userId' | 'title'>): T;
  flush(): Promise<void>;
}

export declare const nereus: NereusClient;
export declare function initNereus(options?: NereusOptions): NereusClient;
export declare function withSession<T>(meta: SessionMeta, fn: (ctx: { sessionId: string; traceId: string }) => T): T;
export declare function observe<F extends (...args: any[]) => any>(fn: F): F;
export declare function observe<F extends (...args: any[]) => any>(options: ObserveOptions, fn: F): F;
export declare function wrapOpenAI<T extends object>(client: T, options?: Pick<SessionMeta, 'sessionId' | 'userId' | 'title'>): T;
export declare function wrapAnthropic<T extends object>(client: T, options?: Pick<SessionMeta, 'sessionId' | 'userId' | 'title'>): T;
export declare function recordCompaction(options?: CompactionOptions): void;
export declare function flush(): Promise<void>;
