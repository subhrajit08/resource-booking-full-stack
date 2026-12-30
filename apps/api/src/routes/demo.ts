import { randomUUID } from 'node:crypto';
import { ErrorCode, SimulatePaymentRequestSchema } from '@seatlock/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PoolLike, RedisAppClient } from '../app.js';
import type { AppEnv } from '../config/env.js';
import { HOLD_EXPIRIES_KEY, getSeatHold, releaseSeatHold } from '../redis/lock.js';
import { publishSeatEvent } from '../redis/pubsub.js';
import { signDemoWebhookPayload } from '../services/payment.js';

const EXPIRY_SCAN_BATCH_SIZE = 200;

const EventIdParamsSchema = z.object({
  eventId: z.string().uuid('eventId must be a valid UUID'),
});

interface DemoBookingRow {
  id: string;
  event_id: string;
  seat_id: string;
  user_id: string;
  hold_token: string;
  payment_intent_id: string | null;
  status: 'PENDING' | 'CONFIRMED' | 'FAILED';
}

interface ResetSeatRow {
  id: string;
  status: 'AVAILABLE' | 'BOOKED';
}

export interface DemoRouteDeps {
  pool: PoolLike;
  redis: RedisAppClient;
  env: AppEnv;
}

async function removeEventExpiryMembers(redis: RedisAppClient, eventId: string): Promise<void> {
  const prefix = `${eventId}:`;
  const matching: string[] = [];
  let offset = 0;

  while (true) {
    const batch = await redis.zrangebyscore(
      HOLD_EXPIRIES_KEY,
      '-inf',
      '+inf',
      'LIMIT',
      offset,
      EXPIRY_SCAN_BATCH_SIZE,
    );
    if (batch.length === 0) {
      break;
    }
    for (const member of batch) {
      if (member.startsWith(prefix)) {
        matching.push(member);
      }
    }
    if (batch.length < EXPIRY_SCAN_BATCH_SIZE) {
      break;
    }
    offset += batch.length;
  }

  for (let i = 0; i < matching.length; i += EXPIRY_SCAN_BATCH_SIZE) {
    await redis.zrem(HOLD_EXPIRIES_KEY, ...matching.slice(i, i + EXPIRY_SCAN_BATCH_SIZE));
  }
}

