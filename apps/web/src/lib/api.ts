import type {
  BookingDTO,
  CheckoutResponse,
  EventSummary,
  HoldResponse,
  SeatDTO,
} from '@seatlock/shared';

const DEFAULT_API_URL = 'http://localhost:4000';

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL?.trim() || DEFAULT_API_URL
).replace(/\/+$/, '');

export interface EventDetail extends EventSummary {
  seats: SeatDTO[];
}

export interface ReleaseHoldResponse {
  released: boolean;
  seatId: string;
  eventId: string;
}

export interface SimulatePaymentResponse {
  received: boolean;
  idempotentReplay: boolean;
  outcome?: 'CONFIRMED' | 'ALREADY_BOOKED' | 'HOLD_MISMATCH' | 'IGNORED';
}

export interface ResetEventResponse {
  reset: boolean;
  eventId: string;
  seatsReset: number;
  bookingsDeleted: number;
}

export interface CheckoutParams {
  seatId: string;
  userId: string;
  holdToken: string;
}

interface ErrorPayload {
  code?: unknown;
  message?: unknown;
  error?: unknown;
  ttlSeconds?: unknown;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly ttlSeconds?: number;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; ttlSeconds?: number },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = options?.code;
    this.ttlSeconds = options?.ttlSeconds;
  }
}

function defaultErrorMessage(code: string | undefined, status: number, ttlSeconds?: number): string {
  if (code === 'SEAT_ALREADY_HELD') {
    return typeof ttlSeconds === 'number' && ttlSeconds > 0
      ? `Seat is currently held by another user (${ttlSeconds}s remaining).`
      : 'Seat is currently held by another user.';
  }
  if (code === 'SEAT_ALREADY_BOOKED') {
    return 'Seat has already been booked.';
  }
  if (code === 'HOLD_EXPIRED_OR_INVALID') {
    return 'Your seat hold has expired or is no longer valid.';
  }
  return `Request failed with status ${status}.`;
}

async function parseErrorResponse(response: Response): Promise<ApiError> {
  let code: string | undefined;
  let message: string | undefined;
  let ttlSeconds: number | undefined;

  try {
    const data = (await response.json()) as ErrorPayload;
    if (typeof data.code === 'string') {
      code = data.code;
    }
    if (typeof data.ttlSeconds === 'number') {
      ttlSeconds = data.ttlSeconds;
    }
    if (typeof data.message === 'string' && data.message.trim().length > 0) {
      message = data.message;
    } else if (typeof data.error === 'string' && data.error.trim().length > 0) {
      message = data.error;
    }
  } catch {
    // Response was not JSON; fall back to status-based error text.
  }

  return new ApiError(
    message ?? defaultErrorMessage(code, response.status, ttlSeconds),
    response.status,
    { code, ttlSeconds },
  );
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, init);
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as T;
}

/** Typed browser/client wrapper for all SeatLock API endpoints. */
export const apiClient = {
  fetchEvents(signal?: AbortSignal): Promise<EventSummary[]> {
    return requestJson<EventSummary[]>('/api/events', {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
  },

  fetchEvent(eventId: string, signal?: AbortSignal): Promise<EventDetail> {
    return requestJson<EventDetail>(`/api/events/${encodeURIComponent(eventId)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
  },

  holdSeat(seatId: string, userId: string): Promise<HoldResponse> {
    return requestJson<HoldResponse>(`/api/seats/${encodeURIComponent(seatId)}/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
  },

  releaseHold(
    seatId: string,
    userId: string,
    holdToken: string,
  ): Promise<ReleaseHoldResponse> {
    return requestJson<ReleaseHoldResponse>(`/api/seats/${encodeURIComponent(seatId)}/hold`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, holdToken }),
    });
  },

  createCheckout(
    params: CheckoutParams,
    idempotencyKey: string,
  ): Promise<CheckoutResponse> {
    return requestJson<CheckoutResponse>('/api/bookings/checkout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(params),
    });
  },

  simulatePayment(
    bookingId: string,
    webhookEventId?: string,
  ): Promise<SimulatePaymentResponse> {
    const body = webhookEventId ? { bookingId, webhookEventId } : { bookingId };
    return requestJson<SimulatePaymentResponse>('/api/demo/simulate-payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },

  fetchBookings(userId: string, signal?: AbortSignal): Promise<BookingDTO[]> {
    return requestJson<BookingDTO[]>(
      `/api/bookings?userId=${encodeURIComponent(userId)}`,
      {
        method: 'GET',
        cache: 'no-store',
        signal,
      },
    );
  },

  resetEvent(eventId: string): Promise<ResetEventResponse> {
    return requestJson<ResetEventResponse>(
      `/api/demo/reset-event/${encodeURIComponent(eventId)}`,
      {
        method: 'POST',
      },
    );
  },

  getStreamUrl(eventId: string): string {
    return `${API_BASE_URL}/api/events/${encodeURIComponent(eventId)}/stream`;
  },
};
