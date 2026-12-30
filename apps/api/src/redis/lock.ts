import { randomUUID } from 'node:crypto';

export const HOLD_EXPIRIES_KEY = 'seat:hold:expiries';
const DEFAULT_HOLD_TTL_SECONDS = 300;
const SWEEP_BATCH_SIZE = 100;

/**
 * Atomically releases a seat lock only when the stored owner+token matches ARGV[1].
 * Prevents ABA deletion when a stale caller attempts to unlock a newer holder's lock.
 */
export const RELEASE_HOLD_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`.trim();

/**
 * Atomically reconciles a candidate expiry ZSET entry against its live lock key so RTT or
 * clock skew never permanently drops an expiry broadcast:
 * - Absent key: removes the entry and returns 1 (or 0 if already claimed concurrently).
 * - Different value (seat re-held): removes the stale entry and returns 0.
 * - Same value (lock not yet expired in Redis): keeps the entry for the next sweep tick and returns 0.
 */
export const SWEEP_EXPIRED_HOLDS_LUA = `
local val = redis.call("GET", KEYS[2])
if not val then
  return redis.call("ZREM", KEYS[1], ARGV[1])
elseif val ~= ARGV[2] then
  redis.call("ZREM", KEYS[1], ARGV[1])
  return 0
else
  return 0
