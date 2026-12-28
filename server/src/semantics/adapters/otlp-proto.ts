// Zero-dependency OTLP/HTTP trace decoder supporting both application/json and
// application/x-protobuf (opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest).
import { redactValue } from '../trajectory/scrub.mjs';

export interface OtlpEvent {
  timeUnixNano: bigint;
  timestamp: string;
  isoTime: string;
  name: string;
  attributes: Record<string, unknown>;
}

export interface OtlpLink {
  trace_id: string;
  span_id: string;
  trace_state: string;
  attributes: Record<string, unknown>;
}

export interface OtlpSpan {
  serviceName: string;
  serviceInstanceId: string | null;
  traceId: string;
  spanId: string;
  parentSpanId: string;
  traceState: string;
  name: string;
  kind: string;
  startUnixNano: bigint;
  endUnixNano: bigint;
  startIso: string;
  endIso: string;
  timestamp: string;
  endTime: string;
  durationUs: number;
  statusCode: 'STATUS_CODE_UNSET' | 'STATUS_CODE_OK' | 'STATUS_CODE_ERROR';
  statusMessage: string;
  attributes: Record<string, unknown>;
  resourceAttributes: Record<string, unknown>;
  events: OtlpEvent[];
  links: OtlpLink[];
  scopeName: string;
  scopeVersion: string;
}

const SPAN_KINDS = [
  'SPAN_KIND_UNSPECIFIED',
  'SPAN_KIND_INTERNAL',
  'SPAN_KIND_SERVER',
  'SPAN_KIND_CLIENT',
  'SPAN_KIND_PRODUCER',
  'SPAN_KIND_CONSUMER',
] as const;

const STATUS_CODES = ['STATUS_CODE_UNSET', 'STATUS_CODE_OK', 'STATUS_CODE_ERROR'] as const;

/** Format nanoseconds since Unix epoch into Doris UTC DATETIME(6) and ISO 8601. */
export function formatUnixNano(ns: bigint, fallbackMs = Date.now()): { doris: string; iso: string; safeNs: bigint } {
  const effective = ns > 0n ? ns : BigInt(fallbackMs) * 1_000_000n;
  const ms = Number(effective / 1_000_000n);
  const subMsMicros = Number((effective % 1_000_000n) / 1_000n);
  const baseIso = new Date(Number.isFinite(ms) ? ms : fallbackMs).toISOString();
  // baseIso is YYYY-MM-DDTHH:mm:ss.sssZ; replace millisecond fraction with full 6-digit microseconds.
  const micros = Math.floor((Number(effective / 1_000n) % 1_000_000 + 1_000_000) % 1_000_000);
  const prefix = baseIso.slice(0, 19);
  const microStr = String(micros).padStart(6, '0');
  const doris = `${prefix.replace('T', ' ')}.${microStr}`;
  const iso = `${prefix}.${microStr.slice(0, 3)}Z`;
  void subMsMicros;
  return { doris, iso, safeNs: effective };
}

function normalizeHexId(raw: unknown, expectedHexLen: number): string {
  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    return Buffer.from(raw).toString('hex').toLowerCase();
  }
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[0-9a-fA-F]+$/.test(trimmed) && (trimmed.length === expectedHexLen || trimmed.length === expectedHexLen / 2)) {
    return trimmed.toLowerCase().padStart(expectedHexLen, '0');
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === expectedHexLen / 2) return decoded.toString('hex').toLowerCase();
  } catch { /* fall through */ }
  return trimmed.replace(/[^0-9a-fA-F]/g, '').toLowerCase().slice(0, expectedHexLen);
}

function parseNano(raw: unknown): bigint {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : 0n;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Values below 1e13 are milliseconds or seconds; convert to nanoseconds.
    if (raw < 1e11) return BigInt(Math.round(raw * 1e9));
    if (raw < 1e14) return BigInt(Math.round(raw * 1e6));
    return BigInt(Math.round(raw));
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (/^\d+$/.test(s)) return BigInt(s);
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) return BigInt(parsed) * 1_000_000n;
  }
  return 0n;
}

function unwrapJsonValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'object' || Array.isArray(val)) return val;
  const obj = val as Record<string, unknown>;
  if ('stringValue' in obj) return String(obj.stringValue ?? '');
  if ('boolValue' in obj) return Boolean(obj.boolValue);
  if ('intValue' in obj) {
    const n = Number(obj.intValue);
    return Number.isSafeInteger(n) ? n : String(obj.intValue);
  }
  if ('doubleValue' in obj) return Number(obj.doubleValue);
  if ('bytesValue' in obj) return String(obj.bytesValue ?? '');
  if ('arrayValue' in obj) {
    const values = (obj.arrayValue as { values?: unknown[] } | null)?.values;
    return Array.isArray(values) ? values.map(unwrapJsonValue) : [];
  }
  if ('kvlistValue' in obj) {
    const values = (obj.kvlistValue as { values?: unknown[] } | null)?.values;
    return parseJsonAttributes(values);
  }
  return obj;
}

function parseJsonAttributes(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out: Record<string, unknown> = {};
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const kv = item as { key?: unknown; value?: unknown };
      if (typeof kv.key === 'string' && kv.key) out[kv.key] = unwrapJsonValue(kv.value);
    }
    return out;
  }
  if (typeof raw === 'object') {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

function normalizeSpanKind(raw: unknown): string {
  if (typeof raw === 'number' && raw >= 0 && raw < SPAN_KINDS.length) return SPAN_KINDS[raw]!;
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (upper.startsWith('SPAN_KIND_')) return upper;
    const mapped = `SPAN_KIND_${upper}`;
    if ((SPAN_KINDS as readonly string[]).includes(mapped)) return mapped;
  }
  return 'SPAN_KIND_INTERNAL';
}

function normalizeStatusCode(raw: unknown): 'STATUS_CODE_UNSET' | 'STATUS_CODE_OK' | 'STATUS_CODE_ERROR' {
  if (typeof raw === 'number' && raw >= 0 && raw < STATUS_CODES.length) return STATUS_CODES[raw]!;
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (upper === 'STATUS_CODE_ERROR' || upper === 'ERROR' || upper === '2') return 'STATUS_CODE_ERROR';
    if (upper === 'STATUS_CODE_OK' || upper === 'OK' || upper === '1') return 'STATUS_CODE_OK';
  }
  return 'STATUS_CODE_UNSET';
}

/** Decode OTLP JSON ExportTraceServiceRequest into normalized spans. */
export function parseOtlpJson(body: Record<string, unknown>, nowMs = Date.now()): OtlpSpan[] {
  const resourceSpans = Array.isArray(body.resourceSpans)
    ? body.resourceSpans
    : Array.isArray(body.resource_spans)
      ? body.resource_spans
      : [];
  const out: OtlpSpan[] = [];
  for (const rs of resourceSpans) {
    if (!rs || typeof rs !== 'object') continue;
    const rsObj = rs as Record<string, unknown>;
    const resource = (rsObj.resource && typeof rsObj.resource === 'object') ? rsObj.resource as Record<string, unknown> : {};
    const resourceAttributes = parseJsonAttributes(resource.attributes);
    const serviceName = typeof resourceAttributes['service.name'] === 'string' && resourceAttributes['service.name'].trim()
      ? resourceAttributes['service.name'].trim()
      : 'unknown-agent-service';
    const serviceInstanceId = typeof resourceAttributes['service.instance.id'] === 'string'
      ? resourceAttributes['service.instance.id']
      : null;
    const scopeSpans = Array.isArray(rsObj.scopeSpans)
      ? rsObj.scopeSpans
      : Array.isArray(rsObj.scope_spans)
        ? rsObj.scope_spans
        : [];
    for (const ss of scopeSpans) {
      if (!ss || typeof ss !== 'object') continue;
      const ssObj = ss as Record<string, unknown>;
      const scope = (ssObj.scope && typeof ssObj.scope === 'object') ? ssObj.scope as Record<string, unknown> : {};
      const scopeName = typeof scope.name === 'string' ? scope.name : '';
      const scopeVersion = typeof scope.version === 'string' ? scope.version : '';
      const spans = Array.isArray(ssObj.spans) ? ssObj.spans : [];
      for (const sp of spans) {
        if (!sp || typeof sp !== 'object') continue;
        const s = sp as Record<string, unknown>;
        const traceId = normalizeHexId(s.traceId ?? s.trace_id, 32);
        const spanId = normalizeHexId(s.spanId ?? s.span_id, 16);
        if (!traceId || !spanId) continue;
        const parentSpanId = normalizeHexId(s.parentSpanId ?? s.parent_span_id, 16);
        const startRaw = parseNano(s.startTimeUnixNano ?? s.start_time_unix_nano);
        const endRaw = parseNano(s.endTimeUnixNano ?? s.end_time_unix_nano);
        const start = formatUnixNano(startRaw, nowMs);
        const end = formatUnixNano(endRaw >= start.safeNs ? endRaw : start.safeNs, nowMs);
        const durationUs = Math.max(0, Number((end.safeNs - start.safeNs) / 1_000n));
        const statusObj = (s.status && typeof s.status === 'object') ? s.status as Record<string, unknown> : {};
        const statusCode = normalizeStatusCode(statusObj.code);
        const statusMessage = typeof statusObj.message === 'string' ? statusObj.message : '';
        const attributes = parseJsonAttributes(s.attributes);
        const rawEvents = Array.isArray(s.events) ? s.events : [];
        const events: OtlpEvent[] = rawEvents
          .filter((ev): ev is Record<string, unknown> => Boolean(ev && typeof ev === 'object'))
          .map((ev) => {
            const evTime = formatUnixNano(parseNano(ev.timeUnixNano ?? ev.time_unix_nano), nowMs);
            return {
              timeUnixNano: evTime.safeNs,
              timestamp: evTime.doris,
              isoTime: evTime.iso,
              name: typeof ev.name === 'string' ? ev.name : 'event',
              attributes: parseJsonAttributes(ev.attributes),
            };
          });
        const rawLinks = Array.isArray(s.links) ? s.links : [];
        const links: OtlpLink[] = rawLinks
          .filter((ln): ln is Record<string, unknown> => Boolean(ln && typeof ln === 'object'))
          .map((ln) => ({
            trace_id: normalizeHexId(ln.traceId ?? ln.trace_id, 32),
            span_id: normalizeHexId(ln.spanId ?? ln.span_id, 16),
            trace_state: typeof (ln.traceState ?? ln.trace_state) === 'string' ? String(ln.traceState ?? ln.trace_state) : '',
            attributes: parseJsonAttributes(ln.attributes),
          }));
        out.push({
          serviceName,
          serviceInstanceId,
          traceId,
          spanId,
          parentSpanId,
          traceState: typeof (s.traceState ?? s.trace_state) === 'string' ? String(s.traceState ?? s.trace_state) : '',
          name: typeof s.name === 'string' && s.name ? s.name : 'span',
          kind: normalizeSpanKind(s.kind),
          startUnixNano: start.safeNs,
          endUnixNano: end.safeNs,
          startIso: start.iso,
          endIso: end.iso,
          timestamp: start.doris,
          endTime: end.doris,
          durationUs,
          statusCode,
          statusMessage,
          attributes,
          resourceAttributes,
          events,
          links,
          scopeName,
          scopeVersion,
        });
      }
    }
  }
  return out;
}

