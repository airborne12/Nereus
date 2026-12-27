// Canonical JSON and the hashes that identify blocks, API messages and tool arguments.

import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical.mjs';
export { canonicalJson } from './canonical.mjs';

export function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * Fingerprint of role, kind and canonical content, including the call id for tools. Equal
 * plain text can share a fingerprint. Its occurrences still have different message sequences.
 */
export function blockHash(role: string, kind: string, text: string, payload: unknown, callId: string | null): string {
  const plain = (payload === null || payload === undefined) && callId === null;
  const content = plain ? text : canonicalJson({ callId, payload: payload ?? null, text });
  return sha256(`${role}\n${kind}\n${content}`);
}

/** The hash Claude Code's request log uses for one API message `{role, content}`. */
export function apiMessageHash(message: unknown): string {
  return sha256(canonicalJson(message));
}

/** Hash of a tool name and its canonical arguments, for finding repeated calls. */
export function argsHash(name: string, args: unknown): string {
  return sha256(`${name}\n${canonicalJson(args ?? null)}`).slice(0, 32);
}
