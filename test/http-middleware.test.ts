import { describe, expect, it, vi } from 'vitest';
import { createIdempotencyStore, httpIdempotency } from '../src/index.js';
import type { HttpResponse } from '../src/index.js';

interface MockRequest {
  headers: Record<string, string | string[] | undefined>;
  tenantId?: string;
}

/** Minimal Express-like response double that emits 'finish' when json() is called. */
function mockResponse() {
  const listeners = new Map<string, Array<() => void>>();
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    json(body: unknown) {
      this.body = body;
      for (const listener of listeners.get('finish') ?? []) listener();
    },
    on(event: string, listener: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    /** Simulate the route erroring out (e.g. error middleware sent a 500). */
    fail(statusCode: number) {
      this.statusCode = statusCode;
      this.body = { error: 'failed' };
      for (const listener of listeners.get('finish') ?? []) listener();
    },
  };
  return res satisfies HttpResponse & Record<string, unknown>;
}

/** Runs the middleware and, if it calls next(), runs the given route handler. */
async function dispatch(
  middleware: ReturnType<typeof httpIdempotency>,
  req: MockRequest,
  route: (res: ReturnType<typeof mockResponse>) => void | Promise<void>,
) {
  const res = mockResponse();
  let nextErr: unknown;
  let nextCalled = false;
  await middleware(req, res, (err?: unknown) => {
    nextCalled = true;
    nextErr = err;
  });
  if (nextCalled && nextErr === undefined) {
    await route(res);
  }
  // Let fire-and-forget complete/release settle.
  await new Promise((resolve) => setImmediate(resolve));
  return { res, nextCalled, nextErr };
}

describe('httpIdempotency middleware', () => {
  it('rejects requests without the header with 400', async () => {
    const middleware = httpIdempotency(createIdempotencyStore());
    const { res, nextCalled } = await dispatch(middleware, { headers: {} }, () => {});

    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_MISSING' });
  });

  it('passes through without the header when required: false', async () => {
    const middleware = httpIdempotency(createIdempotencyStore(), { required: false });
    const { nextCalled } = await dispatch(middleware, { headers: {} }, (res) => {
      res.json({ ok: true });
    });
    expect(nextCalled).toBe(true);
  });

  it('replays the original status and body for a completed duplicate', async () => {
    const store = createIdempotencyStore();
    const middleware = httpIdempotency(store);
    const route = vi.fn((res: ReturnType<typeof mockResponse>) => {
      res.statusCode = 201;
      res.json({ paymentId: 'pay-1' });
    });

    const first = await dispatch(middleware, { headers: { 'idempotency-key': 'k1' } }, route);
    const second = await dispatch(middleware, { headers: { 'idempotency-key': 'k1' } }, route);

    expect(route).toHaveBeenCalledTimes(1);
    expect(first.res.statusCode).toBe(201);
    expect(second.res.statusCode).toBe(201);
    expect(second.res.body).toEqual({ paymentId: 'pay-1' });
    expect(second.res.headers['idempotency-replayed']).toBe('true');
  });

  it('responds 409 while the same key is still in flight', async () => {
    const store = createIdempotencyStore();
    const middleware = httpIdempotency(store);

    // First request reserved the key but hasn't responded yet.
    const res1 = mockResponse();
    await middleware({ headers: { 'idempotency-key': 'k' } }, res1, () => {});

    const { res: res2, nextCalled } = await dispatch(
      middleware,
      { headers: { 'idempotency-key': 'k' } },
      () => {},
    );
    expect(nextCalled).toBe(false);
    expect(res2.statusCode).toBe(409);
    expect(res2.body).toMatchObject({ code: 'IDEMPOTENCY_IN_FLIGHT' });
  });

  it('isolates identical keys across tenants via the scope option', async () => {
    const store = createIdempotencyStore();
    const middleware = httpIdempotency<MockRequest>(store, {
      scope: (req) => req.tenantId ?? '',
    });
    const route = vi.fn((res: ReturnType<typeof mockResponse>) => {
      res.json({ ok: true });
    });

    const a = await dispatch(
      middleware,
      { headers: { 'idempotency-key': 'k' }, tenantId: 'tenant-a' },
      route,
    );
    const b = await dispatch(
      middleware,
      { headers: { 'idempotency-key': 'k' }, tenantId: 'tenant-b' },
      route,
    );

    expect(route).toHaveBeenCalledTimes(2);
    expect(a.res.headers['idempotency-replayed']).toBeUndefined();
    expect(b.res.headers['idempotency-replayed']).toBeUndefined();
  });

  it('does not cache non-2xx responses — the client may retry', async () => {
    const store = createIdempotencyStore();
    const middleware = httpIdempotency(store);
    let calls = 0;

    await dispatch(middleware, { headers: { 'idempotency-key': 'k' } }, (res) => {
      calls++;
      res.fail(500);
    });
    await dispatch(middleware, { headers: { 'idempotency-key': 'k' } }, (res) => {
      calls++;
      res.statusCode = 200;
      res.json({ recovered: true });
    });

    expect(calls).toBe(2);
  });

  it('rejects invalid keys with 400', async () => {
    const middleware = httpIdempotency(createIdempotencyStore());
    const { res } = await dispatch(
      middleware,
      { headers: { 'idempotency-key': 'x'.repeat(300) } },
      () => {},
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_INVALID' });
  });
});