// Minimal Protobuf wire reader for OTLP ExportTraceServiceRequest (proto3).
class ProtoReader {
  readonly buf: Uint8Array;
  pos = 0;
  readonly end: number;

  constructor(buf: Uint8Array, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  eof(): boolean {
    return this.pos >= this.end;
  }

  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.end) {
      const byte = this.buf[this.pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error('Malformed protobuf varint');
    }
    throw new Error('Unexpected EOF reading protobuf varint');
  }

  fixed64(): bigint {
    if (this.pos + 8 > this.end) throw new Error('Unexpected EOF reading fixed64');
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getBigUint64(0, true);
  }

  double(): number {
    if (this.pos + 8 > this.end) throw new Error('Unexpected EOF reading double');
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getFloat64(0, true);
  }

  bytes(): Uint8Array {
    const len = Number(this.varint());
    if (len < 0 || this.pos + len > this.end) throw new Error('Malformed protobuf length-delimited field');
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  string(): string {
    return Buffer.from(this.bytes()).toString('utf8');
  }

  sub(): ProtoReader {
    const slice = this.bytes();
    return new ProtoReader(slice, 0, slice.length);
  }

  skip(wireType: number): void {
    if (wireType === 0) { this.varint(); return; }
    if (wireType === 1) { this.fixed64(); return; }
    if (wireType === 2) { this.bytes(); return; }
    if (wireType === 5) {
      if (this.pos + 4 > this.end) throw new Error('Unexpected EOF skipping fixed32');
      this.pos += 4;
      return;
    }
    throw new Error(`Unsupported protobuf wire type ${wireType}`);
  }
}

function decodeAnyValue(r: ProtoReader): unknown {
  let out: unknown = null;
  while (!r.eof()) {
    const tag = Number(r.varint());
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) out = r.string();
    else if (field === 2 && wire === 0) out = r.varint() !== 0n;
    else if (field === 3 && wire === 0) {
      const signed = BigInt.asIntN(64, r.varint());
      const num = Number(signed);
      out = Number.isSafeInteger(num) ? num : signed.toString();
    } else if (field === 4 && wire === 1) out = r.double();
    else if (field === 5 && wire === 2) {
      const sub = r.sub();
      const arr: unknown[] = [];
      while (!sub.eof()) {
        const t = Number(sub.varint());
        if ((t >>> 3) === 1 && (t & 7) === 2) arr.push(decodeAnyValue(sub.sub()));
        else sub.skip(t & 7);
      }
      out = arr;
    } else if (field === 6 && wire === 2) {
      const sub = r.sub();
      const map: Record<string, unknown> = {};
      while (!sub.eof()) {
        const t = Number(sub.varint());
        if ((t >>> 3) === 1 && (t & 7) === 2) {
          const kv = decodeKeyValue(sub.sub());
          if (kv.key) map[kv.key] = kv.value;
        } else sub.skip(t & 7);
      }
      out = map;
    } else if (field === 7 && wire === 2) out = Buffer.from(r.bytes()).toString('base64');
    else r.skip(wire);
  }
  return out;
}

