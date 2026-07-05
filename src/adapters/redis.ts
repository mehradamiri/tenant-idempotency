import { randomUUID } from 'node:crypto';
import type { ReserveResult, ResultMetadata, StorageAdapter } from '../types.js';

/**
 * Minimal Redis client surface — matches ioredis. Clients with a different
 * signature (e.g. node-redis v4) can be adapted with a thin wrapper.
 */
export interface RedisLikeClient {
  set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<string | null>;
  get(key: string): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface RedisAdapterOptions {
  /** Prefix applied to every Redis key. Default: `"idempotency:"`. */
  keyPrefix?: string;
}

interface RedisPayload {
  state: 'in_flight' | 'completed';
  token?: string;
  value?: unknown;
  metadata?: ResultMetadata;
}

// Promote in_flight → completed only if the caller still owns the reservation.
const COMPLETE_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local rec = cjson.decode(cur)
if rec.state ~= 'in_flight' or rec.token ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', tonumber(ARGV[3]))
return 1
`;

// Delete the reservation only if the caller still owns it.
const RELEASE_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local rec = cjson.decode(cur)
if rec.state ~= 'in_flight' or rec.token ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

/**
 * Redis-backed storage adapter for multi-process deployments.
 *
 * Atomicity: reservation uses `SET NX PX`; completion and release use Lua
 * scripts so an expired reservation that was taken over by a retry can never
 * be clobbered by the original owner. Expiry is native Redis TTL, so no
 * cleanup job is needed.
 */
export class RedisAdapter implements StorageAdapter {
  private readonly prefix: string;

  constructor(
    private readonly client: RedisLikeClient,
    options: RedisAdapterOptions = {},
  ) {
    this.prefix = options.keyPrefix ?? 'idempotency:';
  }

  async reserve(storageKey: string, inFlightExpiresAt: Date): Promise<ReserveResult> {
    const key = this.prefix + storageKey;
    const ttlMs = Math.max(1, inFlightExpiresAt.getTime() - Date.now());
    const token = randomUUID();
    const payload = JSON.stringify({ state: 'in_flight', token } satisfies RedisPayload);

    // Two attempts: if the key expires between the failed SET NX and the GET,
    // the second round trip takes it over instead of reporting a stale state.
    for (let attempt = 0; attempt < 2; attempt++) {
      const ok = await this.client.set(key, payload, 'PX', ttlMs, 'NX');
      if (ok === 'OK') {
        return { outcome: 'reserved', token };
      }

      const raw = await this.client.get(key);
      if (raw === null) continue;

      const existing = JSON.parse(raw) as RedisPayload;
      if (existing.state === 'completed') {
        return { outcome: 'completed', value: existing.value, metadata: existing.metadata };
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
    const payload = JSON.stringify({
      state: 'completed',
      value: value === undefined ? null : value,
      metadata,
    } satisfies RedisPayload);
    const ttlMs = Math.max(1, expiresAt.getTime() - Date.now());
    const result = await this.client.eval(
      COMPLETE_SCRIPT,
      1,
      this.prefix + storageKey,
      token,
      payload,
      ttlMs,
    );
    return result === 1;
  }

  async release(storageKey: string, token: string): Promise<boolean> {
    const result = await this.client.eval(RELEASE_SCRIPT, 1, this.prefix + storageKey, token);
    return result === 1;
  }
}
