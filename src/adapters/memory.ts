import { randomUUID } from 'node:crypto';
import type { ReserveResult, ResultMetadata, StorageAdapter } from '../types.js';

interface MemoryRecord {
  state: 'in_flight' | 'completed';
  token: string;
  value?: unknown;
  metadata?: ResultMetadata;
  expiresAt: number;
}

/**
 * In-memory storage adapter. Zero setup — ideal for tests, development, and
 * single-process deployments.
 *
 * Atomicity comes for free: `reserve` performs its check-and-set synchronously
 * within one event-loop tick, so concurrent async callers cannot interleave.
 *
 * Not suitable for multi-process deployments (each process would have its own
 * map) — use the Redis or Postgres adapter there.
 */
export class MemoryAdapter implements StorageAdapter {
  private readonly records = new Map<string, MemoryRecord>();

  async reserve(storageKey: string, inFlightExpiresAt: Date): Promise<ReserveResult> {
    const existing = this.records.get(storageKey);

    if (existing && existing.expiresAt > Date.now()) {
      if (existing.state === 'completed') {
        return { outcome: 'completed', value: existing.value, metadata: existing.metadata };
      }
      return { outcome: 'in_flight' };
    }

    const token = randomUUID();
    this.records.set(storageKey, {
      state: 'in_flight',
      token,
      expiresAt: inFlightExpiresAt.getTime(),
    });
    return { outcome: 'reserved', token };
  }

  async complete(
    storageKey: string,
    token: string,
    value: unknown,
    metadata: ResultMetadata | undefined,
    expiresAt: Date,
  ): Promise<boolean> {
    const record = this.records.get(storageKey);
    if (!record || record.state !== 'in_flight' || record.token !== token) {
      return false;
    }
    // JSON round-trip for parity with persistent adapters: cached values come
    // back as plain JSON regardless of which adapter is configured.
    this.records.set(storageKey, {
      state: 'completed',
      token,
      value: value === undefined ? null : JSON.parse(JSON.stringify(value)),
      metadata: metadata && JSON.parse(JSON.stringify(metadata)),
      expiresAt: expiresAt.getTime(),
    });
    return true;
  }

  async release(storageKey: string, token: string): Promise<boolean> {
    const record = this.records.get(storageKey);
    if (!record || record.state !== 'in_flight' || record.token !== token) {
      return false;
    }
    this.records.delete(storageKey);
    return true;
  }

  async cleanup(): Promise<number> {
    const now = Date.now();
    let removed = 0;
    for (const [key, record] of this.records) {
      if (record.expiresAt <= now) {
        this.records.delete(key);
        removed++;
      }
    }
    return removed;
  }

  /** Number of live (non-expired) records currently held. */
  get size(): number {
    const now = Date.now();
    let count = 0;
    for (const record of this.records.values()) {
      if (record.expiresAt > now) count++;
    }
    return count;
  }
}
