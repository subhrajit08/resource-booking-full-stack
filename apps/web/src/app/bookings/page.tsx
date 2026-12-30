'use client';

import type { BookingDTO, BookingStatus } from '@seatlock/shared';
import {
  AlertCircle,
  ArrowRight,
  Calendar,
  Check,
  Copy,
  MapPin,
  RefreshCw,
  Ticket,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, apiClient } from '@/lib/api';
import {
  USER_CHANGED_EVENT,
  USER_ID_STORAGE_KEY,
  formatCurrency,
  getOrCreateUserId,
} from '@/lib/identity';

function formatTimestamp(isoString: string | null): string {
  if (!isoString) {
    return '—';
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

function getStatusBadge(status: BookingStatus): { label: string; className: string } {
  if (status === 'CONFIRMED') {
    return {
      label: 'CONFIRMED',
      className: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
    };
  }
  if (status === 'PENDING') {
    return {
      label: 'PENDING',
      className: 'border-amber-400/35 bg-amber-500/15 text-amber-300',
    };
  }
  return {
    label: 'FAILED',
    className: 'border-rose-400/35 bg-rose-500/15 text-rose-300',
  };
}

function CopyableId({
  value,
  label,
}: {
  value: string | null;
  label: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!value) {
    return <span className="font-mono text-xs text-slate-500">—</span>;
  }

  const handleCopy = async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Clipboard API may be unavailable in insecure origins.
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={`Copy ${label}: ${value}`}
      aria-label={`Copy ${label} ${value}`}
      className="group inline-flex max-w-[190px] items-center gap-1.5 rounded-md border border-white/10 bg-[#090D16] px-2 py-1 font-mono text-[11px] text-slate-300 transition-colors hover:border-white/25 hover:text-white"
    >
      <span className="truncate">{value}</span>
      {copied ? (
        <Check className="h-3 w-3 shrink-0 text-emerald-400" aria-hidden="true" />
      ) : (
        <Copy
          className="h-3 w-3 shrink-0 text-slate-500 group-hover:text-slate-300"
          aria-hidden="true"
        />
      )}
    </button>
  );
}

function BookingsSkeleton() {
  return (
    <div className="mt-6 space-y-3" aria-label="Loading bookings">
      {[0, 1, 2].map((idx) => (
        <div
          key={idx}
          className="h-24 animate-pulse rounded-2xl border border-white/10 bg-[#111827]"
        />
      ))}
    </div>
  );
}

export default function BookingsPage() {
  const [userId, setUserId] = useState<string>('');
  const [bookings, setBookings] = useState<BookingDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUserId(getOrCreateUserId());

    const handleUserChanged = (evt: Event) => {
      const custom = evt as CustomEvent<{ userId?: string }>;
      if (typeof custom.detail?.userId === 'string' && custom.detail.userId.length > 0) {
        setUserId(custom.detail.userId);
      } else {
        setUserId(getOrCreateUserId());
      }
    };

    const handleStorage = (evt: StorageEvent) => {
      if (evt.key === USER_ID_STORAGE_KEY) {
        setUserId(getOrCreateUserId());
      }
    };

    window.addEventListener(USER_CHANGED_EVENT, handleUserChanged);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(USER_CHANGED_EVENT, handleUserChanged);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const loadBookings = useCallback(
    async (targetUserId: string, options?: { silent?: boolean; signal?: AbortSignal }) => {
      if (!targetUserId) {
        return;
      }
      if (options?.silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const data = await apiClient.fetchBookings(targetUserId, options?.signal);
        setBookings(data);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setError(
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Unable to load bookings.',
        );
      } finally {
        if (!options?.signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!userId) {
      return;
    }
    const controller = new AbortController();
    void loadBookings(userId, { signal: controller.signal });
    return () => controller.abort();
  }, [userId, loadBookings]);

  const stats = useMemo(() => {
    let confirmed = 0;
    let pending = 0;
    let failed = 0;
    for (const booking of bookings) {
      if (booking.status === 'CONFIRMED') confirmed += 1;
      else if (booking.status === 'PENDING') pending += 1;
      else failed += 1;
    }
    return { total: bookings.length, confirmed, pending, failed };
  }, [bookings]);

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 sm:py-12 lg:px-8">
      {/* Page Header */}
      <header className="flex flex-col justify-between gap-4 rounded-3xl border border-white/10 bg-[#111827]/85 p-6 shadow-xl shadow-black/30 backdrop-blur-sm sm:flex-row sm:items-center sm:p-7">
        <div>
          <div className="inline-flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-slate-400">
            <Ticket className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            Ticket Ledger
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-white sm:text-3xl">
            My Bookings
          </h1>
          <p className="mt-1.5 text-xs text-slate-400">
            Showing reservations for active user{' '}
            <code className="rounded-md border border-white/10 bg-[#090D16] px-2 py-0.5 font-mono text-emerald-300">
              {userId || '…'}
            </code>
            . Switch users in the navbar to compare separate wallets.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {!loading && !error && bookings.length > 0 && (
            <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
              <span className="rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1 text-emerald-300">
                {stats.confirmed} confirmed
              </span>
              {stats.pending > 0 && (
                <span className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-1 text-amber-300">
                  {stats.pending} pending
                </span>
              )}
              {stats.failed > 0 && (
                <span className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-2.5 py-1 text-rose-300">
                  {stats.failed} failed
                </span>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => void loadBookings(userId, { silent: true })}
            disabled={!userId || loading || refreshing}
            aria-label="Refresh my bookings"
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#090D16] px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:bg-slate-800/80 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin text-emerald-300' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>
        </div>
      </header>

      {/* Content States */}
      {loading ? (
        <BookingsSkeleton />
      ) : error ? (
        <div
          role="alert"
          className="mt-6 flex flex-col items-start justify-between gap-4 rounded-2xl border border-rose-500/30 bg-rose-950/20 p-6 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-3">
            <AlertCircle
              className="mt-0.5 h-5 w-5 shrink-0 text-rose-400"
              aria-hidden="true"
            />
            <div>
              <h2 className="text-sm font-semibold text-rose-200">
                Could not load bookings
              </h2>
              <p className="mt-1 text-sm text-rose-300/90">{error}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadBookings(userId)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-rose-400/40 bg-rose-500/15 px-4 py-2 text-sm font-medium text-rose-100 transition-colors hover:bg-rose-500/25"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            Retry
          </button>
        </div>
      ) : bookings.length === 0 ? (
        <div className="mt-6 rounded-3xl border border-dashed border-white/15 bg-[#111827]/70 px-6 py-14 text-center">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-400/25 bg-emerald-500/10 text-emerald-300">
            <Ticket className="h-6 w-6" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-base font-semibold text-white">No bookings yet</h2>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-slate-400">
            User <span className="font-mono text-slate-200">{userId}</span> has not created
            any reservations. Browse an event, lock a seat for 5 minutes, and complete demo
            or Stripe checkout.
          </p>
          <Link
            href="/"
            className="mt-6 inline-flex items-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500/15 px-5 py-2.5 text-sm font-medium text-emerald-200 transition-colors hover:bg-emerald-500/25 hover:text-white"
          >
            <span>Browse Events</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>
      ) : (
        <>
          {/* Desktop Table View */}
          <div className="mt-6 hidden overflow-hidden rounded-3xl border border-white/10 bg-[#111827]/90 shadow-2xl shadow-black/30 md:block">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-white/10 bg-[#090D16]/70 font-mono text-[11px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th scope="col" className="px-5 py-3.5">
                      Seat
                    </th>
                    <th scope="col" className="px-5 py-3.5">
                      Event &amp; Venue
                    </th>
                    <th scope="col" className="px-5 py-3.5">
                      Status
                    </th>
                    <th scope="col" className="px-5 py-3.5">
                      Amount
                    </th>
                    <th scope="col" className="px-5 py-3.5">
                      Identifiers
                    </th>
                    <th scope="col" className="px-5 py-3.5">
                      Timestamps
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {bookings.map((booking) => {
                    const badge = getStatusBadge(booking.status);
                    return (
                      <tr
                        key={booking.id}
                        className="transition-colors hover:bg-white/[0.025]"
                      >
                        <td className="px-5 py-4 align-top">
                          <span className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-200">
                            {booking.seatLabel}
                          </span>
                        </td>
                        <td className="px-5 py-4 align-top">
                          <Link
                            href={`/events/${booking.eventId}`}
                            className="font-semibold text-white transition-colors hover:text-emerald-300"
                          >
                            {booking.eventTitle}
                          </Link>
                          <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-400">
                            <MapPin className="h-3 w-3 text-slate-500" aria-hidden="true" />
                            <span>{booking.venue}</span>
                          </p>
                          <p className="mt-0.5 flex items-center gap-1.5 text-xs tabular-nums text-slate-500">
                            <Calendar className="h-3 w-3 text-slate-500" aria-hidden="true" />
                            <span>{formatTimestamp(booking.startsAt)}</span>
                          </p>
                        </td>
                        <td className="px-5 py-4 align-top">
                          <span
                            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        </td>
                        <td className="px-5 py-4 align-top font-mono font-semibold tabular-nums text-white">
                          {formatCurrency(booking.amountCents)}
                        </td>
                        <td className="px-5 py-4 align-top">
                          <div className="space-y-1.5">
                            <div className="flex flex-col gap-0.5">
                              <span className="font-mono text-[10px] uppercase tracking-wider text-slate-500">
                                Booking ID
                              </span>
                              <CopyableId value={booking.id} label="Booking ID" />
                            </div>
                            <div className="flex flex-col gap-0.5">
                              <span className="font-mono text-[10px] uppercase tracking-wider text-slate-500">
                                Payment Intent
                              </span>
                              <CopyableId
                                value={booking.paymentIntentId}
                                label="Payment Intent ID"
                              />
                            </div>
                          </div>
                        </td>
                        <td className="px-5 py-4 align-top font-mono text-[11px] tabular-nums text-slate-400">
                          <div>
                            <span className="text-slate-500">Created: </span>
                            <span>{formatTimestamp(booking.createdAt)}</span>
                          </div>
                          <div className="mt-1">
                            <span className="text-slate-500">Confirmed: </span>
                            <span
                              className={
                                booking.confirmedAt ? 'text-emerald-300/90' : 'text-slate-500'
                              }
                            >
                              {formatTimestamp(booking.confirmedAt)}
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile Card List View */}
          <div className="mt-6 space-y-4 md:hidden">
            {bookings.map((booking) => {
              const badge = getStatusBadge(booking.status);
              return (
                <article
                  key={booking.id}
                  className="rounded-2xl border border-white/10 bg-[#111827]/90 p-5 shadow-lg shadow-black/25"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-200">
                        {booking.seatLabel}
                      </span>
                      <div className="min-w-0">
                        <Link
                          href={`/events/${booking.eventId}`}
                          className="block truncate text-sm font-semibold text-white hover:text-emerald-300"
                        >
                          {booking.eventTitle}
                        </Link>
                        <p className="mt-0.5 truncate text-xs text-slate-400">{booking.venue}</p>
                      </div>
                    </div>
                    <span
                      className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </div>

                  <dl className="mt-4 space-y-2.5 border-t border-white/10 pt-3.5 text-xs">
                    <div className="flex items-center justify-between">
                      <dt className="text-slate-400">Amount</dt>
                      <dd className="font-mono font-semibold tabular-nums text-white">
                        {formatCurrency(booking.amountCents)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-slate-400">Booking ID</dt>
                      <dd>
                        <CopyableId value={booking.id} label="Booking ID" />
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-slate-400">Payment Intent</dt>
                      <dd>
                        <CopyableId
                          value={booking.paymentIntentId}
                          label="Payment Intent ID"
                        />
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                      <dt className="text-slate-500">Created</dt>
                      <dd className="text-slate-300">{formatTimestamp(booking.createdAt)}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                      <dt className="text-slate-500">Confirmed</dt>
                      <dd className={booking.confirmedAt ? 'text-emerald-300' : 'text-slate-500'}>
                        {formatTimestamp(booking.confirmedAt)}
                      </dd>
                    </div>
                  </dl>
                </article>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}