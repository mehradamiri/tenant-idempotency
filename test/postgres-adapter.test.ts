import { describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '../src/index.js';

// These tests exercise the adapter's branching logic against a scripted pg
// client. They complement (not replace) integration testing against a real
// Postgres — the SQL itself is covered by the statements being standard
// INSERT ... ON CONFLICT upserts.

function client(responses: Array<{ rows?: Record<string, unknown>[]; rowCount?: number }>) {
  const query = vi.fn(async () => {
    const next = responses.shift() ?? { rows: [], rowCount: 0 };
    return { rows: next.rows ?? [], rowCount: next.rowCount ?? next.rows?.length ?? 0 };
  });
  return { query };
}

describe('PostgresAdapter', () => {
  const soon = () => new Date(Date.now() + 60_000);

  it('reports reserved when the upsert returns a row', async () => {
    const pg = client([{ rows: [{ key: 'k' }] }]);
    const adapter = new PostgresAdapter(pg);

    const result = await adapter.reserve('k', soon());
    expect(result.outcome).toBe('reserved');
    expect(pg.query).toHaveBeenCalledTimes(1);
  });

  it('reports completed with the stored value when a live completed row exists', async () => {
    const pg = client([
      { rows: [] }, // upsert lost: key is live
      { rows: [{ state: 'completed', value: { id: 1 }, metadata: { statusCode: 201 } }] },
    ]);
    const adapter = new PostgresAdapter(pg);

    const result = await adapter.reserve('k', soon());
    expect(result).toEqual({ outcome: 'completed', value: { id: 1 }, metadata: { statusCode: 201 } });
  });

  it('reports in_flight when a live reservation exists', async () => {
    const pg = client([{ rows: [] }, { rows: [{ state: 'in_flight', value: null, metadata: null }] }]);
    const adapter = new PostgresAdapter(pg);

    const result = await adapter.reserve('k', soon());
    expect(result).toEqual({ outcome: 'in_flight' });
  });

  it('retries the takeover when the row expires between upsert and select', async () => {
    const pg = client([
      { rows: [] }, // upsert lost
      { rows: [] }, // ...but the select finds nothing live (row just expired)
      { rows: [{ key: 'k' }] }, // second upsert wins
    ]);
    const adapter = new PostgresAdapter(pg);

    const result = await adapter.reserve('k', soon());
    expect(result.outcome).toBe('reserved');
    expect(pg.query).toHaveBeenCalledTimes(3);
  });

  it('complete/release report ownership via affected row count', async () => {
    const pg = client([{ rowCount: 1 }, { rowCount: 0 }]);
    const adapter = new PostgresAdapter(pg);

    expect(await adapter.complete('k', 'tok', { ok: 1 }, undefined, soon())).toBe(true);
    expect(await adapter.release('k', 'stale-token')).toBe(false);
  });

  it('rejects table names that are not valid identifiers', () => {
    expect(() => new PostgresAdapter(client([]), { table: 'keys; DROP TABLE users' })).toThrow(
      /Invalid table name/,
    );
  });

  it('emits schema DDL for a custom table', () => {
    const sql = PostgresAdapter.schemaSql('app.idem_keys');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS app.idem_keys');
    expect(sql).toContain('app_idem_keys_expires_at_idx');
  });
});
