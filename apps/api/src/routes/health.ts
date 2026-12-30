import type { FastifyInstance } from 'fastify';
import type { PoolLike, RedisAppClient } from '../app.js';

export interface HealthRouteDeps {
  pool: PoolLike;
  redis: RedisAppClient;
}

/** Registers GET /healthz checking live PostgreSQL and Redis connectivity. */
export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  const { pool, redis } = deps;

  app.get('/healthz', async (_request, reply) => {
    const [pgResult, redisResult] = await Promise.allSettled([
      pool.query('SELECT 1'),
      redis.ping(),
    ]);

    const postgresOk = pgResult.status === 'fulfilled';
    const redisOk = redisResult.status === 'fulfilled' && redisResult.value === 'PONG';
    const healthy = postgresOk && redisOk;

    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'error',
      postgres: postgresOk ? 'ok' : 'error',
      redis: redisOk ? 'ok' : 'error',
    });
  });
}
