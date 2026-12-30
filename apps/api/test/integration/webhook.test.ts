import { randomUUID } from 'node:crypto';
import { type CheckoutResponse, ErrorCode, type HoldResponse } from '@seatlock/shared';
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
import { signDemoWebhookPayload } from '../../src/services/payment.js';

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

if (!databaseUrl || !redisUrl) {
  throw new Error('DATABASE_URL and REDIS_URL must be set to run webhook integration tests.');
}

describe('ACID webhook handler and demo routes integration (real Postgres + real Redis)', () => {
  const demoSecret = 'integration_webhook_secret';
  let pool: Pool;
  let redis: Redis;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const eventId = DEMO_EVENTS[0].id;
  const createdSeatIds: string[] = [];
  const createdEventIds: string[] = [];
  const createdWebhookIds: string[] = [];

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
        DEMO_WEBHOOK_SECRET: demoSecret,
        ALLOW_DEMO_SIMULATION: 'true',
        ALLOW_DEMO_RESET: 'true',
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
    if (createdEventIds.length > 0) {
      await pool.query('DELETE FROM bookings WHERE event_id = ANY($1::uuid[])', [createdEventIds]);
      await pool.query('DELETE FROM events WHERE id = ANY($1::uuid[])', [createdEventIds]);
    }
    if (createdWebhookIds.length > 0) {
      await pool.query('DELETE FROM processed_webhooks WHERE event_id = ANY($1::text[])', [
        createdWebhookIds,
      ]);
    }
    await app.close();
    await redis.quit();
    await pool.end();
  });

  async function createTempSeat(): Promise<string> {
    const label = `WH-${randomUUID().slice(0, 8)}`;
    const row = 300 + createdSeatIds.length;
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

  async function holdAndCheckout(seatId: string, userId: string): Promise<{
    hold: HoldResponse;
    checkout: CheckoutResponse;
  }> {
    const holdRes = await app.inject({
      method: 'POST',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId },
    });
    expect(holdRes.statusCode).toBe(201);
    const hold = holdRes.json<HoldResponse>();

    const checkoutRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': `wh-idem-${randomUUID()}` },
      payload: { seatId, userId, holdToken: hold.holdToken },
    });
    expect(checkoutRes.statusCode).toBe(201);
    const checkout = checkoutRes.json<CheckoutResponse>();
    return { hold, checkout };
  }

  it('fires 5 concurrent identical signed webhooks: 1 CONFIRMED + 4 idempotent replays, 1 processed_webhooks row, lock cleared', async () => {
    const userId = `int-wh-race-${randomUUID().slice(0, 8)}`;
    const seatId = await createTempSeat();
    const { checkout } = await holdAndCheckout(seatId, userId);

    const webhookEventId = `evt_int_race_${randomUUID()}`;
    createdWebhookIds.push(webhookEventId);
    const rawBody = JSON.stringify({
      id: webhookEventId,
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: checkout.paymentIntentId,
          metadata: { bookingId: checkout.bookingId },
        },
      },
    });
    const sig = signDemoWebhookPayload(rawBody, demoSecret);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/webhooks/payment',
          headers: {
            'content-type': 'application/json',
            'x-demo-signature': sig,
          },
          payload: rawBody,
        }),
      ),
    );

    for (const res of responses) {
      expect(res.statusCode).toBe(200);
    }

    const bodies = responses.map((r) => r.json<{ received: boolean; idempotentReplay: boolean; outcome?: string }>());
    const primaries = bodies.filter((b) => b.idempotentReplay === false);
    const replays = bodies.filter((b) => b.idempotentReplay === true);
    expect(primaries).toHaveLength(1);
    expect(primaries[0].outcome).toBe('CONFIRMED');
    expect(replays).toHaveLength(4);

    const bookingsResult = await pool.query<{ status: string }>(
      'SELECT status FROM bookings WHERE seat_id = $1',
      [seatId],
    );
    expect(bookingsResult.rows).toEqual([{ status: 'CONFIRMED' }]);

    const seatResult = await pool.query<{ status: string; version: number }>(
      'SELECT status, version FROM seats WHERE id = $1',
      [seatId],
    );
    expect(seatResult.rows[0]).toEqual({ status: 'BOOKED', version: 2 });

    const webhookResult = await pool.query<{ outcome: string }>(
      'SELECT outcome FROM processed_webhooks WHERE event_id = $1',
      [webhookEventId],
    );
    expect(webhookResult.rows).toEqual([{ outcome: 'CONFIRMED' }]);

    expect(await redis.get(seatHoldKey(seatId))).toBeNull();
  });

  it('handles late payment after seat booked by another user without 23505 crash', async () => {
    const seatId = await createTempSeat();
    const userA = `int-wh-winner-${randomUUID().slice(0, 8)}`;
    const userB = `int-wh-late-${randomUUID().slice(0, 8)}`;

    const first = await holdAndCheckout(seatId, userA);

    // Simulate a late PENDING booking for User B after User A's hold expired
    const latePaymentIntentId = `pi_demo_late_${randomUUID().slice(0, 16)}`;
    const lateBookingRes = await pool.query<{ id: string }>(
      `INSERT INTO bookings (
         event_id, seat_id, user_id, hold_token, idempotency_key,
         payment_intent_id, amount_cents, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING')
       RETURNING id`,
      [
        eventId,
        seatId,
        userB,
        randomUUID(),
        `late-idem-${randomUUID()}`,
        latePaymentIntentId,
        DEMO_EVENTS[0].priceCents,
      ],
    );
    const lateBookingId = lateBookingRes.rows[0].id;

    // User A confirms first via demo simulation
    const evtA = `evt_int_winner_${randomUUID()}`;
    createdWebhookIds.push(evtA);
    const simARes = await app.inject({
      method: 'POST',
      url: '/api/demo/simulate-payment',
      payload: { bookingId: first.checkout.bookingId, webhookEventId: evtA },
    });
    expect(simARes.statusCode).toBe(200);
    expect(simARes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });

    // User B's late webhook arrives
    const evtB = `evt_int_late_${randomUUID()}`;
    createdWebhookIds.push(evtB);
    const simBRes = await app.inject({
      method: 'POST',
      url: '/api/demo/simulate-payment',
      payload: { bookingId: lateBookingId, webhookEventId: evtB },
    });
    expect(simBRes.statusCode).toBe(200);
    expect(simBRes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'ALREADY_BOOKED',
    });

    const rows = await pool.query<{ id: string; status: string }>(
      'SELECT id, status FROM bookings WHERE seat_id = $1 ORDER BY id',
      [seatId],
    );
    const statusById = new Map(rows.rows.map((r) => [r.id, r.status]));
    expect(statusById.get(first.checkout.bookingId)).toBe('CONFIRMED');
    expect(statusById.get(lateBookingId)).toBe('FAILED');

    const webhookB = await pool.query<{ outcome: string }>(
      'SELECT outcome FROM processed_webhooks WHERE event_id = $1',
      [evtB],
    );
    expect(webhookB.rows).toEqual([{ outcome: 'ALREADY_BOOKED' }]);
  });

  it('rejects invalid signature without poisoning processed_webhooks and supports demo reset-event', async () => {
    const tempEventRes = await pool.query<{ id: string }>(
      `INSERT INTO events (title, description, venue, starts_at, price_cents, rows_count, cols_count)
       VALUES ('Temp Reset Event', 'Testing reset', 'Room 1', NOW() + interval '7 days', 2500, 1, 2)
       RETURNING id`,
    );
    const tempEventId = tempEventRes.rows[0].id;
    createdEventIds.push(tempEventId);

    const seatsRes = await pool.query<{ id: string }>(
      `INSERT INTO seats (event_id, seat_label, row_index, col_index, status)
       VALUES ($1, 'R1', 0, 0, 'AVAILABLE'), ($1, 'R2', 0, 1, 'AVAILABLE')
       RETURNING id`,
      [tempEventId],
    );
    const [r1, r2] = seatsRes.rows.map((r) => r.id);

    const { checkout } = await holdAndCheckout(r1, `int-reset-a-${randomUUID().slice(0, 6)}`);

    // Hold R2 without checking out
    const holdR2Res = await app.inject({
      method: 'POST',
      url: `/api/seats/${r2}/hold`,
      payload: { userId: `int-reset-b-${randomUUID().slice(0, 6)}` },
    });
    expect(holdR2Res.statusCode).toBe(201);

    const evtId = `evt_int_bad_then_good_${randomUUID()}`;
    createdWebhookIds.push(evtId);
    const rawBody = JSON.stringify({
      id: evtId,
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: checkout.paymentIntentId,
          metadata: { bookingId: checkout.bookingId },
        },
      },
    });
    const validSig = signDemoWebhookPayload(rawBody, demoSecret);

    const badSigRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': '0'.repeat(64) },
      payload: rawBody,
    });
    expect(badSigRes.statusCode).toBe(401);
    expect(badSigRes.json()).toMatchObject({ code: ErrorCode.INVALID_WEBHOOK_SIGNATURE });

    const goodRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': validSig },
      payload: rawBody,
    });
    expect(goodRes.statusCode).toBe(200);
    expect(goodRes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });

    // Reset the temporary event
    const resetRes = await app.inject({
      method: 'POST',
      url: `/api/demo/reset-event/${tempEventId}`,
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json()).toMatchObject({
      reset: true,
      eventId: tempEventId,
      seatsReset: 2,
      bookingsDeleted: 1,
    });

    const resetSeats = await pool.query<{ status: string; version: number }>(
      'SELECT status, version FROM seats WHERE event_id = $1 ORDER BY seat_label',
      [tempEventId],
    );
    expect(resetSeats.rows).toEqual([
      { status: 'AVAILABLE', version: 1 },
      { status: 'AVAILABLE', version: 1 },
    ]);
    expect(await redis.get(seatHoldKey(r2))).toBeNull();
    const expiries = await redis.zrangebyscore(HOLD_EXPIRIES_KEY, '-inf', '+inf');
    expect(expiries.some((m) => m.startsWith(`${tempEventId}:`))).toBe(false);
  });
});
