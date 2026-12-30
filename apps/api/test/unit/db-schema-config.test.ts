import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { listMigrationFiles, runMigrations } from '../../src/db/migrate.js';
import { DEMO_EVENTS, generateSeatsForEvent } from '../../src/db/seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../../migrations');

describe('loadEnv', () => {
  it('parses valid local defaults', () => {
    const env = loadEnv({});

    expect(env.PORT).toBe(4000);
    expect(env.HOLD_TTL_SECONDS).toBe(300);
    expect(env.PAYMENT_MODE).toBe('demo');
    expect(env.DATABASE_URL).toContain('postgresql://');
    expect(env.REDIS_URL).toContain('redis://');
    expect(env.CORS_ORIGIN).toBe('http://localhost:3000');
    expect(env.DEMO_WEBHOOK_SECRET.length).toBeGreaterThan(0);
    expect(env.ALLOW_DEMO_SIMULATION).toBe(true);
    expect(env.ALLOW_DEMO_RESET).toBe(true);
    expect(env.STRIPE_SECRET_KEY).toBeUndefined();
    expect(env.STRIPE_WEBHOOK_SECRET).toBeUndefined();
  });

  it('parses explicit overrides including boolean flags and stripe settings', () => {
    const env = loadEnv({
      PORT: '8080',
      DATABASE_URL: 'postgresql://user:pass@db:5432/app',
      REDIS_URL: 'redis://cache:6379',
      CORS_ORIGIN: 'https://app.example.com,http://localhost:3000',
      HOLD_TTL_SECONDS: '180',
      PAYMENT_MODE: 'stripe',
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_WEBHOOK_SECRET: 'whsec_123',
      DEMO_WEBHOOK_SECRET: 'custom_secret',
      ALLOW_DEMO_SIMULATION: 'false',
      ALLOW_DEMO_RESET: 'false',
    });

    expect(env.PORT).toBe(8080);
    expect(env.DATABASE_URL).toBe('postgresql://user:pass@db:5432/app');
    expect(env.REDIS_URL).toBe('redis://cache:6379');
    expect(env.CORS_ORIGIN).toBe('https://app.example.com,http://localhost:3000');
    expect(env.HOLD_TTL_SECONDS).toBe(180);
    expect(env.PAYMENT_MODE).toBe('stripe');
    expect(env.STRIPE_SECRET_KEY).toBe('sk_test_123');
    expect(env.STRIPE_WEBHOOK_SECRET).toBe('whsec_123');
    expect(env.DEMO_WEBHOOK_SECRET).toBe('custom_secret');
    expect(env.ALLOW_DEMO_SIMULATION).toBe(false);
    expect(env.ALLOW_DEMO_RESET).toBe(false);
  });

  it('treats blank optional Stripe keys as undefined', () => {
    const env = loadEnv({
      STRIPE_SECRET_KEY: '   ',
      STRIPE_WEBHOOK_SECRET: '',
    });

    expect(env.STRIPE_SECRET_KEY).toBeUndefined();
    expect(env.STRIPE_WEBHOOK_SECRET).toBeUndefined();
  });

  it('rejects invalid PAYMENT_MODE', () => {
    expect(() => loadEnv({ PAYMENT_MODE: 'paypal' })).toThrow(/PAYMENT_MODE/);
  });

  it('rejects non-positive HOLD_TTL_SECONDS', () => {
    expect(() => loadEnv({ HOLD_TTL_SECONDS: '0' })).toThrow(/HOLD_TTL_SECONDS/);
    expect(() => loadEnv({ HOLD_TTL_SECONDS: '-15' })).toThrow(/HOLD_TTL_SECONDS/);
  });

  it('rejects invalid boolean values for demo flags', () => {
    expect(() => loadEnv({ ALLOW_DEMO_SIMULATION: 'yes' })).toThrow(/ALLOW_DEMO_SIMULATION/);
    expect(() => loadEnv({ ALLOW_DEMO_RESET: '1' })).toThrow(/ALLOW_DEMO_RESET/);
  });
});

