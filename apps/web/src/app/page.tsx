'use client';

import type { EventSummary } from '@seatlock/shared';
import {
  AlertCircle,
  ArrowRight,
  Calendar,
  Database,
  Grid3X3,
  Layers,
  MapPin,
  RefreshCw,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { API_BASE_URL, ApiError, apiClient } from '@/lib/api';
import { formatCurrency } from '@/lib/identity';

const PIPELINE_STEPS = [
  {
    id: 'redis',
    badge: 'Stage 01',
    title: 'Redis NX EX 300',
    description: 'Atomic 5-minute lease sheds burst contention before hitting Postgres.',
    icon: Zap,
    accent: 'text-emerald-300 border-emerald-400/25 bg-emerald-500/10',
  },
  {
    id: 'webhook',
    badge: 'Stage 02',
    title: 'Webhook Idempotency',
    description: 'Duplicate Stripe or demo callbacks short-circuit cleanly via event IDs.',
    icon: ShieldCheck,
    accent: 'text-amber-300 border-amber-400/25 bg-amber-500/10',
  },
  {
    id: 'postgres',
    badge: 'Stage 03',
    title: 'SELECT FOR UPDATE',
    description: 'Authoritative row lock guarantees at most one confirmed seat owner.',
    icon: Database,
    accent: 'text-rose-300 border-rose-400/25 bg-rose-500/10',
  },
] as const;

function formatEventDate(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function getAvailabilityBadge(event: EventSummary): {
  label: string;
  className: string;
} {
  const { total, available, held } = event.counts;
  if (available === 0 && held === 0) {
    return {
      label: 'Sold Out',
      className: 'border-rose-400/30 bg-rose-500/15 text-rose-300',
    };
  }
  if (available === 0 && held > 0) {
    return {
      label: 'All Held',
      className: 'border-amber-400/30 bg-amber-500/15 text-amber-300',
    };
  }
  if (total > 0 && available / total <= 0.25) {
    return {
      label: 'Selling Fast',
      className: 'border-amber-400/30 bg-amber-500/15 text-amber-300',
    };
  }
  return {
    label: 'Available',
    className: 'border-emerald-400/30 bg-emerald-500/15 text-emerald-300',
  };
}

function EventCardSkeleton() {
  return (
    <div
      className="flex flex-col rounded-2xl border border-white/10 bg-[#111827] p-6"
      aria-hidden="true"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="h-5 w-20 animate-pulse rounded-full bg-white/10" />
        <div className="h-6 w-16 animate-pulse rounded-lg bg-white/10" />
      </div>
      <div className="mt-4 h-6 w-3/4 animate-pulse rounded bg-white/10" />
      <div className="mt-2.5 h-4 w-full animate-pulse rounded bg-white/5" />
      <div className="mt-1.5 h-4 w-2/3 animate-pulse rounded bg-white/5" />
      <div className="mt-5 space-y-2">
        <div className="h-4 w-1/2 animate-pulse rounded bg-white/5" />
        <div className="h-4 w-2/3 animate-pulse rounded bg-white/5" />
      </div>
      <div className="mt-6 h-2 w-full animate-pulse rounded-full bg-white/10" />
      <div className="mt-3 flex justify-between">
        <div className="h-3.5 w-16 animate-pulse rounded bg-white/5" />
        <div className="h-3.5 w-16 animate-pulse rounded bg-white/5" />
        <div className="h-3.5 w-16 animate-pulse rounded bg-white/5" />
      </div>
      <div className="mt-6 h-10 w-full animate-pulse rounded-xl bg-white/10" />
    </div>
  );
}

export default function HomePage() {
  const [events, setEvents] = useState<EventSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadEvents = useCallback(async (options?: { silent?: boolean; signal?: AbortSignal }) => {
    const isSilent = options?.silent ?? false;
    if (isSilent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);

    try {
      const data = await apiClient.fetchEvents(options?.signal);
      setEvents(data);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Unable to load events from the API.');
      }
    } finally {
      if (!options?.signal?.aborted) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadEvents({ signal: controller.signal });
    return () => controller.abort();
  }, [loadEvents]);

  const totals = useMemo(() => {
    return events.reduce(
      (acc, event) => {
        acc.available += event.counts.available;
        acc.held += event.counts.held;
        acc.booked += event.counts.booked;
        acc.total += event.counts.total;
        return acc;
      },
      { available: 0, held: 0, booked: 0, total: 0 },
    );
  }, [events]);

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 sm:py-12 lg:px-8">
      {/* Hero Banner */}
      <section className="relative overflow-hidden rounded-3xl border border-white/10 bg-[#111827]/80 p-6 shadow-2xl shadow-black/40 backdrop-blur-sm sm:p-8 lg:p-10">
        <div
          className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-emerald-500/10 blur-3xl"
          aria-hidden="true"
        />
        <div className="relative flex flex-col gap-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-400/25 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
              <span
                className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]"
                aria-hidden="true"
              />
              Live Concurrency-Safe Ticketing
            </div>

            {!loading && !error && events.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
                <span className="rounded-lg border border-white/10 bg-[#090D16]/70 px-2.5 py-1 text-emerald-300">
                  {totals.available} available
                </span>
                <span className="rounded-lg border border-white/10 bg-[#090D16]/70 px-2.5 py-1 text-amber-300">
                  {totals.held} held
                </span>
                <span className="rounded-lg border border-white/10 bg-[#090D16]/70 px-2.5 py-1 text-rose-300">
                  {totals.booked} booked
                </span>
              </div>
            )}
          </div>

          <div className="max-w-3xl">
            <h1 className="text-3xl font-semibold tracking-tight text-white sm:text-4xl lg:text-5xl">
              Zero double bookings.{' '}
              <span className="bg-gradient-to-r from-emerald-300 via-emerald-200 to-teal-300 bg-clip-text text-transparent">
                Verified at every layer.
              </span>
            </h1>
            <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-base">
              Pick an event, race two browser tabs for the same seat, and watch the live
              3-state locking pipeline serialize holds, webhooks, and final PostgreSQL
              confirmations in real time.
            </p>
          </div>

          {/* 3-State Locking Pipeline Strip */}
          <ol
            aria-label="Three-stage seat locking pipeline"
            className="grid grid-cols-1 gap-3 md:grid-cols-3 md:gap-4"
          >
            {PIPELINE_STEPS.map(({ id, badge, title, description, icon: Icon, accent }, index) => (
              <li
                key={id}
                className="relative flex flex-col rounded-2xl border border-white/10 bg-[#090D16]/75 p-4 transition-colors hover:border-white/20"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 font-mono text-[11px] font-medium ${accent}`}
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    {badge}
                  </span>
                  {index < PIPELINE_STEPS.length - 1 && (
                    <ArrowRight
                      className="hidden h-4 w-4 text-slate-600 md:block"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <h2 className="mt-3 font-mono text-sm font-semibold text-white">
                  {title}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">
                  {description}
                </p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Event Catalog */}
      <section aria-labelledby="catalog-heading" className="mt-10 sm:mt-12">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-slate-400">
              <Layers className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              Event Catalog
            </div>
            <h2
              id="catalog-heading"
              className="mt-1 text-2xl font-semibold tracking-tight text-white"
            >
              Upcoming Sessions
            </h2>
          </div>

          <div className="flex items-center gap-3">
            {!loading && !error && (
              <span className="font-mono text-xs tabular-nums text-slate-400">
                {events.length} {events.length === 1 ? 'event' : 'events'}
              </span>
            )}
            <button
              type="button"
              onClick={() => void loadEvents({ silent: true })}
              disabled={loading || refreshing}
              aria-label="Refresh event availability"
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#111827] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-white/20 hover:bg-slate-800/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#090D16] disabled:opacity-60"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin text-emerald-300' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {loading ? (
          <div
            className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3"
            aria-label="Loading events"
          >
            <EventCardSkeleton />
            <EventCardSkeleton />
            <EventCardSkeleton />
          </div>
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
                <h3 className="text-sm font-semibold text-rose-200">
                  Failed to load events
                </h3>
                <p className="mt-1 text-sm text-rose-300/90">{error}</p>
                <p className="mt-1 font-mono text-xs text-slate-400">
                  API endpoint: {API_BASE_URL}/api/events
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadEvents()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-rose-400/40 bg-rose-500/15 px-4 py-2 text-sm font-medium text-rose-100 transition-colors hover:bg-rose-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#090D16]"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Retry
            </button>
          </div>
        ) : events.length === 0 ? (
          <div className="mt-6 rounded-2xl border border-white/10 bg-[#111827] p-10 text-center">
            <p className="text-sm font-medium text-slate-200">
              No events are currently scheduled.
            </p>
            <p className="mt-1 text-xs text-slate-400">
              Seed the database and click Refresh to populate the catalog.
            </p>
          </div>
        ) : (
          <div className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {events.map((event) => {
              const badge = getAvailabilityBadge(event);
              const total = Math.max(event.counts.total, 1);
              const availablePct = (event.counts.available / total) * 100;
              const heldPct = (event.counts.held / total) * 100;
              const bookedPct = (event.counts.booked / total) * 100;

              return (
                <article
                  key={event.id}
                  className="group relative flex flex-col rounded-2xl border border-white/10 bg-[#111827] p-6 shadow-lg shadow-black/25 transition-all duration-200 hover:-translate-y-0.5 hover:border-emerald-400/35 hover:shadow-[0_16px_40px_-16px_rgba(16,185,129,0.28)]"
                >
                  <div className="flex items-start justify-between gap-3">
                    <span
                      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                    <span className="font-mono text-lg font-semibold tabular-nums text-white">
                      {formatCurrency(event.priceCents)}
                    </span>
                  </div>

                  <h3 className="mt-4 text-lg font-semibold tracking-tight text-white transition-colors group-hover:text-emerald-200">
                    {event.title}
                  </h3>
                  <p className="mt-2 line-clamp-2 text-sm leading-relaxed text-slate-400">
                    {event.description}
                  </p>

                  <dl className="mt-5 space-y-2 text-xs text-slate-300">
                    <div className="flex items-center gap-2">
                      <MapPin
                        className="h-3.5 w-3.5 shrink-0 text-slate-500"
                        aria-hidden="true"
                      />
                      <dt className="sr-only">Venue</dt>
                      <dd className="truncate">{event.venue}</dd>
                    </div>
                    <div className="flex items-center gap-2">
                      <Calendar
                        className="h-3.5 w-3.5 shrink-0 text-slate-500"
                        aria-hidden="true"
                      />
                      <dt className="sr-only">Date and time</dt>
                      <dd className="tabular-nums">{formatEventDate(event.startsAt)}</dd>
                    </div>
                    <div className="flex items-center gap-2">
                      <Grid3X3
                        className="h-3.5 w-3.5 shrink-0 text-slate-500"
                        aria-hidden="true"
                      />
                      <dt className="sr-only">Seat grid layout</dt>
                      <dd className="font-mono tabular-nums text-slate-400">
                        {event.rowsCount}×{event.colsCount} grid · {event.counts.total} seats
                      </dd>
                    </div>
                  </dl>

                  {/* Segmented Availability Bar */}
                  <div className="mt-6">
                    <div
                      className="flex h-2 w-full overflow-hidden rounded-full bg-slate-800"
                      role="img"
                      aria-label={`${event.counts.available} available, ${event.counts.held} held, ${event.counts.booked} booked out of ${event.counts.total} seats`}
                    >
                      {availablePct > 0 && (
                        <div
                          className="h-full bg-emerald-400 transition-all duration-300"
                          style={{ width: `${availablePct}%` }}
                        />
                      )}
                      {heldPct > 0 && (
                        <div
                          className="h-full bg-amber-400 transition-all duration-300"
                          style={{ width: `${heldPct}%` }}
                        />
                      )}
                      {bookedPct > 0 && (
                        <div
                          className="h-full bg-rose-500 transition-all duration-300"
                          style={{ width: `${bookedPct}%` }}
                        />
                      )}
                    </div>

                    <div className="mt-2.5 flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                      <span className="inline-flex items-center gap-1.5 text-emerald-300">
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                          aria-hidden="true"
                        />
                        {event.counts.available} open
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-amber-300">
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-amber-400"
                          aria-hidden="true"
                        />
                        {event.counts.held} held
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-rose-300">
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-rose-500"
                          aria-hidden="true"
                        />
                        {event.counts.booked} booked
                      </span>
                    </div>
                  </div>

                  <div className="mt-auto pt-6">
                    <Link
                      href={`/events/${event.id}`}
                      aria-label={`Select seats for ${event.title}`}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/30 bg-emerald-500/15 px-4 py-2.5 text-sm font-medium text-emerald-200 transition-all hover:border-emerald-300/60 hover:bg-emerald-500/25 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827] active:scale-[0.99]"
                    >
                      <span>Select Seats</span>
                      <ArrowRight
                        className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
                        aria-hidden="true"
                      />
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
