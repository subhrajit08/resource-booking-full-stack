import {
  type BookingDTO,
  type BookingStatus,
  CheckoutRequestSchema,
  type CheckoutResponse,
  ErrorCode,
  SeatStatus,
} from '@seatlock/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { PoolLike, RedisAppClient } from '../app.js';
import { getSeatHold } from '../redis/lock.js';
import type { PaymentService } from '../services/payment.js';

const MAX_CLIENT_SECRET_CACHE_SIZE = 10_000;

const BookingsQuerySchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1, 'userId query parameter is required')
    .max(128, 'userId must be at most 128 characters'),
});

interface BookingRow {
  id: string;
  event_id: string;
  seat_id: string;
  user_id: string;
  hold_token: string;
  idempotency_key: string;
  payment_intent_id: string | null;
  amount_cents: number;
  status: BookingStatus;
  created_at: Date | string;
  confirmed_at: Date | string | null;
}

interface SeatPriceRow {
  id: string;
  event_id: string;
  status: 'AVAILABLE' | 'BOOKED';
  price_cents: number;
}

interface BookingListRow {
  id: string;
  event_id: string;
  event_title: string;
  venue: string;
  starts_at: Date | string;
  seat_id: string;
  seat_label: string;
  user_id: string;
  payment_intent_id: string | null;
  amount_cents: number;
  status: BookingStatus;
  created_at: Date | string;
  confirmed_at: Date | string | null;
}

