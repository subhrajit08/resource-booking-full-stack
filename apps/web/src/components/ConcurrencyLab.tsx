'use client';

import type { SeatDTO } from '@seatlock/shared';
import {
  Activity,
  ChevronDown,
  FlaskConical,
  Loader2,
  Repeat2,
  RotateCcw,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ApiError, apiClient, type ResetEventResponse } from '@/lib/api';
import { clearHoldToken } from '@/lib/identity';
import { getSeatVisualState } from '@/lib/seat-state';

export interface ConcurrencyLabProps {
  eventId: string;
  seats: SeatDTO[];
  currentUserId: string;
  nowMs: number;
  latestBookingId: string | null;
  onEventReset: () => Promise<void> | void;
}

interface RaceCallOutcome {
  index: number;
  userId: string;
  status: number;
  latencyMs: number;
  code?: string;
}

interface RaceSummary {
  seatLabel: string;
  created201: number;
  conflict409: number;
  otherErrors: number;
  minMs: number;
  p95Ms: number;
  maxMs: number;
  wallMs: number;
  outcomes: RaceCallOutcome[];
}

interface ReplayCallOutcome {
  index: number;
  status: number;
  latencyMs: number;
  idempotentReplay: boolean;
  outcome: string;
  error?: string;
}

interface ReplaySummary {
  bookingId: string;
  webhookEventId: string;
  processedCount: number;
  replayedCount: number;
  failedCount: number;
  results: ReplayCallOutcome[];
}

