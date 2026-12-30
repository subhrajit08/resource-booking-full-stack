import {
  type EventSeatCounts,
  type EventSummary,
  type SeatDTO,
  SeatStatus,
  type SeatStreamEvent,
} from '@seatlock/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PoolLike, RedisAppClient, RedisSubscriberLike } from '../app.js';
import { getEventHolds } from '../redis/lock.js';
import { eventChannel } from '../redis/pubsub.js';

const EventIdParamsSchema = z.object({
  eventId: z.string().uuid('eventId must be a valid UUID'),
});

const DEFAULT_SSE_HEARTBEAT_MS = 20_000;

interface EventRow {
  id: string;
  title: string;
  description: string;
  venue: string;
  starts_at: Date | string;
  price_cents: number;
  rows_count: number;
  cols_count: number;
}

interface SeatCountRow {
  id: string;
  event_id: string;
  status: 'AVAILABLE' | 'BOOKED';
}

interface SeatRow extends SeatCountRow {
  seat_label: string;
  row_index: number;
  col_index: number;
}

export interface EventDetail extends EventSummary {
  seats: SeatDTO[];
}

export interface EventsRouteDeps {
  pool: PoolLike;
  redis: RedisAppClient;
  createSubscriberRedis: () => RedisSubscriberLike;
  seatEventCache: Map<string, string>;
  sseHeartbeatMs?: number;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapEventSummary(row: EventRow, counts: EventSeatCounts): EventSummary {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    venue: row.venue,
    startsAt: toIsoString(row.starts_at),
    priceCents: row.price_cents,
    rowsCount: row.rows_count,
    colsCount: row.cols_count,
    counts,
  };
}

function countSeats(
  seats: ReadonlyArray<{ id: string; status: 'AVAILABLE' | 'BOOKED' }>,
  holds: Map<string, { userId: string; expiresAt: string }>,
): EventSeatCounts {
  let available = 0;
  let held = 0;
  let booked = 0;

  for (const seat of seats) {
    if (seat.status === SeatStatus.BOOKED) {
      booked += 1;
    } else if (holds.has(seat.id)) {
      held += 1;
    } else {
      available += 1;
    }
  }

  return {
    total: seats.length,
    available,
    held,
    booked,
  };
}

