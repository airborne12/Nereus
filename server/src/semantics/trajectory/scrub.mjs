// Shared by the browser, the HTTP endpoint, exports and the downloadable Node CLI.
// Keep this module dependency-free: the SDK endpoint inlines it into one portable script.
const SECRET_FIELD = /^(?:api[_-]?key|client[_-]?secret|secret|password|passwd|(?:access|auth|refresh|id)[_-]?token|token|authorization|private[_-]?key)$/i;
const MASKED = /^\[REDACTED(?:_[A-Z_]+)?\]$/;

export function redactSecrets(input) {
  let count = 0;
  const text = input
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      () => { count++; return '[REDACTED_PRIVATE_KEY]'; })
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|nereus_[A-Za-z0-9_-]{16,})\b/g,
      () => { count++; return '[REDACTED_SECRET]'; })
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
      (_, prefix) => { count++; return prefix + '[REDACTED_TOKEN]'; })
    .replace(/\b((?:api[_-]?key|secret|password|passwd|(?:access|auth|refresh)[_-]?token)\s*['"]?\s*[:=]\s*['"]?)([^\s'",;\\}\]]{4,})/gi,
      (all, prefix, value) => {
        if (value.startsWith('[REDACTED')) return all;
        count++;
        return prefix + '[REDACTED]';
      });
  return { text, count };
}

// Redact decoded values, including JSON-encoded tool arguments. Never run a string replacement
// over JSON syntax: an escaped quote in a credential must not break the rest of a capture.
export function redactValue(input, depth = 0) {
  if (depth > 100) throw new Error('Capture nesting exceeds 100 levels');
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (/^[\[{]/.test(trimmed)) {
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { /* plain text or JSONL */ }
      if (parsed !== undefined) {
        const r = redactValue(parsed, depth + 1);
        return { value: r.count ? JSON.stringify(r.value) : input, count: r.count };
      }
    }
    const r = redactSecrets(input);
    return { value: r.text, count: r.count };
  }
  if (!input || typeof input !== 'object') return { value: input, count: 0 };
  let count = 0;
  const visit = (item, key) => {
    if (SECRET_FIELD.test(key) && item !== '' && item != null && !MASKED.test(String(item))) {
      count++;
      return '[REDACTED]';
    }
    const r = redactValue(item, depth + 1);
    count += r.count;
    return r.value;
  };
  const value = Array.isArray(input) ? input.map(visit)
    : Object.fromEntries(Object.entries(input).map(([k, v]) => [k, visit(v, k)]));
  return { value, count };
}

export function redactTranscript(text) {
  if (text.includes('\n')) {
    let single = true;
    try { JSON.parse(text); } catch { single = false; }
    if (!single) {
      let count = 0;
      const lines = text.split('\n').map((line) => {
        const r = redactValue(line);
        count += r.count;
        return r.value;
      });
      return { text: lines.join('\n'), count };
    }
  }
  const r = redactValue(text);
  return { text: r.value, count: r.count };
}
