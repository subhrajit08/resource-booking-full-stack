import { createHash, randomUUID } from 'node:crypto';
import {
  type BookingDTO,
  type CheckoutResponse,
  ErrorCode,
  type HoldResponse,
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
  RELEASE_HOLD_LUA,
  SWEEP_EXPIRED_HOLDS_LUA,
  type RedisPipelineLike,
  seatHoldKey,
} from '../../src/redis/lock.js';
import {
  InvalidWebhookSignatureError,
  type PaymentService,
  createPaymentService,
  signDemoWebhookPayload,
} from '../../src/services/payment.js';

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

interface StoredEntry {
  value: string;
  expiresAtMs: number;
}

class FakeCheckoutPool implements PoolLike {
  readonly events = new Map<string, StoredEvent>();
  readonly seats = new Map<string, StoredSeat>();
  readonly bookings = new Map<string, StoredBooking>();
  private clockMs = Date.parse('2027-01-10T10:00:00.000Z');
  simulateInsertRaceOnNextInsert: (() => void) | null = null;
  onBeforeUpdatePaymentIntent: ((booking: StoredBooking) => void) | null = null;

  async query<Row = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResultLike<Row>> {
    const normalized = text.replace(/\s+/g, ' ').trim();

    if (normalized.includes('FROM seats s') && normalized.includes('JOIN events e')) {
      const seat = this.seats.get(String(values[0]));
      if (!seat) {
        return { rows: [], rowCount: 0 };
      }
      const event = this.events.get(seat.event_id);
      if (!event) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [
          {
            id: seat.id,
            event_id: seat.event_id,
            status: seat.status,
            price_cents: event.price_cents,
          } as Row,
        ],
        rowCount: 1,
      };
    }

    if (normalized.includes('FROM seats') && normalized.includes('WHERE id = $1')) {
      const seat = this.seats.get(String(values[0]));
      return {
        rows: (seat ? [{ event_id: seat.event_id, status: seat.status }] : []) as Row[],
        rowCount: seat ? 1 : 0,
      };
    }

    if (normalized.includes('FROM bookings') && normalized.includes('WHERE idempotency_key = $1')) {
      const key = String(values[0]);
      const booking = [...this.bookings.values()].find((row) => row.idempotency_key === key);
      return {
        rows: (booking ? [{ ...booking }] : []) as Row[],
        rowCount: booking ? 1 : 0,
      };
    }

