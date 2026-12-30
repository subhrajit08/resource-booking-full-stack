import { randomUUID } from 'node:crypto';
import http from 'node:http';
import {
  ErrorCode,
  type EventSummary,
  type HoldResponse,
  type SeatDTO,
  type SeatStreamEvent,
} from '@seatlock/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type PoolLike,
  type QueryResultLike,
  type RedisAppClient,
  type RedisSubscriberLike,
  buildApp,
} from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import {
  HOLD_EXPIRIES_KEY,
  RELEASE_HOLD_LUA,
  SWEEP_EXPIRED_HOLDS_LUA,
  type RedisPipelineLike,
  seatHoldKey,
} from '../../src/redis/lock.js';
import { eventChannel, publishSeatEvent } from '../../src/redis/pubsub.js';
import { sweepAndPublishExpiredHolds } from '../../src/server.js';

interface StoredEvent {
  id: string;
  title: string;
  description: string;
  venue: string;
  starts_at: Date;
  price_cents: number;
  rows_count: number;
  cols_count: number;
}

interface StoredSeat {
  id: string;
  event_id: string;
  seat_label: string;
  row_index: number;
  col_index: number;
  status: 'AVAILABLE' | 'BOOKED';
}

interface StoredEntry {
  value: string;
  expiresAtMs: number;
}

type EventDetail = EventSummary & { seats: SeatDTO[] };

class FakePool implements PoolLike {
  readonly events = new Map<string, StoredEvent>();
  readonly seats = new Map<string, StoredSeat>();
  readonly queries: string[] = [];
  failHealthcheck = false;

  async query<Row = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResultLike<Row>> {
    const normalized = text.replace(/\s+/g, ' ').trim();
    this.queries.push(normalized);

    if (normalized === 'SELECT 1') {
      if (this.failHealthcheck) {
        throw new Error('Postgres unavailable');
      }
      return { rows: [{ '?column?': 1 } as Row], rowCount: 1 };
    }

    if (normalized.includes('FROM events') && normalized.includes('ORDER BY starts_at')) {
      const rows = [...this.events.values()].sort(
        (a, b) => a.starts_at.getTime() - b.starts_at.getTime() || a.id.localeCompare(b.id),
      );
      return { rows: rows as Row[], rowCount: rows.length };
    }

    if (normalized.includes('FROM events') && normalized.includes('WHERE id = $1')) {
      const event = this.events.get(String(values[0]));
      return { rows: (event ? [event] : []) as Row[], rowCount: event ? 1 : 0 };
    }

    if (normalized.includes('FROM seats') && normalized.includes('WHERE event_id = ANY($1::uuid[])')) {
      const ids = new Set((values[0] as string[]) ?? []);
      const rows = [...this.seats.values()]
        .filter((seat) => ids.has(seat.event_id))
        .map(({ id, event_id, status }) => ({ id, event_id, status }));
      return { rows: rows as Row[], rowCount: rows.length };
    }

    if (normalized.includes('FROM seats') && normalized.includes('WHERE event_id = $1')) {
      const eventId = String(values[0]);
      const rows = [...this.seats.values()]
        .filter((seat) => seat.event_id === eventId)
        .sort((a, b) => a.row_index - b.row_index || a.col_index - b.col_index);
      return { rows: rows as Row[], rowCount: rows.length };
    }

    if (normalized.includes('FROM seats') && normalized.includes('WHERE id = $1')) {
      const seat = this.seats.get(String(values[0]));
      return {
        rows: (seat ? [{ event_id: seat.event_id, status: seat.status }] : []) as Row[],
        rowCount: seat ? 1 : 0,
      };
    }

    throw new Error(`Unexpected SQL query in FakePool: ${normalized}`);
  }
}

