import { z } from 'zod';

const UserIdSchema = z
  .string()
  .trim()
  .min(1, 'userId is required')
  .max(128, 'userId must be at most 128 characters');

const UuidSchema = z.string().uuid('must be a valid UUID');

/** Request body schema for POST /api/seats/:seatId/hold. */
export const HoldSeatRequestSchema = z.object({
  userId: UserIdSchema,
});
export type HoldSeatRequest = z.infer<typeof HoldSeatRequestSchema>;

/** Request body schema for DELETE /api/seats/:seatId/hold. */
export const ReleaseHoldRequestSchema = z.object({
  userId: UserIdSchema,
  holdToken: UuidSchema,
});
export type ReleaseHoldRequest = z.infer<typeof ReleaseHoldRequestSchema>;

/** Request body schema for POST /api/bookings/checkout. */
export const CheckoutRequestSchema = z.object({
  seatId: UuidSchema,
  userId: UserIdSchema,
  holdToken: UuidSchema,
});
export type CheckoutRequest = z.infer<typeof CheckoutRequestSchema>;

/** Request body schema for POST /api/demo/simulate-payment. */
export const SimulatePaymentRequestSchema = z.object({
  bookingId: UuidSchema,
  webhookEventId: z.string().trim().min(1).max(255).optional(),
});
export type SimulatePaymentRequest = z.infer<typeof SimulatePaymentRequestSchema>;
