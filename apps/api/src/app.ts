import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppEnv } from './config/env.js';
import type { RedisLike } from './redis/lock.js';
import type { RedisPublisherLike } from './redis/pubsub.js';
import { registerBookingRoutes } from './routes/bookings.js';
import { registerDemoRoutes } from './routes/demo.js';
import { registerEventRoutes } from './routes/events.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerHoldRoutes } from './routes/holds.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { type PaymentService, createPaymentService } from './services/payment.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }

  interface FastifyInstance {
    seatEventCache: Map<string, string>;
  }
}

export interface QueryResultLike<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount: number | null;
}

export interface PoolClientLike {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResultLike<Row>>;
  release(err?: Error | boolean): void;
}

export interface PoolLike {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResultLike<Row>>;
  connect?(): Promise<PoolClientLike>;
}

export interface RedisAppClient extends RedisLike, RedisPublisherLike {
  ping(): Promise<string>;
}

export interface RedisSubscriberLike {
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'message', listener: (channel: string, message: string) => void): unknown;
  quit(): Promise<unknown>;
}

export interface AppDeps {
  pool: PoolLike;
  redis: RedisAppClient;
  createSubscriberRedis: () => RedisSubscriberLike;
  env: AppEnv;
  paymentService?: PaymentService;
  sseHeartbeatMs?: number;
  logger?: boolean;
  onClose?: Array<() => Promise<void> | void>;
}

function parseCorsOrigin(corsOrigin: string): boolean | string[] {
  if (corsOrigin === '*') {
    return true;
  }
  return corsOrigin
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin.length > 0);
}

/** Builds a Fastify application instance with injected DB, Redis, and SSE dependencies. */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const paymentService = deps.paymentService ?? createPaymentService(deps.env);
  const app = Fastify({ logger: deps.logger ?? false });
  const seatEventCache = new Map<string, string>();
  app.decorate('seatEventCache', seatEventCache);

  await app.register(cors, {
    origin: parseCorsOrigin(deps.env.CORS_ORIGIN),
    credentials: true,
  });

  // Preserve the exact wire JSON bytes for webhook signature verification (e.g., Stripe / HMAC).
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    request.rawBody = rawBuffer;

    if (rawBuffer.length === 0) {
      done(null, undefined);
      return;
    }

    try {
      done(null, JSON.parse(rawBuffer.toString('utf8')));
    } catch (error) {
      const parseError = error as Error & { statusCode?: number };
      parseError.statusCode = 400;
      done(parseError, undefined);
    }
  });

  if (deps.onClose) {
    for (const hook of deps.onClose) {
      app.addHook('onClose', async () => {
        await hook();
      });
    }
  }

  registerHealthRoutes(app, { pool: deps.pool, redis: deps.redis });
  registerEventRoutes(app, {
    pool: deps.pool,
    redis: deps.redis,
    createSubscriberRedis: deps.createSubscriberRedis,
    seatEventCache,
    sseHeartbeatMs: deps.sseHeartbeatMs,
  });
  registerHoldRoutes(app, {
    pool: deps.pool,
    redis: deps.redis,
    env: deps.env,
    seatEventCache,
  });
  registerBookingRoutes(app, {
    pool: deps.pool,
    redis: deps.redis,
    paymentService,
  });
  registerWebhookRoutes(app, {
    pool: deps.pool,
    redis: deps.redis,
    paymentService,
  });
  registerDemoRoutes(app, {
    pool: deps.pool,
    redis: deps.redis,
    env: deps.env,
  });

  return app;
}