    if (normalized.startsWith('INSERT INTO bookings')) {
      if (this.simulateInsertRaceOnNextInsert) {
        const hook = this.simulateInsertRaceOnNextInsert;
        this.simulateInsertRaceOnNextInsert = null;
        hook();
      }

      const [eventId, seatId, userId, holdToken, idempotencyKey, amountCents] = values as [
        string,
        string,
        string,
        string,
        string,
        number,
      ];

      const duplicate = [...this.bookings.values()].find(
        (row) => row.idempotency_key === idempotencyKey,
      );
      if (duplicate) {
        const error = new Error(
          'duplicate key value violates unique constraint "bookings_idempotency_key_key"',
        ) as Error & { code: string; constraint: string };
        error.code = '23505';
        error.constraint = 'bookings_idempotency_key_key';
        throw error;
      }

      this.clockMs += 1000;
      const booking: StoredBooking = {
        id: randomUUID(),
        event_id: eventId,
        seat_id: seatId,
        user_id: userId,
        hold_token: holdToken,
        idempotency_key: idempotencyKey,
        payment_intent_id: null,
        amount_cents: amountCents,
        status: 'PENDING',
        created_at: new Date(this.clockMs),
        confirmed_at: null,
      };
      this.bookings.set(booking.id, booking);
      return { rows: [{ ...booking } as Row], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE bookings') && normalized.includes('payment_intent_id')) {
      const [paymentIntentId, bookingId] = values as [string, string];
      const booking = this.bookings.get(bookingId);
      if (!booking) {
        return { rows: [], rowCount: 0 };
      }
      if (this.onBeforeUpdatePaymentIntent) {
        const hook = this.onBeforeUpdatePaymentIntent;
        this.onBeforeUpdatePaymentIntent = null;
        hook(booking);
      }
      if (booking.payment_intent_id === null) {
        booking.payment_intent_id = paymentIntentId;
      }
      return {
        rows: [{ payment_intent_id: booking.payment_intent_id } as Row],
        rowCount: 1,
      };
    }

    if (normalized.includes('FROM bookings b') && normalized.includes('WHERE b.user_id = $1')) {
      const userId = String(values[0]);
      const rows = [...this.bookings.values()]
        .filter((booking) => booking.user_id === userId)
        .sort(
          (a, b) =>
            b.created_at.getTime() - a.created_at.getTime() || b.id.localeCompare(a.id),
        )
        .map((booking) => {
          const event = this.events.get(booking.event_id)!;
          const seat = this.seats.get(booking.seat_id)!;
          return {
            id: booking.id,
            event_id: booking.event_id,
            event_title: event.title,
            venue: event.venue,
            starts_at: event.starts_at,
            seat_id: booking.seat_id,
            seat_label: seat.seat_label,
            user_id: booking.user_id,
            payment_intent_id: booking.payment_intent_id,
            amount_cents: booking.amount_cents,
            status: booking.status,
            created_at: booking.created_at,
            confirmed_at: booking.confirmed_at,
          };
        });
      return { rows: rows as Row[], rowCount: rows.length };
    }

    throw new Error(`Unexpected SQL query in FakeCheckoutPool: ${normalized}`);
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

class FakeRedis implements RedisAppClient {
  private readonly strings = new Map<string, StoredEntry>();
  private readonly zsets = new Map<string, Map<string, number>>();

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

  async publish(): Promise<number> {
    return 0;
  }
}

describe('PaymentService (unit)', () => {
  it('fails fast when PAYMENT_MODE=stripe is missing STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET', () => {
    expect(() =>
      createPaymentService(
        loadEnv({
          PAYMENT_MODE: 'stripe',
          STRIPE_WEBHOOK_SECRET: 'whsec_test',
        }),
      ),
    ).toThrow(/STRIPE_SECRET_KEY/);

    expect(() =>
      createPaymentService(
        loadEnv({
          PAYMENT_MODE: 'stripe',
          STRIPE_SECRET_KEY: 'sk_test_123',
        }),
      ),
    ).toThrow(/STRIPE_WEBHOOK_SECRET/);
  });

  it('creates deterministic demo PaymentIntents per idempotencyKey', async () => {
    const service = createPaymentService(
      loadEnv({ PAYMENT_MODE: 'demo', DEMO_WEBHOOK_SECRET: 'unit_demo_secret' }),
    );

    const first = await service.createPaymentIntent({
      amountCents: 4900,
      idempotencyKey: 'idem-alpha',
      metadata: { bookingId: 'booking-1' },
    });
    const replay = await service.createPaymentIntent({
      amountCents: 4900,
      idempotencyKey: 'idem-alpha',
      metadata: { bookingId: 'booking-1' },
    });
    const other = await service.createPaymentIntent({
      amountCents: 4900,
      idempotencyKey: 'idem-beta',
      metadata: { bookingId: 'booking-2' },
    });

    expect(first.paymentMode).toBe('demo');
    expect(replay).toEqual(first);
    expect(other.paymentIntentId).not.toBe(first.paymentIntentId);
    expect(first.clientSecret).toContain(first.paymentIntentId);
    expect(await service.retrievePaymentIntentClientSecret?.(first.paymentIntentId)).toBe(
      first.clientSecret,
    );
  });

  it('accepts valid HMAC-SHA256 demo webhook signature and rejects tampered or missing signatures', () => {
    const secret = 'unit_demo_secret';
    const service = createPaymentService(
      loadEnv({ PAYMENT_MODE: 'demo', DEMO_WEBHOOK_SECRET: secret }),
    );

    const payload = JSON.stringify({
      id: 'evt_demo_001',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_demo_001',
          metadata: { bookingId: '11111111-1111-4111-8111-111111111111' },
        },
      },
    });
    const rawBody = Buffer.from(payload, 'utf8');
    const validSignature = signDemoWebhookPayload(payload, secret);

    const expectedHash = createHash('sha256').update(rawBody).digest('hex');
    expect(expectedHash).toHaveLength(64);

    const verified = service.verifyWebhookEvent({
      rawBody,
      demoSignature: validSignature,
    });

    expect(verified).toMatchObject({
      eventId: 'evt_demo_001',
      eventType: 'payment_intent.succeeded',
      paymentIntentId: 'pi_demo_001',
      metadata: { bookingId: '11111111-1111-4111-8111-111111111111' },
    });
    expect(verified.rawPayloadHash).toBe(expectedHash);

    // Tampered body with original signature must fail
    const tamperedBody = Buffer.from(payload.replace('pi_demo_001', 'pi_demo_999'), 'utf8');
    expect(() =>
      service.verifyWebhookEvent({
        rawBody: tamperedBody,
        demoSignature: validSignature,
      }),
    ).toThrow(InvalidWebhookSignatureError);

    // Invalid signature must fail
    expect(() =>
      service.verifyWebhookEvent({
        rawBody,
        demoSignature: '0'.repeat(64),
      }),
    ).toThrow(InvalidWebhookSignatureError);

    // Wrong length signature must fail without throwing RangeError
    expect(() =>
      service.verifyWebhookEvent({
        rawBody,
        demoSignature: 'bad',
      }),
    ).toThrow(InvalidWebhookSignatureError);

    // Missing signature must fail
    try {
      service.verifyWebhookEvent({ rawBody });
      expect.unreachable('Expected missing signature to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidWebhookSignatureError);
      expect((error as InvalidWebhookSignatureError).code).toBe(
        ErrorCode.INVALID_WEBHOOK_SIGNATURE,
      );
    }
  });

  it('rejects invalid Stripe webhook signatures when PAYMENT_MODE=stripe', () => {
    const service = createPaymentService(
      loadEnv({
        PAYMENT_MODE: 'stripe',
        STRIPE_SECRET_KEY: 'sk_test_fake',
        STRIPE_WEBHOOK_SECRET: 'whsec_test_fake',
      }),
    );
    const rawBody = Buffer.from('{"id":"evt_1","type":"payment_intent.succeeded"}', 'utf8');

    expect(() => service.verifyWebhookEvent({ rawBody })).toThrow(InvalidWebhookSignatureError);
    expect(() =>
      service.verifyWebhookEvent({ rawBody, stripeSignature: 't=123,v1=deadbeef' }),
    ).toThrow(InvalidWebhookSignatureError);
    expect(typeof service.retrievePaymentIntentClientSecret).toBe('function');
  });
});

describe('Idempotent checkout and bookings routes (unit)', () => {
  const eventId = '11111111-1111-4111-8111-111111111111';
  const seatA1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const seatA2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const bookedSeat = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  let pool: FakeCheckoutPool;
  let redis: FakeRedis;
  let paymentService: PaymentService;
  let createPaymentIntentSpy: ReturnType<typeof vi.fn<PaymentService['createPaymentIntent']>>;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    pool = new FakeCheckoutPool();
    redis = new FakeRedis();

    pool.events.set(eventId, {
      id: eventId,
      title: 'Distributed Systems Live',
      description: 'Hands-on session',
      venue: 'Hall B',
      starts_at: new Date('2027-03-01T19:00:00.000Z'),
      price_cents: 7500,
      rows_count: 1,
      cols_count: 3,
    });
    pool.seats.set(seatA1, {
      id: seatA1,
      event_id: eventId,
      seat_label: 'A1',
      row_index: 0,
      col_index: 0,
      status: 'AVAILABLE',
    });
    pool.seats.set(seatA2, {
      id: seatA2,
      event_id: eventId,
      seat_label: 'A2',
      row_index: 0,
      col_index: 1,
      status: 'AVAILABLE',
    });
    pool.seats.set(bookedSeat, {
      id: bookedSeat,
      event_id: eventId,
      seat_label: 'A3',
      row_index: 0,
      col_index: 2,
      status: 'BOOKED',
    });

    const env = loadEnv({
      HOLD_TTL_SECONDS: '300',
      PAYMENT_MODE: 'demo',
      DEMO_WEBHOOK_SECRET: 'unit_demo_secret',
    });
    const basePaymentService = createPaymentService(env);
    createPaymentIntentSpy = vi.fn(basePaymentService.createPaymentIntent.bind(basePaymentService));
    paymentService = {
      mode: basePaymentService.mode,
      createPaymentIntent: createPaymentIntentSpy,
      retrievePaymentIntentClientSecret: basePaymentService.retrievePaymentIntentClientSecret?.bind(
        basePaymentService,
      ),
      verifyWebhookEvent: basePaymentService.verifyWebhookEvent.bind(basePaymentService),
    };

    app = await buildApp({
      pool,
      redis,
      createSubscriberRedis: () => new FakeSubscriber(),
      env,
      paymentService,
    });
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

  it('returns the same bookingId and paymentIntentId on idempotent replay and calls createPaymentIntent once', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const idempotencyKey = 'checkout-key-001';

    const firstRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': idempotencyKey },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
    });
    expect(firstRes.statusCode).toBe(201);
    const firstBody = firstRes.json<CheckoutResponse>();
    expect(firstBody).toMatchObject({
      paymentMode: 'demo',
      amountCents: 7500,
    });
    expect(firstBody.bookingId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(firstBody.paymentIntentId).toMatch(/^pi_demo_/);
    expect(firstBody.clientSecret).toContain(firstBody.paymentIntentId);
    expect(Number.isNaN(Date.parse(firstBody.expiresAt))).toBe(false);

    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': idempotencyKey },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
    });
    expect(replayRes.statusCode).toBe(200);
    const replayBody = replayRes.json<CheckoutResponse>();
    expect(replayBody.bookingId).toBe(firstBody.bookingId);
    expect(replayBody.paymentIntentId).toBe(firstBody.paymentIntentId);
    expect(replayBody.clientSecret).toBe(firstBody.clientSecret);
    expect(replayBody.amountCents).toBe(7500);

