// This module also runs in a worker. Never send a File, its path, or its contents to a server here.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { inspectJsonl, projectJsonl } from '../../../../server/src/semantics/ingest/compact.mjs';
import { redactValue } from '../../../../server/src/semantics/trajectory/scrub.mjs';

export interface LocalFile { file: File; mask: boolean; limit: number }
export type LocalResult = Awaited<ReturnType<typeof prepareJsonl>>;
export type WorkerMessage = { progress: number } | { result: LocalResult } | { error: string };

// File.stream() keeps the original bytes off the JS heap. Each pass reads a
// consistent browser File snapshot, and the browser rejects subsequent changes.
export async function prepareJsonl({ file, mask, limit }: LocalFile, progress: (percent: number) => void) {
  let bytes = 0, reported = -1;
  async function* chunks() {
    const reader = file.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        const percent = Math.floor(50 * bytes / file.size);
        if (percent > reported) { reported = percent; progress(percent); }
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const info = await inspectJsonl(chunks());
  // Web Crypto is unavailable on private HTTP origins. Use the same canonical
  // message fingerprints as the CLI even there, including when masking text.
  const result = await projectJsonl(chunks(), info, mask ? redactValue : null, limit,
    (message) => bytesToHex(sha256(utf8ToBytes(message))));
  return { ...result, info };
}
