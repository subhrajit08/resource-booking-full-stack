import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { DEMO_EVENTS, seedDemoEvents } from '../../src/db/seed.js';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL must be set to run PostgreSQL integration tests.');
}

describe('PostgreSQL schema, migrations, and seed integration', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createPool(databaseUrl);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('runs migrations and seeds demo events idempotently (2 events x 80 seats)', async () => {
    await runMigrations(pool);
    const secondMigrationRun = await runMigrations(pool);
    expect(secondMigrationRun).toEqual([]);

    await seedDemoEvents(pool);
    const secondSeedRun = await seedDemoEvents(pool);
    expect(secondSeedRun).toEqual({ eventsSeeded: 0, seatsSeeded: 0 });

    const eventsResult = await pool.query<{ id: string }>(
      'SELECT id FROM events WHERE id = ANY($1::uuid[]) ORDER BY id',
      [DEMO_EVENTS.map((event) => event.id)],
    );
    expect(eventsResult.rowCount).toBe(2);

    const seatCountsResult = await pool.query<{ event_id: string; seat_count: string }>(
      `SELECT event_id, COUNT(*)::text AS seat_count
       FROM seats
       WHERE event_id = ANY($1::uuid[])
       GROUP BY event_id
       ORDER BY event_id`,
      [DEMO_EVENTS.map((event) => event.id)],
    );
    expect(seatCountsResult.rows).toEqual(
      DEMO_EVENTS.map((event) => ({ event_id: event.id, seat_count: '80' })),
    );
  });

  it('enforces uq_bookings_confirmed_seat while allowing multiple FAILED rows for the same seat', async () => {
    const eventId = DEMO_EVENTS[0].id;
    const seatResult = await pool.query<{ id: string }>(
      `INSERT INTO seats (event_id, seat_label, row_index, col_index, status)
       VALUES ($1, $2, 99, 99, 'AVAILABLE')
       RETURNING id`,
      [eventId, `T-${randomUUID().slice(0, 8)}`],
    );
    const seatId = seatResult.rows[0].id;
    const bookingIds: string[] = [];

    try {
      const insertBooking = async (status: 'CONFIRMED' | 'FAILED') => {
        const key = `idem-${randomUUID()}`;
        const paymentIntentId = `pi_test_${randomUUID()}`;
        const res = await pool.query<{ id: string }>(
          `INSERT INTO bookings (
             event_id, seat_id, user_id, hold_token, idempotency_key,
             payment_intent_id, amount_cents, status, confirmed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, 4900, $7, $8)
           RETURNING id`,
          [
            eventId,
            seatId,
            `user-${randomUUID()}`,
            randomUUID(),
            key,
            paymentIntentId,
            status,
            status === 'CONFIRMED' ? new Date() : null,
          ],
        );
        bookingIds.push(res.rows[0].id);
      };

      await insertBooking('FAILED');
      await insertBooking('FAILED');
      await insertBooking('CONFIRMED');

      await expect(insertBooking('CONFIRMED')).rejects.toMatchObject({
        code: '23505',
        constraint: 'uq_bookings_confirmed_seat',
      });
    } finally {
      if (bookingIds.length > 0) {
        await pool.query('DELETE FROM bookings WHERE id = ANY($1::uuid[])', [bookingIds]);
      }
      await pool.query('DELETE FROM seats WHERE id = $1', [seatId]);
    }
  });
});
