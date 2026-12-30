import { Redis } from 'ioredis';

/** Creates an ioredis client configured for both lock commands and Pub/Sub connections. */
export function createRedisClient(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: false,
    retryStrategy: (times) => Math.min(times * 100, 2000),
  });
}
