import { randomUUID } from 'node:crypto';
import type { SeatStreamEvent } from '@seatlock/shared';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedisClient } from '../../src/redis/client.js';
import {
  HOLD_EXPIRIES_KEY,
  acquireSeatHold,
  getEventHolds,
  getSeatHold,
  releaseSeatHold,
  seatHoldKey,
  sweepExpiredHolds,
} from '../../src/redis/lock.js';
import { eventChannel, publishSeatEvent } from '../../src/redis/pubsub.js';

const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  throw new Error('REDIS_URL must be set to run Redis integration tests.');
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Redis distributed lock integration (real Redis)', () => {
  let redis: Redis;
  let subscriber: Redis;
  const createdSeatIds: string[] = [];

  beforeAll(() => {
    redis = createRedisClient(redisUrl);
    subscriber = createRedisClient(redisUrl);
  });

  afterAll(async () => {
    if (createdSeatIds.length > 0) {
      await redis.del(...createdSeatIds.map(seatHoldKey));
      const allExpiries = await redis.zrangebyscore(HOLD_EXPIRIES_KEY, '-inf', '+inf');
      const toRemove = allExpiries.filter((member) =>
        createdSeatIds.some((seatId) => member.includes(`:${seatId}:`)),
      );
      if (toRemove.length > 0) {
        await redis.zrem(HOLD_EXPIRIES_KEY, ...toRemove);
      }
    }
    await subscriber.quit();
    await redis.quit();
  });

  it('grants hold to exactly 1 of 50 concurrent acquireSeatHold calls', async () => {
    const eventId = randomUUID();
    const seatId = randomUUID();
    createdSeatIds.push(seatId);

    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        acquireSeatHold(redis, {
          eventId,
          seatId,
          userId: `user-${index}`,
          ttlSeconds: 30,
        }),
      ),
    );

    const winners = results.filter((result) => result.acquired);
    const losers = results.filter((result) => !result.acquired);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(49);
    for (const loser of losers) {
      expect(loser.acquired).toBe(false);
      if (!loser.acquired) {
        expect(loser.ttlSeconds).toBeGreaterThanOrEqual(1);
      }
    }

    const holds = await getEventHolds(redis, [seatId]);
    const entry = holds.get(seatId);
    expect(entry).toBeDefined();
    expect(Object.keys(entry ?? {}).sort()).toEqual(['expiresAt', 'userId']);
    if (winners[0].acquired) {
      expect(JSON.stringify(entry)).not.toContain(winners[0].holdToken);
    }
  });

  it('protects against ABA stale holdToken deletion via real Redis EVAL', async () => {
    const eventId = randomUUID();
    const seatId = randomUUID();
    createdSeatIds.push(seatId);

    const first = await acquireSeatHold(redis, {
      eventId,
      seatId,
      userId: 'user-a',
      ttlSeconds: 1,
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    await delay(1250);

    const second = await acquireSeatHold(redis, {
      eventId,
      seatId,
      userId: 'user-b',
      ttlSeconds: 30,
    });
    expect(second.acquired).toBe(true);
    if (!second.acquired) return;

    const staleReleased = await releaseSeatHold(redis, {
      eventId,
      seatId,
      userId: 'user-a',
      holdToken: first.holdToken,
    });
    expect(staleReleased).toBe(false);
    expect(await getSeatHold(redis, seatId)).toMatchObject({
      userId: 'user-b',
      holdToken: second.holdToken,
    });

    const validReleased = await releaseSeatHold(redis, {
      eventId,
      seatId,
      userId: 'user-b',
      holdToken: second.holdToken,
    });
    expect(validReleased).toBe(true);
    expect(await getSeatHold(redis, seatId)).toBeNull();
  });

  it('sweeps genuinely expired holds after a real 1-second TTL and skips re-held seats', async () => {
    const eventId = randomUUID();
    const expiredSeatId = randomUUID();
    const reheldSeatId = randomUUID();
    createdSeatIds.push(expiredSeatId, reheldSeatId);

    const holdA = await acquireSeatHold(redis, {
      eventId,
      seatId: expiredSeatId,
      userId: 'user-1',
      ttlSeconds: 1,
    });
    const holdB = await acquireSeatHold(redis, {
      eventId,
      seatId: reheldSeatId,
      userId: 'user-1',
      ttlSeconds: 1,
    });
    expect(holdA.acquired && holdB.acquired).toBe(true);

    await delay(1250);

    const reheld = await acquireSeatHold(redis, {
      eventId,
      seatId: reheldSeatId,
      userId: 'user-2',
      ttlSeconds: 30,
    });
    expect(reheld.acquired).toBe(true);

    const expired = await sweepExpiredHolds(redis, Date.now());
    expect(expired).toContainEqual({ eventId, seatId: expiredSeatId });
    expect(expired).not.toContainEqual({ eventId, seatId: reheldSeatId });

    const secondSweep = await sweepExpiredHolds(redis, Date.now());
    expect(secondSweep).not.toContainEqual({ eventId, seatId: expiredSeatId });
  });

  it('publishes and delivers SeatStreamEvent messages over Redis Pub/Sub', async () => {
    const eventId = randomUUID();
    const seatId = randomUUID();
    const channel = eventChannel(eventId);
    const payload: SeatStreamEvent = {
      type: 'SEAT_RELEASED',
      eventId,
      seatId,
    };

    const received = new Promise<string>((resolve) => {
      subscriber.once('message', (_chan, message) => {
        resolve(message);
      });
    });

    await subscriber.subscribe(channel);
    await publishSeatEvent(redis, eventId, payload);

    const rawMessage = await received;
    expect(JSON.parse(rawMessage)).toEqual(payload);
    await subscriber.unsubscribe(channel);
  });
});
