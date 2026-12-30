'use client';

import type { CheckoutResponse, SeatDTO } from '@seatlock/shared';
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from '@stripe/react-stripe-js';
import { loadStripe, type Stripe } from '@stripe/stripe-js';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  CreditCard,
  Loader2,
  Lock,
  ShieldCheck,
  Sparkles,
  Ticket,
  Trash2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, apiClient } from '@/lib/api';
import { formatCurrency } from '@/lib/identity';
import { type ActiveHoldState, formatCountdown, getSeatVisualState } from '@/lib/seat-state';

const HOLD_TTL_SECONDS = 300;
const STRIPE_PUBLISHABLE_KEY =
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY?.trim() ?? '';

let cachedStripePromise: Promise<Stripe | null> | null = null;

function getStripePromise(): Promise<Stripe | null> | null {
  if (typeof window === 'undefined' || STRIPE_PUBLISHABLE_KEY.length === 0) {
    return null;
  }
  if (!cachedStripePromise) {
    cachedStripePromise = loadStripe(STRIPE_PUBLISHABLE_KEY);
  }
  return cachedStripePromise;
}

export type ActiveHoldInfo = ActiveHoldState;

export interface ConfirmationReceipt {
  seatId: string;
  bookingId: string;
  paymentIntentId: string;
  seatLabel: string;
  eventTitle: string;
  amountCents: number;
  confirmedAt: string;
  via: 'demo' | 'stripe';
}

export interface HoldCheckoutPanelProps {
  eventTitle: string;
  priceCents: number;
  currentUserId: string;
  selectedSeat: SeatDTO | null;
  activeHold: ActiveHoldInfo | null;
  checkout: CheckoutResponse | null;
  receipt: ConfirmationReceipt | null;
  holdBusy: boolean;
  error: string | null;
  nowMs: number;
  onDismissError: () => void;
  onHoldSeat: (seat: SeatDTO) => Promise<void> | void;
  onReleaseHold: (seat: SeatDTO, holdToken: string) => Promise<void> | void;
  onCheckoutCreated: (checkout: CheckoutResponse, idempotencyKey: string) => void;
  onPaymentConfirmed: (receipt: ConfirmationReceipt) => void;
  onError: (message: string) => void;
  onResetSelection: () => void;
}

interface AsyncHoldContext {
  userId: string;
  holdToken: string | null;
  seatId: string | null;
}

function isSameHoldContext(a: AsyncHoldContext, b: AsyncHoldContext): boolean {
  return a.userId === b.userId && a.holdToken === b.holdToken && a.seatId === b.seatId;
}

interface StripeElementsFormProps {
  amountCents: number;
  disabled: boolean;
  context: AsyncHoldContext;
  latestContextRef: React.RefObject<AsyncHoldContext>;
  onSuccess: () => void;
  onError: (message: string) => void;
}

function StripeElementsForm({
  amountCents,
  disabled,
  context,
  latestContextRef,
  onSuccess,
  onError,
}: StripeElementsFormProps) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!stripe || !elements || submitting || disabled) {
      return;
    }

    const captured = { ...context };
    setSubmitting(true);
    try {
      const result = await stripe.confirmPayment({
        elements,
        redirect: 'if_required',
      });

      if (!isSameHoldContext(captured, latestContextRef.current)) {
        return;
      }

      if (result.error) {
        onError(result.error.message ?? 'Stripe payment could not be confirmed.');
        return;
      }

      if (
        result.paymentIntent?.status === 'succeeded' ||
        result.paymentIntent?.status === 'processing'
      ) {
        onSuccess();
      } else {
        onError('Payment did not complete. Please verify your card details.');
      }
    } catch (err) {
      if (!isSameHoldContext(captured, latestContextRef.current)) {
        return;
      }
      onError(err instanceof Error ? err.message : 'Stripe confirmation failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
      <div className="rounded-xl border border-white/10 bg-[#090D16] p-3">
        <PaymentElement options={{ layout: 'tabs' }} />
      </div>
      <button
        type="submit"
        disabled={!stripe || !elements || submitting || disabled}
        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-[#04110B] transition-all hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {submitting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>Confirming with Stripe…</span>
          </>
        ) : (
          <>
            <CreditCard className="h-4 w-4" aria-hidden="true" />
            <span>Pay {formatCurrency(amountCents)}</span>
          </>
        )}
      </button>
    </form>
  );
}

