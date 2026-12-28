import type { IncomingMessage } from 'node:http';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { Channel } from '../../control/agent-imports.ts';
import { AuthError } from '../../control/auth/store.ts';
import { CompileError } from '../../semantics/search/compile.ts';
import { redactSecrets } from '../../semantics/trajectory/scrub.mjs';

const MAX_WIRE_BYTES = 32 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const unzip = promisify(gunzip);

export function importSetup(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) {
    throw new CompileError('setupId must be a UUID.');
  }
  return value;
}

export function importChannel(value: unknown): Channel | null {
  if (value == null) return null;
  if (value !== 'cli' && value !== 'http' && value !== 'upload' && value !== 'sdk' && value !== 'otlp') {
    throw new CompileError('Unknown import channel.');
  }
  return value;
}

export function importEnvironment(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,31}$/i.test(value) || redactSecrets(value).count) {
    throw new CompileError('Use a short environment name, e.g. production or staging.');
  }
  return value;
}

export async function readIngestJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new AuthError(415, 'Set Content-Type to application/json.');
  }
  const encoding = (req.headers['content-encoding'] ?? 'identity').toLowerCase();
  if (!['identity', 'gzip'].includes(encoding)) throw new AuthError(415, 'Use plain JSON or gzip.');
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open so an oversized or malformed request gets an actionable response.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_WIRE_BYTES) {
      req.resume();
      throw new AuthError(413, 'Request exceeds 32 MiB. Use gzip or split into smaller sessions.');
    }
    chunks.push(chunk);
  }
  let bytes: Buffer = Buffer.concat(chunks);
  if (encoding === 'gzip') {
    try { bytes = await unzip(bytes, { maxOutputLength: MAX_EXPANDED_BYTES }); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new AuthError(413, 'Uncompressed request exceeds 64 MiB.');
      throw new AuthError(400, 'Invalid gzip body. Compress the JSON or remove Content-Encoding.');
    }
  }
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new AuthError(400, 'Send a JSON object encoded in UTF-8.');
  }
}
