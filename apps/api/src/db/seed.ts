import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';

export interface DemoEventSeed {
  id: string;
  title: string;
  description: string;
  venue: string;
  startsAt: string;
  priceCents: number;
  rowsCount: number;
  colsCount: number;
}

export interface SeatSeed {
  eventId: string;
  seatLabel: string;
  rowIndex: number;
  colIndex: number;
}

export interface SeedResult {
  eventsSeeded: number;
  seatsSeeded: number;
}

export const DEMO_EVENTS: readonly DemoEventSeed[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'System Design Live Summit',
    description:
      'Hands-on architecture summit covering distributed seat locks, idempotent webhooks, and PostgreSQL row-level locking under high contention.',
    venue: 'San Francisco Convention Hall — Stage A',
    startsAt: '2027-02-15T18:00:00.000Z',
    priceCents: 4900,
    rowsCount: 8,
    colsCount: 10,
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Coldplay World Tour — Floor A',
    description:
      'Floor A reserved seating with real-time synchronized availability and 5-minute atomic Redis holds.',
    venue: 'Wembley Stadium — Floor A',
    startsAt: '2027-03-20T19:30:00.000Z',
    priceCents: 12900,
    rowsCount: 8,
    colsCount: 10,
  },
];

/** Generates contiguous row/col seat rows labeled `A1`..`Z{colsCount}`. */
export function generateSeatsForEvent(
  eventId: string,
  rowsCount: number,
  colsCount: number,
): SeatSeed[] {
  if (!Number.isInteger(rowsCount) || rowsCount < 1 || rowsCount > 26) {
    throw new RangeError('rowsCount must be an integer between 1 and 26');
  }
  if (!Number.isInteger(colsCount) || colsCount < 1) {
    throw new RangeError('colsCount must be a positive integer');
  }

  const seats: SeatSeed[] = [];
  for (let rowIndex = 0; rowIndex < rowsCount; rowIndex += 1) {
    const rowLabel = String.fromCharCode(65 + rowIndex);
    for (let colIndex = 0; colIndex < colsCount; colIndex += 1) {
      seats.push({
        eventId,
        seatLabel: `${rowLabel}${colIndex + 1}`,
        rowIndex,
        colIndex,
      });
    }
  }
  return seats;
}

/** Idempotently seeds deterministic demo events and their 8x10 seat grids. */
export async function seedDemoEvents(pool: Pool): Promise<SeedResult> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    let eventsSeeded = 0;
    let seatsSeeded = 0;

    for (const event of DEMO_EVENTS) {
      const eventResult = await client.query(
        `INSERT INTO events (
           id, title, description, venue, starts_at, price_cents, rows_count, cols_count
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          event.id,
          event.title,
          event.description,
          event.venue,
          event.startsAt,
          event.priceCents,
          event.rowsCount,
          event.colsCount,
        ],
      );
      eventsSeeded += eventResult.rowCount ?? 0;

      const seats = generateSeatsForEvent(event.id, event.rowsCount, event.colsCount);
      const values: unknown[] = [];
      const tuples = seats.map((seat, index) => {
        const offset = index * 4;
        values.push(seat.eventId, seat.seatLabel, seat.rowIndex, seat.colIndex);
        return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4})`;
      });

      const seatResult = await client.query(
        `INSERT INTO seats (event_id, seat_label, row_index, col_index)
         VALUES ${tuples.join(', ')}
         ON CONFLICT (event_id, seat_label) DO NOTHING`,
        values,
      );
      seatsSeeded += seatResult.rowCount ?? 0;
    }

    await client.query('COMMIT');
    return { eventsSeeded, seatsSeeded };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const { loadEnv } = await import('../config/env.js');
  const { createPool } = await import('./pool.js');
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);

  try {
    const result = await seedDemoEvents(pool);
    console.log(
      `Seed complete: ${result.eventsSeeded} events seeded, ${result.seatsSeeded} seats seeded.`,
    );
  } finally {
    await pool.end();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main().catch((error: unknown) => {
    console.error('Seed failed:', error);
    process.exitCode = 1;
  });
}
