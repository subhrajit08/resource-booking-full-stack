import type { SeatDTO } from '@seatlock/shared';
import { describe, expect, it } from 'vitest';
import {
  applySeatStreamEvent,
  formatCountdown,
  getSeatVisualState,
  reconcileActiveHoldAfterSnapshot,
} from '../src/lib/seat-state.js';

function makeSeat(overrides: Partial<SeatDTO> = {}): SeatDTO {
  return {
    id: 'seat-1',
    eventId: 'event-1',
    seatLabel: 'A1',
    rowIndex: 0,
    colIndex: 0,
    status: 'AVAILABLE',
    heldByUserId: null,
    expiresAt: null,
    ...overrides,
  };
}

describe('seat-state helpers', () => {
  describe('applySeatStreamEvent', () => {
    it('replaces the seat list on SNAPSHOT without mutating input', () => {
      const initial = [makeSeat({ id: 'old-seat', seatLabel: 'A1' })];
      const snapshotSeats = [
        makeSeat({ id: 'seat-1', seatLabel: 'A1', status: 'AVAILABLE' }),
        makeSeat({
          id: 'seat-2',
          seatLabel: 'A2',
          colIndex: 1,
          status: 'HELD',
          heldByUserId: 'user_alice',
          expiresAt: '2026-12-30T03:00:00.000Z',
        }),
      ];

      const next = applySeatStreamEvent(initial, {
        type: 'SNAPSHOT',
        eventId: 'event-1',
        seats: snapshotSeats,
      });

      expect(next).toEqual(snapshotSeats);
      expect(next).not.toBe(snapshotSeats);
      expect(initial[0]?.id).toBe('old-seat');
    });

    it('marks an available seat as HELD on SEAT_HELD and ignores stale holds on BOOKED seats', () => {
      const expiresAt = '2026-12-30T03:05:00.000Z';
      const seats = [
        makeSeat({ id: 'seat-1', seatLabel: 'A1', status: 'AVAILABLE' }),
        makeSeat({ id: 'seat-2', seatLabel: 'A2', status: 'BOOKED' }),
      ];

      const afterHold = applySeatStreamEvent(seats, {
        type: 'SEAT_HELD',
        eventId: 'event-1',
        seatId: 'seat-1',
        userId: 'user_alice',
        expiresAt,
      });

      expect(afterHold[0]).toEqual({
        ...seats[0],
        status: 'HELD',
        heldByUserId: 'user_alice',
        expiresAt,
      });
      expect(seats[0]?.status).toBe('AVAILABLE');

      const afterStaleHoldOnBooked = applySeatStreamEvent(afterHold, {
        type: 'SEAT_HELD',
        eventId: 'event-1',
        seatId: 'seat-2',
        userId: 'user_bob',
        expiresAt,
      });

      expect(afterStaleHoldOnBooked[1]?.status).toBe('BOOKED');
      expect(afterStaleHoldOnBooked[1]?.heldByUserId).toBeNull();
    });

    it('reverts HELD to AVAILABLE on SEAT_RELEASED and clears hold metadata, without reverting BOOKED', () => {
      const seats = [
        makeSeat({
          id: 'seat-1',
          seatLabel: 'A1',
          status: 'HELD',
          heldByUserId: 'user_alice',
          expiresAt: '2026-12-30T03:05:00.000Z',
        }),
        makeSeat({
          id: 'seat-2',
          seatLabel: 'A2',
          status: 'BOOKED',
          heldByUserId: null,
          expiresAt: null,
        }),
      ];

      const afterReleaseHeld = applySeatStreamEvent(seats, {
        type: 'SEAT_RELEASED',
        eventId: 'event-1',
        seatId: 'seat-1',
      });

      expect(afterReleaseHeld[0]).toEqual({
        ...seats[0],
        status: 'AVAILABLE',
        heldByUserId: null,
        expiresAt: null,
      });

      const afterReleaseBooked = applySeatStreamEvent(afterReleaseHeld, {
        type: 'SEAT_RELEASED',
        eventId: 'event-1',
        seatId: 'seat-2',
      });

      expect(afterReleaseBooked[1]?.status).toBe('BOOKED');
    });

    it('marks a seat as BOOKED and clears hold metadata on SEAT_BOOKED', () => {
      const seats = [
        makeSeat({
          id: 'seat-1',
          seatLabel: 'A1',
          status: 'HELD',
          heldByUserId: 'user_alice',
          expiresAt: '2026-12-30T03:05:00.000Z',
        }),
      ];

      const next = applySeatStreamEvent(seats, {
        type: 'SEAT_BOOKED',
        eventId: 'event-1',
        seatId: 'seat-1',
        userId: 'user_alice',
      });

      expect(next[0]).toEqual({
        ...seats[0],
        status: 'BOOKED',
        heldByUserId: null,
        expiresAt: null,
      });
    });

    it('leaves seats unchanged when event targets an unknown seatId', () => {
      const seats = [makeSeat({ id: 'seat-1', status: 'AVAILABLE' })];

      const next = applySeatStreamEvent(seats, {
        type: 'SEAT_RELEASED',
        eventId: 'event-1',
        seatId: 'non-existent',
      });

      expect(next).toEqual(seats);
    });
  });

  describe('getSeatVisualState', () => {
    const nowMs = Date.parse('2026-12-30T03:00:00.000Z');
    const futureExpiry = '2026-12-30T03:05:00.000Z';
    const pastExpiry = '2026-12-30T02:59:59.000Z';
    const exactExpiry = '2026-12-30T03:00:00.000Z';

    it('returns HELD_BY_YOU when held by currentUserId and not expired', () => {
      const seat = makeSeat({
        status: 'HELD',
        heldByUserId: 'user_me',
        expiresAt: futureExpiry,
      });
      expect(getSeatVisualState(seat, 'user_me', nowMs)).toBe('HELD_BY_YOU');
    });

    it('returns HELD_BY_OTHERS when held by another user and not expired', () => {
      const seat = makeSeat({
        status: 'HELD',
        heldByUserId: 'user_other',
        expiresAt: futureExpiry,
      });
      expect(getSeatVisualState(seat, 'user_me', nowMs)).toBe('HELD_BY_OTHERS');
    });

    it('returns AVAILABLE when a HELD seat has expired locally', () => {
      expect(
        getSeatVisualState(
          makeSeat({ status: 'HELD', heldByUserId: 'user_me', expiresAt: pastExpiry }),
          'user_me',
          nowMs,
        ),
      ).toBe('AVAILABLE');

      expect(
        getSeatVisualState(
          makeSeat({ status: 'HELD', heldByUserId: 'user_other', expiresAt: exactExpiry }),
          'user_me',
          nowMs,
        ),
      ).toBe('AVAILABLE');
    });

    it('returns BOOKED for booked seats regardless of user or expiry metadata', () => {
      const seat = makeSeat({
        status: 'BOOKED',
        heldByUserId: 'user_other',
        expiresAt: pastExpiry,
      });
      expect(getSeatVisualState(seat, 'user_me', nowMs)).toBe('BOOKED');
    });

    it('returns AVAILABLE for available seats', () => {
      expect(getSeatVisualState(makeSeat({ status: 'AVAILABLE' }), 'user_me', nowMs)).toBe(
        'AVAILABLE',
      );
    });
  });

  describe('formatCountdown', () => {
    const baseMs = Date.parse('2026-12-30T03:00:00.000Z');

    it('formats 300 seconds remaining as 05:00', () => {
      const expiresAt = new Date(baseMs + 300_000).toISOString();
      expect(formatCountdown(expiresAt, baseMs)).toEqual({
        label: '05:00',
        remainingSeconds: 300,
        expired: false,
      });
    });

    it('formats 9 seconds remaining as 00:09', () => {
      const expiresAt = new Date(baseMs + 9_000).toISOString();
      expect(formatCountdown(expiresAt, baseMs)).toEqual({
        label: '00:09',
        remainingSeconds: 9,
        expired: false,
      });
    });

    it('rounds partial remaining seconds up so active holds never flash 00:00 early', () => {
      const expiresAt = new Date(baseMs + 400).toISOString();
      expect(formatCountdown(expiresAt, baseMs)).toEqual({
        label: '00:01',
        remainingSeconds: 1,
        expired: false,
      });
    });

    it('returns 00:00 and expired: true at or past expiry and for invalid timestamps', () => {
      expect(formatCountdown(new Date(baseMs).toISOString(), baseMs)).toEqual({
        label: '00:00',
        remainingSeconds: 0,
        expired: true,
      });
      expect(formatCountdown(new Date(baseMs - 15_000).toISOString(), baseMs)).toEqual({
        label: '00:00',
        remainingSeconds: 0,
        expired: true,
      });
      expect(formatCountdown('invalid-date', baseMs)).toEqual({
        label: '00:00',
        remainingSeconds: 0,
        expired: true,
      });
    });
  });

  describe('reconcileActiveHoldAfterSnapshot', () => {
    const nowMs = Date.parse('2026-12-30T03:00:00.000Z');
    const futureExpiry = '2026-12-30T03:05:00.000Z';
    const updatedExpiry = '2026-12-30T03:04:30.000Z';
    const pastExpiry = '2026-12-30T02:59:59.000Z';
    const activeHold = {
      seatId: 'seat-1',
      holdToken: 'tok-123',
      expiresAt: futureExpiry,
    };

    it('returns null without clearing token when there is no active hold', () => {
      expect(reconcileActiveHoldAfterSnapshot(null, [makeSeat()], 'user_me', { nowMs })).toEqual({
        activeHold: null,
        shouldClearStoredToken: false,
      });
    });

    it('preserves the active hold while a hold request for the same seat is in flight', () => {
      const seats = [makeSeat({ id: 'seat-1', status: 'AVAILABLE' })];
      expect(
        reconcileActiveHoldAfterSnapshot(activeHold, seats, 'user_me', {
          inFlightHoldSeatId: 'seat-1',
          nowMs,
        }),
      ).toEqual({
        activeHold,
        shouldClearStoredToken: false,
      });
    });

    it('keeps hold and syncs expiresAt when snapshot confirms seat is still held by current user', () => {
      const seats = [
        makeSeat({
          id: 'seat-1',
          status: 'HELD',
          heldByUserId: 'user_me',
          expiresAt: updatedExpiry,
        }),
      ];
      expect(reconcileActiveHoldAfterSnapshot(activeHold, seats, 'user_me', { nowMs })).toEqual({
        activeHold: {
          ...activeHold,
          expiresAt: updatedExpiry,
        },
        shouldClearStoredToken: false,
      });
    });

    it('clears hold and flags stored token removal when seat is released, expired, booked, held by another user, or missing', () => {
      const scenarios: SeatDTO[][] = [
        [makeSeat({ id: 'seat-1', status: 'AVAILABLE' })],
        [
          makeSeat({
            id: 'seat-1',
            status: 'HELD',
            heldByUserId: 'user_me',
            expiresAt: pastExpiry,
          }),
        ],
        [
          makeSeat({
            id: 'seat-1',
            status: 'HELD',
            heldByUserId: 'user_other',
            expiresAt: futureExpiry,
          }),
        ],
        [makeSeat({ id: 'seat-1', status: 'BOOKED' })],
        [],
      ];

      for (const seats of scenarios) {
        expect(reconcileActiveHoldAfterSnapshot(activeHold, seats, 'user_me', { nowMs })).toEqual({
          activeHold: null,
          shouldClearStoredToken: true,
        });
      }
    });
  });
});