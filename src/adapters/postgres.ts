import { randomUUID } from 'node:crypto';
import type { ReserveResult, ResultMetadata, StorageAdapter } from '../types.js';

/** Minimal Postgres client surface — matches `pg` (Pool or Client). */
export interface PostgresLikeClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export interface PostgresAdapterOptions {
  /** Table name (may include a schema prefix). Default: `"idempotency_keys"`. */
  table?: string;
}

/**
 * Postgres-backed storage adapter for multi-process deployments.
 *
 * Atomicity: reservation is a single `INSERT ... ON CONFLICT DO UPDATE ...
 * WHERE expired` statement — when N callers race, the row-level lock ensures
 * exactly one wins. Ownership tokens prevent a taken-over reservation from
 * being clobbered by its original (crashed or slow) owner.
 *
 * Run {@link PostgresAdapter.schemaSql} (or an equivalent migration) once
 * before use, and call `cleanup()` periodically to purge expired rows.
 */
export class PostgresAdapter implements StorageAdapter {
  private readonly table: string;

  constructor(
    private readonly client: PostgresLikeClient,
    options: PostgresAdapterOptions = {},
  ) {
    this.table = options.table ?? 'idempotency_keys';
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(this.table)) {
      throw new Error(`Invalid table name: ${this.table}`);
    }
  }

  /** DDL for the backing table. Safe to run repeatedly. */
  static schemaSql(table = 'idempotency_keys'): string {
    return `
CREATE TABLE IF NOT EXISTS ${table} (
  key        TEXT PRIMARY KEY,
  state      TEXT NOT NULL CHECK (state IN ('in_flight', 'completed')),
  token      TEXT,
  value      JSONB,
  metadata   JSONB,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ${table.replace('.', '_')}_expires_at_idx ON ${table} (expires_at);
`.trim();
  }

  async reserve(storageKey: string, inFlightExpiresAt: Date): Promise<ReserveResult> {
    const token = randomUUID();

    // Two attempts: if the winning row expires between our failed upsert and
    // the follow-up SELECT, retry the takeover instead of reporting staleness.
    for (let attempt = 0; attempt < 2; attempt++) {
      // Inserts a fresh reservation, or takes over an expired row. Returns a
      // row only when this caller won; a live row makes the WHERE false.
      const upsert = await this.client.query(
        `INSERT INTO ${this.table} (key, state, token, value, metadata, expires_at)
         VALUES ($1, 'in_flight', $2, NULL, NULL, $3)
         ON CONFLICT (key) DO UPDATE
           SET state = 'in_flight', token = $2, value = NULL, metadata = NULL, expires_at = $3
           WHERE ${this.table}.expires_at <= now()
         RETURNING key`,
        [storageKey, token, inFlightExpiresAt],
      );
      if (upsert.rows.length > 0) {
        return { outcome: 'reserved', token };
      }

      const existing = await this.client.query(
        `SELECT state, value, metadata FROM ${this.table}
         WHERE key = $1 AND expires_at > now()`,
        [storageKey],
      );
      const row = existing.rows[0];
      if (!row) continue;

      if (row.state === 'completed') {
        return {
          outcome: 'completed',
          value: row.value,
          metadata: (row.metadata as ResultMetadata | null) ?? undefined,
        };
      }
      return { outcome: 'in_flight' };
    }
    return { outcome: 'in_flight' };
  }

  async complete(
    storageKey: string,
    token: string,
    value: unknown,
    metadata: ResultMetadata | undefined,
    expiresAt: Date,
  ): Promise<boolean> {
    const result = await this.client.query(
      `UPDATE ${this.table}
       SET state = 'completed', token = NULL, value = $2::jsonb, metadata = $3::jsonb, expires_at = $4
       WHERE key = $1 AND state = 'in_flight' AND token = $5`,
      [
        storageKey,
        JSON.stringify(value === undefined ? null : value),
        metadata === undefined ? null : JSON.stringify(metadata),
        expiresAt,
        token,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async release(storageKey: string, token: string): Promise<boolean> {
    const result = await this.client.query(
      `DELETE FROM ${this.table} WHERE key = $1 AND state = 'in_flight' AND token = $2`,
      [storageKey, token],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async cleanup(): Promise<number> {
    const result = await this.client.query(
      `DELETE FROM ${this.table} WHERE expires_at <= now()`,
    );
    return result.rowCount ?? 0;
  }
}