function generateIdempotencyKey(): string {
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  return `idem_${randomPart}`;
}

export function HoldCheckoutPanel({
  eventTitle,
  priceCents,
  currentUserId,
  selectedSeat,
  activeHold,
  checkout,
  receipt,
  holdBusy,
  error,
  nowMs,
  onDismissError,
  onHoldSeat,
  onReleaseHold,
  onCheckoutCreated,
  onPaymentConfirmed,
  onError,
  onResetSelection,
}: HoldCheckoutPanelProps) {
  const [creatingCheckout, setCreatingCheckout] = useState(false);
  const [payingDemo, setPayingDemo] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [paymentTab, setPaymentTab] = useState<'demo' | 'stripe'>('demo');
  const [lastIdempotencyKey, setLastIdempotencyKey] = useState<string | null>(null);

  // Preserve a stable Idempotency-Key for every retry of the same hold token.
  const idempotencyKeyByHoldRef = useRef<Map<string, string>>(new Map());
  const currentContext: AsyncHoldContext = {
    userId: currentUserId,
    holdToken: activeHold?.holdToken ?? null,
    seatId: selectedSeat?.id ?? null,
  };
  const latestContextRef = useRef<AsyncHoldContext>(currentContext);
  latestContextRef.current = currentContext;
  const checkoutReqSeqRef = useRef(0);
  const demoPayReqSeqRef = useRef(0);

  useEffect(() => {
    latestContextRef.current = {
      userId: currentUserId,
      holdToken: activeHold?.holdToken ?? null,
      seatId: selectedSeat?.id ?? null,
    };
  }, [currentUserId, activeHold?.holdToken, selectedSeat?.id]);

  useEffect(() => {
    setCreatingCheckout(false);
  }, [selectedSeat?.id]);

  const canUseStripeElements = Boolean(
    STRIPE_PUBLISHABLE_KEY.length > 0 && checkout?.paymentMode === 'stripe',
  );

  useEffect(() => {
    if (canUseStripeElements) {
      setPaymentTab('stripe');
    } else {
      setPaymentTab('demo');
    }
  }, [canUseStripeElements, checkout?.bookingId]);

  useEffect(() => {
    if (!activeHold) {
      setLastIdempotencyKey(null);
      return;
    }
    setLastIdempotencyKey(idempotencyKeyByHoldRef.current.get(activeHold.holdToken) ?? null);
  }, [activeHold]);

  const stripePromise = useMemo(
    () => (canUseStripeElements && paymentTab === 'stripe' ? getStripePromise() : null),
    [canUseStripeElements, paymentTab],
  );

  const visualState = selectedSeat
    ? getSeatVisualState(selectedSeat, currentUserId, nowMs)
    : null;

  const expiresAt = activeHold?.expiresAt ?? selectedSeat?.expiresAt ?? null;
  const countdown = expiresAt ? formatCountdown(expiresAt, nowMs) : null;
  const progressPct = countdown
    ? Math.max(0, Math.min(100, (countdown.remainingSeconds / HOLD_TTL_SECONDS) * 100))
    : 0;

  const progressBarTone = !countdown
    ? 'bg-emerald-400'
    : countdown.remainingSeconds <= 45
      ? 'bg-rose-500'
      : countdown.remainingSeconds <= 120
        ? 'bg-amber-400'
        : 'bg-emerald-400';

  const countdownTextTone = !countdown
    ? 'text-emerald-300'
    : countdown.remainingSeconds <= 45
      ? 'text-rose-300'
      : countdown.remainingSeconds <= 120
        ? 'text-amber-300'
        : 'text-emerald-300';

  const holdExpired = Boolean(countdown?.expired);
  const hasValidLocalHold = Boolean(
    selectedSeat &&
      activeHold &&
      activeHold.seatId === selectedSeat.id &&
      visualState === 'HELD_BY_YOU' &&
      !holdExpired,
  );
  const holdExpiredForSelectedSeat = Boolean(
    selectedSeat && activeHold && activeHold.seatId === selectedSeat.id && holdExpired,
  );

  const handleCreateCheckout = async () => {
    if (!selectedSeat || !activeHold || creatingCheckout || holdExpired || !hasValidLocalHold) {
      return;
    }

    const captured: AsyncHoldContext = {
      userId: currentUserId,
      holdToken: activeHold.holdToken,
      seatId: selectedSeat.id,
    };
    const reqId = ++checkoutReqSeqRef.current;

    let idempotencyKey = idempotencyKeyByHoldRef.current.get(activeHold.holdToken);
    if (!idempotencyKey) {
      idempotencyKey = generateIdempotencyKey();
      idempotencyKeyByHoldRef.current.set(activeHold.holdToken, idempotencyKey);
    }
    setLastIdempotencyKey(idempotencyKey);

    setCreatingCheckout(true);
    try {
      const response = await apiClient.createCheckout(
        {
          seatId: captured.seatId!,
          userId: captured.userId,
          holdToken: captured.holdToken!,
        },
        idempotencyKey,
      );
      if (!isSameHoldContext(captured, latestContextRef.current)) {
        return;
      }
      onCheckoutCreated(response, idempotencyKey);
    } catch (err) {
      if (!isSameHoldContext(captured, latestContextRef.current)) {
        return;
      }
      onError(err instanceof ApiError ? err.message : 'Unable to start checkout.');
    } finally {
      if (checkoutReqSeqRef.current === reqId) {
        setCreatingCheckout(false);
      }
    }
  };

  const handleDemoPay = async () => {
    if (!selectedSeat || !checkout || !activeHold || payingDemo || holdExpired || !hasValidLocalHold) {
      return;
    }

    const captured: AsyncHoldContext = {
      userId: currentUserId,
      holdToken: activeHold.holdToken,
      seatId: selectedSeat.id,
    };
    const capturedBookingId = checkout.bookingId;
    const capturedPaymentIntentId = checkout.paymentIntentId;
    const capturedSeatLabel = selectedSeat.seatLabel;
    const capturedAmountCents = checkout.amountCents;
    const reqId = ++demoPayReqSeqRef.current;

    setPayingDemo(true);
    try {
      const res = await apiClient.simulatePayment(capturedBookingId);
      if (!isSameHoldContext(captured, latestContextRef.current)) {
        return;
      }
      if (res.outcome === 'CONFIRMED' || (res.received && res.idempotentReplay)) {
        if (captured.holdToken) {
          idempotencyKeyByHoldRef.current.delete(captured.holdToken);
        }
        onPaymentConfirmed({
          seatId: captured.seatId!,
          bookingId: capturedBookingId,
          paymentIntentId: capturedPaymentIntentId,
          seatLabel: capturedSeatLabel,
          eventTitle,
          amountCents: capturedAmountCents,
          confirmedAt: new Date().toISOString(),
          via: 'demo',
        });
      } else {
        onError(
          res.outcome === 'ALREADY_BOOKED'
            ? 'Seat was already booked before payment completed.'
            : res.outcome === 'HOLD_MISMATCH'
              ? 'Your hold expired or was taken by another user before confirmation.'
              : 'Payment webhook was received but booking could not be confirmed.',
        );
      }
    } catch (err) {
      if (!isSameHoldContext(captured, latestContextRef.current)) {
        return;
      }
      onError(err instanceof ApiError ? err.message : 'Failed to simulate payment.');
    } finally {
      if (demoPayReqSeqRef.current === reqId) {
        setPayingDemo(false);
      }
    }
  };

  const handleRelease = async () => {
    if (!selectedSeat || !activeHold || releasing) {
      return;
    }
    setReleasing(true);
    try {
      idempotencyKeyByHoldRef.current.delete(activeHold.holdToken);
      setLastIdempotencyKey(null);
      await onReleaseHold(selectedSeat, activeHold.holdToken);
    } finally {
      setReleasing(false);
    }
  };

  return (
    <aside
      aria-label="Seat hold and checkout panel"
      className="lg:sticky lg:top-24"
    >
      <div className="overflow-hidden rounded-3xl border border-white/10 bg-[#111827]/95 shadow-2xl shadow-black/40 backdrop-blur-sm">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-white/10 px-5 py-4">
          <div>
            <p className="font-mono text-[10px] font-medium uppercase tracking-widest text-slate-400">
              Reservation Desk
            </p>
            <h2 className="mt-0.5 text-base font-semibold text-white">
              {receipt ? 'Booking Confirmed' : 'Hold & Checkout'}
            </h2>
          </div>
          <span className="font-mono text-sm font-semibold tabular-nums text-emerald-300">
            {formatCurrency(checkout?.amountCents ?? priceCents)}
          </span>
        </div>

        <div className="space-y-4 p-5">
          {/* Error / Conflict Feedback */}
          {error && (
            <div
              role="alert"
              className="flex items-start justify-between gap-2.5 rounded-2xl border border-rose-500/35 bg-rose-950/35 p-3.5 text-xs text-rose-200"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
                  aria-hidden="true"
                />
                <p className="leading-relaxed">{error}</p>
              </div>
              <button
                type="button"
                onClick={onDismissError}
                aria-label="Dismiss error"
                className="rounded-md p-0.5 text-rose-300/80 transition-colors hover:bg-rose-500/20 hover:text-white"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {/* Confirmation Receipt State */}
          {receipt ? (
            <div className="space-y-4">
              <div className="rounded-2xl border border-emerald-400/35 bg-emerald-500/10 p-4">
                <div className="flex items-start gap-3">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-400/40 bg-emerald-500/20 text-emerald-300">
                    <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-white">
                      Seat {receipt.seatLabel} Locked Forever
                    </p>
                    <p className="mt-0.5 text-xs text-emerald-200/90">
                      {receipt.via === 'stripe'
                        ? 'Payment submitted to Stripe. Webhook finalizes ownership.'
                        : 'Verified via signed webhook & PostgreSQL FOR UPDATE.'}
                    </p>
                  </div>
                </div>
              </div>

              <dl className="space-y-2.5 rounded-2xl border border-white/10 bg-[#090D16]/80 p-4 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-slate-400">Event</dt>
                  <dd className="truncate font-medium text-slate-100">{receipt.eventTitle}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-slate-400">Seat</dt>
                  <dd className="rounded-md border border-emerald-400/30 bg-emerald-500/15 px-2 py-0.5 font-mono font-semibold text-emerald-200">
                    {receipt.seatLabel}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-slate-400">Amount Paid</dt>
                  <dd className="font-mono font-semibold tabular-nums text-white">
                    {formatCurrency(receipt.amountCents)}
                  </dd>
                </div>
                <div className="border-t border-white/10 pt-2.5">
                  <dt className="text-slate-500">Booking ID</dt>
                  <dd className="mt-1 break-all font-mono text-[11px] text-slate-300">
                    {receipt.bookingId}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Payment Intent</dt>
                  <dd className="mt-1 break-all font-mono text-[11px] text-slate-300">
                    {receipt.paymentIntentId}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-col gap-2">
                <Link
                  href="/bookings"
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-[#04110B] transition-colors hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827]"
                >
                  <Ticket className="h-4 w-4" aria-hidden="true" />
                  <span>View My Bookings</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
                <button
                  type="button"
                  onClick={onResetSelection}
                  className="inline-flex w-full items-center justify-center rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10"
                >
                  Book Another Seat
                </button>
              </div>
            </div>
          ) : !selectedSeat ? (
            /* Idle Empty State */
            <div className="rounded-2xl border border-dashed border-white/15 bg-[#090D16]/60 px-4 py-8 text-center">
              <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl border border-emerald-400/25 bg-emerald-500/10 text-emerald-300">
                <Lock className="h-5 w-5" aria-hidden="true" />
              </span>
              <h3 className="mt-3 text-sm font-semibold text-white">No seat selected</h3>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                Select any emerald seat on the map to acquire an exclusive 5-minute Redis
                hold (<code className="font-mono text-emerald-300">SET NX EX 300</code>).
              </p>
              <p className="mt-4 inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 font-mono text-[10px] text-slate-400">
                Active user: <span className="text-slate-200">{currentUserId || '…'}</span>
              </p>
            </div>
          ) : holdBusy ? (
            /* Holding Seat Spinner */
            <div className="flex flex-col items-center rounded-2xl border border-amber-400/25 bg-amber-500/10 px-4 py-8 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-amber-300" aria-hidden="true" />
              <p className="mt-3 text-sm font-semibold text-white">
                Acquiring lock for seat {selectedSeat.seatLabel}…
              </p>
              <p className="mt-1 font-mono text-[11px] text-amber-200/80">
                POST /api/seats/{selectedSeat.seatLabel}/hold
              </p>
            </div>
          ) : !hasValidLocalHold ? (
            /* Selected seat is held by another user, booked, or missing local token */
            <div className="space-y-4">
              <div className="flex items-center justify-between rounded-2xl border border-white/10 bg-[#090D16]/80 p-3.5">
                <div className="flex items-center gap-3">
                  <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-white/15 bg-white/5 font-mono text-sm font-bold text-white">
                    {selectedSeat.seatLabel}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-white">
                      Row {String.fromCharCode(65 + selectedSeat.rowIndex)}, Seat{' '}
                      {selectedSeat.colIndex + 1}
                    </p>
                    <p className="text-xs text-slate-400">
                      {visualState === 'BOOKED'
                        ? 'Confirmed booking'
                        : visualState === 'HELD_BY_OTHERS'
                          ? `Held by ${selectedSeat.heldByUserId ?? 'another user'}`
                          : visualState === 'HELD_BY_YOU'
                            ? 'Hold token unavailable in this session'
                            : holdExpiredForSelectedSeat
                              ? 'Your hold expired — re-acquire to check out'
                              : 'Available to hold'}
                    </p>
                  </div>
                </div>
              </div>

              {visualState === 'HELD_BY_OTHERS' && countdown && !countdown.expired && (
                <div className="rounded-2xl border border-slate-600/40 bg-slate-800/50 p-3.5 text-xs text-slate-300">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-slate-300">
                      <Lock className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                      Lock expires in
                    </span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-white">
                      {countdown.label}
                    </span>
                  </div>
                </div>
              )}

              {visualState === 'AVAILABLE' && (
                <button
                  type="button"
                  onClick={() => void onHoldSeat(selectedSeat)}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-[#04110B] transition-colors hover:bg-emerald-400"
                >
                  <Lock className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {holdExpiredForSelectedSeat
                      ? 'Re-acquire Hold'
                      : `Hold Seat ${selectedSeat.seatLabel}`}
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={onResetSelection}
                className="inline-flex w-full items-center justify-center rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-medium text-slate-300 transition-colors hover:bg-white/10"
              >
                Clear Selection
              </button>
            </div>
          ) : (
            /* Active Valid Hold by Current User */
            <div className="space-y-4">
              {/* Seat Summary Card */}
              <div className="flex items-center justify-between gap-3 rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3.5">
                <div className="flex items-center gap-3">
                  <span className="flex h-12 w-12 items-center justify-center rounded-xl border border-amber-300/60 bg-amber-500/20 font-mono text-base font-bold text-amber-100 shadow-[0_0_20px_-6px_rgba(245,158,11,0.65)]">
                    {selectedSeat.seatLabel}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-white">
                      Row {String.fromCharCode(65 + selectedSeat.rowIndex)}, Seat{' '}
                      {selectedSeat.colIndex + 1}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] text-amber-200/90">
                      Held by you
                    </p>
                  </div>
                </div>
                <span className="font-mono text-sm font-semibold tabular-nums text-white">
                  {formatCurrency(priceCents)}
                </span>
              </div>

              {/* 5:00 Live Countdown Progress Bar */}
              <div className="rounded-2xl border border-white/10 bg-[#090D16]/85 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-300">
                    <Clock className={`h-3.5 w-3.5 ${countdownTextTone}`} aria-hidden="true" />
                    {holdExpired ? 'Hold Expired' : 'Lock Time Remaining'}
                  </span>
                  <span
                    role="timer"
                    aria-live="off"
                    className={`font-mono text-xl font-bold tracking-tight tabular-nums ${countdownTextTone}`}
                  >
                    {countdown?.label ?? '00:00'}
                  </span>
                </div>
                <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${progressBarTone}`}
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <p className="mt-2 font-mono text-[10px] text-slate-500">
                  {holdExpired
                    ? 'Redis TTL elapsed. Re-acquire the seat before checking out.'
                    : 'Synced to server expiresAt · auto-releases at 00:00'}
                </p>
              </div>

              {holdExpired ? (
                <button
                  type="button"
                  onClick={() => void onHoldSeat(selectedSeat)}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-[#04110B] transition-colors hover:bg-emerald-400"
                >
                  <Lock className="h-4 w-4" aria-hidden="true" />
                  <span>Re-acquire Hold</span>
                </button>
              ) : !checkout ? (
                /* Step 1: Create Idempotent Checkout */
                <div className="space-y-2.5">
                  <button
                    type="button"
                    onClick={() => void handleCreateCheckout()}
                    disabled={creatingCheckout}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-[#04110B] transition-all hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827] disabled:cursor-wait disabled:opacity-60"
                  >
                    {creatingCheckout ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        <span>Creating Checkout…</span>
                      </>
                    ) : (
                      <>
                        <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                        <span>Proceed to Checkout</span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </>
                    )}
                  </button>

                  {lastIdempotencyKey && (
                    <p className="truncate rounded-lg border border-white/10 bg-[#090D16] px-2.5 py-1.5 font-mono text-[10px] text-slate-400">
                      Idempotency-Key: <span className="text-slate-200">{lastIdempotencyKey}</span>
                    </p>
                  )}
                </div>
              ) : (
                /* Step 2: Payment Mode Switch + Confirmation */
                <div className="space-y-3">
                  <div className="space-y-1.5 rounded-xl border border-white/10 bg-[#090D16] p-3 font-mono text-[10px] text-slate-400">
                    <div className="flex items-center justify-between gap-2">
                      <span>Booking</span>
                      <span className="truncate text-slate-200">{checkout.bookingId}</span>
                    </div>
                    {lastIdempotencyKey && (
                      <div className="flex items-center justify-between gap-2">
                        <span>Idempotency-Key</span>
                        <span className="truncate text-emerald-300">{lastIdempotencyKey}</span>
                      </div>
                    )}
                  </div>

                  {/* Clean Demo Pay / Stripe Elements Switch */}
                  <div
                    role="tablist"
                    aria-label="Payment method"
                    className="grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-[#090D16] p-1"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={paymentTab === 'demo'}
                      onClick={() => setPaymentTab('demo')}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        paymentTab === 'demo'
                          ? 'bg-emerald-500/20 text-emerald-200 shadow-inner shadow-emerald-400/10'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Demo Pay</span>
                    </button>

                    <button
                      type="button"
                      role="tab"
                      aria-selected={paymentTab === 'stripe'}
                      disabled={!canUseStripeElements}
                      title={
                        canUseStripeElements
                          ? 'Pay using Stripe Elements'
                          : 'Set Stripe keys on API & web to enable Stripe Elements'
                      }
                      onClick={() => setPaymentTab('stripe')}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                        paymentTab === 'stripe'
                          ? 'bg-indigo-500/25 text-indigo-200'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <CreditCard className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Stripe</span>
                    </button>
                  </div>

                  {paymentTab === 'stripe' && canUseStripeElements && stripePromise ? (
                    <Elements
                      stripe={stripePromise}
                      options={{
                        clientSecret: checkout.clientSecret,
                        appearance: { theme: 'night' },
                      }}
                    >
                      <StripeElementsForm
                        amountCents={checkout.amountCents}
                        disabled={holdExpired}
                        context={{
                          userId: currentUserId,
                          holdToken: activeHold?.holdToken ?? null,
                          seatId: selectedSeat.id,
                        }}
                        latestContextRef={latestContextRef}
                        onSuccess={() => {
                          if (activeHold) {
                            idempotencyKeyByHoldRef.current.delete(activeHold.holdToken);
                          }
                          onPaymentConfirmed({
                            seatId: selectedSeat.id,
                            bookingId: checkout.bookingId,
                            paymentIntentId: checkout.paymentIntentId,
                            seatLabel: selectedSeat.seatLabel,
                            eventTitle,
                            amountCents: checkout.amountCents,
                            confirmedAt: new Date().toISOString(),
                            via: 'stripe',
                          });
                        }}
                        onError={onError}
                      />
                    </Elements>
                  ) : (
                    <div className="space-y-2.5">
                      <button
                        type="button"
                        onClick={() => void handleDemoPay()}
                        disabled={payingDemo || holdExpired}
                        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-[#04110B] transition-all hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {payingDemo ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                            <span>Verifying Webhook…</span>
                          </>
                        ) : (
                          <>
                            <Sparkles className="h-4 w-4" aria-hidden="true" />
                            <span>Pay &amp; Confirm Ticket</span>
                          </>
                        )}
                      </button>
                      <p className="text-center text-[11px] text-slate-500">
                        {canUseStripeElements
                          ? 'Simulates a signed payment_intent.succeeded webhook.'
                          : 'Demo mode active — triggers signed webhook & FOR UPDATE commit.'}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* Explicit Release Hold Action */}
              <button
                type="button"
                onClick={() => void handleRelease()}
                disabled={releasing || payingDemo || creatingCheckout}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-medium text-slate-300 transition-colors hover:border-rose-400/40 hover:bg-rose-500/15 hover:text-rose-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827] disabled:opacity-50"
              >
                {releasing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>Release Hold</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}