import {
  ErrorCode,
  HoldSeatRequestSchema,
  type HoldResponse,
  ReleaseHoldRequestSchema,
  SeatStatus,
} from '@seatlock/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PoolLike, RedisAppClient } from '../app.js';
import type { AppEnv } from '../config/env.js';
import { acquireSeatHold, releaseSeatHold } from '../redis/lock.js';
import { publishSeatEvent } from '../redis/pubsub.js';

const SeatIdParamsSchema = z.object({
  seatId: z.string().uuid('seatId must be a valid UUID'),
});

interface SeatStatusRow {
  event_id: string;
  status: 'AVAILABLE' | 'BOOKED';
}

export interface HoldsRouteDeps {
  pool: PoolLike;
  redis: RedisAppClient;
  env: AppEnv;
  seatEventCache: Map<string, string>;
}

/** Registers seat hold acquisition and token-safe release endpoints. */
export function registerHoldRoutes(app: FastifyInstance, deps: HoldsRouteDeps): void {
  const { pool, redis, env, seatEventCache } = deps;
  const inFlightLookups = new Map<string, Promise<string | null>>();

  async function resolveEventId(seatId: string): Promise<string | null> {
    const cached = seatEventCache.get(seatId);
    if (cached !== undefined) {
      return cached;
    }

    const existing = inFlightLookups.get(seatId);
    if (existing) {
      return existing;
    }

    const lookup = (async () => {
      try {
        const result = await pool.query<{ event_id: string }>(
          'SELECT event_id FROM seats WHERE id = $1',
          [seatId],
        );
        const row = result.rows[0];
        if (!row) {
          return null;
        }
        seatEventCache.set(seatId, row.event_id);
        return row.event_id;
      } finally {
        inFlightLookups.delete(seatId);
      }
    })();

    inFlightLookups.set(seatId, lookup);
    return lookup;
  }

  app.post('/api/seats/:seatId/hold', async (request, reply) => {
    const parsedParams = SeatIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedParams.error.issues[0]?.message ?? 'Invalid seatId',
      });
    }

    const parsedBody = HoldSeatRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedBody.error.issues[0]?.message ?? 'Invalid request body',
      });
    }

    const { seatId } = parsedParams.data;
    const { userId } = parsedBody.data;

    // Resolve eventId from RAM cache so warm-cache contention losers never hit PostgreSQL.
    const eventId = await resolveEventId(seatId);
    if (!eventId) {
      return reply.code(404).send({
        code: ErrorCode.SEAT_NOT_FOUND,
        message: 'Seat not found',
      });
    }

    // Step 1: Atomic Redis lock sheds concurrent contention before querying PostgreSQL.
    const hold = await acquireSeatHold(redis, {
      eventId,
      seatId,
      userId,
      ttlSeconds: env.HOLD_TTL_SECONDS,
    });

    if (!hold.acquired) {
      return reply.code(409).send({
        code: ErrorCode.SEAT_ALREADY_HELD,
        ttlSeconds: hold.ttlSeconds,
      });
    }

    // Step 2: Only the single Redis lock winner validates authoritative seat status in Postgres.
    let seatRow: SeatStatusRow | undefined;
    try {
      const seatResult = await pool.query<SeatStatusRow>(
        'SELECT event_id, status FROM seats WHERE id = $1',
        [seatId],
      );
      seatRow = seatResult.rows[0];
    } catch (err) {
      try {
        await releaseSeatHold(redis, {
          eventId,
          seatId,
          userId,
          holdToken: hold.holdToken,
        });
      } catch (releaseErr) {
        request.log.error({ err: releaseErr, seatId }, 'Failed to release lock after DB error');
      }
      throw err;
    }

    if (!seatRow) {
      seatEventCache.delete(seatId);
      await releaseSeatHold(redis, {
        eventId,
        seatId,
        userId,
        holdToken: hold.holdToken,
      });
      return reply.code(404).send({
        code: ErrorCode.SEAT_NOT_FOUND,
        message: 'Seat not found',
      });
    }

    if (seatRow.status === SeatStatus.BOOKED) {
      await releaseSeatHold(redis, {
        eventId,
        seatId,
        userId,
        holdToken: hold.holdToken,
      });
      return reply.code(409).send({
        code: ErrorCode.SEAT_ALREADY_BOOKED,
        message: 'Seat is already booked',
      });
    }

    const authoritativeEventId = seatRow.event_id;
    seatEventCache.set(seatId, authoritativeEventId);

    // Step 3: Broadcast hold transition without stranding the acquired lock if publish fails.
    try {
      await publishSeatEvent(redis, authoritativeEventId, {
        type: 'SEAT_HELD',
        eventId: authoritativeEventId,
        seatId,
        userId,
        expiresAt: hold.expiresAt,
      });
    } catch (err) {
      request.log.error({ err, seatId, eventId: authoritativeEventId }, 'Failed to publish SEAT_HELD');
    }

    const response: HoldResponse = {
      seatId,
      eventId: authoritativeEventId,
      userId,
      holdToken: hold.holdToken,
      expiresAt: hold.expiresAt,
      ttlSeconds: hold.ttlSeconds,
    };

    return reply.code(201).send(response);
  });

  app.delete('/api/seats/:seatId/hold', async (request, reply) => {
    const parsedParams = SeatIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedParams.error.issues[0]?.message ?? 'Invalid seatId',
      });
    }

    const parsedBody = ReleaseHoldRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedBody.error.issues[0]?.message ?? 'Invalid request body',
      });
    }

    const { seatId } = parsedParams.data;
    const { userId, holdToken } = parsedBody.data;

    const eventId = await resolveEventId(seatId);
    if (!eventId) {
      return reply.code(404).send({
        code: ErrorCode.SEAT_NOT_FOUND,
        message: 'Seat not found',
      });
    }

    const released = await releaseSeatHold(redis, {
      eventId,
      seatId,
      userId,
      holdToken,
    });

    if (released) {
      try {
        await publishSeatEvent(redis, eventId, {
          type: 'SEAT_RELEASED',
          eventId,
          seatId,
        });
      } catch (err) {
        request.log.error({ err, seatId, eventId }, 'Failed to publish SEAT_RELEASED');
      }
    }

    return reply.code(200).send({
      released,
      seatId,
      eventId,
    });
  });
}
