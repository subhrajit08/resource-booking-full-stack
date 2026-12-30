import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { type AppEnv, loadEnv } from './config/env.js';
import { createPool } from './db/pool.js';
import { createRedisClient } from './redis/client.js';
import { type RedisLike, sweepExpiredHolds } from './redis/lock.js';
import { type RedisPublisherLike, publishSeatEvent } from './redis/pubsub.js';
import { createPaymentService } from './services/payment.js';

const DEFAULT_SWEEP_INTERVAL_MS = 2000;

export type SweepErrorLogger = (
  err: unknown,
  message: string,
  context?: Record<string, unknown>,
) => void;

/** Sweeps expired holds and publishes SEAT_RELEASED per item so one failure does not drop the batch. */
export async function sweepAndPublishExpiredHolds(
  redis: RedisLike & RedisPublisherLike,
  logError: SweepErrorLogger,
  nowMs: number = Date.now(),
): Promise<void> {
  const expired = await sweepExpiredHolds(redis, nowMs);
  for (const item of expired) {
    try {
      await publishSeatEvent(redis, item.eventId, {
        type: 'SEAT_RELEASED',
        eventId: item.eventId,
        seatId: item.seatId,
      });
    } catch (err) {
      logError(err, 'Failed to publish SEAT_RELEASED during expiry sweep', item);
    }
  }
}

export interface StartServerOptions {
  env?: AppEnv;
  sweepIntervalMs?: number;
}

/** Boots the Fastify API server, expiry sweeper loop, and graceful shutdown hooks. */
export async function startServer(options: StartServerOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? loadEnv();
  const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  // Validate payment credentials before opening Postgres or Redis connections.
  const paymentService = createPaymentService(env);

  const pool = createPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);

  let logger: FastifyBaseLogger | undefined;
  let sweepInFlight: Promise<void> | undefined;
  let closing = false;

  const logError = (err: unknown, message: string): void => {
    if (logger) {
      logger.error({ err }, message);
    } else {
      console.error(message, err);
    }
  };

  pool.on('error', (err) => {
    logError(err, 'Unexpected idle PostgreSQL pool error');
  });

  redis.on('error', (err) => {
    logError(err, 'Redis client error');
  });

  let sweepTimer: NodeJS.Timeout | undefined;

  const app = await buildApp({
    pool,
    redis,
    createSubscriberRedis: () => {
      const subscriber = createRedisClient(env.REDIS_URL);
      subscriber.on('error', (err) => {
        logError(err, 'Redis subscriber client error');
      });
      return subscriber;
    },
    env,
    paymentService,
    logger: true,
    onClose: [
      async () => {
        closing = true;
        if (sweepTimer !== undefined) {
          clearInterval(sweepTimer);
          sweepTimer = undefined;
        }
        if (sweepInFlight) {
          await sweepInFlight;
        }
        try {
          await redis.quit();
        } catch (err) {
          logError(err, 'Failed to close Redis client cleanly');
        }
        await pool.end();
      },
    ],
  });

  logger = app.log;

  // Warm seat -> event mapping so initial concurrent hold races stay off PostgreSQL.
  try {
    const seatsResult = await pool.query<{ id: string; event_id: string }>(
      'SELECT id, event_id FROM seats',
    );
    for (const row of seatsResult.rows) {
      app.seatEventCache.set(row.id, row.event_id);
    }
  } catch (err) {
    app.log.warn({ err }, 'Skipping seat cache warm-up');
  }

  const runSweep = async (): Promise<void> => {
    if (closing || sweepInFlight) {
      return;
    }

    sweepInFlight = (async () => {
      try {
        await sweepAndPublishExpiredHolds(
          redis,
          (err, message, context) => app.log.error({ err, ...context }, message),
          Date.now(),
        );
      } catch (err) {
        app.log.error({ err }, 'Expired hold sweep failed');
      } finally {
        sweepInFlight = undefined;
      }
    })();

    await sweepInFlight;
  };

  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
  } catch (err) {
    await app.close();
    throw err;
  }

  sweepTimer = setInterval(() => {
    void runSweep();
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  return app;
}
