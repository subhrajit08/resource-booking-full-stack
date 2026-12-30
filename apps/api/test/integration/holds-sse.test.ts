import { randomUUID } from 'node:crypto';
import type { HoldResponse, SeatDTO } from '@seatlock/shared';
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
  throw new Error('DATABASE_URL and REDIS_URL must be set to run holds-sse integration tests.');
}

describe('Holds & SSE API integration (real Postgres + real Redis)', () => {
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
      await pool.query('DELETE FROM seats WHERE id = ANY($1::uuid[])', [createdSeatIds]);
    }
    await app.close();
    await redis.quit();
    await pool.end();
  });

  async function createTempSeat(): Promise<string> {
    const label = `IT-${randomUUID().slice(0, 8)}`;
    const row = 90 + createdSeatIds.length;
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

  it('returns 1 x 201 and 49 x 409 for 50 concurrent hold requests against real Postgres and Redis', async () => {
    const seatId = await createTempSeat();

    // Warm the seat->event cache via GET /api/events/:eventId
    const eventRes = await app.inject({ method: 'GET', url: `/api/events/${eventId}` });
    expect(eventRes.statusCode).toBe(200);

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        app.inject({
          method: 'POST',
          url: `/api/seats/${seatId}/hold`,
          payload: { userId: `int-user-${index}` },
        }),
      ),
    );

    const created = responses.filter((res) => res.statusCode === 201);
    const conflicts = responses.filter((res) => res.statusCode === 409);

    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(49);

    const hold = created[0].json<HoldResponse>();
    expect(hold.seatId).toBe(seatId);
    expect(hold.eventId).toBe(eventId);
    expect(hold.holdToken).toBeTruthy();

    const refreshedEvent = await app.inject({ method: 'GET', url: `/api/events/${eventId}` });
    expect(refreshedEvent.body).not.toContain(hold.holdToken);
    const body = refreshedEvent.json<{ seats: SeatDTO[] }>();
    const seat = body.seats.find((item) => item.id === seatId);
    expect(seat).toMatchObject({
      id: seatId,
      status: 'HELD',
      heldByUserId: hold.userId,
    });
  });

  it('keeps hold intact on wrong holdToken and releases it on valid holdToken so another user can acquire', async () => {
    const seatId = await createTempSeat();

    const firstHoldRes = await app.inject({
      method: 'POST',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId: 'int-user-a' },
    });
    expect(firstHoldRes.statusCode).toBe(201);
    const firstHold = firstHoldRes.json<HoldResponse>();

    const wrongDeleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId: 'int-user-a', holdToken: randomUUID() },
    });
    expect(wrongDeleteRes.statusCode).toBe(200);
    expect(wrongDeleteRes.json()).toMatchObject({ released: false });

    const blockedRes = await app.inject({
      method: 'POST',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId: 'int-user-b' },
    });
    expect(blockedRes.statusCode).toBe(409);

    const validDeleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId: 'int-user-a', holdToken: firstHold.holdToken },
    });
    expect(validDeleteRes.statusCode).toBe(200);
    expect(validDeleteRes.json()).toMatchObject({ released: true });

    const secondHoldRes = await app.inject({
      method: 'POST',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId: 'int-user-b' },
    });
    expect(secondHoldRes.statusCode).toBe(201);
    expect(secondHoldRes.json<HoldResponse>().userId).toBe('int-user-b');
  });
});