function generateWebhookEventId(): string {
  const short =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `evt_replay_${short}`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

export function ConcurrencyLab({
  eventId,
  seats,
  currentUserId,
  nowMs,
  latestBookingId,
  onEventReset,
}: ConcurrencyLabProps) {
  const [expanded, setExpanded] = useState(false);

  // Race test state
  const [targetSeatId, setTargetSeatId] = useState<string>('');
  const [racing, setRacing] = useState(false);
  const [raceSummary, setRaceSummary] = useState<RaceSummary | null>(null);
  const [raceError, setRaceError] = useState<string | null>(null);

  // Webhook replay state
  const [bookingIdInput, setBookingIdInput] = useState<string>('');
  const [hasCustomBookingId, setHasCustomBookingId] = useState(false);
  const [webhookEventId, setWebhookEventId] = useState<string>(() => generateWebhookEventId());
  const [replaying, setReplaying] = useState(false);
  const [replaySummary, setReplaySummary] = useState<ReplaySummary | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);

  // Reset event state
  const [resetting, setResetting] = useState(false);
  const [resetResult, setResetResult] = useState<ResetEventResponse | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);

  const availableSeats = useMemo(
    () => seats.filter((seat) => getSeatVisualState(seat, currentUserId, nowMs) === 'AVAILABLE'),
    [seats, currentUserId, nowMs],
  );

  // Keep a sensible default target seat selected (auto-picking first AVAILABLE seat).
  useEffect(() => {
    const exists = seats.some((seat) => seat.id === targetSeatId);
    if (!exists) {
      setTargetSeatId(availableSeats[0]?.id ?? seats[0]?.id ?? '');
    }
  }, [availableSeats, seats, targetSeatId]);

  useEffect(() => {
    if (latestBookingId && !hasCustomBookingId) {
      setBookingIdInput(latestBookingId);
    }
  }, [latestBookingId, hasCustomBookingId]);

  const handleFireRace = async () => {
    const seat = seats.find((item) => item.id === targetSeatId) ?? availableSeats[0];
    if (!seat || racing) {
      return;
    }

    setRacing(true);
    setRaceError(null);
    setRaceSummary(null);

    const wallStart = performance.now();
    try {
      const promises = Array.from({ length: 50 }, async (_, i): Promise<RaceCallOutcome> => {
        const userId = `race_user_${i}`;
        const start = performance.now();
        try {
          await apiClient.holdSeat(seat.id, userId);
          return {
            index: i,
            userId,
            status: 201,
            latencyMs: Math.round(performance.now() - start),
          };
        } catch (err) {
          const latencyMs = Math.round(performance.now() - start);
          if (err instanceof ApiError) {
            return {
              index: i,
              userId,
              status: err.status,
              latencyMs,
              code: err.code,
            };
          }
          return {
            index: i,
            userId,
            status: 0,
            latencyMs,
            code: 'NETWORK_ERROR',
          };
        }
      });

      const outcomes = await Promise.all(promises);
      const wallMs = Math.round(performance.now() - wallStart);
      const sortedLatencies = outcomes.map((o) => o.latencyMs).sort((a, b) => a - b);

      let created201 = 0;
      let conflict409 = 0;
      let otherErrors = 0;
      for (const outcome of outcomes) {
        if (outcome.status === 201) created201 += 1;
        else if (outcome.status === 409) conflict409 += 1;
        else otherErrors += 1;
      }

      setRaceSummary({
        seatLabel: seat.seatLabel,
        created201,
        conflict409,
        otherErrors,
        minMs: sortedLatencies[0] ?? 0,
        p95Ms: percentile(sortedLatencies, 95),
        maxMs: sortedLatencies[sortedLatencies.length - 1] ?? 0,
        wallMs,
        outcomes,
      });
    } catch (err) {
      setRaceError(err instanceof Error ? err.message : 'Race test failed.');
    } finally {
      setRacing(false);
    }
  };

  const handleFireReplay = async () => {
    const trimmedBookingId = bookingIdInput.trim();
    if (!trimmedBookingId || replaying) {
      setReplayError('Enter or create a booking ID first.');
      return;
    }

    const fixedEventId = webhookEventId.trim() || generateWebhookEventId();
    setWebhookEventId(fixedEventId);
    setReplaying(true);
    setReplayError(null);
    setReplaySummary(null);

    try {
      const results = await Promise.all(
        [1, 2, 3].map(async (index): Promise<ReplayCallOutcome> => {
          const start = performance.now();
          try {
            const res = await apiClient.simulatePayment(trimmedBookingId, fixedEventId);
            return {
              index,
              status: 200,
              latencyMs: Math.round(performance.now() - start),
              idempotentReplay: res.idempotentReplay,
              outcome: res.outcome ?? (res.idempotentReplay ? 'REPLAYED' : 'OK'),
            };
          } catch (err) {
            const latencyMs = Math.round(performance.now() - start);
            return {
              index,
              status: err instanceof ApiError ? err.status : 0,
              latencyMs,
              idempotentReplay: false,
              outcome: 'ERROR',
              error: err instanceof Error ? err.message : 'Request failed',
            };
          }
        }),
      );

      const processedCount = results.filter((r) => r.status === 200 && !r.idempotentReplay).length;
      const replayedCount = results.filter((r) => r.status === 200 && r.idempotentReplay).length;
      const failedCount = results.filter((r) => r.status !== 200).length;

      setReplaySummary({
        bookingId: trimmedBookingId,
        webhookEventId: fixedEventId,
        processedCount,
        replayedCount,
        failedCount,
        results,
      });
    } catch (err) {
      setReplayError(err instanceof Error ? err.message : 'Webhook replay test failed.');
    } finally {
      setReplaying(false);
    }
  };

  const handleResetEvent = async () => {
    if (resetting) return;
    setResetting(true);
    setResetError(null);
    setResetResult(null);

    try {
      const result = await apiClient.resetEvent(eventId);
      for (const seat of seats) {
        clearHoldToken(seat.id);
      }
      setRaceSummary(null);
      setReplaySummary(null);
      setBookingIdInput('');
      setHasCustomBookingId(false);
      setWebhookEventId(generateWebhookEventId());
      setResetResult(result);
      await onEventReset();
    } catch (err) {
      setResetError(err instanceof ApiError ? err.message : 'Failed to reset demo event.');
    } finally {
      setResetting(false);
    }
  };

  const latencyScaleMax = raceSummary ? Math.max(raceSummary.maxMs, 1) : 1;

  return (
    <section
      aria-label="Concurrency and idempotency lab"
      className="mt-8 overflow-hidden rounded-3xl border border-white/10 bg-[#111827]/90 shadow-2xl shadow-black/35"
    >
      {/* Collapsible Header */}
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-controls="concurrency-lab-panel"
        className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-white/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-400/70 sm:px-6"
      >
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/15 text-emerald-300">
            <FlaskConical className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-white sm:text-base">
              Concurrency &amp; Idempotency Lab
            </h2>
            <p className="text-xs text-slate-400">
              Run live contention proofs directly against Redis, webhooks, and PostgreSQL.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="hidden rounded-full border border-white/10 bg-[#090D16] px-2.5 py-1 font-mono text-[10px] text-emerald-300 sm:inline-flex">
            50x Hold Race
          </span>
          <span className="hidden rounded-full border border-white/10 bg-[#090D16] px-2.5 py-1 font-mono text-[10px] text-amber-300 sm:inline-flex">
            3x Webhook Replay
          </span>
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-slate-300">
            <ChevronDown
              className={`h-4 w-4 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </span>
        </div>
      </button>

      {expanded && (
        <div
          id="concurrency-lab-panel"
          className="grid grid-cols-1 gap-5 border-t border-white/10 p-5 lg:grid-cols-3 sm:p-6"
        >
          {/* 1. 50-Request Parallel Race */}
          <div className="flex flex-col rounded-2xl border border-white/10 bg-[#090D16]/80 p-4">
            <div className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-emerald-300" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-white">50-Request Parallel Race</h3>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              Fires 50 simultaneous <code className="font-mono text-slate-200">POST /hold</code>{' '}
              requests for the same seat via <code className="font-mono text-slate-200">Promise.all</code>.
            </p>

            <div className="mt-4 space-y-3">
              <label className="block text-[11px] font-medium text-slate-400">
                Target Seat
                <select
                  value={targetSeatId}
                  onChange={(e) => setTargetSeatId(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-white/15 bg-[#111827] px-3 py-2 font-mono text-xs text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70"
                >
                  {seats.map((seat) => {
                    const state = getSeatVisualState(seat, currentUserId, nowMs);
                    return (
                      <option key={seat.id} value={seat.id}>
                        {seat.seatLabel} — {state === 'AVAILABLE' ? 'AVAILABLE' : state}
                      </option>
                    );
                  })}
                </select>
              </label>

              <button
                type="button"
                onClick={() => void handleFireRace()}
                disabled={racing || seats.length === 0}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-400/35 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200 transition-colors hover:bg-emerald-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {racing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    <span>Racing 50 Requests…</span>
                  </>
                ) : (
                  <>
                    <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Fire 50 Concurrent Holds</span>
                  </>
                )}
              </button>
            </div>

            {raceError && (
              <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-950/30 px-2.5 py-2 text-xs text-rose-200">
                {raceError}
              </p>
            )}

            {raceSummary && (
              <div className="mt-4 space-y-3 border-t border-white/10 pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                  <span className="text-emerald-300">
                    {raceSummary.created201} × 201 Created
                  </span>
                  <span className="text-amber-300">
                    {raceSummary.conflict409} × 409 Conflict
                  </span>
                  {raceSummary.otherErrors > 0 && (
                    <span className="text-rose-300">
                      {raceSummary.otherErrors} × Other
                    </span>
                  )}
                </div>

                {/* Stacked Proportion Bar */}
                <div
                  className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-800"
                  role="img"
                  aria-label={`${raceSummary.created201} created, ${raceSummary.conflict409} conflicts, ${raceSummary.otherErrors} errors`}
                >
                  {raceSummary.created201 > 0 && (
                    <div
                      className="h-full bg-emerald-400"
                      style={{ width: `${(raceSummary.created201 / 50) * 100}%` }}
                    />
                  )}
                  {raceSummary.conflict409 > 0 && (
                    <div
                      className="h-full bg-amber-400"
                      style={{ width: `${(raceSummary.conflict409 / 50) * 100}%` }}
                    />
                  )}
                  {raceSummary.otherErrors > 0 && (
                    <div
                      className="h-full bg-rose-500"
                      style={{ width: `${(raceSummary.otherErrors / 50) * 100}%` }}
                    />
                  )}
                </div>

                {/* 50-Request Slot Strip */}
                <div
                  className="grid grid-cols-10 gap-1"
                  aria-label="Individual outcomes for 50 parallel requests"
                >
                  {raceSummary.outcomes.map((item) => (
                    <span
                      key={item.index}
                      title={`${item.userId}: HTTP ${item.status} (${item.latencyMs}ms)`}
                      className={`h-2.5 rounded-sm ${
                        item.status === 201
                          ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]'
                          : item.status === 409
                            ? 'bg-amber-400/70'
                            : 'bg-rose-500'
                      }`}
                    />
                  ))}
                </div>

                {/* Min / p95 / Max Latency Bars */}
                <div className="space-y-1.5 rounded-xl border border-white/10 bg-[#111827]/70 p-2.5 font-mono text-[10px] tabular-nums">
                  <div className="mb-1 flex items-center justify-between text-slate-400">
                    <span className="inline-flex items-center gap-1">
                      <Activity className="h-3 w-3 text-slate-400" aria-hidden="true" />
                      Latency ({raceSummary.seatLabel})
                    </span>
                    <span>wall {raceSummary.wallMs}ms</span>
                  </div>
                  {(
                    [
                      ['min', raceSummary.minMs, 'bg-emerald-400'],
                      ['p95', raceSummary.p95Ms, 'bg-amber-400'],
                      ['max', raceSummary.maxMs, 'bg-rose-400'],
                    ] as const
                  ).map(([label, ms, color]) => (
                    <div key={label} className="grid grid-cols-[2rem_1fr_3.25rem] items-center gap-2">
                      <span className="text-slate-400">{label}</span>
                      <div className="h-1.5 overflow-hidden rounded-full bg-slate-800">
                        <div
                          className={`h-full rounded-full ${color}`}
                          style={{ width: `${Math.max(4, (ms / latencyScaleMax) * 100)}%` }}
                        />
                      </div>
                      <span className="text-right text-slate-200">{ms}ms</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 2. 3x Webhook Replay Test */}
          <div className="flex flex-col rounded-2xl border border-white/10 bg-[#090D16]/80 p-4">
            <div className="flex items-center gap-2">
              <Repeat2 className="h-4 w-4 text-amber-300" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-white">3× Webhook Replay Test</h3>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              Sends 3 identical <code className="font-mono text-slate-200">webhookEventId</code>{' '}
              deliveries simultaneously to verify idempotent deduplication.
            </p>

            <div className="mt-4 space-y-3">
              <label className="block text-[11px] font-medium text-slate-400">
                <span className="flex items-center justify-between gap-2">
                  <span>Booking ID</span>
                  {latestBookingId && hasCustomBookingId && (
                    <button
                      type="button"
                      onClick={() => {
                        setHasCustomBookingId(false);
                        setBookingIdInput(latestBookingId);
                      }}
                      className="font-mono text-[10px] text-emerald-300 hover:underline"
                    >
                      Use latest
                    </button>
                  )}
                </span>
                <input
                  type="text"
                  value={bookingIdInput}
                  onChange={(e) => {
                    setHasCustomBookingId(true);
                    setBookingIdInput(e.target.value);
                  }}
                  placeholder="Hold & checkout a seat, or paste UUID"
                  className="mt-1.5 w-full rounded-xl border border-white/15 bg-[#111827] px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
                />
              </label>

              <div className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#111827] px-3 py-1.5 font-mono text-[10px]">
                <span className="truncate text-slate-300" title={webhookEventId}>
                  {webhookEventId}
                </span>
                <button
                  type="button"
                  onClick={() => setWebhookEventId(generateWebhookEventId())}
                  className="shrink-0 text-amber-300 hover:text-amber-200"
                >
                  New ID
                </button>
              </div>

              <button
                type="button"
                onClick={() => void handleFireReplay()}
                disabled={replaying || bookingIdInput.trim().length === 0}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-amber-400/35 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200 transition-colors hover:bg-amber-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {replaying ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    <span>Replaying 3×…</span>
                  </>
                ) : (
                  <>
                    <Repeat2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Fire 3× Webhook Replay</span>
                  </>
                )}
              </button>
            </div>

            {replayError && (
              <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-950/30 px-2.5 py-2 text-xs text-rose-200">
                {replayError}
              </p>
            )}

            {replaySummary && (
              <div className="mt-4 space-y-2.5 border-t border-white/10 pt-3 font-mono text-[11px]">
                <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                  <span className="text-emerald-300">
                    {replaySummary.processedCount} × replay: false
                  </span>
                  <span className="text-amber-300">
                    {replaySummary.replayedCount} × replay: true
                  </span>
                </div>

                <ul className="space-y-1.5">
                  {replaySummary.results.map((item) => (
                    <li
                      key={item.index}
                      className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-[#111827] px-2.5 py-1.5 text-[10px]"
                    >
                      <span className="text-slate-400">#{item.index}</span>
                      <span
                        className={
                          item.status !== 200
                            ? 'text-rose-300'
                            : item.idempotentReplay
                              ? 'text-amber-300'
                              : 'text-emerald-300'
                        }
                      >
                        {item.status === 200
                          ? item.idempotentReplay
                            ? 'idempotentReplay: true'
                            : `${item.outcome} (replay: false)`
                          : item.error ?? `HTTP ${item.status}`}
                      </span>
                      <span className="tabular-nums text-slate-500">{item.latencyMs}ms</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* 3. Reset Event Demo */}
          <div className="flex flex-col rounded-2xl border border-white/10 bg-[#090D16]/80 p-4">
            <div className="flex items-center gap-2">
              <RotateCcw className="h-4 w-4 text-rose-300" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-white">Reset Demo Event</h3>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              Clears all PostgreSQL bookings, restores every seat to{' '}
              <code className="font-mono text-emerald-300">AVAILABLE</code>, releases Redis
              locks, and broadcasts live <code className="font-mono text-slate-200">SEAT_RELEASED</code>{' '}
              updates to every connected tab.
            </p>

            <div className="mt-auto pt-5">
              <button
                type="button"
                onClick={() => void handleResetEvent()}
                disabled={resetting}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-rose-400/35 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {resetting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    <span>Resetting Event…</span>
                  </>
                ) : (
                  <>
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Reset Event Demo</span>
                  </>
                )}
              </button>

              {resetError && (
                <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-950/30 px-2.5 py-2 text-xs text-rose-200">
                  {resetError}
                </p>
              )}

              {resetResult && (
                <p className="mt-3 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-2 font-mono text-[11px] text-emerald-200">
                  Reset {resetResult.seatsReset} seats · deleted {resetResult.bookingsDeleted}{' '}
                  {resetResult.bookingsDeleted === 1 ? 'booking' : 'bookings'}.
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}