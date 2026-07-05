import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIdempotencyStore,
  IdempotencyInFlightError,
  InvalidIdempotencyKeyError,
  MemoryAdapter,
} from '../src/index.js';

describe('createIdempotencyStore', () => {
  describe('duplicate requests', () => {
    it('returns the cached result without re-running the handler', async () => {
      const store = createIdempotencyStore();
      const handler = vi.fn().mockResolvedValue({ invoiceId: 'inv-1', amount: 100 });

      const first = await store.execute({ key: 'k1', scope: 'tenant-a' }, handler);
      const second = await store.execute({ key: 'k1', scope: 'tenant-a' }, handler);

      expect(handler).toHaveBeenCalledTimes(1);
      expect(first.cached).toBe(false);
      expect(second.cached).toBe(true);
      expect(second.value).toEqual({ invoiceId: 'inv-1', amount: 100 });
    });

    it('replays stored metadata on cache hits', async () => {
      const store = createIdempotencyStore();

      await store.execute({ key: 'k1' }, async () => 'ok', { statusCode: 201 });
      const replay = await store.execute({ key: 'k1' }, async () => 'ok');

      expect(replay.metadata).toEqual({ statusCode: 201 });
    });

    it('treats different keys as independent operations', async () => {
      const store = createIdempotencyStore();
      const handler = vi.fn().mockResolvedValue('ok');

      await store.execute({ key: 'k1' }, handler);
      await store.execute({ key: 'k2' }, handler);

      expect(handler).toHaveBeenCalledTimes(2);
    });
  });

  describe('concurrent requests', () => {
    it('runs the handler exactly once when N requests race on the same key', async () => {
      const store = createIdempotencyStore();
      let running = 0;
      let maxConcurrent = 0;
      const handler = vi.fn(async () => {
        running++;
        maxConcurrent = Math.max(maxConcurrent, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running--;
        return 'processed';
      });

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => store.execute({ key: 'race' }, handler)),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );

      expect(handler).toHaveBeenCalledTimes(1);
      expect(maxConcurrent).toBe(1);
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(9);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(IdempotencyInFlightError);
        expect(r.reason.code).toBe('IDEMPOTENCY_IN_FLIGHT');
      }
    });

    it('serves the cached result to callers arriving after completion', async () => {
      const store = createIdempotencyStore();
      const handler = vi.fn().mockResolvedValue(42);

      await store.execute({ key: 'k' }, handler);
      const later = await Promise.all(
        Array.from({ length: 5 }, () => store.execute({ key: 'k' }, handler)),
      );

      expect(handler).toHaveBeenCalledTimes(1);
      for (const r of later) {
        expect(r).toMatchObject({ value: 42, cached: true });
      }
    });
  });

  describe('tenant isolation', () => {
    it('the same key in different scopes maps to independent operations', async () => {
      const store = createIdempotencyStore();
      const handlerA = vi.fn().mockResolvedValue('result-for-tenant-a');
      const handlerB = vi.fn().mockResolvedValue('result-for-tenant-b');

      const a = await store.execute({ key: 'shared-key', scope: 'tenant-a' }, handlerA);
      const b = await store.execute({ key: 'shared-key', scope: 'tenant-b' }, handlerB);

      expect(handlerA).toHaveBeenCalledTimes(1);
      expect(handlerB).toHaveBeenCalledTimes(1);
      expect(a).toMatchObject({ value: 'result-for-tenant-a', cached: false });
      expect(b).toMatchObject({ value: 'result-for-tenant-b', cached: false });

      // Replays stay within their own scope.
      const aAgain = await store.execute({ key: 'shared-key', scope: 'tenant-a' }, handlerB);
      expect(aAgain).toMatchObject({ value: 'result-for-tenant-a', cached: true });
      expect(handlerB).toHaveBeenCalledTimes(1);
    });

    it('scope/key concatenation cannot be forged across tenants', async () => {
      const store = createIdempotencyStore();
      const handler = vi.fn().mockResolvedValue('x');

      // If scopes were joined naively, these two could collide.
      await store.execute({ scope: 'a', key: 'b::c' }, handler);
      await store.execute({ scope: 'a::b', key: 'c' }, handler);

      expect(handler).toHaveBeenCalledTimes(2);
    });
  });

  describe('key expiry', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('re-executes the handler after the completed-result TTL elapses', async () => {
      const store = createIdempotencyStore({ ttlMs: 60_000 });
      const handler = vi.fn().mockResolvedValue('v');

      await store.execute({ key: 'k' }, handler);

      vi.advanceTimersByTime(59_000);
      expect((await store.execute({ key: 'k' }, handler)).cached).toBe(true);

      vi.advanceTimersByTime(2_000);
      expect((await store.execute({ key: 'k' }, handler)).cached).toBe(false);
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('lets a retry take over an abandoned in-flight reservation after inFlightTtlMs', async () => {
      const store = createIdempotencyStore({ inFlightTtlMs: 5_000 });

      // Simulate a crashed process: reserve but never complete/release.
      const reservation = await store.reserve({ key: 'stuck' });
      expect(reservation.outcome).toBe('reserved');

      await expect(store.execute({ key: 'stuck' }, async () => 'x')).rejects.toBeInstanceOf(
        IdempotencyInFlightError,
      );

      vi.advanceTimersByTime(6_000);
      const result = await store.execute({ key: 'stuck' }, async () => 'recovered');
      expect(result).toMatchObject({ value: 'recovered', cached: false });
    });

    it('a stale owner cannot clobber a taken-over key (token fencing)', async () => {
      const store = createIdempotencyStore({ inFlightTtlMs: 5_000 });

      const stale = await store.reserve({ key: 'k' });
      if (stale.outcome !== 'reserved') throw new Error('expected reservation');

      vi.advanceTimersByTime(6_000);
      await store.execute({ key: 'k' }, async () => 'winner');

      // The original owner wakes up and tries to write its result.
      expect(await store.complete({ key: 'k' }, stale.token, 'loser')).toBe(false);
      expect(await store.release({ key: 'k' }, stale.token)).toBe(false);

      const replay = await store.execute({ key: 'k' }, async () => 'should-not-run');
      expect(replay).toMatchObject({ value: 'winner', cached: true });
    });

    it('cleanup() purges expired records from the adapter', async () => {
      const adapter = new MemoryAdapter();
      const store = createIdempotencyStore({ adapter, ttlMs: 1_000 });

      await store.execute({ key: 'a' }, async () => 1);
      await store.execute({ key: 'b' }, async () => 2);
      expect(adapter.size).toBe(2);

      vi.advanceTimersByTime(2_000);
      expect(await store.cleanup()).toBe(2);
      expect(adapter.size).toBe(0);
    });
  });

  describe('failure handling', () => {
    it('releases the key when the handler throws, so a retry can succeed', async () => {
      const store = createIdempotencyStore();
      const handler = vi
        .fn()
        .mockRejectedValueOnce(new Error('downstream unavailable'))
        .mockResolvedValueOnce('recovered');

      await expect(store.execute({ key: 'k' }, handler)).rejects.toThrow(
        'downstream unavailable',
      );
      const retry = await store.execute({ key: 'k' }, handler);

      expect(retry).toMatchObject({ value: 'recovered', cached: false });
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('does not cache failed executions', async () => {
      const store = createIdempotencyStore();
      await expect(
        store.execute({ key: 'k' }, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      const result = await store.execute({ key: 'k' }, async () => 'ok');
      expect(result.cached).toBe(false);
    });
  });

  describe('key validation', () => {
    it('rejects empty and oversized keys', async () => {
      const store = createIdempotencyStore();

      await expect(store.execute({ key: '' }, async () => 1)).rejects.toBeInstanceOf(
        InvalidIdempotencyKeyError,
      );
      await expect(
        store.execute({ key: 'x'.repeat(256) }, async () => 1),
      ).rejects.toBeInstanceOf(InvalidIdempotencyKeyError);
    });
  });

  describe('value semantics', () => {
    it('returns cached values as plain JSON (adapter parity)', async () => {
      const store = createIdempotencyStore();
      await store.execute({ key: 'k' }, async () => ({ when: new Date('2026-01-01') }));

      const replay = await store.execute({ key: 'k' }, async () => null);
      expect(replay.value).toEqual({ when: '2026-01-01T00:00:00.000Z' });
    });
  });
});
