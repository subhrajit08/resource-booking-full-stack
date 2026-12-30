import type { SeatStreamEvent } from '@seatlock/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOLD_EXPIRIES_KEY,
  RELEASE_HOLD_LUA,
  SWEEP_EXPIRED_HOLDS_LUA,
  type RedisLike,
  type RedisPipelineLike,
  acquireSeatHold,
  getEventHolds,
  getSeatHold,
  releaseSeatHold,
  seatHoldKey,
  sweepExpiredHolds,
} from '../../src/redis/lock.js';
import { eventChannel, publishSeatEvent } from '../../src/redis/pubsub.js';

interface StoredEntry {
  value: string;
  expiresAtMs: number;
}

class InMemoryRedisAdapter implements RedisLike {
  private readonly strings = new Map<string, StoredEntry>();
  private readonly zsets = new Map<string, Map<string, number>>();
  readonly published: Array<{ channel: string; message: string }> = [];
  readonly evalCalls: Array<{ script: string; numKeys: number; args: (string | number)[] }> = [];
  onAfterMget?: () => void;

  private pruneIfExpired(key: string): StoredEntry | undefined {
    const entry = this.strings.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() >= entry.expiresAtMs) {
      this.strings.delete(key);
      return undefined;
    }
    return entry;
  }

  async set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    condition: 'NX',
  ): Promise<'OK' | null> {
    if (expiryMode !== 'EX' || condition !== 'NX') {
      throw new Error(`Unsupported SET arguments: ${expiryMode} ${condition}`);
    }
    if (this.pruneIfExpired(key)) {
      return null;
    }
    this.strings.set(key, {
      value,
      expiresAtMs: Date.now() + ttlSeconds * 1000,
    });
    return 'OK';
  }

  async get(key: string): Promise<string | null> {
    return this.pruneIfExpired(key)?.value ?? null;
  }

  async ttl(key: string): Promise<number> {
    const entry = this.pruneIfExpired(key);
    if (!entry) {
      return -2;
    }
    return Math.ceil((entry.expiresAtMs - Date.now()) / 1000);
  }

  async pttl(key: string): Promise<number> {
    const entry = this.pruneIfExpired(key);
    if (!entry) {
      return -2;
    }
    return Math.max(0, entry.expiresAtMs - Date.now());
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    const values = keys.map((key) => this.pruneIfExpired(key)?.value ?? null);
    this.onAfterMget?.();
    return values;
  }

  async exists(key: string): Promise<number> {
    return this.pruneIfExpired(key) ? 1 : 0;
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    let set = this.zsets.get(key);
    if (!set) {
      set = new Map();
      this.zsets.set(key, set);
    }
    const isNew = !set.has(member);
    set.set(member, score);
    return isNew ? 1 : 0;
  }

  async zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    limit: 'LIMIT',
    offset: number,
    count: number,
  ): Promise<string[]> {
    if (limit !== 'LIMIT') {
      throw new Error(`Unsupported ZRANGEBYSCORE mode: ${limit}`);
    }
    const set = this.zsets.get(key);
    if (!set) {
      return [];
    }
    const minScore = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
    const maxScore = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
    return [...set.entries()]
      .filter(([, score]) => score >= minScore && score <= maxScore)
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      .slice(offset, offset + count)
      .map(([member]) => member);
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    const set = this.zsets.get(key);
    if (!set) {
      return 0;
    }
    let removed = 0;
    for (const member of members) {
      if (set.delete(member)) {
        removed += 1;
      }
    }
    return removed;
  }

  async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    this.evalCalls.push({ script, numKeys, args });
    if (script === RELEASE_HOLD_LUA && numKeys === 1) {
      const key = String(args[0]);
      const expectedValue = String(args[1]);
      const entry = this.pruneIfExpired(key);
      if (entry && entry.value === expectedValue) {
        this.strings.delete(key);
        return 1;
      }
      return 0;
    }
    if (script === SWEEP_EXPIRED_HOLDS_LUA && numKeys === 2) {
      const expiriesKey = String(args[0]);
      const holdKey = String(args[1]);
      const member = String(args[2]);
      const expectedValue = String(args[3]);
      const entry = this.pruneIfExpired(holdKey);
      if (!entry) {
        return this.zrem(expiriesKey, member);
      }
      if (entry.value !== expectedValue) {
        await this.zrem(expiriesKey, member);
        return 0;
      }
      return 0;
    }
    throw new Error('Unexpected Lua script invocation in InMemoryRedisAdapter');
  }

  pipeline(): RedisPipelineLike {
    const queuedKeys: string[] = [];
    return {
      pttl: (key: string) => {
        queuedKeys.push(key);
        return undefined;
      },
      exec: async () => {
        const results: [Error | null, unknown][] = [];
        for (const key of queuedKeys) {
          results.push([null, await this.pttl(key)]);
        }
        return results;
      },
    };
  }

  async publish(channel: string, message: string): Promise<number> {
    this.published.push({ channel, message });
    return 1;
  }

  deleteKeyForTest(key: string): void {
    this.strings.delete(key);
  }

  zcardForTest(key: string): number {
    return this.zsets.get(key)?.size ?? 0;
  }
}

