import { IdempotencyInFlightError, InvalidIdempotencyKeyError } from './errors.js';
import { MemoryAdapter } from './adapters/memory.js';
import type { KeyRef, ReserveResult, ResultMetadata, StorageAdapter } from './types.js';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // completed results live 24h
const DEFAULT_IN_FLIGHT_TTL_MS = 60 * 1000; // stuck reservations unlock after 60s
const MAX_KEY_LENGTH = 255;

export interface IdempotencyStoreOptions {
  /** Storage backend. Defaults to a process-local {@link MemoryAdapter}. */
  adapter?: StorageAdapter;
  /** How long a completed result is replayed for, in ms. Default: 24 hours. */
  ttlMs?: number;
  /**
   * How long an in-flight reservation blocks duplicates before it is
   * considered abandoned (e.g. the process crashed mid-request) and a retry
   * may take over, in ms. Set it above your slowest handler. Default: 60s.
   */
  inFlightTtlMs?: number;
}

/** Result of {@link IdempotencyStore.execute}. */
export interface ExecuteResult<T> {
  value: T;
  /** True when the value was replayed from the cache instead of running the handler. */
  cached: boolean;
  /** Metadata stored with the cached result (only present on cache hits). */
  metadata?: ResultMetadata;
}

export interface IdempotencyStore {
  /**
   * Run `handler` exactly once per `{scope, key}`.
   *
   * - First call: executes the handler, caches its resolved value, returns it.
   * - Duplicate call after completion: returns the cached value, handler not run.
   * - Duplicate call while the first is still running: throws
   *   {@link IdempotencyInFlightError}.
   * - Handler throws: the key is released so the client can retry, and the
   *   error propagates.
   *
   * `metadata` (optional) is stored with the result and returned on replays —
   * use it for things like the original HTTP status code.
   */
  execute<T>(
    ref: KeyRef,
    handler: () => T | Promise<T>,
    metadata?: ResultMetadata,
  ): Promise<ExecuteResult<T>>;

  /**
   * Low-level: atomically reserve a key. On `reserved` you own the key and
   * MUST later call `complete` or `release` with the returned token.
   * Prefer {@link execute} unless you need to capture the result after the
   * fact (as HTTP middleware does).
   */
  reserve(ref: KeyRef): Promise<ReserveResult>;

  /** Low-level: store the result for a reservation you own. */
  complete(ref: KeyRef, token: string, value: unknown, metadata?: ResultMetadata): Promise<boolean>;

  /** Low-level: drop a reservation you own so the key can be retried. */
  release(ref: KeyRef, token: string): Promise<boolean>;

  /** Delete expired records, if the adapter supports it. Returns count removed. */
  cleanup(): Promise<number>;
}

/**
 * Builds the storage key. The scope is URI-encoded so a malicious pair like
 * `{scope: "a", key: "b::c"}` can never collide with `{scope: "a::b", key: "c"}`
 * — encoded scopes contain no `:`.
 */
function storageKey(ref: KeyRef): string {
  return `${encodeURIComponent(ref.scope ?? '')}::${ref.key}`;
}

function validate(ref: KeyRef): void {
  if (typeof ref.key !== 'string' || ref.key.length === 0) {
    throw new InvalidIdempotencyKeyError('Idempotency key must be a non-empty string');
  }
  if (ref.key.length > MAX_KEY_LENGTH) {
    throw new InvalidIdempotencyKeyError(
      `Idempotency key must be at most ${MAX_KEY_LENGTH} characters`,
    );
  }
}

/** Create an idempotency store. See {@link IdempotencyStoreOptions}. */
export function createIdempotencyStore(options: IdempotencyStoreOptions = {}): IdempotencyStore {
  const adapter = options.adapter ?? new MemoryAdapter();
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const inFlightTtlMs = options.inFlightTtlMs ?? DEFAULT_IN_FLIGHT_TTL_MS;

  const reserve = async (ref: KeyRef): Promise<ReserveResult> => {
    validate(ref);
    return adapter.reserve(storageKey(ref), new Date(Date.now() + inFlightTtlMs));
  };

  const complete = (
    ref: KeyRef,
    token: string,
    value: unknown,
    metadata?: ResultMetadata,
  ): Promise<boolean> => {
    validate(ref);
    return adapter.complete(storageKey(ref), token, value, metadata, new Date(Date.now() + ttlMs));
  };

  const release = (ref: KeyRef, token: string): Promise<boolean> => {
    validate(ref);
    return adapter.release(storageKey(ref), token);
  };

  return {
    reserve,
    complete,
    release,

    async execute<T>(
      ref: KeyRef,
      handler: () => T | Promise<T>,
      metadata?: ResultMetadata,
    ): Promise<ExecuteResult<T>> {
      const reservation = await reserve(ref);

      if (reservation.outcome === 'completed') {
        return { value: reservation.value as T, cached: true, metadata: reservation.metadata };
      }
      if (reservation.outcome === 'in_flight') {
        throw new IdempotencyInFlightError(ref.key);
      }

      try {
        const value = await handler();
        await complete(ref, reservation.token, value, metadata);
        return { value, cached: false };
      } catch (err) {
        await release(ref, reservation.token);
        throw err;
      }
    },

    async cleanup(): Promise<number> {
      return adapter.cleanup ? adapter.cleanup() : 0;
    },
  };
}
