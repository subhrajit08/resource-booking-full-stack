import { createHash, randomUUID } from 'node:crypto';
import {
  ErrorCode,
  type HoldResponse,
  type SeatStreamEvent,
} from '@seatlock/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type PoolClientLike,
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
import { eventChannel } from '../../src/redis/pubsub.js';
import { signDemoWebhookPayload } from '../../src/services/payment.js';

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
  version: number;
}

interface StoredBooking {
  id: string;
  event_id: string;
  seat_id: string;
  user_id: string;
  hold_token: string;
  idempotency_key: string;
  payment_intent_id: string | null;
  amount_cents: number;
  status: 'PENDING' | 'CONFIRMED' | 'FAILED';
  created_at: Date;
  confirmed_at: Date | null;
}

interface StoredWebhook {
  event_id: string;
  event_type: string;
  payload_hash: string;
  outcome: string;
  processed_at: Date;
}

interface DbSnapshot {
  events: Map<string, StoredEvent>;
  seats: Map<string, StoredSeat>;
  bookings: Map<string, StoredBooking>;
  webhooks: Map<string, StoredWebhook>;
}

class FakeWebhookPool implements PoolLike {
  events = new Map<string, StoredEvent>();
  seats = new Map<string, StoredSeat>();
  bookings = new Map<string, StoredBooking>();
  webhooks = new Map<string, StoredWebhook>();

  readonly executedSql: string[] = [];
  connectCount = 0;
  releaseCount = 0;
  destroyedCount = 0;
  failOnSqlSubstring: string | null = null;

  private txSnapshot: DbSnapshot | null = null;
  private txTail: Promise<void> = Promise.resolve();

  private snapshot(): DbSnapshot {
    return {
      events: new Map([...this.events.entries()].map(([k, v]) => [k, { ...v }])),
      seats: new Map([...this.seats.entries()].map(([k, v]) => [k, { ...v }])),
      bookings: new Map([...this.bookings.entries()].map(([k, v]) => [k, { ...v }])),
      webhooks: new Map([...this.webhooks.entries()].map(([k, v]) => [k, { ...v }])),
    };
  }

  private restore(snap: DbSnapshot): void {
    this.events = snap.events;
    this.seats = snap.seats;
    this.bookings = snap.bookings;
    this.webhooks = snap.webhooks;
  }

  async connect(): Promise<PoolClientLike> {
    this.connectCount += 1;
    let releaseLock: (() => void) | null = null;
    const prev = this.txTail;
    this.txTail = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prev;

    let released = false;
    const client: PoolClientLike = {
      query: async <Row = Record<string, unknown>>(
        text: string,
        values: unknown[] = [],
      ): Promise<QueryResultLike<Row>> => {
        return this.executeQuery<Row>(text, values);
      },
      release: (err?: Error | boolean) => {
        if (released) {
          return;
        }
        released = true;
        this.releaseCount += 1;
        if (err) {
          this.destroyedCount += 1;
        }
        releaseLock?.();
      },
    };
    return client;
  }

  async query<Row = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResultLike<Row>> {
    return this.executeQuery<Row>(text, values);
  }

