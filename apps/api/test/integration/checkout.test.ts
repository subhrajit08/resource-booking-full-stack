import { randomUUID } from 'node:crypto';
import {
  type BookingDTO,
  type CheckoutResponse,
  ErrorCode,
  type HoldResponse,
} from '@seatlock/shared';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { DEMO_EVENTS, seedDemoEvents } from '../../src/db/seed.js';
import { createRedisClient } from '../../src/redis/client.js';
import { HOLD_EXPIRIES_KEY, seatHoldKey } from '../../src/redis/lock.js';

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

if (!databaseUrl || !redisUrl) {
  throw new Error('DATABASE_URL and REDIS_URL must be set to run checkout integration tests.');
}

describe('Idempotent checkout API integration (real Postgres + real Redis)', () => {
  let pool: Pool;
  let redis: Redis;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const eventId = DEMO_EVENTS[0].id;
  const createdSeatIds: string[] = [];

  beforeAll(async () => {
    pool = createPool(databaseUrl);
    redis = createRedisClient(redisUrl);
    await runMigrations(pool);
    await seedDemoEvents(pool);

    app = await buildApp({
      pool,
      redis,
      createSubscriberRedis: () => createRedisClient(redisUrl),
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        REDIS_URL: redisUrl,
        HOLD_TTL_SECONDS: '60',
        PAYMENT_MODE: 'demo',
        DEMO_WEBHOOK_SECRET: 'integration_demo_secret',
      }),
    });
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
      await pool.query('DELETE FROM bookings WHERE seat_id = ANY($1::uuid[])', [createdSeatIds]);
      await pool.query('DELETE FROM seats WHERE id = ANY($1::uuid[])', [createdSeatIds]);
    }
    await app.close();
    await redis.quit();
    await pool.end();
  });

  async function createTempSeat(): Promise<string> {
    const label = `CK-${randomUUID().slice(0, 8)}`;
    const row = 200 + createdSeatIds.length;
    const result = await pool.query<{ id: string }>(
      `INSERT INTO seats (event_id, seat_label, row_index, col_index, status)
       VALUES ($1, $2, $3, 0, 'AVAILABLE')
       RETURNING id`,
      [eventId, label, row],
    );
    const seatId = result.rows[0].id;
    createdSeatIds.push(seatId);
    return seatId;
  }

  async function holdSeat(seatId: string, userId: string): Promise<HoldResponse> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId },
    });
    expect(res.statusCode).toBe(201);
    return res.json<HoldResponse>();
  }

  it('completes hold -> checkout -> idempotent replay -> GET /api/bookings and rejects conflicting keys', async () => {
    const userId = `int-checkout-${randomUUID().slice(0, 8)}`;
    const seat1 = await createTempSeat();
    const seat2 = await createTempSeat();

    const hold1 = await holdSeat(seat1, userId);
    const key1 = `int-idem-${randomUUID()}`;

    const missingKeyRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      payload: { seatId: seat1, userId, holdToken: hold1.holdToken },
    });
    expect(missingKeyRes.statusCode).toBe(400);
    expect(missingKeyRes.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_MISSING });

    const invalidTokenRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': `bad-token-${randomUUID()}` },
      payload: { seatId: seat1, userId, holdToken: randomUUID() },
    });
    expect(invalidTokenRes.statusCode).toBe(409);
    expect(invalidTokenRes.json()).toMatchObject({ code: ErrorCode.HOLD_EXPIRED_OR_INVALID });

    const firstCheckoutRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': key1 },
      payload: { seatId: seat1, userId, holdToken: hold1.holdToken },
    });
    expect(firstCheckoutRes.statusCode).toBe(201);
    const firstCheckout = firstCheckoutRes.json<CheckoutResponse>();
    expect(firstCheckout.paymentMode).toBe('demo');
    expect(firstCheckout.amountCents).toBe(DEMO_EVENTS[0].priceCents);

    const replayCheckoutRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': key1 },
      payload: { seatId: seat1, userId, holdToken: hold1.holdToken },
    });
    expect(replayCheckoutRes.statusCode).toBe(200);
    const replayCheckout = replayCheckoutRes.json<CheckoutResponse>();
    expect(replayCheckout.bookingId).toBe(firstCheckout.bookingId);
    expect(replayCheckout.paymentIntentId).toBe(firstCheckout.paymentIntentId);

    const diffSeatConflict = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': key1 },
      payload: { seatId: seat2, userId, holdToken: hold1.holdToken },
    });
    expect(diffSeatConflict.statusCode).toBe(409);
    expect(diffSeatConflict.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT });

    const diffUserConflict = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': key1 },
      payload: { seatId: seat1, userId: `${userId}-other`, holdToken: hold1.holdToken },
    });
    expect(diffUserConflict.statusCode).toBe(409);
    expect(diffUserConflict.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT });

    // Second booking to verify newest-first ordering in GET /api/bookings
    const hold2 = await holdSeat(seat2, userId);
    const key2 = `int-idem-${randomUUID()}`;
    const secondCheckoutRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': key2 },
      payload: { seatId: seat2, userId, holdToken: hold2.holdToken },
    });
    expect(secondCheckoutRes.statusCode).toBe(201);
    const secondCheckout = secondCheckoutRes.json<CheckoutResponse>();

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/bookings?userId=${encodeURIComponent(userId)}`,
    });
    expect(listRes.statusCode).toBe(200);
    const bookings = listRes.json<BookingDTO[]>();
    expect(bookings).toHaveLength(2);
    expect(bookings[0]).toMatchObject({
      id: secondCheckout.bookingId,
      eventId,
      eventTitle: DEMO_EVENTS[0].title,
      venue: DEMO_EVENTS[0].venue,
      seatId: seat2,
      userId,
      paymentIntentId: secondCheckout.paymentIntentId,
      amountCents: DEMO_EVENTS[0].priceCents,
      status: 'PENDING',
      confirmedAt: null,
    });
    expect(bookings[1].id).toBe(firstCheckout.bookingId);
  });

  it('handles concurrent checkout requests sharing one Idempotency-Key with a single booking row', async () => {
    const userId = `int-race-${randomUUID().slice(0, 8)}`;
    const seatId = await createTempSeat();
    const hold = await holdSeat(seatId, userId);
    const sharedKey = `int-race-key-${randomUUID()}`;

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/bookings/checkout',
          headers: { 'idempotency-key': sharedKey },
          payload: { seatId, userId, holdToken: hold.holdToken },
        }),
      ),
    );

    for (const res of responses) {
      expect([200, 201]).toContain(res.statusCode);
    }

    const bodies = responses.map((res) => res.json<CheckoutResponse>());
    const uniqueBookingIds = new Set(bodies.map((b) => b.bookingId));
    const uniquePaymentIntents = new Set(bodies.map((b) => b.paymentIntentId));
    expect(uniqueBookingIds.size).toBe(1);
    expect(uniquePaymentIntents.size).toBe(1);

    const dbCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM bookings WHERE idempotency_key = $1',
      [sharedKey],
    );
    expect(dbCount.rows[0].count).toBe('1');
  });
});
