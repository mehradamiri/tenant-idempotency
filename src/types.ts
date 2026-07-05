/** JSON-serializable metadata stored alongside a cached result (e.g. an HTTP status code). */
export type ResultMetadata = Record<string, unknown>;

/** Identifies one logical operation: a client-supplied key, isolated per scope (tenant). */
export interface KeyRef {
  /** Client-generated idempotency key (e.g. a UUID v4). */
  key: string;
  /**
   * Isolation scope, typically a tenant ID. Two identical keys in different
   * scopes are completely independent. Defaults to "" (a single global scope).
   */
  scope?: string;
}

/** Outcome of an atomic reservation attempt. */
export type ReserveResult =
  /** The key was free (or expired) — the caller now owns it and must complete or release it. */
  | { outcome: 'reserved'; token: string }
  /** Another caller holds a live reservation for this key. */
  | { outcome: 'in_flight' }
  /** The operation already completed — replay the cached result instead of re-executing. */
  | { outcome: 'completed'; value: unknown; metadata?: ResultMetadata };

/**
 * Storage backend contract. Implement this to plug in any datastore.
 *
 * The one hard requirement is that `reserve` is ATOMIC: when N callers race
 * on the same free key, exactly one may receive `reserved`.
 *
 * `token` is an ownership proof issued by `reserve`. `complete` and `release`
 * must be no-ops when the token doesn't match the current reservation — this
 * prevents a caller whose reservation expired (and was taken over by a retry)
 * from clobbering the new owner's state.
 */
export interface StorageAdapter {
  /** Atomically look up the key and, if free, reserve it until `inFlightExpiresAt`. */
  reserve(storageKey: string, inFlightExpiresAt: Date): Promise<ReserveResult>;

  /**
   * Persist the result for a reservation owned via `token`, valid until `expiresAt`.
   * Returns false (without writing) if the token no longer owns the key.
   */
  complete(
    storageKey: string,
    token: string,
    value: unknown,
    metadata: ResultMetadata | undefined,
    expiresAt: Date,
  ): Promise<boolean>;

  /**
   * Drop a reservation owned via `token` so the key can be retried.
   * Returns false if the token no longer owns the key.
   */
  release(storageKey: string, token: string): Promise<boolean>;

  /** Optionally delete expired records; returns how many were removed. */
  cleanup?(): Promise<number>;
}