function decodeKeyValue(r: ProtoReader): { key: string; value: unknown } {
  let key = '';
  let value: unknown = null;
  while (!r.eof()) {
    const tag = Number(r.varint());
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) key = r.string();
    else if (field === 2 && wire === 2) value = decodeAnyValue(r.sub());
    else r.skip(wire);
  }
  return { key, value };
}

/** Decode OTLP Protobuf ExportTraceServiceRequest into normalized spans. */
export function parseOtlpProtobuf(bytes: Uint8Array, nowMs = Date.now()): OtlpSpan[] {
  const root = new ProtoReader(bytes);
  const resourceSpans: Record<string, unknown>[] = [];
  while (!root.eof()) {
    const tag = Number(root.varint());
    if ((tag >>> 3) !== 1 || (tag & 7) !== 2) { root.skip(tag & 7); continue; }
    const rs = root.sub();
    const resAttrs: Record<string, unknown> = {};
    const scopeSpans: Record<string, unknown>[] = [];
    while (!rs.eof()) {
      const rsTag = Number(rs.varint());
      const rsField = rsTag >>> 3;
      const rsWire = rsTag & 7;
      if (rsField === 1 && rsWire === 2) {
        const res = rs.sub();
        while (!res.eof()) {
          const t = Number(res.varint());
          if ((t >>> 3) === 1 && (t & 7) === 2) {
            const kv = decodeKeyValue(res.sub());
            if (kv.key) resAttrs[kv.key] = kv.value;
          } else res.skip(t & 7);
        }
      } else if (rsField === 2 && rsWire === 2) {
        const ss = rs.sub();
        let scopeName = '';
        let scopeVersion = '';
        const spans: Record<string, unknown>[] = [];
        while (!ss.eof()) {
          const ssTag = Number(ss.varint());
          const ssField = ssTag >>> 3;
          const ssWire = ssTag & 7;
          if (ssField === 1 && ssWire === 2) {
            const sc = ss.sub();
            while (!sc.eof()) {
              const t = Number(sc.varint());
              if ((t >>> 3) === 1 && (t & 7) === 2) scopeName = sc.string();
              else if ((t >>> 3) === 2 && (t & 7) === 2) scopeVersion = sc.string();
              else sc.skip(t & 7);
            }
          } else if (ssField === 2 && ssWire === 2) {
            const sp = ss.sub();
            const spanObj: Record<string, unknown> = { attributes: {} as Record<string, unknown>, events: [] as unknown[], links: [] as unknown[] };
            while (!sp.eof()) {
              const spTag = Number(sp.varint());
              const f = spTag >>> 3;
              const w = spTag & 7;
              if (f === 1 && w === 2) spanObj.traceId = Buffer.from(sp.bytes()).toString('hex');
              else if (f === 2 && w === 2) spanObj.spanId = Buffer.from(sp.bytes()).toString('hex');
              else if (f === 3 && w === 2) spanObj.traceState = sp.string();
              else if (f === 4 && w === 2) spanObj.parentSpanId = Buffer.from(sp.bytes()).toString('hex');
              else if (f === 5 && w === 2) spanObj.name = sp.string();
              else if (f === 6 && w === 0) spanObj.kind = Number(sp.varint());
              else if (f === 7 && w === 1) spanObj.startTimeUnixNano = sp.fixed64();
              else if (f === 8 && w === 1) spanObj.endTimeUnixNano = sp.fixed64();
              else if (f === 9 && w === 2) {
                const kv = decodeKeyValue(sp.sub());
                if (kv.key) (spanObj.attributes as Record<string, unknown>)[kv.key] = kv.value;
              } else if (f === 11 && w === 2) {
                const ev = sp.sub();
                const evObj: Record<string, unknown> = { attributes: {} as Record<string, unknown> };
                while (!ev.eof()) {
                  const et = Number(ev.varint());
                  if ((et >>> 3) === 1 && (et & 7) === 1) evObj.timeUnixNano = ev.fixed64();
                  else if ((et >>> 3) === 2 && (et & 7) === 2) evObj.name = ev.string();
                  else if ((et >>> 3) === 3 && (et & 7) === 2) {
                    const kv = decodeKeyValue(ev.sub());
                    if (kv.key) (evObj.attributes as Record<string, unknown>)[kv.key] = kv.value;
                  } else ev.skip(et & 7);
                }
                (spanObj.events as unknown[]).push(evObj);
              } else if (f === 13 && w === 2) {
                const ln = sp.sub();
                const lnObj: Record<string, unknown> = { attributes: {} as Record<string, unknown> };
                while (!ln.eof()) {
                  const lt = Number(ln.varint());
                  if ((lt >>> 3) === 1 && (lt & 7) === 2) lnObj.traceId = Buffer.from(ln.bytes()).toString('hex');
                  else if ((lt >>> 3) === 2 && (lt & 7) === 2) lnObj.spanId = Buffer.from(ln.bytes()).toString('hex');
                  else if ((lt >>> 3) === 3 && (lt & 7) === 2) lnObj.traceState = ln.string();
                  else if ((lt >>> 3) === 4 && (lt & 7) === 2) {
                    const kv = decodeKeyValue(ln.sub());
                    if (kv.key) (lnObj.attributes as Record<string, unknown>)[kv.key] = kv.value;
                  } else ln.skip(lt & 7);
                }
                (spanObj.links as unknown[]).push(lnObj);
              } else if (f === 15 && w === 2) {
                const st = sp.sub();
                const stObj: Record<string, unknown> = {};
                while (!st.eof()) {
                  const stt = Number(st.varint());
                  if ((stt >>> 3) === 2 && (stt & 7) === 2) stObj.message = st.string();
                  else if ((stt >>> 3) === 3 && (stt & 7) === 0) stObj.code = Number(st.varint());
                  else st.skip(stt & 7);
                }
                spanObj.status = stObj;
              } else sp.skip(w);
            }
            spans.push(spanObj);
          } else ss.skip(ssWire);
        }
        scopeSpans.push({ scope: { name: scopeName, version: scopeVersion }, spans });
      } else rs.skip(rsWire);
    }
    resourceSpans.push({ resource: { attributes: resAttrs }, scopeSpans });
  }
  return parseOtlpJson({ resourceSpans }, nowMs);
}

