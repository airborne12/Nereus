interface JsonlInfo {
  id?: string;
  format: 'claude-jsonl' | 'codex-jsonl';
  sidechain: boolean;
  requests: boolean;
}

export function inspectJsonl(source: AsyncIterable<Uint8Array>): Promise<JsonlInfo>;
export function projectJsonl(
  source: AsyncIterable<Uint8Array>, inspected: JsonlInfo,
  scrub: ((input: unknown) => { value: unknown; count: number }) | null,
  limit: number, sha256: (text: string) => string,
): Promise<{ text: string; count: number; bytes: number }>;