/** Registers demo webhook simulation and event reset endpoints guarded by environment flags. */
export function registerDemoRoutes(app: FastifyInstance, deps: DemoRouteDeps): void {
  const { pool, redis, env } = deps;

  app.post('/api/demo/simulate-payment', async (request, reply) => {
    if (!env.ALLOW_DEMO_SIMULATION) {
      return reply.code(403).send({
        code: 'DEMO_SIMULATION_DISABLED',
        message: 'Demo payment simulation is disabled',
      });
    }

    const parsedBody = SimulatePaymentRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedBody.error.issues[0]?.message ?? 'Invalid request body',
      });
    }

    const { bookingId, webhookEventId } = parsedBody.data;
    const bookingResult = await pool.query<DemoBookingRow>(
      `SELECT id, event_id, seat_id, user_id, hold_token, payment_intent_id, status
       FROM bookings
       WHERE id = $1`,
      [bookingId],
    );
    const booking = bookingResult.rows[0];
    if (!booking) {
      return reply.code(404).send({
        code: ErrorCode.BOOKING_NOT_FOUND,
        message: 'Booking not found',
      });
    }

    const eventId = webhookEventId ?? `evt_demo_${randomUUID()}`;
    const rawJson = JSON.stringify({
      id: eventId,
      type: 'payment_intent.succeeded',
      data: {
        object: {
          ...(booking.payment_intent_id ? { id: booking.payment_intent_id } : {}),
          metadata: {
            bookingId: booking.id,
            eventId: booking.event_id,
            seatId: booking.seat_id,
            userId: booking.user_id,
            holdToken: booking.hold_token,
          },
        },
      },
    });
    const signature = signDemoWebhookPayload(rawJson, env.DEMO_WEBHOOK_SECRET);

    // Dispatch through the real webhook endpoint to exercise signature, dedupe, and row locks.
    const webhookRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: {
        'content-type': 'application/json',
        'x-demo-signature': signature,
      },
      payload: rawJson,
    });

    return reply.code(webhookRes.statusCode).send(webhookRes.json());
  });

  app.post('/api/demo/reset-event/:eventId', async (request, reply) => {
    if (!env.ALLOW_DEMO_RESET) {
      return reply.code(403).send({
        code: 'DEMO_RESET_DISABLED',
        message: 'Demo event reset is disabled',
      });
    }

    const parsedParams = EventIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedParams.error.issues[0]?.message ?? 'Invalid eventId',
      });
    }

    const { eventId } = parsedParams.data;
    if (typeof pool.connect !== 'function') {
      throw new Error('Database pool does not support transactions (missing connect())');
    }

    const client = await pool.connect();
    let inTransaction = false;
    let rollbackFailed = false;
    let allSeatIds: string[] = [];
    let bookedSeatIds: string[] = [];
    let bookingsDeleted = 0;

    try {
      await client.query('BEGIN');
      inTransaction = true;

      const eventResult = await client.query<{ id: string }>(
        'SELECT id FROM events WHERE id = $1',
        [eventId],
      );
      if (eventResult.rows.length === 0) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return reply.code(404).send({
          code: 'EVENT_NOT_FOUND',
          message: 'Event not found',
        });
      }

      // ORDER BY id enforces deterministic lock ordering to prevent 40P01 deadlocks.
      const seatsResult = await client.query<ResetSeatRow>(
        'SELECT id, status FROM seats WHERE event_id = $1 ORDER BY id FOR UPDATE',
        [eventId],
      );
      allSeatIds = seatsResult.rows.map((seat) => seat.id);
      bookedSeatIds = seatsResult.rows
        .filter((seat) => seat.status === 'BOOKED')
        .map((seat) => seat.id);

      const deleteResult = await client.query('DELETE FROM bookings WHERE event_id = $1', [
        eventId,
      ]);
      bookingsDeleted = deleteResult.rowCount ?? 0;

      await client.query(
        "UPDATE seats SET status = 'AVAILABLE', version = 1 WHERE event_id = $1",
        [eventId],
      );

      await client.query('COMMIT');
      inTransaction = false;
    } catch (error) {
      if (inTransaction) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          rollbackFailed = true;
          request.log.error({ err: rollbackError, eventId }, 'Failed to roll back event reset');
        }
      }
      throw error;
    } finally {
      client.release(rollbackFailed ? true : undefined);
    }

    const releasedSeatIds = new Set<string>(bookedSeatIds);
    for (const seatId of allSeatIds) {
      try {
        const hold = await getSeatHold(redis, seatId);
        if (!hold) {
          continue;
        }
        const released = await releaseSeatHold(redis, {
          eventId,
          seatId,
          userId: hold.userId,
          holdToken: hold.holdToken,
        });
        if (released) {
          releasedSeatIds.add(seatId);
        }
      } catch (err) {
        request.log.error({ err, eventId, seatId }, 'Failed to release seat hold during reset');
      }
    }

    try {
      await removeEventExpiryMembers(redis, eventId);
    } catch (err) {
      request.log.error({ err, eventId }, 'Failed to remove expiry entries during reset');
    }

    for (const seatId of releasedSeatIds) {
      try {
        await publishSeatEvent(redis, eventId, {
          type: 'SEAT_RELEASED',
          eventId,
          seatId,
        });
      } catch (err) {
        request.log.error({ err, eventId, seatId }, 'Failed to publish SEAT_RELEASED during reset');
      }
    }

    return reply.code(200).send({
      reset: true,
      eventId,
      seatsReset: allSeatIds.length,
      bookingsDeleted,
    });
  });
}
