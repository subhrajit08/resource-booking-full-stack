'use client';

import type { SeatDTO } from '@seatlock/shared';
import { Check, Loader2, Lock, Radio, WifiOff } from 'lucide-react';
import { useMemo } from 'react';
import { getSeatVisualState, type SeatVisualState } from '@/lib/seat-state';

export type StreamConnectionStatus = 'connecting' | 'live' | 'reconnecting';

export interface SeatGridProps {
  seats: SeatDTO[];
  rowsCount: number;
  colsCount: number;
  currentUserId: string;
  selectedSeatId: string | null;
  busySeatId?: string | null;
  nowMs: number;
  streamStatus: StreamConnectionStatus;
  onSelectSeat: (seat: SeatDTO) => void;
}

function getRowLabel(rowIndex: number): string {
  const code = 65 + rowIndex;
  return code >= 65 && code <= 90 ? String.fromCharCode(code) : `R${rowIndex + 1}`;
}

function getAccessibleLabel(
  seatLabel: string,
  state: SeatVisualState,
  isSelected: boolean,
): string {
  const statusText =
    state === 'AVAILABLE'
      ? 'Available'
      : state === 'HELD_BY_YOU'
        ? 'Held by you'
        : state === 'HELD_BY_OTHERS'
          ? 'Held by another user'
          : 'Booked';
  return isSelected
    ? `Seat ${seatLabel}, ${statusText}, selected`
    : `Seat ${seatLabel}, ${statusText}`;
}

