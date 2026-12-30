import { ErrorCode } from '@seatlock/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PoolClientLike, PoolLike, RedisAppClient } from '../app.js';
import { getSeatHold, releaseSeatHold } from '../redis/lock.js';
import { publishSeatEvent } from '../redis/pubsub.js';
import {
  InvalidWebhookPayloadError,
  InvalidWebhookSignatureError,
  type PaymentService,
  type VerifiedWebhookEvent,
} from '../services/payment.js';

const UuidSchema = z.string().uuid();

type WebhookOutcome = 'CONFIRMED' | 'ALREADY_BOOKED' | 'HOLD_MISMATCH' | 'IGNORED';

interface BookingLookupRow {
  id: string;
  event_id: string;
  seat_id: string;
  user_id: string;
  hold_token: string;
  payment_intent_id: string | null;
  status: 'PENDING' | 'CONFIRMED' | 'FAILED';
}

interface SeatLockRow {
  id: string;
  event_id: string;
  status: 'AVAILABLE' | 'BOOKED';
  version: number;
}

export interface WebhooksRouteDeps {
  pool: PoolLike;
  redis: RedisAppClient;
  paymentService: PaymentService;
}

function readHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

async function findBookingForWebhook(
  client: PoolClientLike,
  verified: VerifiedWebhookEvent,
): Promise<BookingLookupRow | null> {
  if (verified.paymentIntentId) {
    const byIntent = await client.query<BookingLookupRow>(
      `SELECT id, event_id, seat_id, user_id, hold_token, payment_intent_id, status
       FROM bookings
       WHERE payment_intent_id = $1`,
      [verified.paymentIntentId],
    );
    if (byIntent.rows[0]) {
      return byIntent.rows[0];
    }
  }

  const bookingId = verified.metadata.bookingId;
  if (!bookingId || !UuidSchema.safeParse(bookingId).success) {
    return null;
  }

  if (verified.paymentIntentId) {
    const byId = await client.query<BookingLookupRow>(
      `SELECT id, event_id, seat_id, user_id, hold_token, payment_intent_id, status
       FROM bookings
       WHERE id = $1 AND (payment_intent_id IS NULL OR payment_intent_id = $2)`,
      [bookingId, verified.paymentIntentId],
    );
    return byId.rows[0] ?? null;
  }

  const byId = await client.query<BookingLookupRow>(
    `SELECT id, event_id, seat_id, user_id, hold_token, payment_intent_id, status
     FROM bookings
     WHERE id = $1`,
    [bookingId],
  );
  return byId.rows[0] ?? null;
}