class FakeSubscriber implements RedisSubscriberLike {
  private readonly messageListeners = new Set<(channel: string, message: string) => void>();
  readonly channels = new Set<string>();
  readonly subscribe = vi.fn(async (...channels: string[]) => {
    for (const channel of channels) {
      this.channels.add(channel);
    }
    return this.channels.size;
  });
  readonly unsubscribe = vi.fn(async (...channels: string[]) => {
    for (const channel of channels) {
      this.channels.delete(channel);
    }
    return this.channels.size;
  });
  readonly quit = vi.fn(async () => 'OK');

  on(
    event: 'message' | 'error',
    listener: ((channel: string, message: string) => void) | ((error: Error) => void),
  ): this {
    if (event === 'message') {
      this.messageListeners.add(listener as (channel: string, message: string) => void);
    }
    return this;
  }

  removeListener(
    event: 'message',
    listener: (channel: string, message: string) => void,
  ): this {
    if (event === 'message') {
      this.messageListeners.delete(listener);
    }
    return this;
  }

  emitMessage(channel: string, message: string): void {
    if (!this.channels.has(channel)) {
      return;
    }
    for (const listener of this.messageListeners) {
      listener(channel, message);
    }
  }
}

class FakeRedis implements RedisAppClient {
  private readonly strings = new Map<string, StoredEntry>();
  private readonly zsets = new Map<string, Map<string, number>>();
  readonly subscribers: FakeSubscriber[] = [];
  readonly published: Array<{ channel: string; message: string }> = [];
  failPing = false;

  createSubscriber(): FakeSubscriber {
    const sub = new FakeSubscriber();
    this.subscribers.push(sub);
    return sub;
  }

  private pruneIfExpired(key: string): StoredEntry | undefined {
    const entry = this.strings.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() >= entry.expiresAtMs) {
      this.strings.delete(key);
      return undefined;
    }
    return entry;
  }

  async ping(): Promise<string> {
    if (this.failPing) {
      throw new Error('Redis unavailable');
    }
    return 'PONG';
  }

  async set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    condition: 'NX',
  ): Promise<'OK' | null> {
    if (expiryMode !== 'EX' || condition !== 'NX') {
      throw new Error(`Unsupported SET args: ${expiryMode} ${condition}`);
    }
    if (this.pruneIfExpired(key)) {
      return null;
    }
    this.strings.set(key, { value, expiresAtMs: Date.now() + ttlSeconds * 1000 });
    return 'OK';
  }

  async get(key: string): Promise<string | null> {
    return this.pruneIfExpired(key)?.value ?? null;
  }

  async ttl(key: string): Promise<number> {
    const entry = this.pruneIfExpired(key);
    if (!entry) {
      return -2;
    }
    return Math.ceil((entry.expiresAtMs - Date.now()) / 1000);
  }

  async pttl(key: string): Promise<number> {
    const entry = this.pruneIfExpired(key);
    if (!entry) {
      return -2;
    }
    return Math.max(0, entry.expiresAtMs - Date.now());
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    return keys.map((key) => this.pruneIfExpired(key)?.value ?? null);
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    let set = this.zsets.get(key);
    if (!set) {
      set = new Map();
      this.zsets.set(key, set);
    }
    const isNew = !set.has(member);
    set.set(member, score);
    return isNew ? 1 : 0;
  }

  async zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    _limit: 'LIMIT',
    offset: number,
    count: number,
  ): Promise<string[]> {
    const set = this.zsets.get(key);
    if (!set) {
      return [];
    }
    const minScore = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
    const maxScore = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
    return [...set.entries()]
      .filter(([, score]) => score >= minScore && score <= maxScore)
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      .slice(offset, offset + count)
      .map(([member]) => member);
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    const set = this.zsets.get(key);
    if (!set) {
      return 0;
    }
    let removed = 0;
    for (const member of members) {
      if (set.delete(member)) {
        removed += 1;
      }
    }
    return removed;
  }

  async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    if (script === RELEASE_HOLD_LUA && numKeys === 1) {
      const key = String(args[0]);
      const expectedValue = String(args[1]);
      const entry = this.pruneIfExpired(key);
      if (entry && entry.value === expectedValue) {
        this.strings.delete(key);
        return 1;
      }
      return 0;
    }
    if (script === SWEEP_EXPIRED_HOLDS_LUA && numKeys === 2) {
      const expiriesKey = String(args[0]);
      const holdKey = String(args[1]);
      const member = String(args[2]);
      const expectedValue = String(args[3]);
      const entry = this.pruneIfExpired(holdKey);
      if (!entry) {
        return this.zrem(expiriesKey, member);
      }
      if (entry.value !== expectedValue) {
        await this.zrem(expiriesKey, member);
        return 0;
      }
      return 0;
    }
    throw new Error('Unexpected Lua script in FakeRedis');
  }

  pipeline(): RedisPipelineLike {
    const queuedKeys: string[] = [];
    return {
      pttl: (key: string) => {
        queuedKeys.push(key);
        return undefined;
      },
      exec: async () => {
        const results: [Error | null, unknown][] = [];
        for (const key of queuedKeys) {
          results.push([null, await this.pttl(key)]);
        }
        return results;
      },
    };
  }

  async publish(channel: string, message: string): Promise<number> {
    this.published.push({ channel, message });
    for (const sub of this.subscribers) {
      sub.emitMessage(channel, message);
    }
    return this.subscribers.length;
  }

  zcard(key: string): number {
    return this.zsets.get(key)?.size ?? 0;
  }
}