/** Registers event catalog, event detail, and SSE seat stream routes. */
export function registerEventRoutes(app: FastifyInstance, deps: EventsRouteDeps): void {
  const { pool, redis, createSubscriberRedis, seatEventCache } = deps;
  const heartbeatMs = deps.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
  const activeStreamCleanups = new Set<() => Promise<void>>();
  let closing = false;

  // Use preClose so hijacked SSE responses end before server.close() waits for open sockets.
  app.addHook('preClose', async () => {
    closing = true;
    const cleanups = [...activeStreamCleanups];
    activeStreamCleanups.clear();
    await Promise.allSettled(cleanups.map((cleanup) => cleanup()));
  });

  async function loadEventSeats(eventId: string): Promise<{
    seats: SeatDTO[];
    counts: EventSeatCounts;
  }> {
    const seatResult = await pool.query<SeatRow>(
      `SELECT id, event_id, seat_label, row_index, col_index, status
       FROM seats
       WHERE event_id = $1
       ORDER BY row_index ASC, col_index ASC`,
      [eventId],
    );

    const seatIds = seatResult.rows.map((row) => row.id);
    for (const row of seatResult.rows) {
      seatEventCache.set(row.id, row.event_id);
    }

    const holds = await getEventHolds(redis, seatIds);
    const counts = countSeats(seatResult.rows, holds);

    // Public DTO intentionally omits holdToken; only POST /api/seats/:seatId/hold returns it.
    const seats: SeatDTO[] = seatResult.rows.map((row) => {
      const isBooked = row.status === SeatStatus.BOOKED;
      const hold = isBooked ? undefined : holds.get(row.id);

      return {
        id: row.id,
        eventId: row.event_id,
        seatLabel: row.seat_label,
        rowIndex: row.row_index,
        colIndex: row.col_index,
        status: isBooked
          ? SeatStatus.BOOKED
          : hold
            ? SeatStatus.HELD
            : SeatStatus.AVAILABLE,
        heldByUserId: hold?.userId ?? null,
        expiresAt: hold?.expiresAt ?? null,
      };
    });

    return { seats, counts };
  }

  app.get('/api/events', async () => {
    const eventsResult = await pool.query<EventRow>(
      `SELECT id, title, description, venue, starts_at, price_cents, rows_count, cols_count
       FROM events
       ORDER BY starts_at ASC, id ASC`,
    );

    if (eventsResult.rows.length === 0) {
      return [];
    }

    const eventIds = eventsResult.rows.map((event) => event.id);
    const seatsResult = await pool.query<SeatCountRow>(
      `SELECT id, event_id, status
       FROM seats
       WHERE event_id = ANY($1::uuid[])`,
      [eventIds],
    );

    const allSeatIds: string[] = [];
    const seatsByEvent = new Map<string, SeatCountRow[]>();
    for (const seat of seatsResult.rows) {
      allSeatIds.push(seat.id);
      seatEventCache.set(seat.id, seat.event_id);
      const group = seatsByEvent.get(seat.event_id);
      if (group) {
        group.push(seat);
      } else {
        seatsByEvent.set(seat.event_id, [seat]);
      }
    }

    const holds = await getEventHolds(redis, allSeatIds);
    return eventsResult.rows.map((event) =>
      mapEventSummary(event, countSeats(seatsByEvent.get(event.id) ?? [], holds)),
    );
  });

  app.get('/api/events/:eventId', async (request, reply) => {
    const parsedParams = EventIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedParams.error.issues[0]?.message ?? 'Invalid eventId',
      });
    }

    const { eventId } = parsedParams.data;
    const eventResult = await pool.query<EventRow>(
      `SELECT id, title, description, venue, starts_at, price_cents, rows_count, cols_count
       FROM events
       WHERE id = $1`,
      [eventId],
    );

    const eventRow = eventResult.rows[0];
    if (!eventRow) {
      return reply.code(404).send({
        code: 'EVENT_NOT_FOUND',
        message: 'Event not found',
      });
    }

    const { seats, counts } = await loadEventSeats(eventId);
    const detail: EventDetail = {
      ...mapEventSummary(eventRow, counts),
      seats,
    };
    return detail;
  });

  app.get('/api/events/:eventId/stream', async (request, reply) => {
    const parsedParams = EventIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({
        code: 'INVALID_REQUEST',
        message: parsedParams.error.issues[0]?.message ?? 'Invalid eventId',
      });
    }

    if (closing) {
      return reply.code(503).send({
        code: 'SERVER_SHUTTING_DOWN',
        message: 'Server is shutting down',
      });
    }

    const { eventId } = parsedParams.data;
    const eventCheck = await pool.query<{ id: string }>(
      'SELECT id FROM events WHERE id = $1',
      [eventId],
    );
    if (eventCheck.rows.length === 0) {
      return reply.code(404).send({
        code: 'EVENT_NOT_FOUND',
        message: 'Event not found',
      });
    }

    if (closing) {
      return reply.code(503).send({
        code: 'SERVER_SHUTTING_DOWN',
        message: 'Server is shutting down',
      });
    }

    const channel = eventChannel(eventId);
    const subscriber = createSubscriberRedis();
    const pendingMessages: string[] = [];
    let snapshotSent = false;
    let cleanedUp = false;
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let hijacked = false;
    let onDisconnect: (() => void) | undefined;

    const writeChunk = (chunk: string): boolean => {
      if (cleanedUp || reply.raw.writableEnded || reply.raw.destroyed) {
        return false;
      }
      reply.raw.write(chunk);
      return true;
    };

    const onMessage = (incomingChannel: string, message: string): void => {
      if (incomingChannel !== channel || cleanedUp) {
        return;
      }
      if (!snapshotSent) {
        pendingMessages.push(message);
        return;
      }
      writeChunk(`data: ${message}\n\n`);
    };

    const cleanup = async (): Promise<void> => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      activeStreamCleanups.delete(cleanup);
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      subscriber.removeListener('message', onMessage);
      if (onDisconnect) {
        request.raw.removeListener('aborted', onDisconnect);
        reply.raw.removeListener('close', onDisconnect);
        onDisconnect = undefined;
      }
      if (hijacked && !reply.raw.writableEnded && !reply.raw.destroyed) {
        reply.raw.end();
      }
      try {
        await subscriber.unsubscribe(channel);
      } catch (err) {
        request.log.warn({ err, channel }, 'Failed to unsubscribe SSE Redis listener');
      }
      try {
        await subscriber.quit();
      } catch (err) {
        request.log.warn({ err, channel }, 'Failed to quit SSE Redis subscriber');
      }
    };

    activeStreamCleanups.add(cleanup);
    subscriber.on('error', (err) => {
      request.log.warn({ err, channel }, 'SSE Redis subscriber error');
    });
    subscriber.on('message', onMessage);

    try {
      await subscriber.subscribe(channel);
    } catch (err) {
      request.log.error({ err, channel }, 'Failed to subscribe to SSE Redis channel');
      await cleanup();
      return reply.code(503).send({
        code: 'STREAM_UNAVAILABLE',
        message: 'Unable to subscribe to event stream',
      });
    }

    if (closing || cleanedUp) {
      await cleanup();
      if (!request.raw.destroyed && !reply.raw.writableEnded && !reply.raw.destroyed) {
        return reply.code(503).send({
          code: 'SERVER_SHUTTING_DOWN',
          message: 'Server is shutting down',
        });
      }
      return;
    }

    let snapshotSeats: SeatDTO[];
    try {
      ({ seats: snapshotSeats } = await loadEventSeats(eventId));
    } catch (err) {
      await cleanup();
      throw err;
    }

    if (closing || cleanedUp) {
      await cleanup();
      if (!request.raw.destroyed && !reply.raw.writableEnded && !reply.raw.destroyed) {
        return reply.code(503).send({
          code: 'SERVER_SHUTTING_DOWN',
          message: 'Server is shutting down',
        });
      }
      return;
    }

    if (request.raw.destroyed || reply.raw.writableEnded || reply.raw.destroyed) {
      await cleanup();
      return;
    }

    hijacked = true;

    const baseHeaders: Record<string, string | number | string[]> = {};
    for (const [key, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) {
        baseHeaders[key] = value;
      }
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      ...baseHeaders,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders?.();

    onDisconnect = (): void => {
      void cleanup();
    };
    request.raw.once('aborted', onDisconnect);
    reply.raw.once('close', onDisconnect);

    const snapshot: SeatStreamEvent = {
      type: 'SNAPSHOT',
      eventId,
      seats: snapshotSeats,
    };
    if (!writeChunk(`data: ${JSON.stringify(snapshot)}\n\n`)) {
      await cleanup();
      return;
    }

    snapshotSent = true;
    for (const message of pendingMessages) {
      if (!writeChunk(`data: ${message}\n\n`)) {
        await cleanup();
        return;
      }
    }
    pendingMessages.length = 0;

    heartbeatTimer = setInterval(() => {
      if (!writeChunk(': heartbeat\n\n')) {
        void cleanup();
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  });
}