end
`.trim();

export interface RedisPipelineLike {
  pttl(key: string): unknown;
  exec(): Promise<[Error | null, unknown][] | null>;
}

export interface RedisLike {
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    condition: 'NX',
  ): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
  ttl(key: string): Promise<number>;
  pttl(key: string): Promise<number>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  zadd(key: string, score: number, member: string): Promise<number | string>;
  zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    limit: 'LIMIT',
    offset: number,
    count: number,
  ): Promise<string[]>;
  zrem(key: string, ...members: string[]): Promise<number>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  pipeline(): RedisPipelineLike;
}

export type AcquireSeatHoldResult =
  | {
      acquired: true;
      holdToken: string;
      expiresAt: string;
      ttlSeconds: number;
    }
  | {
      acquired: false;
      ttlSeconds: number;
    };

export interface SeatHoldInfo {
  userId: string;
  holdToken: string;
  ttlSeconds: number;
  expiresAt: string;
}

export interface PublicSeatHold {
  userId: string;
  expiresAt: string;
}

/** Builds the Redis key storing an active seat lock value. */
export function seatHoldKey(seatId: string): string {
  return `seat:hold:${seatId}`;
}

function buildHoldValue(userId: string, holdToken: string): string {
  return `${userId}:${holdToken}`;
}

function parseHoldValue(raw: string): { userId: string; holdToken: string } | null {
  const separatorIndex = raw.lastIndexOf(':');
  if (separatorIndex <= 0 || separatorIndex >= raw.length - 1) {
    return null;
  }
  return {
    userId: raw.slice(0, separatorIndex),
    holdToken: raw.slice(separatorIndex + 1),
  };
}

function buildExpiryMember(
  eventId: string,
  seatId: string,
  userId: string,
  holdToken: string,
): string {
  return `${eventId}:${seatId}:${userId}:${holdToken}`;
}

function parseExpiryMember(member: string): {
  eventId: string;
  seatId: string;
  userId: string;
  holdToken: string;
} | null {
  const firstColon = member.indexOf(':');
  if (firstColon <= 0) {
    return null;
  }
  const secondColon = member.indexOf(':', firstColon + 1);
  if (secondColon <= firstColon + 1) {
    return null;
  }
  const lastColon = member.lastIndexOf(':');
  if (lastColon <= secondColon + 1 || lastColon >= member.length - 1) {
    return null;
  }
  return {
    eventId: member.slice(0, firstColon),
    seatId: member.slice(firstColon + 1, secondColon),
    userId: member.slice(secondColon + 1, lastColon),
    holdToken: member.slice(lastColon + 1),
  };
}

/** Atomically acquires a time-bounded seat hold using SET NX EX and records expiry in a ZSET. */
export async function acquireSeatHold(
  redis: RedisLike,
  params: { eventId: string; seatId: string; userId: string; ttlSeconds?: number },
): Promise<AcquireSeatHoldResult> {
  const ttlSeconds = params.ttlSeconds ?? DEFAULT_HOLD_TTL_SECONDS;
  const key = seatHoldKey(params.seatId);
  const holdToken = randomUUID();
  const expiresAtMs = Date.now() + ttlSeconds * 1000;
  const value = buildHoldValue(params.userId, holdToken);

  const result = await redis.set(key, value, 'EX', ttlSeconds, 'NX');
  if (result === 'OK') {
    const member = buildExpiryMember(params.eventId, params.seatId, params.userId, holdToken);
    await redis.zadd(HOLD_EXPIRIES_KEY, expiresAtMs, member);
    return {
      acquired: true,
      holdToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds,
    };
  }

  const remainingTtl = await redis.ttl(key);
  return {
    acquired: false,
    ttlSeconds: remainingTtl >= 1 ? remainingTtl : 1,
  };
}

/** Releases a seat hold via Lua compare-and-delete so stale tokens cannot delete newer holds. */
export async function releaseSeatHold(
  redis: RedisLike,
  params: { eventId: string; seatId: string; userId: string; holdToken: string },
): Promise<boolean> {
  const key = seatHoldKey(params.seatId);
  const expectedValue = buildHoldValue(params.userId, params.holdToken);
  const deleted = await redis.eval(RELEASE_HOLD_LUA, 1, key, expectedValue);

  if (Number(deleted) !== 1) {
    return false;
  }

  const member = buildExpiryMember(params.eventId, params.seatId, params.userId, params.holdToken);
  await redis.zrem(HOLD_EXPIRIES_KEY, member);
  return true;
}

/** Reads full hold metadata (including holdToken) for server-side validation only. */
export async function getSeatHold(redis: RedisLike, seatId: string): Promise<SeatHoldInfo | null> {
  const key = seatHoldKey(seatId);
  const raw = await redis.get(key);
  if (raw === null) {
    return null;
  }

  const parsed = parseHoldValue(raw);
  if (!parsed) {
    return null;
  }

  const pttl = await redis.pttl(key);
  if (pttl <= 0) {
    return null;
  }

  return {
    userId: parsed.userId,
    holdToken: parsed.holdToken,
    ttlSeconds: Math.max(1, Math.ceil(pttl / 1000)),
    expiresAt: new Date(Date.now() + pttl).toISOString(),
  };
}

/** Merges live seat holds via MGET + pipelined PTTL, intentionally omitting holdToken. */
export async function getEventHolds(
  redis: RedisLike,
  seatIds: string[],
): Promise<Map<string, PublicSeatHold>> {
  const holds = new Map<string, PublicSeatHold>();
  if (seatIds.length === 0) {
    return holds;
  }

  const keys = seatIds.map(seatHoldKey);
  const values = await redis.mget(...keys);

  const candidates: Array<{ seatId: string; key: string; userId: string }> = [];
  for (let i = 0; i < seatIds.length; i += 1) {
    const raw = values[i];
    if (raw === null) {
      continue;
    }
    const parsed = parseHoldValue(raw);
    if (!parsed) {
      continue;
    }
    candidates.push({ seatId: seatIds[i], key: keys[i], userId: parsed.userId });
  }

  if (candidates.length === 0) {
    return holds;
  }

  const pipeline = redis.pipeline();
  for (const candidate of candidates) {
    pipeline.pttl(candidate.key);
  }
  const results = await pipeline.exec();
  if (!results) {
    return holds;
  }

  const nowMs = Date.now();
  for (let i = 0; i < candidates.length; i += 1) {
    const row = results[i];
    if (!row) {
      continue;
    }
    const [err, pttl] = row;
    if (err !== null || typeof pttl !== 'number' || pttl <= 0) {
      continue;
    }
    holds.set(candidates[i].seatId, {
      userId: candidates[i].userId,
      expiresAt: new Date(nowMs + pttl).toISOString(),
    });
  }

  return holds;
}

/**
 * Reconciles due entries in the expiry ZSET using SWEEP_EXPIRED_HOLDS_LUA so concurrent API
 * instances never double-emit, stale entries for re-held seats are pruned, and still-active
 * holds experiencing RTT or clock skew stay queued until Redis actually expires their key.
 */
export async function sweepExpiredHolds(
  redis: RedisLike,
  nowMs: number = Date.now(),
): Promise<Array<{ eventId: string; seatId: string }>> {
  const members = await redis.zrangebyscore(
    HOLD_EXPIRIES_KEY,
    0,
    nowMs,
    'LIMIT',
    0,
    SWEEP_BATCH_SIZE,
  );
  const expired: Array<{ eventId: string; seatId: string }> = [];

  for (const member of members) {
    const parsed = parseExpiryMember(member);
    if (!parsed) {
      await redis.zrem(HOLD_EXPIRIES_KEY, member);
      continue;
    }
    const expectedValue = buildHoldValue(parsed.userId, parsed.holdToken);
    const claimed = await redis.eval(
      SWEEP_EXPIRED_HOLDS_LUA,
      2,
      HOLD_EXPIRIES_KEY,
      seatHoldKey(parsed.seatId),
      member,
      expectedValue,
    );
    if (Number(claimed) === 1) {
      expired.push({ eventId: parsed.eventId, seatId: parsed.seatId });
    }
  }

  return expired;
}
