/** Lifecycle states for a seat across PostgreSQL and live Redis holds. */
export const SeatStatus = {
  AVAILABLE: 'AVAILABLE',
  HELD: 'HELD',
  BOOKED: 'BOOKED',
} as const;

export type SeatStatus = (typeof SeatStatus)[keyof typeof SeatStatus];

/** Lifecycle states for a booking record in PostgreSQL. */
export const BookingStatus = {
  PENDING: 'PENDING',
  CONFIRMED: 'CONFIRMED',
  FAILED: 'FAILED',
} as const;

export type BookingStatus = (typeof BookingStatus)[keyof typeof BookingStatus];

export type PaymentMode = 'stripe' | 'demo';

export interface EventSeatCounts {
  total: number;
  available: number;
  held: number;
  booked: number;
}

export interface EventSummary {
  id: string;
  title: string;
  description: string;
  venue: string;
  startsAt: string;
  priceCents: number;
  rowsCount: number;
  colsCount: number;
  counts: EventSeatCounts;
}

/** Public seat representation; intentionally omits holdToken to preserve lock privacy. */
export interface SeatDTO {
  id: string;
  eventId: string;
  seatLabel: string;
  rowIndex: number;
  colIndex: number;
  status: SeatStatus;
  heldByUserId: string | null;
  expiresAt: string | null;
}

export interface HoldResponse {
  seatId: string;
  eventId: string;
  userId: string;
  holdToken: string;
  expiresAt: string;
  ttlSeconds: number;
}

export interface CheckoutResponse {
  bookingId: string;
  paymentIntentId: string;
  clientSecret: string;
  paymentMode: PaymentMode;
  amountCents: number;
  expiresAt: string;
}

export interface BookingDTO {
  id: string;
  eventId: string;
  eventTitle: string;
  venue: string;
  startsAt: string;
  seatId: string;
  seatLabel: string;
  userId: string;
  paymentIntentId: string | null;
  amountCents: number;
  status: BookingStatus;
  createdAt: string;
  confirmedAt: string | null;
}

export type SeatStreamEvent =
  | {
      type: 'SNAPSHOT';
      eventId: string;
      seats: SeatDTO[];
    }
  | {
      type: 'SEAT_HELD';
      eventId: string;
      seatId: string;
      userId: string;
      expiresAt: string;
    }
  | {
      type: 'SEAT_RELEASED';
      eventId: string;
      seatId: string;
    }
  | {
      type: 'SEAT_BOOKED';
      eventId: string;
      seatId: string;
      userId: string;
    };