describe('Fastify server, events, holds, and SSE (unit)', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';
  const availableSeatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const bookedSeatId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const thirdSeatId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  let pool: FakePool;
  let redis: FakeRedis;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    pool = new FakePool();
    redis = new FakeRedis();

    pool.events.set(eventId, {
      id: eventId,
      title: 'System Design Live Summit',
      description: 'Concurrency deep dive',
      venue: 'Stage A',
      starts_at: new Date('2027-02-15T18:00:00.000Z'),
      price_cents: 4900,
      rows_count: 1,
      cols_count: 3,
    });
    pool.seats.set(availableSeatId, {
      id: availableSeatId,
      event_id: eventId,
      seat_label: 'A1',
      row_index: 0,
      col_index: 0,
      status: 'AVAILABLE',
    });
    pool.seats.set(bookedSeatId, {
      id: bookedSeatId,
      event_id: eventId,
      seat_label: 'A2',
      row_index: 0,
      col_index: 1,
      status: 'BOOKED',
    });
    pool.seats.set(thirdSeatId, {
      id: thirdSeatId,
      event_id: eventId,
      seat_label: 'A3',
      row_index: 0,
      col_index: 2,
      status: 'AVAILABLE',
    });

    app = await buildApp({
      pool,
      redis,
      createSubscriberRedis: () => redis.createSubscriber(),
      env: loadEnv({ HOLD_TTL_SECONDS: '300', CORS_ORIGIN: 'http://localhost:5173' }),
      sseHeartbeatMs: 30,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /healthz returns 200 when Postgres and Redis succeed, and 503 when either throws', async () => {
    const okRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({ status: 'ok', postgres: 'ok', redis: 'ok' });

    pool.failHealthcheck = true;
    const dbFailRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(dbFailRes.statusCode).toBe(503);
    expect(dbFailRes.json()).toMatchObject({ status: 'error', postgres: 'error', redis: 'ok' });

    pool.failHealthcheck = false;
    redis.failPing = true;
    const redisFailRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(redisFailRes.statusCode).toBe(503);
    expect(redisFailRes.json()).toMatchObject({ status: 'error', postgres: 'ok', redis: 'error' });
  });

  it('POST /api/seats/:seatId/hold grants 1 x 201 and 49 x 409 on 50 concurrent requests with only 1 DB query on warm cache', async () => {
    // Warm seat -> event cache via GET /api/events/:eventId
    const warmRes = await app.inject({ method: 'GET', url: `/api/events/${eventId}` });
    expect(warmRes.statusCode).toBe(200);
    pool.queries.length = 0;

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        app.inject({
          method: 'POST',
          url: `/api/seats/${availableSeatId}/hold`,
          payload: { userId: `user-${index}` },
        }),
      ),
    );

    const created = responses.filter((res) => res.statusCode === 201);
    const conflicts = responses.filter((res) => res.statusCode === 409);

    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(49);
    // Only the single Redis lock winner queries Postgres.
    expect(pool.queries).toHaveLength(1);

    const body = created[0].json<HoldResponse>();
    expect(body).toMatchObject({
      seatId: availableSeatId,
      eventId,
      ttlSeconds: 300,
    });
    expect(body.holdToken).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);

    for (const conflict of conflicts) {
      expect(conflict.json()).toMatchObject({
        code: ErrorCode.SEAT_ALREADY_HELD,
        ttlSeconds: expect.any(Number),
      });
    }

    expect(redis.published).toHaveLength(1);
    expect(redis.published[0].channel).toBe(eventChannel(eventId));
    expect(JSON.parse(redis.published[0].message)).toEqual({
      type: 'SEAT_HELD',
      eventId,
      seatId: availableSeatId,
      userId: body.userId,
      expiresAt: body.expiresAt,
    });
  });

  it('POST /api/seats/:seatId/hold on a BOOKED seat returns 409 SEAT_ALREADY_BOOKED and cleans up the Redis lock', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/seats/${bookedSeatId}/hold`,
      payload: { userId: 'user-late' },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: ErrorCode.SEAT_ALREADY_BOOKED });
    expect(await redis.get(seatHoldKey(bookedSeatId))).toBeNull();
    expect(redis.zcard(HOLD_EXPIRIES_KEY)).toBe(0);
    expect(redis.published).toHaveLength(0);
  });

  it('GET /api/events and GET /api/events/:eventId merge Redis HELD state and NEVER expose holdToken', async () => {
    const holdRes = await app.inject({
      method: 'POST',
      url: `/api/seats/${availableSeatId}/hold`,
      payload: { userId: 'user-holder' },
    });
    expect(holdRes.statusCode).toBe(201);
    const hold = holdRes.json<HoldResponse>();

    const listRes = await app.inject({ method: 'GET', url: '/api/events' });
    expect(listRes.statusCode).toBe(200);
    const events = listRes.json<EventSummary[]>();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: eventId,
      title: 'System Design Live Summit',
      counts: {
        total: 3,
        available: 1,
        held: 1,
        booked: 1,
      },
    });

    const detailRes = await app.inject({ method: 'GET', url: `/api/events/${eventId}` });
    expect(detailRes.statusCode).toBe(200);
    const rawDetailText = detailRes.body;
    expect(rawDetailText).not.toContain(hold.holdToken);
    expect(rawDetailText).not.toContain('holdToken');

    const detail = detailRes.json<EventDetail>();
    expect(detail.counts).toEqual({ total: 3, available: 1, held: 1, booked: 1 });
    expect(detail.seats).toHaveLength(3);
    expect(detail.seats[0]).toMatchObject({
      id: availableSeatId,
      seatLabel: 'A1',
      status: 'HELD',
      heldByUserId: 'user-holder',
      expiresAt: expect.any(String),
    });
    expect(detail.seats[1]).toMatchObject({
      id: bookedSeatId,
      seatLabel: 'A2',
      status: 'BOOKED',
      heldByUserId: null,
      expiresAt: null,
    });
    expect(detail.seats[2]).toMatchObject({
      id: thirdSeatId,
      seatLabel: 'A3',
      status: 'AVAILABLE',
      heldByUserId: null,
      expiresAt: null,
    });
  });

  it('DELETE /api/seats/:seatId/hold rejects wrong holdToken and releases on matching holdToken', async () => {
    const holdRes = await app.inject({
      method: 'POST',
      url: `/api/seats/${availableSeatId}/hold`,
      payload: { userId: 'user-a' },
    });
    const hold = holdRes.json<HoldResponse>();
    redis.published.length = 0;

    const wrongRes = await app.inject({
      method: 'DELETE',
      url: `/api/seats/${availableSeatId}/hold`,
      payload: { userId: 'user-a', holdToken: randomUUID() },
    });
    expect(wrongRes.statusCode).toBe(200);
    expect(wrongRes.json()).toMatchObject({ released: false });
    expect(await redis.get(seatHoldKey(availableSeatId))).not.toBeNull();
    expect(redis.published).toHaveLength(0);

    const okRes = await app.inject({
      method: 'DELETE',
      url: `/api/seats/${availableSeatId}/hold`,
      payload: { userId: 'user-a', holdToken: hold.holdToken },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({ released: true });
    expect(await redis.get(seatHoldKey(availableSeatId))).toBeNull();
    expect(redis.published).toEqual([
      {
        channel: eventChannel(eventId),
        message: JSON.stringify({
          type: 'SEAT_RELEASED',
          eventId,
          seatId: availableSeatId,
        }),
      },
    ]);
  });

  it('preserves rawBody on JSON requests for webhook signature verification', async () => {
    let capturedRawBody = '';
    app.post('/__test/raw-body', async (request) => {
      capturedRawBody = request.rawBody?.toString('utf8') ?? '';
      return { ok: true };
    });

    const rawJson = '{\n  "userId": "user-raw"\n}';
    const res = await app.inject({
      method: 'POST',
      url: '/__test/raw-body',
      headers: { 'content-type': 'application/json' },
      payload: rawJson,
    });

    expect(res.statusCode).toBe(200);
    expect(capturedRawBody).toBe(rawJson);
  });

  it('streams SNAPSHOT, : heartbeat, and SEAT_HELD over SSE and cleans up subscriber on close', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const url = new URL(`/api/events/${eventId}/stream`, address);

    let buffer = '';
    let headersReceived: http.IncomingHttpHeaders = {};
    let receivedSnapshot = false;
    let receivedHeartbeat = false;
    let receivedSeatHeld = false;
    let sentSeatHeld = false;

    const heldEvent: SeatStreamEvent = {
      type: 'SEAT_HELD',
      eventId,
      seatId: thirdSeatId,
      userId: 'user-stream',
      expiresAt: '2027-01-01T00:05:00.000Z',
    };

    const req = http.get(url);

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        req.destroy();
        reject(
          new Error(
            `Timed out waiting for SSE frames (snapshot=${receivedSnapshot}, heartbeat=${receivedHeartbeat}, held=${receivedSeatHeld}). Buffer:\n${buffer}`,
          ),
        );
      }, 3000);

      req.on('error', (err) => {
        // Ignore expected ECONNRESET after client intentionally destroys stream.
        if (receivedSnapshot && receivedHeartbeat && receivedSeatHeld) {
          return;
        }
        clearTimeout(timeout);
        reject(err);
      });

      req.on('response', (res) => {
        headersReceived = res.headers;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;

          if (buffer.includes('"type":"SNAPSHOT"')) {
            receivedSnapshot = true;
            if (!sentSeatHeld) {
              sentSeatHeld = true;
              void publishSeatEvent(redis, eventId, heldEvent);
            }
          }
          if (buffer.includes(': heartbeat')) {
            receivedHeartbeat = true;
          }
          if (buffer.includes('"type":"SEAT_HELD"') && buffer.includes(thirdSeatId)) {
            receivedSeatHeld = true;
          }

          if (receivedSnapshot && receivedHeartbeat && receivedSeatHeld) {
            clearTimeout(timeout);
            req.destroy();
            resolve();
          }
        });
      });
    });

    expect(headersReceived['content-type']).toContain('text/event-stream');
    expect(headersReceived['cache-control']).toContain('no-cache');
    expect(headersReceived.connection?.toLowerCase()).toBe('keep-alive');

    expect(redis.subscribers).toHaveLength(1);
    const subscriber = redis.subscribers[0];
    expect(subscriber.subscribe).toHaveBeenCalledWith(eventChannel(eventId));

    await vi.waitFor(() => {
      expect(subscriber.unsubscribe).toHaveBeenCalledWith(eventChannel(eventId));
      expect(subscriber.quit).toHaveBeenCalledTimes(1);
    });
  });

  it('closes promptly via preClose while an SSE client is connected and cleans up the subscriber', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const url = new URL(`/api/events/${eventId}/stream`, address);

    const req = http.get(url);
    let responseEnded = false;

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        req.destroy();
        reject(new Error('Timed out waiting for initial SNAPSHOT'));
      }, 3000);

      req.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });

      req.on('response', (res) => {
        res.setEncoding('utf8');
        res.on('end', () => {
          responseEnded = true;
        });
        res.on('data', (chunk: string) => {
          if (chunk.includes('"type":"SNAPSHOT"')) {
            clearTimeout(timeout);
            resolve();
          }
        });
      });
    });

    expect(redis.subscribers).toHaveLength(1);
    const subscriber = redis.subscribers[0];

    const closeStart = Date.now();
    let closeTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        app.close(),
        new Promise<never>((_, reject) => {
          closeTimer = setTimeout(
            () => reject(new Error('app.close() hung with active SSE client')),
            1500,
          );
        }),
      ]);
      expect(Date.now() - closeStart).toBeLessThan(1500);
      expect(subscriber.unsubscribe).toHaveBeenCalledWith(eventChannel(eventId));
      expect(subscriber.quit).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        expect(responseEnded).toBe(true);
      });
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
      req.destroy();
    }
  });

  it('continues publishing SEAT_RELEASED for remaining expired holds when one publish fails', async () => {
    const nowMs = Date.now();
    const expiredMember1 = `${eventId}:${availableSeatId}:user-1:${randomUUID()}`;
    const expiredMember2 = `${eventId}:${thirdSeatId}:user-2:${randomUUID()}`;
    await redis.zadd(HOLD_EXPIRIES_KEY, nowMs - 1000, expiredMember1);
    await redis.zadd(HOLD_EXPIRIES_KEY, nowMs - 500, expiredMember2);

    const publishSpy = vi.spyOn(redis, 'publish');
    publishSpy.mockRejectedValueOnce(new Error('transient pubsub failure'));

    const loggedErrors: Array<{ err: unknown; message: string; context?: Record<string, unknown> }> =
      [];

    await sweepAndPublishExpiredHolds(
      redis,
      (err, message, context) => {
        loggedErrors.push({ err, message, context });
      },
      nowMs,
    );

    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(loggedErrors).toHaveLength(1);
    expect(loggedErrors[0].context).toEqual({ eventId, seatId: availableSeatId });
    expect(redis.published).toEqual([
      {
        channel: eventChannel(eventId),
        message: JSON.stringify({
          type: 'SEAT_RELEASED',
          eventId,
          seatId: thirdSeatId,
        }),
      },
    ]);
  });

  it('normalizes trailing slashes in CORS_ORIGIN for browser requests', async () => {
    const corsApp = await buildApp({
      pool,
      redis,
      createSubscriberRedis: () => redis.createSubscriber(),
      env: loadEnv({ CORS_ORIGIN: 'https://seatlock-demo.vercel.app/' }),
    });

    try {
      const res = await corsApp.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://seatlock-demo.vercel.app' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe('https://seatlock-demo.vercel.app');
    } finally {
      await corsApp.close();
    }
  });
});