export function SeatGrid({
  seats,
  rowsCount,
  colsCount,
  currentUserId,
  selectedSeatId,
  busySeatId = null,
  nowMs,
  streamStatus,
  onSelectSeat,
}: SeatGridProps) {
  const seatMap = useMemo(() => {
    const map = new Map<string, SeatDTO>();
    for (const seat of seats) {
      map.set(`${seat.rowIndex}:${seat.colIndex}`, seat);
    }
    return map;
  }, [seats]);

  const counts = useMemo(() => {
    let available = 0;
    let heldByYou = 0;
    let heldByOthers = 0;
    let booked = 0;

    for (const seat of seats) {
      const visualState = getSeatVisualState(seat, currentUserId, nowMs);
      if (visualState === 'AVAILABLE') available += 1;
      else if (visualState === 'HELD_BY_YOU') heldByYou += 1;
      else if (visualState === 'HELD_BY_OTHERS') heldByOthers += 1;
      else booked += 1;
    }

    return { available, heldByYou, heldByOthers, booked };
  }, [seats, currentUserId, nowMs]);

  const rowIndices = useMemo(
    () => Array.from({ length: rowsCount }, (_, index) => index),
    [rowsCount],
  );
  const colIndices = useMemo(
    () => Array.from({ length: colsCount }, (_, index) => index),
    [colsCount],
  );

  return (
    <section
      aria-label="Interactive seat map"
      className="rounded-3xl border border-white/10 bg-[#111827]/90 p-5 shadow-2xl shadow-black/35 backdrop-blur-sm sm:p-7"
    >
      {/* Top Status & Live Counters */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
        <div className="flex flex-wrap items-center gap-2.5">
          {streamStatus === 'live' ? (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-2 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-3 py-1 font-mono text-[11px] font-medium text-emerald-300"
            >
              <span className="relative flex h-2 w-2" aria-hidden="true">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
              </span>
              Live SSE
            </span>
          ) : streamStatus === 'reconnecting' ? (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-2 rounded-full border border-amber-400/30 bg-amber-500/15 px-3 py-1 font-mono text-[11px] font-medium text-amber-300"
            >
              <WifiOff className="h-3 w-3 animate-pulse" aria-hidden="true" />
              Reconnecting
            </span>
          ) : (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3 py-1 font-mono text-[11px] font-medium text-slate-300"
            >
              <Radio className="h-3 w-3 animate-pulse text-slate-400" aria-hidden="true" />
              Connecting
            </span>
          )}

          <span className="text-xs text-slate-400">
            Click an available seat to place a 5-minute lock
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
          <span className="rounded-lg border border-white/10 bg-[#090D16]/80 px-2 py-1 text-emerald-300">
            {counts.available} open
          </span>
          <span className="rounded-lg border border-white/10 bg-[#090D16]/80 px-2 py-1 text-amber-300">
            {counts.heldByYou + counts.heldByOthers} held
          </span>
          <span className="rounded-lg border border-white/10 bg-[#090D16]/80 px-2 py-1 text-rose-300">
            {counts.booked} booked
          </span>
        </div>
      </div>

      {/* Curved Stage / Main Floor Header */}
      <div className="mx-auto mt-6 max-w-xl px-4">
        <div className="relative flex flex-col items-center">
          <svg
            viewBox="0 0 420 44"
            className="h-10 w-full overflow-visible"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="stageArcGradient" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="rgba(16,185,129,0)" />
                <stop offset="25%" stopColor="rgba(52,211,153,0.55)" />
                <stop offset="50%" stopColor="rgba(110,231,183,0.95)" />
                <stop offset="75%" stopColor="rgba(52,211,153,0.55)" />
                <stop offset="100%" stopColor="rgba(16,185,129,0)" />
              </linearGradient>
              <linearGradient id="stageGlowFill" x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="rgba(16,185,129,0.22)" />
                <stop offset="100%" stopColor="rgba(16,185,129,0)" />
              </linearGradient>
            </defs>
            <path
              d="M 16 36 Q 210 -6 404 36 L 404 44 L 16 44 Z"
              fill="url(#stageGlowFill)"
            />
            <path
              d="M 16 36 Q 210 -6 404 36"
              fill="none"
              stroke="url(#stageArcGradient)"
              strokeWidth="3"
              strokeLinecap="round"
            />
          </svg>
          <span className="-mt-4 font-mono text-[11px] font-semibold uppercase tracking-[0.28em] text-emerald-200/90">
            Stage / Main Floor
          </span>
        </div>
      </div>

      {/* Seat Matrix with Mobile Horizontal Scroll Fallback */}
      <div className="mt-7 overflow-x-auto pb-2">
        <div className="mx-auto min-w-fit px-1">
          {/* Column Numbers */}
          <div className="mb-2 flex items-center gap-2">
            <span className="w-6 shrink-0" aria-hidden="true" />
            <div
              className="grid gap-1.5 sm:gap-2"
              style={{ gridTemplateColumns: `repeat(${colsCount}, minmax(2.5rem, 1fr))` }}
            >
              {colIndices.map((colIndex) => (
                <span
                  key={colIndex}
                  className="w-10 text-center font-mono text-[11px] font-medium tabular-nums text-slate-500 sm:w-11"
                >
                  {colIndex + 1}
                </span>
              ))}
            </div>
            <span className="w-6 shrink-0" aria-hidden="true" />
          </div>

          {/* Seat Rows */}
          <div className="flex flex-col gap-2" role="group" aria-label="Venue seating rows">
            {rowIndices.map((rowIndex) => {
              const rowLabel = getRowLabel(rowIndex);
              return (
                <div key={rowIndex} className="flex items-center gap-2">
                  <span
                    className="w-6 shrink-0 text-center font-mono text-xs font-semibold text-slate-400"
                    aria-hidden="true"
                  >
                    {rowLabel}
                  </span>

                  <div
                    className="grid gap-1.5 sm:gap-2"
                    style={{ gridTemplateColumns: `repeat(${colsCount}, minmax(2.5rem, 1fr))` }}
                  >
                    {colIndices.map((colIndex) => {
                      const seat = seatMap.get(`${rowIndex}:${colIndex}`);
                      if (!seat) {
                        return (
                          <div
                            key={`${rowIndex}:${colIndex}`}
                            className="h-10 w-10 sm:h-11 sm:w-11"
                            aria-hidden="true"
                          />
                        );
                      }

                      const visualState = getSeatVisualState(seat, currentUserId, nowMs);
                      const isSelected = selectedSeatId === seat.id;
                      const isBusy = busySeatId === seat.id;
                      const isOtherSeatBusy = busySeatId !== null && !isBusy;
                      const isDisabled =
                        busySeatId !== null ||
                        visualState === 'BOOKED' ||
                        visualState === 'HELD_BY_OTHERS';

                      let seatClasses = '';
                      if (visualState === 'AVAILABLE') {
                        seatClasses = isSelected
                          ? 'border-emerald-300 bg-emerald-500/30 text-white ring-2 ring-emerald-300/70 shadow-[0_0_20px_-4px_rgba(16,185,129,0.75)]'
                          : isOtherSeatBusy
                            ? 'cursor-wait border-emerald-400/25 bg-emerald-500/10 text-emerald-200/70 opacity-65'
                            : 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200 hover:-translate-y-0.5 hover:border-emerald-300/75 hover:bg-emerald-500/25 hover:text-white hover:shadow-[0_6px_16px_-6px_rgba(16,185,129,0.65)]';
                      } else if (visualState === 'HELD_BY_YOU') {
                        seatClasses = isSelected
                          ? 'border-amber-300 bg-amber-500/30 text-amber-50 ring-2 ring-amber-300/80 shadow-[0_0_22px_-4px_rgba(245,158,11,0.75)]'
                          : isOtherSeatBusy
                            ? 'cursor-wait border-amber-400/40 bg-amber-500/15 text-amber-100/70 opacity-65'
                            : 'border-amber-400/60 bg-amber-500/20 text-amber-100 ring-1 ring-amber-400/40 hover:-translate-y-0.5 hover:border-amber-300 hover:bg-amber-500/30';
                      } else if (visualState === 'HELD_BY_OTHERS') {
                        seatClasses =
                          'cursor-not-allowed border-slate-600/50 bg-slate-800/80 text-slate-400 opacity-85';
                      } else {
                        seatClasses =
                          'cursor-not-allowed border-rose-500/25 bg-rose-950/35 text-rose-300/60 opacity-65';
                      }

                      return (
                        <button
                          key={seat.id}
                          type="button"
                          data-seat-label={seat.seatLabel}
                          data-seat-state={visualState}
                          aria-label={getAccessibleLabel(seat.seatLabel, visualState, isSelected)}
                          aria-pressed={isSelected}
                          disabled={isDisabled}
                          title={
                            visualState === 'HELD_BY_OTHERS'
                              ? `${seat.seatLabel} is currently held by another user`
                              : visualState === 'BOOKED'
                                ? `${seat.seatLabel} is already booked`
                                : visualState === 'HELD_BY_YOU'
                                  ? `${seat.seatLabel} is held by you`
                                  : `Select seat ${seat.seatLabel}`
                          }
                          onClick={() => onSelectSeat(seat)}
                          className={`group relative flex h-10 w-10 flex-col items-center justify-center rounded-xl border font-mono text-[11px] font-semibold tabular-nums transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827] active:scale-95 sm:h-11 sm:w-11 ${seatClasses}`}
                        >
                          {visualState === 'HELD_BY_YOU' && !isBusy && (
                            <span
                              className="pointer-events-none absolute -inset-0.5 animate-pulse rounded-xl border border-amber-400/55"
                              aria-hidden="true"
                            />
                          )}

                          {isBusy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : visualState === 'HELD_BY_OTHERS' ? (
                            <>
                              <Lock className="h-3 w-3 text-slate-400" aria-hidden="true" />
                              <span className="mt-0.5 text-[9px] leading-none text-slate-500">
                                {seat.seatLabel}
                              </span>
                            </>
                          ) : visualState === 'BOOKED' ? (
                            <>
                              <Check className="h-3 w-3 text-rose-400/60" aria-hidden="true" />
                              <span className="mt-0.5 text-[9px] leading-none text-rose-300/50 line-through">
                                {seat.seatLabel}
                              </span>
                            </>
                          ) : (
                            <span className="leading-none">{seat.seatLabel}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  <span
                    className="w-6 shrink-0 text-center font-mono text-xs font-semibold text-slate-400"
                    aria-hidden="true"
                  >
                    {rowLabel}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Legend */}
      <div
        aria-label="Seat status legend"
        className="mt-6 flex flex-wrap items-center justify-center gap-x-5 gap-y-2.5 border-t border-white/10 pt-4 text-xs text-slate-300"
      >
        <div className="inline-flex items-center gap-2">
          <span
            className="h-3.5 w-3.5 rounded-md border border-emerald-400/50 bg-emerald-500/20"
            aria-hidden="true"
          />
          <span>Available</span>
          <span className="font-mono text-[11px] tabular-nums text-slate-500">
            ({counts.available})
          </span>
        </div>

        <div className="inline-flex items-center gap-2">
          <span
            className="h-3.5 w-3.5 rounded-md border border-amber-400/70 bg-amber-500/25 ring-2 ring-amber-400/30"
            aria-hidden="true"
          />
          <span>Held by You</span>
          <span className="font-mono text-[11px] tabular-nums text-slate-500">
            ({counts.heldByYou})
          </span>
        </div>

        <div className="inline-flex items-center gap-2">
          <span
            className="flex h-3.5 w-3.5 items-center justify-center rounded-md border border-slate-600/70 bg-slate-800 text-slate-400"
            aria-hidden="true"
          >
            <Lock className="h-2.5 w-2.5" />
          </span>
          <span>Held by Others</span>
          <span className="font-mono text-[11px] tabular-nums text-slate-500">
            ({counts.heldByOthers})
          </span>
        </div>

        <div className="inline-flex items-center gap-2">
          <span
            className="flex h-3.5 w-3.5 items-center justify-center rounded-md border border-rose-500/30 bg-rose-950/50 text-rose-400/70"
            aria-hidden="true"
          >
            <Check className="h-2.5 w-2.5" />
          </span>
          <span>Booked</span>
          <span className="font-mono text-[11px] tabular-nums text-slate-500">
            ({counts.booked})
          </span>
        </div>
      </div>
    </section>
  );
}