  private async executeQuery<Row = Record<string, unknown>>(
    text: string,
    values: unknown[],
  ): Promise<QueryResultLike<Row>> {
    const normalized = text.replace(/\s+/g, ' ').trim();
    this.executedSql.push(normalized);

    if (this.failOnSqlSubstring && normalized.includes(this.failOnSqlSubstring)) {
      this.failOnSqlSubstring = null;
      throw new Error(`Simulated DB failure on: ${normalized}`);
    }

    if (normalized === 'BEGIN') {
      this.txSnapshot = this.snapshot();
      return { rows: [], rowCount: null };
    }
    if (normalized === 'COMMIT') {
      this.txSnapshot = null;
      return { rows: [], rowCount: null };
    }
    if (normalized === 'ROLLBACK') {
      if (this.txSnapshot) {
        this.restore(this.txSnapshot);
        this.txSnapshot = null;
      }
      return { rows: [], rowCount: null };
    }

    if (normalized.startsWith('INSERT INTO processed_webhooks')) {
      const [eventId, eventType, payloadHash] = values as [string, string, string];
      if (this.webhooks.has(eventId)) {
        return { rows: [], rowCount: 0 };
      }
      this.webhooks.set(eventId, {
        event_id: eventId,
        event_type: eventType,
        payload_hash: payloadHash,
        outcome: 'IGNORED',
        processed_at: new Date(),
      });
      return { rows: [{ event_id: eventId } as Row], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE processed_webhooks SET outcome =')) {
      const match = /SET outcome = '([^']+)'/.exec(normalized);
      const outcome = match ? match[1] : String(values[0]);
      const eventId = match ? String(values[0]) : String(values[1]);
      const existing = this.webhooks.get(eventId);
      if (!existing) {
        return { rows: [], rowCount: 0 };
      }
      existing.outcome = outcome;
      return { rows: [], rowCount: 1 };
    }

    if (normalized.includes('FROM events WHERE id = $1')) {
      const event = this.events.get(String(values[0]));
      return { rows: (event ? [{ id: event.id }] : []) as Row[], rowCount: event ? 1 : 0 };
    }

    if (normalized.includes('FROM bookings WHERE payment_intent_id = $1')) {
      const paymentIntentId = String(values[0]);
      const booking = [...this.bookings.values()].find(
        (b) => b.payment_intent_id === paymentIntentId,
      );
      return { rows: (booking ? [{ ...booking }] : []) as Row[], rowCount: booking ? 1 : 0 };
    }

    if (normalized.includes('FROM bookings') && normalized.includes('WHERE id = $1')) {
      const booking = this.bookings.get(String(values[0]));
      if (!booking) {
        return { rows: [], rowCount: 0 };
      }
      if (values.length === 2 && normalized.includes('payment_intent_id')) {
        const pi = String(values[1]);
        if (booking.payment_intent_id !== null && booking.payment_intent_id !== pi) {
          return { rows: [], rowCount: 0 };
        }
      }
      return { rows: [{ ...booking } as Row], rowCount: 1 };
    }

    if (normalized.includes('FROM seats WHERE event_id = $1') && normalized.includes('FOR UPDATE')) {
      const eventId = String(values[0]);
      const rows = [...this.seats.values()]
        .filter((s) => s.event_id === eventId)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((s) => ({ id: s.id, status: s.status }));
      return { rows: rows as Row[], rowCount: rows.length };
    }

    if (normalized.includes('FROM seats WHERE id = $1 FOR UPDATE')) {
      const seat = this.seats.get(String(values[0]));
      return {
        rows: (seat
          ? [
              {
                id: seat.id,
                event_id: seat.event_id,
                status: seat.status,
                version: seat.version,
              },
            ]
          : []) as Row[],
        rowCount: seat ? 1 : 0,
      };
    }

    if (normalized.includes('FROM seats WHERE id = $1')) {
      const seat = this.seats.get(String(values[0]));
      return {
        rows: (seat ? [{ event_id: seat.event_id, status: seat.status }] : []) as Row[],
        rowCount: seat ? 1 : 0,
      };
    }