/** Registers Stripe and demo webhook handlers backed by idempotency tracking and row locks. */
export function registerWebhookRoutes(app: FastifyInstance, deps: WebhooksRouteDeps): void {
  const { pool, redis, paymentService } = deps;

  async function handleWebhook(request: FastifyRequest, reply: FastifyReply) {
    // Verify signature strictly before acquiring a DB connection or writing processed_webhooks.
    const rawBody = request.rawBody ?? Buffer.alloc(0);
    let verified: VerifiedWebhookEvent;
    try {
      verified = paymentService.verifyWebhookEvent({
        rawBody,
        stripeSignature: readHeader(request.headers['stripe-signature']),
        demoSignature: readHeader(request.headers['x-demo-signature']),
      });
    } catch (error) {
      if (error instanceof InvalidWebhookSignatureError) {
        return reply.code(401).send({
          code: ErrorCode.INVALID_WEBHOOK_SIGNATURE,
          message: error.message,
        });
      }
      if (error instanceof InvalidWebhookPayloadError) {
        return reply.code(400).send({
          code: 'INVALID_WEBHOOK_PAYLOAD',
          message: error.message,
        });
      }
      throw error;
    }

    if (typeof pool.connect !== 'function') {
      throw new Error('Database pool does not support transactions (missing connect())');
    }

    const client = await pool.connect();
    let inTransaction = false;
    let rollbackFailed = false;
    let outcome: WebhookOutcome = 'IGNORED';
    let confirmedSeat: { eventId: string; seatId: string; userId: string; holdToken: string } | null =
      null;

    try {
      await client.query('BEGIN');
      inTransaction = true;

      const dedupeResult = await client.query<{ event_id: string }>(
        `INSERT INTO processed_webhooks (event_id, event_type, payload_hash, outcome)
         VALUES ($1, $2, $3, 'IGNORED')
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [verified.eventId, verified.eventType, verified.rawPayloadHash],
      );

      if (dedupeResult.rows.length === 0) {
        await client.query('COMMIT');
        inTransaction = false;
        return reply.code(200).send({ received: true, idempotentReplay: true });
      }

      if (verified.eventType !== 'payment_intent.succeeded') {
        await client.query('COMMIT');
        inTransaction = false;
        return reply.code(200).send({
          received: true,
          idempotentReplay: false,
          outcome: 'IGNORED',
        });
      }

      const booking = await findBookingForWebhook(client, verified);
      if (!booking) {
        await client.query('COMMIT');
        inTransaction = false;
        return reply.code(200).send({
          received: true,
          idempotentReplay: false,
          outcome: 'IGNORED',
        });
      }

      // Pessimistic lock serializes competing confirmations on the same seat row.
      const seatResult = await client.query<SeatLockRow>(
        'SELECT id, event_id, status, version FROM seats WHERE id = $1 FOR UPDATE',
        [booking.seat_id],
      );
      const seat = seatResult.rows[0];
      if (!seat) {
        await client.query('COMMIT');
        inTransaction = false;
        return reply.code(200).send({
          received: true,
          idempotentReplay: false,
          outcome: 'IGNORED',
        });
      }

      if (seat.status === 'BOOKED') {
        await client.query(
          "UPDATE bookings SET status = 'FAILED' WHERE id = $1 AND status = 'PENDING'",
          [booking.id],
        );
        await client.query(
          "UPDATE processed_webhooks SET outcome = 'ALREADY_BOOKED' WHERE event_id = $1",
          [verified.eventId],
        );
        outcome = 'ALREADY_BOOKED';
      } else if (booking.status !== 'PENDING') {
        // Never resurrect a FAILED booking or re-confirm a non-PENDING booking.
        outcome = 'IGNORED';
      } else {
        const activeHold = await getSeatHold(redis, seat.id);
        if (
          activeHold &&
          (activeHold.userId !== booking.user_id || activeHold.holdToken !== booking.hold_token)
        ) {
          await client.query(
            "UPDATE bookings SET status = 'FAILED' WHERE id = $1 AND status = 'PENDING'",
            [booking.id],
          );
          await client.query(
            "UPDATE processed_webhooks SET outcome = 'HOLD_MISMATCH' WHERE event_id = $1",
            [verified.eventId],
          );
          outcome = 'HOLD_MISMATCH';
        } else {
          const confirmResult = await client.query(
            "UPDATE bookings SET status = 'CONFIRMED', confirmed_at = NOW() WHERE id = $1 AND status = 'PENDING'",
            [booking.id],
          );
          if ((confirmResult.rowCount ?? 0) === 1) {
            await client.query(
              "UPDATE seats SET status = 'BOOKED', version = version + 1 WHERE id = $1",
              [seat.id],
            );
            await client.query(
              "UPDATE processed_webhooks SET outcome = 'CONFIRMED' WHERE event_id = $1",
              [verified.eventId],
            );
            outcome = 'CONFIRMED';
            confirmedSeat = {
              eventId: seat.event_id,
              seatId: seat.id,
              userId: booking.user_id,
              holdToken: booking.hold_token,
            };
          } else {
            outcome = 'IGNORED';
          }
        }
      }

      await client.query('COMMIT');
      inTransaction = false;
    } catch (error) {
      if (inTransaction) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          rollbackFailed = true;
          request.log.error(
            { err: rollbackError, eventId: verified.eventId },
            'Failed to roll back webhook transaction',
          );
        }
      }
      throw error;
    } finally {
      client.release(rollbackFailed ? true : undefined);
    }

    if (outcome === 'CONFIRMED' && confirmedSeat) {
      try {
        await releaseSeatHold(redis, confirmedSeat);
      } catch (err) {
        request.log.error(
          { err, seatId: confirmedSeat.seatId, eventId: confirmedSeat.eventId },
          'Failed to release Redis hold after booking confirmation',
        );
      }

      try {
        await publishSeatEvent(redis, confirmedSeat.eventId, {
          type: 'SEAT_BOOKED',
          eventId: confirmedSeat.eventId,
          seatId: confirmedSeat.seatId,
          userId: confirmedSeat.userId,
        });
      } catch (err) {
        request.log.error(
          { err, seatId: confirmedSeat.seatId, eventId: confirmedSeat.eventId },
          'Failed to publish SEAT_BOOKED after booking confirmation',
        );
      }
    }

    return reply.code(200).send({
      received: true,
      idempotentReplay: false,
      outcome,
    });
  }

  app.post('/api/webhooks/payment', handleWebhook);
  app.post('/api/webhooks/stripe', handleWebhook);
}
