/** Base class for all errors thrown by this library. */
export class IdempotencyError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/**
 * A request with the same key (in the same scope) is currently being
 * processed. Map this to HTTP 409 and have the client retry after a delay.
 */
export class IdempotencyInFlightError extends IdempotencyError {
  constructor(key: string) {
    super(
      `A request with idempotency key "${key}" is already being processed`,
      'IDEMPOTENCY_IN_FLIGHT',
    );
  }
}

/** The supplied idempotency key is missing or malformed. */
export class InvalidIdempotencyKeyError extends IdempotencyError {
  constructor(message: string) {
    super(message, 'IDEMPOTENCY_KEY_INVALID');
  }
}
