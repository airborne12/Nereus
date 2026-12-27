// Browser SDK credentials are public. Agent credentials are private writers.
import type pg from 'pg';
import { AgentImports } from './agent-imports.ts';
import { newToken, tokenHash } from './auth/secrets.ts';
import { AuthError } from './auth/store.ts';

export const INGEST_KEY_PREFIX = 'nereus_ingest';
export const AGENT_KEY_PREFIX = 'nereus_agent';

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v));

/** How long a key lookup is cached: a revoked key stops working within this time. */
const KEY_CACHE_MS = 10_000;

export class IngestKeys {
  private db: pg.Pool;
  readonly imports: AgentImports;
  private cache = new Map<string, { ok: boolean; until: number }>();
  constructor(db: pg.Pool) {
    this.db = db;
    this.imports = new AgentImports(db);
  }

  async list() {
    const r = await this.db.query('SELECT k.*, u.name AS created_by_name FROM ingest_keys k LEFT JOIN users u ON u.id = k.created_by ORDER BY k.id DESC');
    return r.rows.map((x) => ({ id: Number(x.id), name: x.name, target: x.target, prefix: x.prefix, createdBy: x.created_by_name ?? null,
      createdAt: iso(x.created_at), lastUsedAt: iso(x.last_used_at), revoked: x.revoked_at !== null }));
  }

  /** Returns the key itself once; only its hash is kept. */
  async create(userId: number, name: unknown, target: unknown = 'browser') {
    if (target !== 'agents' && target !== 'browser') throw new AuthError(400, 'target must be browser or agents');
    const clean = typeof name === 'string' ? name.trim() : '';
    if (clean.length === 0 || clean.length > 100) throw new AuthError(400, 'name must have 1 to 100 characters');
    const prefix = target === 'agents' ? AGENT_KEY_PREFIX : INGEST_KEY_PREFIX;
    const key = newToken(prefix);
    const r = await this.db.query('INSERT INTO ingest_keys (name, prefix, key_hash, created_by, target) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [clean, key.slice(0, prefix.length + 5), tokenHash(key), userId, target]);
    return { key, id: Number(r.rows[0].id) };
  }

  /** Preserve the writer ID so a rotated secret can keep updating the same sessions. */
  async rotateAgent(id: number) {
    const key = newToken(AGENT_KEY_PREFIX);
    const result = await this.db.query(`UPDATE ingest_keys SET key_hash = $1, prefix = $2, last_used_at = NULL
      WHERE id = $3 AND target = 'agents' AND revoked_at IS NULL`, [tokenHash(key), key.slice(0, AGENT_KEY_PREFIX.length + 5), id]);
    if (!result.rowCount) throw new AuthError(404, 'No active Agent key found.');
    return { id, key };
  }

  async revoke(id: number) {
    const r = await this.db.query('UPDATE ingest_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1', [id]);
    if (r.rowCount === 0) throw new AuthError(404, 'no such ingestion key');
    this.forget();
  }

  /** Private Agent keys are separate from browser keys and revocations take effect immediately. */
  async agentKeyId(token: string): Promise<number | null> {
    if (!token.startsWith(`${AGENT_KEY_PREFIX}_`)) return null;
    const r = await this.db.query(`SELECT id, last_used_at IS NULL OR last_used_at < now() - interval '1 minute' AS stale
      FROM ingest_keys WHERE key_hash = $1 AND target = 'agents' AND revoked_at IS NULL`, [tokenHash(token)]);
    const row = r.rows[0];
    if (!row) return null;
    if (row.stale) await this.db.query('UPDATE ingest_keys SET last_used_at = now() WHERE id = $1', [row.id]);
    return Number(row.id);
  }

  /** True for a live ingestion key (cached briefly); marks it used at most once a minute. */
  async verify(token: string): Promise<boolean> {
    if (!token.startsWith(`${INGEST_KEY_PREFIX}_`)) return false;
    const now = Date.now();
    const hit = this.cache.get(token);
    if (hit && hit.until > now) return hit.ok;
    const r = await this.db.query(`SELECT id, last_used_at IS NULL OR last_used_at < now() - interval '1 minute' AS stale
      FROM ingest_keys WHERE key_hash = $1 AND target = 'browser' AND revoked_at IS NULL`, [tokenHash(token)]);
    const ok = Boolean(r.rows[0]);
    if (this.cache.size > 10_000) this.cache.clear();
    this.cache.set(token, { ok, until: now + KEY_CACHE_MS });
    if (ok && r.rows[0].stale) await this.db.query('UPDATE ingest_keys SET last_used_at = now() WHERE id = $1', [r.rows[0].id]);
    return ok;
  }

  /** Forget cached lookups (after a revoke in this process). */
  forget(): void {
    this.cache.clear();
  }
}