    if (normalized.startsWith("UPDATE seats SET status = 'BOOKED', version = version + 1")) {
      const seat = this.seats.get(String(values[0]));
      if (!seat) {
        return { rows: [], rowCount: 0 };
      }
      seat.status = 'BOOKED';
      seat.version += 1;
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("UPDATE seats SET status = 'AVAILABLE', version = 1 WHERE event_id = $1")) {
      const eventId = String(values[0]);
      let count = 0;
      for (const seat of this.seats.values()) {
        if (seat.event_id === eventId) {
          seat.status = 'AVAILABLE';
          seat.version = 1;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (normalized.startsWith("UPDATE bookings SET status = 'CONFIRMED'")) {
      const booking = this.bookings.get(String(values[0]));
      if (!booking) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("AND status = 'PENDING'") && booking.status !== 'PENDING') {
        return { rows: [], rowCount: 0 };
      }
      booking.status = 'CONFIRMED';
      booking.confirmed_at = new Date();
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("UPDATE bookings SET status = 'FAILED'")) {
      const booking = this.bookings.get(String(values[0]));
      if (!booking) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("AND status = 'PENDING'") && booking.status !== 'PENDING') {
        return { rows: [], rowCount: 0 };
      }
      booking.status = 'FAILED';
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith('DELETE FROM bookings WHERE event_id = $1')) {
      const eventId = String(values[0]);
      let count = 0;
      for (const [id, booking] of this.bookings.entries()) {
        if (booking.event_id === eventId) {
          this.bookings.delete(id);
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }

    throw new Error(`Unexpected SQL query in FakeWebhookPool: ${normalized}`);
  }
}

class FakeSubscriber implements RedisSubscriberLike {
  async subscribe(): Promise<number> {
    return 1;
  }
  async unsubscribe(): Promise<number> {
    return 0;
  }
  on(): this {
    return this;
  }
  removeListener(): this {
    return this;
  }
  async quit(): Promise<string> {
    return 'OK';
  }
}

interface StoredEntry {
  value: string;
  expiresAtMs: number;
}

class FakeRedis implements RedisAppClient {
  private readonly strings = new Map<string, StoredEntry>();
  private readonly zsets = new Map<string, Map<string, number>>();
  readonly published: Array<{ channel: string; event: SeatStreamEvent }> = [];
  readonly evalScripts: string[] = [];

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

  deleteKey(key: string): void {
    this.strings.delete(key);
  }

  async ping(): Promise<string> {
    return 'PONG';
  }

  async set(
    key: string,
    value: string,
    _expiryMode: 'EX',
    ttlSeconds: number,
    _condition: 'NX',
  ): Promise<'OK' | null> {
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
    return entry ? Math.ceil((entry.expiresAtMs - Date.now()) / 1000) : -2;
  }

  async pttl(key: string): Promise<number> {
    const entry = this.pruneIfExpired(key);
    return entry ? Math.max(0, entry.expiresAtMs - Date.now()) : -2;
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
    this.evalScripts.push(script);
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
    this.published.push({ channel, event: JSON.parse(message) as SeatStreamEvent });
    return 1;
  }
}

describe('Webhook handler and demo routes (unit)', () => {
  const demoSecret = 'unit_demo_webhook_secret';
  const eventId = '11111111-1111-4111-8111-111111111111';
  const otherEventId = '22222222-2222-4222-8222-222222222222';
  const seatA1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const seatA2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const otherSeat = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  let pool: FakeWebhookPool;
  let redis: FakeRedis;
  let app: Awaited<ReturnType<typeof buildApp>>;

  async function createAppWithEnv(overrides: Record<string, string | undefined> = {}) {
    return buildApp({
      pool,
      redis,
      createSubscriberRedis: () => new FakeSubscriber(),
      env: loadEnv({
        PAYMENT_MODE: 'demo',
        DEMO_WEBHOOK_SECRET: demoSecret,
        HOLD_TTL_SECONDS: '300',
        ALLOW_DEMO_SIMULATION: 'true',
        ALLOW_DEMO_RESET: 'true',
        ...overrides,
      }),
    });
  }

  beforeEach(async () => {
    pool = new FakeWebhookPool();
    redis = new FakeRedis();

    pool.events.set(eventId, {
      id: eventId,
      title: 'Concurrency Summit',
      description: 'ACID seats',
      venue: 'Hall A',
      starts_at: new Date('2027-04-01T18:00:00.000Z'),
      price_cents: 5000,
      rows_count: 1,
      cols_count: 2,
    });
    pool.events.set(otherEventId, {
      id: otherEventId,
      title: 'Other Event',
      description: 'Isolated',
      venue: 'Hall Z',
      starts_at: new Date('2027-05-01T18:00:00.000Z'),
      price_cents: 6000,
      rows_count: 1,
      cols_count: 1,
    });
    pool.seats.set(seatA1, {
      id: seatA1,
      event_id: eventId,
      seat_label: 'A1',
      row_index: 0,
      col_index: 0,
      status: 'AVAILABLE',
      version: 1,
    });
    pool.seats.set(seatA2, {
      id: seatA2,
      event_id: eventId,
      seat_label: 'A2',
      row_index: 0,
      col_index: 1,
      status: 'AVAILABLE',
      version: 1,
    });
    pool.seats.set(otherSeat, {
      id: otherSeat,
      event_id: otherEventId,
      seat_label: 'Z1',
      row_index: 0,
      col_index: 0,
      status: 'AVAILABLE',
      version: 1,
    });

    app = await createAppWithEnv();
  });

  afterEach(async () => {
    await app.close();
  });

  async function holdSeat(seatId: string, userId: string): Promise<HoldResponse> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/seats/${seatId}/hold`,
      payload: { userId },
    });
    expect(res.statusCode).toBe(201);
    return res.json<HoldResponse>();
  }

  function seedPendingBooking(params: {
    id?: string;
    targetEventId?: string;
    seatId: string;
    userId: string;
    holdToken: string;
    paymentIntentId?: string | null;
    status?: 'PENDING' | 'CONFIRMED' | 'FAILED';
  }): StoredBooking {
    const booking: StoredBooking = {
      id: params.id ?? randomUUID(),
      event_id: params.targetEventId ?? eventId,
      seat_id: params.seatId,
      user_id: params.userId,
      hold_token: params.holdToken,
      idempotency_key: `idem-${randomUUID()}`,
      payment_intent_id:
        params.paymentIntentId === undefined
          ? `pi_demo_${randomUUID().slice(0, 12)}`
          : params.paymentIntentId,
      amount_cents: 5000,
      status: params.status ?? 'PENDING',
      created_at: new Date(),
      confirmed_at: params.status === 'CONFIRMED' ? new Date() : null,
    };
    pool.bookings.set(booking.id, booking);
    return booking;
  }

  function buildSignedPayload(params: {
    eventId?: string;
    type?: string;
    paymentIntentId?: string;
    metadata?: Record<string, string>;
  }): { rawBody: string; signature: string; eventId: string } {
    const webhookEventId = params.eventId ?? `evt_demo_${randomUUID()}`;
    const rawBody = JSON.stringify(
      {
        id: webhookEventId,
        type: params.type ?? 'payment_intent.succeeded',
        data: {
          object: {
            ...(params.paymentIntentId ? { id: params.paymentIntentId } : {}),
            metadata: params.metadata ?? {},
          },
        },
      },
      null,
      2, // Exercise rawBody byte preservation
    );
    return {
      rawBody,
      signature: signDemoWebhookPayload(rawBody, demoSecret),
      eventId: webhookEventId,
    };
  }

  it('confirms booking on valid signed webhook, locks seat FOR UPDATE, releases hold via Lua, and publishes SEAT_BOOKED', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const booking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: hold.holdToken,
    });
    redis.published.length = 0;
    redis.evalScripts.length = 0;

    const { rawBody, signature, eventId: webhookEventId } = buildSignedPayload({
      paymentIntentId: booking.payment_intent_id!,
      metadata: { bookingId: booking.id },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: {
        'content-type': 'application/json',
        'x-demo-signature': signature,
      },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });

    const updatedBooking = pool.bookings.get(booking.id)!;
    expect(updatedBooking.status).toBe('CONFIRMED');
    expect(updatedBooking.confirmed_at).not.toBeNull();

    const updatedSeat = pool.seats.get(seatA1)!;
    expect(updatedSeat.status).toBe('BOOKED');
    expect(updatedSeat.version).toBe(2);

    const processed = pool.webhooks.get(webhookEventId)!;
    expect(processed.outcome).toBe('CONFIRMED');
    expect(processed.payload_hash).toBe(createHash('sha256').update(rawBody, 'utf8').digest('hex'));

    expect(pool.executedSql).toContain('BEGIN');
    expect(pool.executedSql.some((sql) => sql.includes('FOR UPDATE'))).toBe(true);
    expect(pool.executedSql).toContain('COMMIT');
    expect(pool.connectCount).toBe(1);
    expect(pool.releaseCount).toBe(1);

    expect(redis.evalScripts).toContain(RELEASE_HOLD_LUA);
    expect(await redis.get(seatHoldKey(seatA1))).toBeNull();
    expect(redis.published).toEqual([
      {
        channel: eventChannel(eventId),
        event: {
          type: 'SEAT_BOOKED',
          eventId,
          seatId: seatA1,
          userId: 'user-alice',
        },
      },
    ]);
  });

  it('uses the identical handler on POST /api/webhooks/stripe', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const booking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: hold.holdToken,
    });
    const { rawBody, signature } = buildSignedPayload({
      paymentIntentId: booking.payment_intent_id!,
      metadata: { bookingId: booking.id },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        'x-demo-signature': signature,
      },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });
    expect(pool.bookings.get(booking.id)!.status).toBe('CONFIRMED');
  });

  it('replaying the same event_id returns idempotentReplay: true without double-updating seat or publishing again', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const booking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: hold.holdToken,
    });
    const { rawBody, signature } = buildSignedPayload({
      eventId: 'evt_replay_once',
      paymentIntentId: booking.payment_intent_id!,
      metadata: { bookingId: booking.id },
    });

    const first = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });

    const publishCountAfterFirst = redis.published.length;

    const replay = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({
      received: true,
      idempotentReplay: true,
    });

    expect(pool.seats.get(seatA1)!.version).toBe(2);
    expect(redis.published).toHaveLength(publishCountAfterFirst);
  });

  it('invalid signature returns 401 and does NOT poison processed_webhooks', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const booking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: hold.holdToken,
    });
    const { rawBody, signature, eventId: sharedEventId } = buildSignedPayload({
      eventId: 'evt_same_after_bad_sig',
      paymentIntentId: booking.payment_intent_id!,
      metadata: { bookingId: booking.id },
    });

    // Invalid signature
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': 'f'.repeat(64) },
      payload: rawBody,
    });
    expect(badRes.statusCode).toBe(401);
    expect(badRes.json()).toMatchObject({ code: ErrorCode.INVALID_WEBHOOK_SIGNATURE });
    expect(pool.webhooks.size).toBe(0);
    expect(pool.connectCount).toBe(0);

    // Missing signature
    const missingRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    });
    expect(missingRes.statusCode).toBe(401);
    expect(missingRes.json()).toMatchObject({ code: ErrorCode.INVALID_WEBHOOK_SIGNATURE });
    expect(pool.webhooks.size).toBe(0);
    expect(pool.connectCount).toBe(0);

    // Malformed JSON
    const malformedRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': 'f'.repeat(64) },
      payload: '{bad json',
    });
    expect(malformedRes.statusCode).toBe(400);
    expect(pool.webhooks.size).toBe(0);
    expect(pool.connectCount).toBe(0);

    // Immediately re-send with valid signature and the SAME event_id
    const goodRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });
    expect(goodRes.statusCode).toBe(200);
    expect(goodRes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });
    expect(pool.webhooks.get(sharedEventId)!.outcome).toBe('CONFIRMED');
    expect(pool.bookings.get(booking.id)!.status).toBe('CONFIRMED');
  });

  it('late payment after seat is already BOOKED marks late PENDING booking FAILED and records ALREADY_BOOKED', async () => {
    pool.seats.get(seatA1)!.status = 'BOOKED';
    pool.seats.get(seatA1)!.version = 2;

    const winner = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: randomUUID(),
      status: 'CONFIRMED',
    });
    const lateBooking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-bob',
      holdToken: randomUUID(),
      status: 'PENDING',
    });
    redis.published.length = 0;

    const { rawBody, signature, eventId: lateEventId } = buildSignedPayload({
      paymentIntentId: lateBooking.payment_intent_id!,
      metadata: { bookingId: lateBooking.id },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'ALREADY_BOOKED',
    });
    expect(pool.bookings.get(lateBooking.id)!.status).toBe('FAILED');
    expect(pool.bookings.get(winner.id)!.status).toBe('CONFIRMED');
    expect(pool.webhooks.get(lateEventId)!.outcome).toBe('ALREADY_BOOKED');
    expect(redis.published).toHaveLength(0);

    // Distinct webhook event targeting the already-CONFIRMED booking must NOT flip it to FAILED
    const dupEvent = buildSignedPayload({
      eventId: 'evt_distinct_for_winner',
      paymentIntentId: winner.payment_intent_id!,
      metadata: { bookingId: winner.id },
    });
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': dupEvent.signature },
      payload: dupEvent.rawBody,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'ALREADY_BOOKED',
    });
    expect(pool.bookings.get(winner.id)!.status).toBe('CONFIRMED');
    expect(pool.webhooks.get('evt_distinct_for_winner')!.outcome).toBe('ALREADY_BOOKED');
  });

  it('marks booking FAILED and records HOLD_MISMATCH when another holder owns the Redis lock', async () => {
    const aliceToken = randomUUID();
    const lateBooking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: aliceToken,
      status: 'PENDING',
    });
    // Bob currently holds the Redis lock for seatA1
    const bobHold = await holdSeat(seatA1, 'user-bob');
    redis.published.length = 0;

    const { rawBody, signature, eventId: webhookEventId } = buildSignedPayload({
      paymentIntentId: lateBooking.payment_intent_id!,
      metadata: { bookingId: lateBooking.id },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'HOLD_MISMATCH',
    });
    expect(pool.bookings.get(lateBooking.id)!.status).toBe('FAILED');
    expect(pool.seats.get(seatA1)!.status).toBe('AVAILABLE');
    expect(pool.seats.get(seatA1)!.version).toBe(1);
    expect(pool.webhooks.get(webhookEventId)!.outcome).toBe('HOLD_MISMATCH');
    // Bob's lock remains intact
    expect(await redis.get(seatHoldKey(seatA1))).toBe(`user-bob:${bobHold.holdToken}`);
    expect(redis.published).toHaveLength(0);
  });

  it('never resurrects a FAILED booking to CONFIRMED when a distinct webhook arrives after hold release', async () => {
    const failedBooking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: randomUUID(),
      status: 'FAILED',
    });
    expect(pool.seats.get(seatA1)!.status).toBe('AVAILABLE');
    expect(await redis.get(seatHoldKey(seatA1))).toBeNull();
    redis.published.length = 0;

    const { rawBody, signature, eventId: retryEventId } = buildSignedPayload({
      eventId: 'evt_distinct_for_failed',
      paymentIntentId: failedBooking.payment_intent_id!,
      metadata: { bookingId: failedBooking.id },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'IGNORED',
    });
    expect(pool.bookings.get(failedBooking.id)!.status).toBe('FAILED');
    expect(pool.bookings.get(failedBooking.id)!.confirmed_at).toBeNull();
    expect(pool.seats.get(seatA1)!.status).toBe('AVAILABLE');
    expect(pool.seats.get(seatA1)!.version).toBe(1);
    expect(pool.webhooks.get(retryEventId)!.outcome).toBe('IGNORED');
    expect(pool.executedSql.some((sql) => sql.includes("UPDATE bookings SET status = 'CONFIRMED'"))).toBe(
      false,
    );
    expect(redis.published).toHaveLength(0);
  });

  it('confirms booking when hold expired with no new holder and seat is still AVAILABLE', async () => {
    const expiredBooking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: randomUUID(),
    });
    expect(await redis.get(seatHoldKey(seatA1))).toBeNull();

    const { rawBody, signature, eventId: webhookEventId } = buildSignedPayload({
      paymentIntentId: expiredBooking.payment_intent_id!,
      metadata: { bookingId: expiredBooking.id },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });
    expect(pool.bookings.get(expiredBooking.id)!.status).toBe('CONFIRMED');
    expect(pool.seats.get(seatA1)!.status).toBe('BOOKED');
    expect(pool.webhooks.get(webhookEventId)!.outcome).toBe('CONFIRMED');
  });

  it('records IGNORED for unrelated event types and unknown bookings', async () => {
    const otherEvent = buildSignedPayload({
      eventId: 'evt_ignored_type',
      type: 'payment_intent.created',
      paymentIntentId: 'pi_demo_nonexistent',
    });
    const otherRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': otherEvent.signature },
      payload: otherEvent.rawBody,
    });
    expect(otherRes.statusCode).toBe(200);
    expect(otherRes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'IGNORED',
    });
    expect(pool.webhooks.get('evt_ignored_type')!.outcome).toBe('IGNORED');

    const unknownBookingEvent = buildSignedPayload({
      eventId: 'evt_ignored_missing_booking',
      paymentIntentId: 'pi_demo_unknown',
      metadata: { bookingId: 'not-a-uuid' },
    });
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: {
        'content-type': 'application/json',
        'x-demo-signature': unknownBookingEvent.signature,
      },
      payload: unknownBookingEvent.rawBody,
    });
    expect(unknownRes.statusCode).toBe(200);
    expect(unknownRes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'IGNORED',
    });
    expect(pool.webhooks.get('evt_ignored_missing_booking')!.outcome).toBe('IGNORED');
  });

  it('rolls back processed_webhooks and releases client when a DB error occurs mid-transaction', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const booking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: hold.holdToken,
    });
    pool.failOnSqlSubstring = "UPDATE seats SET status = 'BOOKED'";

    const { rawBody, signature, eventId: evtId } = buildSignedPayload({
      paymentIntentId: booking.payment_intent_id!,
      metadata: { bookingId: booking.id },
    });

    const failRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });
    expect(failRes.statusCode).toBe(500);
    expect(pool.webhooks.has(evtId)).toBe(false);
    expect(pool.bookings.get(booking.id)!.status).toBe('PENDING');
    expect(pool.seats.get(seatA1)!.status).toBe('AVAILABLE');
    expect(pool.executedSql).toContain('ROLLBACK');
    expect(pool.releaseCount).toBe(1);

    // Retry succeeds cleanly because rollback prevented poisoning
    const retryRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/payment',
      headers: { 'content-type': 'application/json', 'x-demo-signature': signature },
      payload: rawBody,
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });
  });

  it('POST /api/demo/simulate-payment routes through /api/webhooks/payment and replays idempotently 3x', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const booking = seedPendingBooking({
      seatId: seatA1,
      userId: 'user-alice',
      holdToken: hold.holdToken,
    });

    const missingRes = await app.inject({
      method: 'POST',
      url: '/api/demo/simulate-payment',
      payload: { bookingId: randomUUID() },
    });
    expect(missingRes.statusCode).toBe(404);
    expect(missingRes.json()).toMatchObject({ code: ErrorCode.BOOKING_NOT_FOUND });

    const webhookEventId = 'evt_demo_triple_replay';
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/demo/simulate-payment',
      payload: { bookingId: booking.id, webhookEventId },
    });
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/demo/simulate-payment',
      payload: { bookingId: booking.id, webhookEventId },
    });
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/demo/simulate-payment',
      payload: { bookingId: booking.id, webhookEventId },
    });

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r3.statusCode).toBe(200);

    expect(r1.json()).toEqual({
      received: true,
      idempotentReplay: false,
      outcome: 'CONFIRMED',
    });
    expect(r2.json()).toEqual({
      received: true,
      idempotentReplay: true,
    });
    expect(r3.json()).toEqual({
      received: true,
      idempotentReplay: true,
    });
    expect(pool.webhooks.size).toBe(1);
    expect(pool.bookings.get(booking.id)!.status).toBe('CONFIRMED');
  });

  it('POST /api/demo/simulate-payment returns 403 when ALLOW_DEMO_SIMULATION=false', async () => {
    const disabledApp = await createAppWithEnv({ ALLOW_DEMO_SIMULATION: 'false' });
    try {
      const res = await disabledApp.inject({
        method: 'POST',
        url: '/api/demo/simulate-payment',
        payload: { bookingId: randomUUID() },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await disabledApp.close();
    }
  });

  it('POST /api/demo/reset-event/:eventId resets seats, bookings, locks, and expiries, and respects ALLOW_DEMO_RESET=false', async () => {
    // Seed eventId with 1 BOOKED seat + booking, 1 HELD seat + orphan expiry entry
    pool.seats.get(seatA1)!.status = 'BOOKED';
    pool.seats.get(seatA1)!.version = 4;
    seedPendingBooking({ seatId: seatA1, userId: 'user-alice', holdToken: randomUUID(), status: 'CONFIRMED' });
    await holdSeat(seatA2, 'user-bob');
    const orphanMember = `${eventId}:${seatA1}:ghost:${randomUUID()}`;
    await redis.zadd(HOLD_EXPIRIES_KEY, Date.now() + 10_000, orphanMember);

    // Seed another event that must stay untouched
    await holdSeat(otherSeat, 'user-other');
    const otherBooking = seedPendingBooking({
      targetEventId: otherEventId,
      seatId: otherSeat,
      userId: 'user-other',
      holdToken: randomUUID(),
    });

    // Disabled flag returns 403
    const disabledApp = await createAppWithEnv({ ALLOW_DEMO_RESET: 'false' });
    try {
      const forbiddenRes = await disabledApp.inject({
        method: 'POST',
        url: `/api/demo/reset-event/${eventId}`,
      });
      expect(forbiddenRes.statusCode).toBe(403);
    } finally {
      await disabledApp.close();
    }

    // Missing event returns 404
    const notFoundRes = await app.inject({
      method: 'POST',
      url: `/api/demo/reset-event/${randomUUID()}`,
    });
    expect(notFoundRes.statusCode).toBe(404);

    redis.published.length = 0;
    redis.evalScripts.length = 0;

    const resetRes = await app.inject({
      method: 'POST',
      url: `/api/demo/reset-event/${eventId}`,
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json()).toMatchObject({
      reset: true,
      eventId,
      seatsReset: 2,
      bookingsDeleted: 1,
    });
    expect(pool.executedSql).toContain(
      'SELECT id, status FROM seats WHERE event_id = $1 ORDER BY id FOR UPDATE',
    );

    expect(pool.seats.get(seatA1)!.status).toBe('AVAILABLE');
    expect(pool.seats.get(seatA1)!.version).toBe(1);
    expect(pool.seats.get(seatA2)!.status).toBe('AVAILABLE');
    expect(pool.seats.get(seatA2)!.version).toBe(1);
    expect(await redis.get(seatHoldKey(seatA2))).toBeNull();
    expect(redis.evalScripts).toContain(RELEASE_HOLD_LUA);

    const remainingExpiries = await redis.zrangebyscore(HOLD_EXPIRIES_KEY, '-inf', '+inf', 'LIMIT', 0, 100);
    expect(remainingExpiries.some((m) => m.startsWith(`${eventId}:`))).toBe(false);
    expect(remainingExpiries.some((m) => m.startsWith(`${otherEventId}:`))).toBe(true);

    // Other event stays completely intact
    expect(pool.bookings.has(otherBooking.id)).toBe(true);
    expect(await redis.get(seatHoldKey(otherSeat))).not.toBeNull();

    // SEAT_RELEASED published for both previously BOOKED and HELD seats
    const releasedSeatIds = redis.published
      .filter((p) => p.channel === eventChannel(eventId) && p.event.type === 'SEAT_RELEASED')
      .map((p) => (p.event as { seatId: string }).seatId)
      .sort();
    expect(releasedSeatIds).toEqual([seatA1, seatA2].sort());
  });
});