describe('DEMO_EVENTS and generateSeatsForEvent', () => {
  it('defines two deterministic demo events with 8x10 seat grids', () => {
    expect(DEMO_EVENTS).toHaveLength(2);
    expect(DEMO_EVENTS[0]).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      title: 'System Design Live Summit',
      priceCents: 4900,
      rowsCount: 8,
      colsCount: 10,
    });
    expect(DEMO_EVENTS[1]).toMatchObject({
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Coldplay World Tour — Floor A',
      priceCents: 12900,
      rowsCount: 8,
      colsCount: 10,
    });
  });

  it('generates 80 seats A1..H10 with contiguous rowIndex (0..7) and colIndex (0..9)', () => {
    const eventId = DEMO_EVENTS[0].id;
    const seats = generateSeatsForEvent(eventId, 8, 10);

    expect(seats).toHaveLength(80);
    expect(seats[0]).toEqual({
      eventId,
      seatLabel: 'A1',
      rowIndex: 0,
      colIndex: 0,
    });
    expect(seats[9]).toEqual({
      eventId,
      seatLabel: 'A10',
      rowIndex: 0,
      colIndex: 9,
    });
    expect(seats[70]).toEqual({
      eventId,
      seatLabel: 'H1',
      rowIndex: 7,
      colIndex: 0,
    });
    expect(seats[79]).toEqual({
      eventId,
      seatLabel: 'H10',
      rowIndex: 7,
      colIndex: 9,
    });

    const uniqueLabels = new Set(seats.map((seat) => seat.seatLabel));
    expect(uniqueLabels.size).toBe(80);

    const uniqueRowIndices = new Set(seats.map((seat) => seat.rowIndex));
    expect([...uniqueRowIndices].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    const uniqueColIndices = new Set(seats.map((seat) => seat.colIndex));
    expect([...uniqueColIndices].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('rejects non-positive or >26 rows/cols bounds', () => {
    expect(() => generateSeatsForEvent(DEMO_EVENTS[0].id, 0, 10)).toThrow();
    expect(() => generateSeatsForEvent(DEMO_EVENTS[0].id, 8, 0)).toThrow();
    expect(() => generateSeatsForEvent(DEMO_EVENTS[0].id, 27, 10)).toThrow();
  });
});

describe('migrations', () => {
  it('lists 001_init.sql in sorted order', async () => {
    const files = await listMigrationFiles(migrationsDir);
    expect(files).toEqual(['001_init.sql']);
    expect([...files].sort()).toEqual(files);
  });

  it('includes schema tables, partial unique index uq_bookings_confirmed_seat, and processed_webhooks', async () => {
    const sql = await readFile(path.join(migrationsDir, '001_init.sql'), 'utf8');

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS schema_migrations/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS events/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS seats/i);
    expect(sql).toMatch(/UNIQUE\s*\(\s*event_id\s*,\s*seat_label\s*\)/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_seats_event_order\s+ON seats\s*\(\s*event_id\s*,\s*row_index\s*,\s*col_index\s*\)/is);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS bookings/i);
    expect(sql).toMatch(/idempotency_key\s+TEXT\s+NOT NULL\s+UNIQUE/i);
    expect(sql).toMatch(/payment_intent_id\s+TEXT\s+UNIQUE/i);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_bookings_confirmed_seat\s+ON bookings\s*\(\s*seat_id\s*\)\s+WHERE\s+status\s*=\s*'CONFIRMED'/is);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS processed_webhooks/i);
  });

  it('acquires and releases pg_advisory_lock around migrations and uses ON CONFLICT DO NOTHING', async () => {
    const events: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        events.push({ sql, params });
        if (sql.includes('SELECT filename FROM schema_migrations')) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: vi.fn(() => {
        events.push({ sql: '__RELEASE__' });
      }),
    } as unknown as PoolClient;

    const pool = {
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    const applied = await runMigrations(pool, migrationsDir);

    expect(applied).toEqual(['001_init.sql']);
    expect(events[0]?.sql).toBe('SELECT pg_advisory_lock(839201445)');
    const insertEvent = events.find((event) =>
      event.sql.includes('INSERT INTO schema_migrations'),
    );
    expect(insertEvent?.sql).toMatch(/ON CONFLICT \(filename\) DO NOTHING/i);
    expect(insertEvent?.params).toEqual(['001_init.sql']);

    const commitIndex = events.findIndex((event) => event.sql === 'COMMIT');
    const unlockIndex = events.findIndex(
      (event) => event.sql === 'SELECT pg_advisory_unlock(839201445)',
    );
    const releaseIndex = events.findIndex((event) => event.sql === '__RELEASE__');

    expect(commitIndex).toBeGreaterThan(0);
    expect(unlockIndex).toBeGreaterThan(commitIndex);
    expect(releaseIndex).toBe(unlockIndex + 1);
  });

  it('rolls back and still releases pg_advisory_lock when a migration fails', async () => {
    const events: string[] = [];
    const migrationError = new Error('boom migration failure');
    let insideTransaction = false;

    const client = {
      query: vi.fn(async (sql: string) => {
        events.push(sql);
        if (sql.includes('SELECT filename FROM schema_migrations')) {
          return { rows: [] };
        }
        if (sql === 'BEGIN') {
          insideTransaction = true;
          return { rows: [] };
        }
        if (insideTransaction && sql !== 'ROLLBACK') {
          insideTransaction = false;
          throw migrationError;
        }
        return { rows: [] };
      }),
      release: vi.fn(() => {
        events.push('__RELEASE__');
      }),
    } as unknown as PoolClient;

    const pool = {
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await expect(runMigrations(pool, migrationsDir)).rejects.toThrow(migrationError);

    expect(events[0]).toBe('SELECT pg_advisory_lock(839201445)');
    const rollbackIndex = events.indexOf('ROLLBACK');
    const unlockIndex = events.indexOf('SELECT pg_advisory_unlock(839201445)');
    const releaseIndex = events.indexOf('__RELEASE__');

    expect(rollbackIndex).toBeGreaterThan(0);
    expect(unlockIndex).toBeGreaterThan(rollbackIndex);
    expect(releaseIndex).toBe(unlockIndex + 1);
  });
});
