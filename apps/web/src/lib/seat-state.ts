import type { SeatDTO, SeatStreamEvent } from '@seatlock/shared';

export type SeatVisualState = 'AVAILABLE' | 'HELD_BY_YOU' | 'HELD_BY_OTHERS' | 'BOOKED';

export interface CountdownState {
  label: string;
  remainingSeconds: number;
  expired: boolean;
}

export interface ActiveHoldState {
  seatId: string;
  holdToken: string;
  expiresAt: string;
}

export interface ReconcileHoldResult {
  activeHold: ActiveHoldState | null;
  shouldClearStoredToken: boolean;
}

function isHoldExpired(expiresAt: string | null, nowMs: number): boolean {
  if (expiresAt === null) {
    return false;
  }
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    return true;
  }
  return expiresAtMs <= nowMs;
}

/** Immutably applies a server-sent SSE seat transition to the current seat list. */
export function applySeatStreamEvent(
  seats: SeatDTO[],
  event: SeatStreamEvent,
): SeatDTO[] {
  if (event.type === 'SNAPSHOT') {
    return event.seats.map((seat) => ({ ...seat }));
  }

  let changed = false;
  const next = seats.map((seat) => {
    if (seat.id !== event.seatId) {
      return seat;
    }

    if (event.type === 'SEAT_HELD') {
      // Never regress a confirmed booking back to HELD on a delayed stream event.
      if (seat.status === 'BOOKED') {
        return seat;
      }
      changed = true;
      return {
        ...seat,
        status: 'HELD' as const,
        heldByUserId: event.userId,
        expiresAt: event.expiresAt,
      };
    }

    if (event.type === 'SEAT_RELEASED') {
      if (seat.status === 'BOOKED') {
        return seat;
      }
      changed = true;
      return {
        ...seat,
        status: 'AVAILABLE' as const,
        heldByUserId: null,
        expiresAt: null,
      };
    }

    changed = true;
    return {
      ...seat,
      status: 'BOOKED' as const,
      heldByUserId: null,
      expiresAt: null,
    };
  });

  return changed ? next : seats;
}

/** Resolves the visual display state for a seat relative to the active user and clock. */
export function getSeatVisualState(
  seat: SeatDTO,
  currentUserId: string,
  nowMs: number = Date.now(),
): SeatVisualState {
  if (seat.status === 'BOOKED') {
    return 'BOOKED';
  }

  if (seat.status === 'HELD') {
    if (isHoldExpired(seat.expiresAt, nowMs)) {
      return 'AVAILABLE';
    }
    if (currentUserId.length > 0 && seat.heldByUserId === currentUserId) {
      return 'HELD_BY_YOU';
    }
    return 'HELD_BY_OTHERS';
  }

  return 'AVAILABLE';
}

/** Formats the remaining time until an ISO expiry timestamp as `MM:SS`. */
export function formatCountdown(
  expiresAtIso: string,
  nowMs: number = Date.now(),
): CountdownState {
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs)) {
    return { label: '00:00', remainingSeconds: 0, expired: true };
  }

  const diffMs = expiresAtMs - nowMs;
  if (diffMs <= 0) {
    return { label: '00:00', remainingSeconds: 0, expired: true };
  }

  const remainingSeconds = Math.ceil(diffMs / 1000);
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  const label = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

  return { label, remainingSeconds, expired: false };
}

/**
 * Reconciles a client's active hold against an authoritative SSE SNAPSHOT.
 * Preserves the hold while a hold request for that same seat is still in flight.
 */
export function reconcileActiveHoldAfterSnapshot(
  activeHold: ActiveHoldState | null,
  seats: SeatDTO[],
  currentUserId: string,
  options?: { inFlightHoldSeatId?: string | null; nowMs?: number },
): ReconcileHoldResult {
  if (!activeHold) {
    return { activeHold: null, shouldClearStoredToken: false };
  }
  if (options?.inFlightHoldSeatId === activeHold.seatId) {
    return { activeHold, shouldClearStoredToken: false };
  }

  const seat = seats.find((item) => item.id === activeHold.seatId);
  if (!seat) {
    return { activeHold: null, shouldClearStoredToken: true };
  }

  const nowMs = options?.nowMs ?? Date.now();
  if (getSeatVisualState(seat, currentUserId, nowMs) !== 'HELD_BY_YOU') {
    return { activeHold: null, shouldClearStoredToken: true };
  }

  const nextExpiresAt = seat.expiresAt ?? activeHold.expiresAt;
  if (nextExpiresAt === activeHold.expiresAt) {
    return { activeHold, shouldClearStoredToken: false };
  }

  return {
    activeHold: { ...activeHold, expiresAt: nextExpiresAt },
    shouldClearStoredToken: false,
  };
}