export interface BookingsRouteDeps {
  pool: PoolLike;
  redis: RedisAppClient;
  paymentService: PaymentService;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

function readIdempotencyKey(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  const trimmed = header.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Registers idempotent checkout and user booking history endpoints. */
export function registerBookingRoutes(app: FastifyInstance, deps: BookingsRouteDeps): void {
  const { pool, redis, paymentService } = deps;
  const clientSecretCache = new Map<string, string>();

  function cacheClientSecret(paymentIntentId: string, clientSecret: string): void {
    if (clientSecretCache.size >= MAX_CLIENT_SECRET_CACHE_SIZE && !clientSecretCache.has(paymentIntentId)) {
      const oldestKey = clientSecretCache.keys().next().value;
      if (oldestKey !== undefined) {
        clientSecretCache.delete(oldestKey);
      }
    }
    clientSecretCache.set(paymentIntentId, clientSecret);
  }

  async function resolveClientSecret(paymentIntentId: string): Promise<string | null> {
    const cached = clientSecretCache.get(paymentIntentId);
    if (cached) {
      return cached;
    }

    if (paymentService.retrievePaymentIntentClientSecret) {
      const retrieved = await paymentService.retrievePaymentIntentClientSecret(paymentIntentId);
      if (retrieved) {
        cacheClientSecret(paymentIntentId, retrieved);
        return retrieved;
      }
      return null;
    }

    return paymentService.mode === 'demo' ? `${paymentIntentId}_secret_demo` : null;
  }

  function sendSecretUnavailable(reply: FastifyReply) {
    return reply.code(502).send({
      code: 'PAYMENT_INTENT_SECRET_UNAVAILABLE',
      message: 'Unable to retrieve payment intent client secret',
    });
  }

  async function findBookingByIdempotencyKey(idempotencyKey: string): Promise<BookingRow | null> {
    const result = await pool.query<BookingRow>(
      `SELECT id, event_id, seat_id, user_id, hold_token, idempotency_key,
              payment_intent_id, amount_cents, status, created_at, confirmed_at
       FROM bookings
       WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    return result.rows[0] ?? null;
  }

  async function createAndPersistPaymentIntent(
    booking: BookingRow,
    idempotencyKey: string,
  ): Promise<{
    paymentIntentId: string;
    clientSecret: string | null;
    paymentMode: CheckoutResponse['paymentMode'];
  }> {
    const intent = await paymentService.createPaymentIntent({
      amountCents: booking.amount_cents,
      idempotencyKey,
      metadata: {
        bookingId: booking.id,
        eventId: booking.event_id,
        seatId: booking.seat_id,
        userId: booking.user_id,
        holdToken: booking.hold_token,
      },
    });
    cacheClientSecret(intent.paymentIntentId, intent.clientSecret);

    const updateResult = await pool.query<{ payment_intent_id: string }>(
      `UPDATE bookings
       SET payment_intent_id = COALESCE(payment_intent_id, $1)
       WHERE id = $2
       RETURNING payment_intent_id`,
      [intent.paymentIntentId, booking.id],
    );

    const persistedPaymentIntentId =
      updateResult.rows[0]?.payment_intent_id ?? intent.paymentIntentId;
    const clientSecret =
      persistedPaymentIntentId === intent.paymentIntentId
        ? intent.clientSecret
        : await resolveClientSecret(persistedPaymentIntentId);

    return {
      paymentIntentId: persistedPaymentIntentId,
      clientSecret,
      paymentMode: intent.paymentMode,
    };
  }

  async function respondForExistingBooking(
    reply: FastifyReply,
    existing: BookingRow,
    payload: { seatId: string; userId: string; holdToken: string },
    idempotencyKey: string,
  ): Promise<unknown> {
    if (
      existing.user_id !== payload.userId ||
      existing.seat_id !== payload.seatId ||
      existing.hold_token !== payload.holdToken
    ) {
      return reply.code(409).send({
        code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT,
        message: 'Idempotency-Key was already used with a different checkout payload',
      });
    }

    const activeHold = await getSeatHold(redis, existing.seat_id);
    const matchingHold =
      activeHold &&
      activeHold.userId === existing.user_id &&
      activeHold.holdToken === existing.hold_token
        ? activeHold
        : null;

    if (existing.payment_intent_id !== null) {
      const clientSecret = await resolveClientSecret(existing.payment_intent_id);
      if (!clientSecret) {
        return sendSecretUnavailable(reply);
      }

      const response: CheckoutResponse = {
        bookingId: existing.id,
        paymentIntentId: existing.payment_intent_id,
        clientSecret,
        paymentMode: paymentService.mode,
        amountCents: existing.amount_cents,
        expiresAt: matchingHold?.expiresAt ?? toIsoString(existing.confirmed_at ?? existing.created_at),
      };
      return reply.code(200).send(response);
    }

    // Heal a PENDING row whose prior attempt crashed or raced before persisting payment_intent_id.
    if (!matchingHold) {
      return reply.code(409).send({
        code: ErrorCode.HOLD_EXPIRED_OR_INVALID,
        message: 'Seat hold has expired or is invalid',
      });
    }

    const intent = await createAndPersistPaymentIntent(existing, idempotencyKey);
    if (!intent.clientSecret) {
      return sendSecretUnavailable(reply);
    }

    const response: CheckoutResponse = {
      bookingId: existing.id,
      paymentIntentId: intent.paymentIntentId,
      clientSecret: intent.clientSecret,
      paymentMode: intent.paymentMode,
      amountCents: existing.amount_cents,
      expiresAt: matchingHold.expiresAt,
    };
    return reply.code(200).send(response);
  }

  app.post('/api/bookings/checkout', async (request, reply) => {
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    if (!idempotencyKey) {
      return reply.code(400).send({
        code: ErrorCode.IDEMPOTENCY_KEY_MISSING,
        message: 'Idempotency-Key header is required',
      });
    }

    const parsedBody = CheckoutRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedBody.error.issues[0]?.message ?? 'Invalid request body',
      });
    }

    const payload = parsedBody.data;

    // Check idempotency record before hold expiry so retries succeed after hold loss or booking.
    const existing = await findBookingByIdempotencyKey(idempotencyKey);
    if (existing) {
      return respondForExistingBooking(reply, existing, payload, idempotencyKey);
    }

    const activeHold = await getSeatHold(redis, payload.seatId);
    if (
      !activeHold ||
      activeHold.userId !== payload.userId ||
      activeHold.holdToken !== payload.holdToken
    ) {
      return reply.code(409).send({
        code: ErrorCode.HOLD_EXPIRED_OR_INVALID,
        message: 'Seat hold has expired or is invalid',
      });
    }

    const seatResult = await pool.query<SeatPriceRow>(
      `SELECT s.id, s.event_id, s.status, e.price_cents
       FROM seats s
       JOIN events e ON e.id = s.event_id
       WHERE s.id = $1`,
      [payload.seatId],
    );
    const seatRow = seatResult.rows[0];
    if (!seatRow) {
      return reply.code(404).send({
        code: ErrorCode.SEAT_NOT_FOUND,
        message: 'Seat not found',
      });
    }

    if (seatRow.status === SeatStatus.BOOKED) {
      return reply.code(409).send({
        code: ErrorCode.SEAT_ALREADY_BOOKED,
        message: 'Seat is already booked',
      });
    }

    let createdBooking: BookingRow;
    try {
      const insertResult = await pool.query<BookingRow>(
        `INSERT INTO bookings (
           event_id, seat_id, user_id, hold_token, idempotency_key,
           payment_intent_id, amount_cents, status
         )
         VALUES ($1, $2, $3, $4, $5, NULL, $6, 'PENDING')
         RETURNING id, event_id, seat_id, user_id, hold_token, idempotency_key,
                   payment_intent_id, amount_cents, status, created_at, confirmed_at`,
        [
          seatRow.event_id,
          seatRow.id,
          payload.userId,
          payload.holdToken,
          idempotencyKey,
          seatRow.price_cents,
        ],
      );
      createdBooking = insertResult.rows[0];
    } catch (error) {
      if (isUniqueViolation(error)) {
        const racer = await findBookingByIdempotencyKey(idempotencyKey);
        if (racer) {
          return respondForExistingBooking(reply, racer, payload, idempotencyKey);
        }
      }
      throw error;
    }

    const intent = await createAndPersistPaymentIntent(createdBooking, idempotencyKey);
    if (!intent.clientSecret) {
      return sendSecretUnavailable(reply);
    }

    const response: CheckoutResponse = {
      bookingId: createdBooking.id,
      paymentIntentId: intent.paymentIntentId,
      clientSecret: intent.clientSecret,
      paymentMode: intent.paymentMode,
      amountCents: createdBooking.amount_cents,
      expiresAt: activeHold.expiresAt,
    };
    return reply.code(201).send(response);
  });

  app.get('/api/bookings', async (request, reply) => {
    const parsedQuery = BookingsQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedQuery.error.issues[0]?.message ?? 'Invalid query parameters',
      });
    }

    const result = await pool.query<BookingListRow>(
      `SELECT
         b.id,
         b.event_id,
         e.title AS event_title,
         e.venue,
         e.starts_at,
         b.seat_id,
         s.seat_label,
         b.user_id,
         b.payment_intent_id,
         b.amount_cents,
         b.status,
         b.created_at,
         b.confirmed_at
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       JOIN seats s ON s.id = b.seat_id
       WHERE b.user_id = $1
       ORDER BY b.created_at DESC, b.id DESC`,
      [parsedQuery.data.userId],
    );

    const bookings: BookingDTO[] = result.rows.map((row) => ({
      id: row.id,
      eventId: row.event_id,
      eventTitle: row.event_title,
      venue: row.venue,
      startsAt: toIsoString(row.starts_at),
      seatId: row.seat_id,
      seatLabel: row.seat_label,
      userId: row.user_id,
      paymentIntentId: row.payment_intent_id,
      amountCents: row.amount_cents,
      status: row.status,
      createdAt: toIsoString(row.created_at),
      confirmedAt: row.confirmed_at ? toIsoString(row.confirmed_at) : null,
    }));

    return reply.code(200).send(bookings);
  });
}