    expect(createPaymentIntentSpy).toHaveBeenCalledTimes(1);
    expect(createPaymentIntentSpy).toHaveBeenCalledWith({
      amountCents: 7500,
      idempotencyKey,
      metadata: {
        bookingId: firstBody.bookingId,
        eventId,
        seatId: seatA1,
        userId: 'user-alice',
        holdToken: hold.holdToken,
      },
    });
    expect(pool.bookings.size).toBe(1);

    // Replay still succeeds even after the Redis hold has expired or seat is booked
    redis.deleteKey(seatHoldKey(seatA1));
    pool.seats.get(seatA1)!.status = 'BOOKED';
    const postExpiryReplay = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': idempotencyKey },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
    });
    expect(postExpiryReplay.statusCode).toBe(200);
    expect(postExpiryReplay.json<CheckoutResponse>().bookingId).toBe(firstBody.bookingId);
    expect(createPaymentIntentSpy).toHaveBeenCalledTimes(1);
  });

  it('returns 409 IDEMPOTENCY_KEY_CONFLICT when reusing a key with different seatId, userId, or holdToken', async () => {
    const hold1 = await holdSeat(seatA1, 'user-alice');
    const hold2 = await holdSeat(seatA2, 'user-bob');
    const idempotencyKey = 'checkout-conflict-key';

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': idempotencyKey },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold1.holdToken },
    });
    expect(okRes.statusCode).toBe(201);

    const diffSeatRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': idempotencyKey },
      payload: { seatId: seatA2, userId: 'user-alice', holdToken: hold1.holdToken },
    });
    expect(diffSeatRes.statusCode).toBe(409);
    expect(diffSeatRes.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT });

    const diffUserRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': idempotencyKey },
      payload: { seatId: seatA1, userId: 'user-bob', holdToken: hold1.holdToken },
    });
    expect(diffUserRes.statusCode).toBe(409);
    expect(diffUserRes.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT });

    const diffTokenRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': idempotencyKey },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold2.holdToken },
    });
    expect(diffTokenRes.statusCode).toBe(409);
    expect(diffTokenRes.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT });

    expect(createPaymentIntentSpy).toHaveBeenCalledTimes(1);
  });

  it('returns 400 IDEMPOTENCY_KEY_MISSING when header is absent or blank', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');

    const missingRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
    });
    expect(missingRes.statusCode).toBe(400);
    expect(missingRes.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_MISSING });

    const blankRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': '   ' },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
    });
    expect(blankRes.statusCode).toBe(400);
    expect(blankRes.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_MISSING });
  });

  it('returns 409 HOLD_EXPIRED_OR_INVALID for missing hold, wrong userId, or mismatched holdToken', async () => {
    // Missing / expired hold
    const expiredRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': 'key-expired' },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: randomUUID() },
    });
    expect(expiredRes.statusCode).toBe(409);
    expect(expiredRes.json()).toMatchObject({ code: ErrorCode.HOLD_EXPIRED_OR_INVALID });

    const hold = await holdSeat(seatA1, 'user-alice');

    const wrongTokenRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': 'key-wrong-token' },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: randomUUID() },
    });
    expect(wrongTokenRes.statusCode).toBe(409);
    expect(wrongTokenRes.json()).toMatchObject({ code: ErrorCode.HOLD_EXPIRED_OR_INVALID });

    const wrongUserRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': 'key-wrong-user' },
      payload: { seatId: seatA1, userId: 'user-intruder', holdToken: hold.holdToken },
    });
    expect(wrongUserRes.statusCode).toBe(409);
    expect(wrongUserRes.json()).toMatchObject({ code: ErrorCode.HOLD_EXPIRED_OR_INVALID });

    expect(pool.bookings.size).toBe(0);
    expect(createPaymentIntentSpy).not.toHaveBeenCalled();
  });

  it('returns 409 SEAT_ALREADY_BOOKED if seat is already BOOKED despite an active hold entry', async () => {
    const token = randomUUID();
    await redis.set(seatHoldKey(bookedSeat), `user-late:${token}`, 'EX', 300, 'NX');

    const res = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': 'key-already-booked' },
      payload: { seatId: bookedSeat, userId: 'user-late', holdToken: token },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: ErrorCode.SEAT_ALREADY_BOOKED });
    expect(pool.bookings.size).toBe(0);
  });

  it('handles concurrent 23505 idempotency_key race gracefully on matching and conflicting payloads', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const sharedKey = 'race-key-001';
    const winnerBookingId = randomUUID();
    const winnerPaymentIntentId = 'pi_demo_winner';

    pool.simulateInsertRaceOnNextInsert = () => {
      pool.bookings.set(winnerBookingId, {
        id: winnerBookingId,
        event_id: eventId,
        seat_id: seatA1,
        user_id: 'user-alice',
        hold_token: hold.holdToken,
        idempotency_key: sharedKey,
        payment_intent_id: winnerPaymentIntentId,
        amount_cents: 7500,
        status: 'PENDING',
        created_at: new Date('2027-01-10T10:05:00.000Z'),
        confirmed_at: null,
      });
    };

    const replayRaceRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': sharedKey },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
    });
    expect(replayRaceRes.statusCode).toBe(200);
    expect(replayRaceRes.json<CheckoutResponse>()).toMatchObject({
      bookingId: winnerBookingId,
      paymentIntentId: winnerPaymentIntentId,
      amountCents: 7500,
    });
    expect(createPaymentIntentSpy).not.toHaveBeenCalled();

    // Conflicting 23505 race returns 409 IDEMPOTENCY_KEY_CONFLICT
    const hold2 = await holdSeat(seatA2, 'user-bob');
    const conflictKey = 'race-key-conflict';
    pool.simulateInsertRaceOnNextInsert = () => {
      pool.bookings.set(randomUUID(), {
        id: randomUUID(),
        event_id: eventId,
        seat_id: seatA1,
        user_id: 'user-alice',
        hold_token: hold.holdToken,
        idempotency_key: conflictKey,
        payment_intent_id: 'pi_demo_other',
        amount_cents: 7500,
        status: 'PENDING',
        created_at: new Date('2027-01-10T10:06:00.000Z'),
        confirmed_at: null,
      });
    };

    const conflictRaceRes = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': conflictKey },
      payload: { seatId: seatA2, userId: 'user-bob', holdToken: hold2.holdToken },
    });
    expect(conflictRaceRes.statusCode).toBe(409);
    expect(conflictRaceRes.json()).toMatchObject({ code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT });
  });

  it('GET /api/bookings?userId=... returns bookings newest-first and rejects missing userId with 400', async () => {
    const missingRes = await app.inject({ method: 'GET', url: '/api/bookings' });
    expect(missingRes.statusCode).toBe(400);

    const blankRes = await app.inject({ method: 'GET', url: '/api/bookings?userId=%20%20' });
    expect(blankRes.statusCode).toBe(400);

    const hold1 = await holdSeat(seatA1, 'user-alice');
    const hold2 = await holdSeat(seatA2, 'user-alice');

    const checkout1 = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': 'list-key-1' },
      payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold1.holdToken },
    });
    const checkout2 = await app.inject({
      method: 'POST',
      url: '/api/bookings/checkout',
      headers: { 'idempotency-key': 'list-key-2' },
      payload: { seatId: seatA2, userId: 'user-alice', holdToken: hold2.holdToken },
    });
    expect(checkout1.statusCode).toBe(201);
    expect(checkout2.statusCode).toBe(201);

    const b1 = checkout1.json<CheckoutResponse>();
    const b2 = checkout2.json<CheckoutResponse>();

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/bookings?userId=user-alice',
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain('holdToken');
    expect(listRes.body).not.toContain('idempotencyKey');

    const bookings = listRes.json<BookingDTO[]>();
    expect(bookings).toHaveLength(2);
    expect(bookings[0]).toMatchObject({
      id: b2.bookingId,
      eventId,
      eventTitle: 'Distributed Systems Live',
      venue: 'Hall B',
      seatId: seatA2,
      seatLabel: 'A2',
      userId: 'user-alice',
      paymentIntentId: b2.paymentIntentId,
      amountCents: 7500,
      status: 'PENDING',
      confirmedAt: null,
    });
    expect(bookings[1]).toMatchObject({
      id: b1.bookingId,
      seatId: seatA1,
      seatLabel: 'A1',
      paymentIntentId: b1.paymentIntentId,
      status: 'PENDING',
    });
  });

  it('Stripe replay on cache miss calls retrievePaymentIntentClientSecret, caches result, and returns 502 if unavailable', async () => {
    const hold = await holdSeat(seatA1, 'user-alice');
    const bookingId = randomUUID();
    const idempotencyKey = 'stripe-cache-miss-key';
    const existingPaymentIntentId = 'pi_stripe_existing_123';

    pool.bookings.set(bookingId, {
      id: bookingId,
      event_id: eventId,
      seat_id: seatA1,
      user_id: 'user-alice',
      hold_token: hold.holdToken,
      idempotency_key: idempotencyKey,
      payment_intent_id: existingPaymentIntentId,
      amount_cents: 7500,
      status: 'PENDING',
      created_at: new Date('2027-01-10T10:05:00.000Z'),
      confirmed_at: null,
    });

    const stripeCreateSpy = vi.fn<PaymentService['createPaymentIntent']>();
    const stripeRetrieveSpy = vi
      .fn<NonNullable<PaymentService['retrievePaymentIntentClientSecret']>>()
      .mockResolvedValueOnce('cs_stripe_retrieved_123');

    const stripeApp = await buildApp({
      pool,
      redis,
      createSubscriberRedis: () => new FakeSubscriber(),
      env: loadEnv({
        HOLD_TTL_SECONDS: '300',
        PAYMENT_MODE: 'stripe',
        STRIPE_SECRET_KEY: 'sk_test_fake',
        STRIPE_WEBHOOK_SECRET: 'whsec_test_fake',
      }),
      paymentService: {
        mode: 'stripe',
        createPaymentIntent: stripeCreateSpy,
        retrievePaymentIntentClientSecret: stripeRetrieveSpy,
        verifyWebhookEvent: () => {
          throw new Error('Not used in checkout test');
        },
      },
    });

    try {
      const replayRes = await stripeApp.inject({
        method: 'POST',
        url: '/api/bookings/checkout',
        headers: { 'idempotency-key': idempotencyKey },
        payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
      });
      expect(replayRes.statusCode).toBe(200);
      expect(replayRes.json<CheckoutResponse>()).toMatchObject({
        bookingId,
        paymentIntentId: existingPaymentIntentId,
        clientSecret: 'cs_stripe_retrieved_123',
        paymentMode: 'stripe',
        amountCents: 7500,
      });
      expect(stripeCreateSpy).not.toHaveBeenCalled();
      expect(stripeRetrieveSpy).toHaveBeenCalledTimes(1);
      expect(stripeRetrieveSpy).toHaveBeenCalledWith(existingPaymentIntentId);

      // Second replay hits in-process cache without calling Stripe retrieve again.
      const secondReplayRes = await stripeApp.inject({
        method: 'POST',
        url: '/api/bookings/checkout',
        headers: { 'idempotency-key': idempotencyKey },
        payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
      });
      expect(secondReplayRes.statusCode).toBe(200);
      expect(secondReplayRes.json<CheckoutResponse>().clientSecret).toBe('cs_stripe_retrieved_123');
      expect(stripeRetrieveSpy).toHaveBeenCalledTimes(1);

      // Separate uncached booking whose Stripe client_secret is unavailable returns 502 instead of ''.
      const missingSecretKey = 'stripe-cache-miss-null';
      const missingSecretBookingId = randomUUID();
      const missingPiId = 'pi_stripe_missing_secret';
      pool.bookings.set(missingSecretBookingId, {
        id: missingSecretBookingId,
        event_id: eventId,
        seat_id: seatA1,
        user_id: 'user-alice',
        hold_token: hold.holdToken,
        idempotency_key: missingSecretKey,
        payment_intent_id: missingPiId,
        amount_cents: 7500,
        status: 'PENDING',
        created_at: new Date('2027-01-10T10:06:00.000Z'),
        confirmed_at: null,
      });
      stripeRetrieveSpy.mockResolvedValueOnce(null);

      const failRes = await stripeApp.inject({
        method: 'POST',
        url: '/api/bookings/checkout',
        headers: { 'idempotency-key': missingSecretKey },
        payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold.holdToken },
      });
      expect(failRes.statusCode).toBe(502);
      expect(failRes.json()).toMatchObject({ code: 'PAYMENT_INTENT_SECRET_UNAVAILABLE' });
      expect(stripeRetrieveSpy).toHaveBeenCalledWith(missingPiId);
    } finally {
      await stripeApp.close();
    }
  });

  it('never pairs a winning persistedPaymentIntentId with a different intent clientSecret', async () => {
    const hold1 = await holdSeat(seatA1, 'user-alice');
    const hold2 = await holdSeat(seatA2, 'user-bob');

    const stripeCreateSpy = vi
      .fn<PaymentService['createPaymentIntent']>()
      .mockResolvedValueOnce({
        paymentIntentId: 'pi_stripe_loser_1',
        clientSecret: 'cs_stripe_loser_1',
        paymentMode: 'stripe',
      })
      .mockResolvedValueOnce({
        paymentIntentId: 'pi_stripe_loser_2',
        clientSecret: 'cs_stripe_loser_2',
        paymentMode: 'stripe',
      });
    const stripeRetrieveSpy = vi
      .fn<NonNullable<PaymentService['retrievePaymentIntentClientSecret']>>()
      .mockResolvedValueOnce('cs_stripe_winner_1')
      .mockResolvedValueOnce(null);

    const stripeApp = await buildApp({
      pool,
      redis,
      createSubscriberRedis: () => new FakeSubscriber(),
      env: loadEnv({
        HOLD_TTL_SECONDS: '300',
        PAYMENT_MODE: 'stripe',
        STRIPE_SECRET_KEY: 'sk_test_fake',
        STRIPE_WEBHOOK_SECRET: 'whsec_test_fake',
      }),
      paymentService: {
        mode: 'stripe',
        createPaymentIntent: stripeCreateSpy,
        retrievePaymentIntentClientSecret: stripeRetrieveSpy,
        verifyWebhookEvent: () => {
          throw new Error('Not used in checkout test');
        },
      },
    });

    try {
      // Case 1: Concurrent winner persisted pi_stripe_winner_1 -> retrieve its exact secret.
      pool.onBeforeUpdatePaymentIntent = (booking) => {
        booking.payment_intent_id = 'pi_stripe_winner_1';
      };

      const res1 = await stripeApp.inject({
        method: 'POST',
        url: '/api/bookings/checkout',
        headers: { 'idempotency-key': 'winner-mismatch-1' },
        payload: { seatId: seatA1, userId: 'user-alice', holdToken: hold1.holdToken },
      });
      expect(res1.statusCode).toBe(201);
      expect(res1.json<CheckoutResponse>()).toMatchObject({
        paymentIntentId: 'pi_stripe_winner_1',
        clientSecret: 'cs_stripe_winner_1',
      });
      expect(stripeRetrieveSpy).toHaveBeenCalledWith('pi_stripe_winner_1');

      // Case 2: Winner secret cannot be retrieved -> fail with 502 instead of falling back to cs_stripe_loser_2.
      pool.onBeforeUpdatePaymentIntent = (booking) => {
        booking.payment_intent_id = 'pi_stripe_winner_2';
      };

      const res2 = await stripeApp.inject({
        method: 'POST',
        url: '/api/bookings/checkout',
        headers: { 'idempotency-key': 'winner-mismatch-2' },
        payload: { seatId: seatA2, userId: 'user-bob', holdToken: hold2.holdToken },
      });
      expect(res2.statusCode).toBe(502);
      expect(res2.json()).toMatchObject({ code: 'PAYMENT_INTENT_SECRET_UNAVAILABLE' });
      expect(res2.body).not.toContain('cs_stripe_loser_2');
      expect(stripeRetrieveSpy).toHaveBeenCalledWith('pi_stripe_winner_2');
    } finally {
      await stripeApp.close();
    }
  });
});