/** Redact secrets in span attributes, events, links and status messages in place-safe copies. */
export function redactOtlpSpans(spans: readonly OtlpSpan[]): { spans: OtlpSpan[]; redactions: number } {
  let redactions = 0;
  const scrub = <T>(val: T): T => {
    const res = redactValue(val);
    redactions += res.count;
    return res.value as T;
  };
  const out = spans.map((s) => ({
    ...s,
    name: scrub(s.name),
    statusMessage: scrub(s.statusMessage),
    attributes: scrub(s.attributes),
    resourceAttributes: scrub(s.resourceAttributes),
    events: s.events.map((e) => ({ ...e, name: scrub(e.name), attributes: scrub(e.attributes) })),
    links: s.links.map((l) => ({ ...l, attributes: scrub(l.attributes) })),
  }));
  return { spans: out, redactions };
}

/** Convert a normalized OTLP span to the exact Stream Load JSON row of `${db}.otel_traces`. */
export function toOtelTraceRow(s: OtlpSpan): Record<string, unknown> {
  return {
    service_name: s.serviceName,
    timestamp: s.timestamp,
    service_instance_id: s.serviceInstanceId,
    trace_id: s.traceId,
    span_id: s.spanId,
    trace_state: s.traceState,
    parent_span_id: s.parentSpanId || '',
    span_name: s.name.slice(0, 1024),
    span_kind: s.kind,
    end_time: s.endTime,
    duration: s.durationUs,
    span_attributes: s.attributes,
    events: s.events.map((e) => ({ timestamp: e.timestamp, name: e.name, attributes: e.attributes })),
    links: s.links,
    status_message: s.statusMessage,
    status_code: s.statusCode,
    resource_attributes: s.resourceAttributes,
    scope_name: s.scopeName,
    scope_version: s.scopeVersion,
    is_root: s.parentSpanId ? 0 : 1,
  };
}

