import type pg from 'pg';

export type Channel = 'upload' | 'cli' | 'http' | 'sdk' | 'otlp';
export interface ImportSource {
  setupId: string | null;
  environment: string | null;
  channel: Channel;
  keyId: number | null;
  userId: number | null;
}

export interface Receipt {
  status: 'verified' | 'imported' | 'unchanged' | 'rejected' | 'failed' | 'memories';
  reason?: string;
  session?: string;
  format?: string;
  messages?: number;
  events?: number;
  branches?: number;
  risks?: number | null;
  redactions?: number;
}

/** Bounded operational history, separate from the trajectory and its event timestamps. */
export class AgentImports {
  private pool: pg.Pool;
  private pruneAfter = 0;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  /** Lock every incoming ID across app replicas. The transaction ends with the writer
   * even if a process exits and the connection is closed. No payloads go into Postgres. */
  async withWriter<T>(db: string, ids: string[], write: () => Promise<T>): Promise<T | null> {
    const conn = await this.pool.connect();
    let discard = false;
    try {
      await conn.query('BEGIN');
      const locked = await conn.query(`SELECT bool_and(pg_try_advisory_xact_lock(hashtextextended(unit, 727002))) AS ok
        FROM unnest($1::text[]) AS unit`, [ids.map((id) => db + '/' + id)]);
      return locked.rows[0].ok ? await write() : null;
    } finally {
      // This transaction only holds locks, never data changes.
      try { await conn.query('ROLLBACK'); } catch { discard = true; }
      conn.release(discard);
    }
  }

  async record(source: ImportSource, r: Receipt): Promise<void> {
    await this.pool.query(`INSERT INTO agent_imports
      (setup_id, channel, environment, key_id, user_id, status, reason, session_id, format, messages, events, branches, risks, redactions)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [source.setupId, source.channel, source.environment, source.keyId, source.userId,
        r.status, r.reason, r.session, r.format, r.messages, r.events, r.branches, r.risks, r.redactions]);
    if (Date.now() >= this.pruneAfter) {
      this.pruneAfter = Date.now() + 3600_000;
      await this.pool.query("DELETE FROM agent_imports WHERE received_at < now() - interval '30 days'");
    }
  }

  /** Show administrators which private source has delivered a real session. A successful
   * credentials check or an idle sync can update last_used_at without writing anything. */
  async sources() {
    const result = await this.pool.query(`SELECT k.id::text, k.name, k.revoked_at IS NOT NULL AS revoked,
      (SELECT received_at FROM agent_imports a WHERE a.key_id = k.id AND a.received_at >= now() - interval '30 days'
        AND a.status IN ('imported','unchanged') ORDER BY received_at DESC, id DESC LIMIT 1) AS "lastSessionAt"
      FROM ingest_keys k WHERE k.target = 'agents'
        AND (k.revoked_at IS NULL OR k.revoked_at >= now() - interval '30 days')
      ORDER BY k.name, k.id`);
    return result.rows;
  }

  async recent({ setup, channel, environment, keyId, attention, admin }: {
    setup: string | null; channel: Channel | null; environment: string | null; keyId?: number; attention: boolean; admin: boolean;
  }) {
    const result = await this.pool.query(`SELECT id, received_at AS "receivedAt", channel, environment,
      ${admin ? 'key_id::text AS "keyId",' : ''}
      status, reason, session_id AS session, format, messages, events, branches, risks, redactions
      FROM agent_imports WHERE received_at >= now() - interval '30 days'
        AND ($1::uuid IS NULL OR setup_id = $1) AND ($2::text IS NULL OR channel = $2)
        AND ($3::text IS NULL OR environment = $3) AND ($4::bigint IS NULL OR key_id = $4)
        ${attention ? "AND (reason IS NOT NULL OR status IN ('failed','rejected'))" : ''}
      ORDER BY received_at DESC, id DESC LIMIT 50`, [setup, channel, environment, keyId]);
    return result.rows;
  }
}
