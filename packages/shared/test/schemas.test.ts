import { describe, it, expect } from 'vitest';
import {
  HoldSeatRequestSchema,
  ReleaseHoldRequestSchema,
  CheckoutRequestSchema,
  SimulatePaymentRequestSchema,
  ErrorCode,
  SeatStatus,
  BookingStatus,
} from '../src/index.js';

const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';

describe('shared schemas', () => {
  it('validates a valid hold request', () => {
    const parsed = HoldSeatRequestSchema.parse({ userId: 'user_abc123' });
    expect(parsed.userId).toBe('user_abc123');
  });

  it('rejects empty userId on hold request', () => {
    expect(() => HoldSeatRequestSchema.parse({ userId: '' })).toThrow();
  });

  it('requires UUID holdToken and seatId on checkout', () => {
    expect(() =>
      CheckoutRequestSchema.parse({
        seatId: 'not-a-uuid',
        userId: 'user_1',
        holdToken: 'bad',
      })
    ).toThrow();
  });

  it('exposes canonical error codes', () => {
    expect(ErrorCode.SEAT_ALREADY_HELD).toBe('SEAT_ALREADY_HELD');
    expect(ErrorCode.SEAT_ALREADY_BOOKED).toBe('SEAT_ALREADY_BOOKED');
    expect(ErrorCode.SEAT_NOT_FOUND).toBe('SEAT_NOT_FOUND');
    expect(ErrorCode.HOLD_EXPIRED_OR_INVALID).toBe('HOLD_EXPIRED_OR_INVALID');
    expect(ErrorCode.IDEMPOTENCY_KEY_MISSING).toBe('IDEMPOTENCY_KEY_MISSING');
    expect(ErrorCode.IDEMPOTENCY_KEY_CONFLICT).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(ErrorCode.INVALID_WEBHOOK_SIGNATURE).toBe('INVALID_WEBHOOK_SIGNATURE');
    expect(ErrorCode.BOOKING_NOT_FOUND).toBe('BOOKING_NOT_FOUND');
  });

  it('validates release hold and checkout requests with valid UUIDs', () => {
    const release = ReleaseHoldRequestSchema.parse({
      userId: 'user_1',
      holdToken: VALID_UUID_1,
    });
    expect(release.holdToken).toBe(VALID_UUID_1);

    const checkout = CheckoutRequestSchema.parse({
      seatId: VALID_UUID_1,
      userId: 'user_1',
      holdToken: VALID_UUID_2,
    });
    expect(checkout.seatId).toBe(VALID_UUID_1);
  });

  it('validates simulate payment request with optional webhookEventId', () => {
    const minimal = SimulatePaymentRequestSchema.parse({
      bookingId: VALID_UUID_1,
    });
    expect(minimal.bookingId).toBe(VALID_UUID_1);
    expect(minimal.webhookEventId).toBeUndefined();

    const replay = SimulatePaymentRequestSchema.parse({
      bookingId: VALID_UUID_1,
      webhookEventId: 'evt_demo_replay_1',
    });
    expect(replay.webhookEventId).toBe('evt_demo_replay_1');
  });

  it('exposes canonical seat and booking status constants', () => {
    expect(SeatStatus.AVAILABLE).toBe('AVAILABLE');
    expect(SeatStatus.HELD).toBe('HELD');
    expect(SeatStatus.BOOKED).toBe('BOOKED');
    expect(BookingStatus.PENDING).toBe('PENDING');
    expect(BookingStatus.CONFIRMED).toBe('CONFIRMED');
    expect(BookingStatus.FAILED).toBe('FAILED');
  });
});