describe('Redis distributed lock helpers', () => {
  let redis: InMemoryRedisAdapter;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
    redis = new InMemoryRedisAdapter();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds canonical Redis key and channel names', () => {
    expect(HOLD_EXPIRIES_KEY).toBe('seat:hold:expiries');
    expect(seatHoldKey('seat-123')).toBe('seat:hold:seat-123');
    expect(eventChannel('event-456')).toBe('event:event-456:seats');
  });

  it('grants hold to exactly 1 of 50 concurrent acquireSeatHold calls', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        acquireSeatHold(redis, {
          eventId: 'evt-1',
          seatId: 'seat-A1',
          userId: `user-${index}`,
          ttlSeconds: 300,
        }),
      ),
    );

    const winners = results.filter((result) => result.acquired);
    const losers = results.filter((result) => !result.acquired);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(49);
    expect(winners[0]).toMatchObject({
      acquired: true,
      ttlSeconds: 300,
      expiresAt: '2026-12-30T12:05:00.000Z',
    });
    if (winners[0].acquired) {
      expect(winners[0].holdToken).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    }
    for (const loser of losers) {
      expect(loser).toEqual({ acquired: false, ttlSeconds: 300 });
    }
    expect(redis.zcardForTest(HOLD_EXPIRIES_KEY)).toBe(1);
  });

  it('protects against ABA release when a stale holdToken tries to unlock a newer holder', async () => {
    const first = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-A2',
      userId: 'user-a',
      ttlSeconds: 10,
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    vi.advanceTimersByTime(10_001);

    const second = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-A2',
      userId: 'user-b',
      ttlSeconds: 60,
    });
    expect(second.acquired).toBe(true);
    if (!second.acquired) return;

    const staleRelease = await releaseSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-A2',
      userId: 'user-a',
      holdToken: first.holdToken,
    });

    expect(staleRelease).toBe(false);
    expect(redis.evalCalls).toHaveLength(1);
    expect(redis.evalCalls[0].script).toBe(RELEASE_HOLD_LUA);
    expect(await getSeatHold(redis, 'seat-A2')).toMatchObject({
      userId: 'user-b',
      holdToken: second.holdToken,
    });
    expect(redis.zcardForTest(HOLD_EXPIRIES_KEY)).toBe(2);

    const validRelease = await releaseSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-A2',
      userId: 'user-b',
      holdToken: second.holdToken,
    });
    expect(validRelease).toBe(true);
    expect(await getSeatHold(redis, 'seat-A2')).toBeNull();
    expect(redis.zcardForTest(HOLD_EXPIRIES_KEY)).toBe(1);
  });

  it('returns parsed hold info from getSeatHold including userIds containing colons', async () => {
    const acquired = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-A3',
      userId: 'auth0:user-99',
      ttlSeconds: 120,
    });
    expect(acquired.acquired).toBe(true);
    if (!acquired.acquired) return;

    const hold = await getSeatHold(redis, 'seat-A3');
    expect(hold).toEqual({
      userId: 'auth0:user-99',
      holdToken: acquired.holdToken,
      ttlSeconds: 120,
      expiresAt: '2026-12-30T12:02:00.000Z',
    });

    vi.advanceTimersByTime(120_000);
    expect(await getSeatHold(redis, 'seat-A3')).toBeNull();
  });

  it('merges active holds via getEventHolds without ever exposing holdToken', async () => {
    const holdA = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-1',
      userId: 'user-1',
      ttlSeconds: 90,
    });
    const holdB = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-2',
      userId: 'org:user-2',
      ttlSeconds: 180,
    });
    expect(holdA.acquired && holdB.acquired).toBe(true);
    if (!holdA.acquired || !holdB.acquired) return;

    const holds = await getEventHolds(redis, ['seat-1', 'seat-2', 'seat-3']);
    expect(holds.size).toBe(2);
    expect(holds.has('seat-3')).toBe(false);

    const entry1 = holds.get('seat-1');
    const entry2 = holds.get('seat-2');
    expect(entry1).toEqual({
      userId: 'user-1',
      expiresAt: '2026-12-30T12:01:30.000Z',
    });
    expect(entry2).toEqual({
      userId: 'org:user-2',
      expiresAt: '2026-12-30T12:03:00.000Z',
    });
    expect(Object.keys(entry1 ?? {}).sort()).toEqual(['expiresAt', 'userId']);
    expect(JSON.stringify(entry1)).not.toContain(holdA.holdToken);
    expect(JSON.stringify(entry2)).not.toContain(holdB.holdToken);

    expect(await getEventHolds(redis, [])).toEqual(new Map());
  });

  it('omits holds that expire between MGET and pipeline PTTL in getEventHolds', async () => {
    await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-race',
      userId: 'user-1',
      ttlSeconds: 60,
    });
    redis.onAfterMget = () => {
      redis.deleteKeyForTest(seatHoldKey('seat-race'));
    };

    const holds = await getEventHolds(redis, ['seat-race']);
    expect(holds.size).toBe(0);
  });

  it('claims expired ZSET holds, skips seats whose key still exists, and never double-emits', async () => {
    const expiredHold = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-expired',
      userId: 'user-old',
      ttlSeconds: 5,
    });
    const reheldHold = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-reheld',
      userId: 'user-old',
      ttlSeconds: 5,
    });
    const activeHold = await acquireSeatHold(redis, {
      eventId: 'evt-2',
      seatId: 'seat-active',
      userId: 'user-active',
      ttlSeconds: 120,
    });
    expect(expiredHold.acquired && reheldHold.acquired && activeHold.acquired).toBe(true);

    vi.advanceTimersByTime(6_000);

    const newHold = await acquireSeatHold(redis, {
      eventId: 'evt-1',
      seatId: 'seat-reheld',
      userId: 'org:user-new',
      ttlSeconds: 60,
    });
    expect(newHold.acquired).toBe(true);

    const [sweepA, sweepB] = await Promise.all([
      sweepExpiredHolds(redis, Date.now()),
      sweepExpiredHolds(redis, Date.now()),
    ]);
    const combined = [...sweepA, ...sweepB];

    expect(combined).toEqual([{ eventId: 'evt-1', seatId: 'seat-expired' }]);
    // Active hold and re-held hold expiry entries remain tracked in ZSET.
    expect(redis.zcardForTest(HOLD_EXPIRIES_KEY)).toBe(2);
    expect(await getSeatHold(redis, 'seat-reheld')).not.toBeNull();
    expect(await getSeatHold(redis, 'seat-active')).not.toBeNull();
  });

  it('leaves the ZSET member intact while the same hold key still exists and emits once it expires', async () => {
    const hold = await acquireSeatHold(redis, {
      eventId: 'evt-skew',
      seatId: 'seat-skew',
      userId: 'auth0:user-skew',
      ttlSeconds: 10,
    });
    expect(hold.acquired).toBe(true);
    if (!hold.acquired) return;

    // Simulate clock skew / RTT where the ZSET score is due before Redis expires the key.
    vi.advanceTimersByTime(9_000);
    const prematureSweep = await sweepExpiredHolds(redis, Date.now() + 2_000);
    expect(prematureSweep).toEqual([]);
    expect(redis.zcardForTest(HOLD_EXPIRIES_KEY)).toBe(1);
    expect(await getSeatHold(redis, 'seat-skew')).toMatchObject({
      userId: 'auth0:user-skew',
      holdToken: hold.holdToken,
    });
    expect(redis.evalCalls.some((call) => call.script === SWEEP_EXPIRED_HOLDS_LUA)).toBe(true);

    // Once Redis actually expires the lock key, the next sweep removes the member and emits it.
    vi.advanceTimersByTime(1_001);
    const finalSweep = await sweepExpiredHolds(redis, Date.now());
    expect(finalSweep).toEqual([{ eventId: 'evt-skew', seatId: 'seat-skew' }]);
    expect(redis.zcardForTest(HOLD_EXPIRIES_KEY)).toBe(0);
  });

  it('publishes serialized SeatStreamEvent JSON to event:{eventId}:seats', async () => {
    const payload: SeatStreamEvent = {
      type: 'SEAT_HELD',
      eventId: 'evt-99',
      seatId: 'seat-B4',
      userId: 'user-7',
      expiresAt: '2026-12-30T12:05:00.000Z',
    };

    await publishSeatEvent(redis, 'evt-99', payload);

    expect(redis.published).toEqual([
      {
        channel: 'event:evt-99:seats',
        message: JSON.stringify(payload),
      },
    ]);
  });
});
