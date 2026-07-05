import { InvalidIdempotencyKeyError } from '../errors.js';
import type { IdempotencyStore } from '../store.js';

/** Structural request type — satisfied by Express, Connect, Fastify (raw), etc. */
export interface HttpRequest {
  headers: Record<string, string | string[] | undefined>;
}

/** Structural response type — satisfied by Express. */
export interface HttpResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  json(body: unknown): unknown;
  on(event: string, listener: () => void): unknown;
}

export type NextFunction = (err?: unknown) => void;

export interface HttpIdempotencyOptions<Req extends HttpRequest = HttpRequest> {
  /** Header carrying the key. Default: `"idempotency-key"`. */
  header?: string;
  /**
   * Derives the isolation scope (tenant ID) from the request — e.g.
   * `(req) => req.auth.tenantId`. Defaults to a single global scope.
   */
  scope?: (req: Req) => string | Promise<string>;
  /**
   * When false, requests without the header pass through un-deduplicated
   * instead of being rejected with 400. Default: true.
   */
  required?: boolean;
}

/**
 * Express-style middleware enforcing idempotency on mutation routes.
 *
 * - Missing header → 400 (unless `required: false`)
 * - Completed duplicate → replays the original status + JSON body, with an
 *   `Idempotency-Replayed: true` response header
 * - Concurrent duplicate → 409 (client should retry after a delay)
 * - Fresh key → runs the route; a 2xx JSON response is cached, anything else
 *   releases the key so the client can retry
 */
export function httpIdempotency<Req extends HttpRequest = HttpRequest>(
  store: IdempotencyStore,
  options: HttpIdempotencyOptions<Req> = {},
) {
  const header = (options.header ?? 'idempotency-key').toLowerCase();
  const getScope = options.scope ?? (() => '');
  const required = options.required ?? true;

  return async (req: Req, res: HttpResponse, next: NextFunction): Promise<void> => {
    const raw = req.headers[header];
    const key = Array.isArray(raw) ? raw[0] : raw;

    if (!key) {
      if (!required) {
        next();
        return;
      }
      res.statusCode = 400;
      res.json({
        error: `The ${header} header is required for this endpoint`,
        code: 'IDEMPOTENCY_KEY_MISSING',
      });
      return;
    }

    let reservation;
    try {
      reservation = await store.reserve({ key, scope: await getScope(req) });
    } catch (err) {
      if (err instanceof InvalidIdempotencyKeyError) {
        res.statusCode = 400;
        res.json({ error: err.message, code: err.code });
        return;
      }
      next(err);
      return;
    }

    if (reservation.outcome === 'completed') {
      res.statusCode = (reservation.metadata?.statusCode as number | undefined) ?? 200;
      res.setHeader('idempotency-replayed', 'true');
      res.json(reservation.value);
      return;
    }

    if (reservation.outcome === 'in_flight') {
      res.statusCode = 409;
      res.json({
        error: 'A request with this idempotency key is already being processed',
        code: 'IDEMPOTENCY_IN_FLIGHT',
      });
      return;
    }

    const { token } = reservation;
    const scope = await getScope(req);

    // Capture the JSON body the route sends so it can be cached afterwards.
    let capturedBody: unknown;
    const originalJson = res.json.bind(res);
    res.json = (body: unknown) => {
      capturedBody = body;
      return originalJson(body);
    };

    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        // Fire-and-forget: the response is already sent.
        void store
          .complete({ key, scope }, token, capturedBody, { statusCode: res.statusCode })
          .catch(() => store.release({ key, scope }, token));
      } else {
        void store.release({ key, scope }, token);
      }
    });
    // Client disconnected before a response was written: the in-flight TTL
    // will expire the reservation, so nothing to do here.

    next();
  };
}