function flattenDorisVariant(obj: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      flattenDorisVariant(v as Record<string, unknown>, path, out);
    } else if (v !== null && v !== undefined) {
      out[path] = v;
    }
  }
  return out;
}

/** Rehydrate an OtlpSpan from a Doris `otel_traces` SELECT row so streaming batches can merge cleanly. */
export function fromOtelTraceRow(r: Record<string, unknown>): OtlpSpan | null {
  const traceId = typeof r.trace_id === 'string' ? r.trace_id : '';
  const spanId = typeof r.span_id === 'string' ? r.span_id : '';
  if (!traceId || !spanId) return null;
  const parseJsonObj = (v: unknown): Record<string, unknown> => {
    if (!v) return {};
    let rawObj: Record<string, unknown> = {};
    if (typeof v === 'string') {
      try {
        const p = JSON.parse(v);
        rawObj = p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : {};
      } catch { return {}; }
    } else if (typeof v === 'object' && !Array.isArray(v)) {
      rawObj = v as Record<string, unknown>;
    }
    return flattenDorisVariant(rawObj);
  };
  const parseJsonArr = (v: unknown): unknown[] => {
    if (!v) return [];
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') {
      try {
        const p = JSON.parse(v);
        return Array.isArray(p) ? p : [];
      } catch { return []; }
    }
    return [];
  };
  const tsStr = String(r.timestamp ?? '');
  const endStr = String(r.end_time ?? tsStr);
  const toNano = (dorisDt: string): bigint => {
    const clean = dorisDt.trim().replace(' ', 'T');
    const ms = Date.parse(clean.endsWith('Z') ? clean : `${clean.slice(0, 23)}Z`);
    const microMatch = /\.(\d{1,6})/.exec(clean);
    const subMsUs = microMatch ? Number(microMatch[1]!.padEnd(6, '0').slice(3, 6)) : 0;
    return Number.isFinite(ms) ? BigInt(ms) * 1_000_000n + BigInt(subMsUs) * 1_000n : 0n;
  };
  const start = formatUnixNano(toNano(tsStr));
  const durationUs = Number(r.duration ?? 0);
  const endNs = start.safeNs + BigInt(Math.max(0, Math.round(durationUs))) * 1_000n;
  const end = formatUnixNano(endNs >= start.safeNs ? endNs : toNano(endStr));
  return {
    serviceName: String(r.service_name ?? 'unknown-agent-service'),
    serviceInstanceId: r.service_instance_id == null ? null : String(r.service_instance_id),
    traceId,
    spanId,
    parentSpanId: String(r.parent_span_id ?? ''),
    traceState: String(r.trace_state ?? ''),
    name: String(r.span_name ?? 'span'),
    kind: String(r.span_kind ?? 'SPAN_KIND_INTERNAL'),
    startUnixNano: start.safeNs,
    endUnixNano: end.safeNs,
    startIso: start.iso,
    endIso: end.iso,
    timestamp: start.doris,
    endTime: end.doris,
    durationUs: Math.max(0, durationUs),
    statusCode: normalizeStatusCode(r.status_code),
    statusMessage: String(r.status_message ?? ''),
    attributes: parseJsonObj(r.span_attributes),
    resourceAttributes: parseJsonObj(r.resource_attributes),
    events: parseJsonArr(r.events).map((ev) => {
      const eObj = (ev && typeof ev === 'object') ? ev as Record<string, unknown> : {};
      const evT = formatUnixNano(toNano(String(eObj.timestamp ?? tsStr)));
      return {
        timeUnixNano: evT.safeNs,
        timestamp: evT.doris,
        isoTime: evT.iso,
        name: String(eObj.name ?? 'event'),
        attributes: parseJsonObj(eObj.attributes),
      };
    }),
    links: parseJsonArr(r.links).map((ln) => {
      const lObj = (ln && typeof ln === 'object') ? ln as Record<string, unknown> : {};
      return {
        trace_id: String(lObj.trace_id ?? ''),
        span_id: String(lObj.span_id ?? ''),
        trace_state: String(lObj.trace_state ?? ''),
        attributes: parseJsonObj(lObj.attributes),
      };
    }),
    scopeName: String(r.scope_name ?? ''),
    scopeVersion: String(r.scope_version ?? ''),
  };
}
