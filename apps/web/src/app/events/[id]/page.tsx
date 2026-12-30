'use client';

import type { CheckoutResponse, SeatDTO, SeatStreamEvent } from '@seatlock/shared';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Grid3X3,
  MapPin,
  RefreshCw,
} from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConcurrencyLab } from '@/components/ConcurrencyLab';
import {
  type ActiveHoldInfo,
  type ConfirmationReceipt,
  HoldCheckoutPanel,
} from '@/components/HoldCheckoutPanel';
import { SeatGrid, type StreamConnectionStatus } from '@/components/SeatGrid';
import { ApiError, apiClient, type EventDetail } from '@/lib/api';
import {
  USER_CHANGED_EVENT,
  USER_ID_STORAGE_KEY,
  clearHoldToken,
  formatCurrency,
  getHoldToken,
  getOrCreateUserId,
  saveHoldToken,
} from '@/lib/identity';
import {
  applySeatStreamEvent,
  getSeatVisualState,
  reconcileActiveHoldAfterSnapshot,
} from '@/lib/seat-state';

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

function isSeatStreamEvent(value: unknown): value is SeatStreamEvent {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { type?: unknown; eventId?: unknown };
  if (typeof candidate.eventId !== 'string') {
    return false;
  }
  return (
    candidate.type === 'SNAPSHOT' ||
    candidate.type === 'SEAT_HELD' ||
    candidate.type === 'SEAT_RELEASED' ||
    candidate.type === 'SEAT_BOOKED'
  );
}

function EventDetailSkeleton() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8" aria-label="Loading event">
      <div className="h-4 w-28 animate-pulse rounded bg-white/10" />
      <div className="mt-4 h-36 w-full animate-pulse rounded-3xl border border-white/10 bg-[#111827]" />
      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="h-[520px] animate-pulse rounded-3xl border border-white/10 bg-[#111827]" />
        <div className="h-[340px] animate-pulse rounded-3xl border border-white/10 bg-[#111827]" />
      </div>
    </div>
  );
}

export default function EventDetailPage() {
  const params = useParams<{ id: string }>();
  const eventId = typeof params?.id === 'string' ? params.id : '';

  const [currentUserId, setCurrentUserId] = useState<string>('');
  const [event, setEvent] = useState<EventDetail | null>(null);
  const [seats, setSeats] = useState<SeatDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamConnectionStatus>('connecting');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [selectedSeatId, setSelectedSeatId] = useState<string | null>(null);
  const [activeHold, setActiveHold] = useState<ActiveHoldInfo | null>(null);
  const [checkout, setCheckout] = useState<CheckoutResponse | null>(null);
  const [receipt, setReceipt] = useState<ConfirmationReceipt | null>(null);
  const [holdBusySeatId, setHoldBusySeatId] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [latestBookingId, setLatestBookingId] = useState<string | null>(null);

  const selectedSeatIdRef = useRef<string | null>(null);
  const currentUserIdRef = useRef<string>('');
  const activeHoldRef = useRef<ActiveHoldInfo | null>(null);
  const holdInFlightSeatIdRef = useRef<string | null>(null);
  const restoredHoldOnceRef = useRef<boolean>(false);

  useEffect(() => {
    selectedSeatIdRef.current = selectedSeatId;
  }, [selectedSeatId]);

  useEffect(() => {
    currentUserIdRef.current = currentUserId;
  }, [currentUserId]);

  useEffect(() => {
    activeHoldRef.current = activeHold;
  }, [activeHold]);

  // Initialize and subscribe to demo user identity changes from Navbar or other tabs.
  useEffect(() => {
    const initialUser = getOrCreateUserId();
    setCurrentUserId(initialUser);

    const applyNextUser = (nextUserId: string) => {
      currentUserIdRef.current = nextUserId;
      setCurrentUserId(nextUserId);
      setCheckout(null);
      setReceipt(null);
      setPanelError(null);

      const currentSeatId = selectedSeatIdRef.current;
      if (currentSeatId) {
        const stored = getHoldToken(currentSeatId, nextUserId);
        const nextHold = stored
          ? {
              seatId: currentSeatId,
              holdToken: stored.holdToken,
              expiresAt: stored.expiresAt,
            }
          : null;
        activeHoldRef.current = nextHold;
        setActiveHold(nextHold);
      } else {
        activeHoldRef.current = null;
        setActiveHold(null);
      }
    };

    const handleUserChanged = (evt: Event) => {
      const custom = evt as CustomEvent<{ userId?: string }>;
      const nextId =
        typeof custom.detail?.userId === 'string' && custom.detail.userId.length > 0
          ? custom.detail.userId
          : getOrCreateUserId();
      applyNextUser(nextId);
    };

    const handleStorage = (evt: StorageEvent) => {
      if (evt.key === USER_ID_STORAGE_KEY) {
        applyNextUser(getOrCreateUserId());
      }
    };

    window.addEventListener(USER_CHANGED_EVENT, handleUserChanged);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(USER_CHANGED_EVENT, handleUserChanged);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  // Single shared ticker keeps countdowns and local expiry visual states smooth.
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  const loadEvent = useCallback(
    async (signal?: AbortSignal) => {
      if (!eventId) {
        return;
      }
      setLoading(true);
      setLoadError(null);

      try {
        const detail = await apiClient.fetchEvent(eventId, signal);
        setEvent(detail);
        setSeats(detail.seats);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setLoadError(
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Unable to load event details.',
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [eventId],
  );

  useEffect(() => {
    restoredHoldOnceRef.current = false;
    const controller = new AbortController();
    void loadEvent(controller.signal);
    return () => controller.abort();
  }, [loadEvent]);

  // Resume an active held seat from localStorage after refresh once both data and userId load.
  useEffect(() => {
    if (restoredHoldOnceRef.current || !currentUserId || seats.length === 0) {
      return;
    }
    restoredHoldOnceRef.current = true;
    if (selectedSeatIdRef.current !== null) {
      return;
    }

    for (const seat of seats) {
      if (getSeatVisualState(seat, currentUserId, Date.now()) === 'HELD_BY_YOU') {
        const stored = getHoldToken(seat.id, currentUserId);
        if (stored) {
          setSelectedSeatId(seat.id);
          setActiveHold({
            seatId: seat.id,
            holdToken: stored.holdToken,
            expiresAt: seat.expiresAt ?? stored.expiresAt,
          });
          break;
        }
      }
    }
  }, [currentUserId, seats]);

  // Subscribe to live SSE updates for this event.
  useEffect(() => {
    if (!eventId) {
      return;
    }

    setStreamStatus('connecting');
    const source = new EventSource(apiClient.getStreamUrl(eventId));

    source.onopen = () => {
      setStreamStatus('live');
    };

    source.onmessage = (message) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.data);
      } catch {
        return;
      }
      if (!isSeatStreamEvent(parsed)) {
        return;
      }

      setStreamStatus('live');
      setSeats((prev) => applySeatStreamEvent(prev, parsed));

      const selectedId = selectedSeatIdRef.current;
      const userId = currentUserIdRef.current;

      if (parsed.type === 'SNAPSHOT' && userId) {
        const currentHold = activeHoldRef.current;
        if (currentHold) {
          const reconciled = reconcileActiveHoldAfterSnapshot(
            currentHold,
            parsed.seats,
            userId,
            {
              inFlightHoldSeatId: holdInFlightSeatIdRef.current,
              nowMs: Date.now(),
            },
          );
          if (reconciled.shouldClearStoredToken) {
            clearHoldToken(currentHold.seatId);
            activeHoldRef.current = null;
            setActiveHold(null);
            setCheckout(null);
          } else if (reconciled.activeHold !== currentHold) {
            activeHoldRef.current = reconciled.activeHold;
            setActiveHold(reconciled.activeHold);
          }
        }
      }

      if (parsed.type === 'SEAT_RELEASED' && parsed.seatId === selectedId) {
        clearHoldToken(parsed.seatId);
        activeHoldRef.current = null;
        setActiveHold((prev) => (prev?.seatId === parsed.seatId ? null : prev));
        setCheckout(null);
      }

      if (parsed.type === 'SEAT_BOOKED' && parsed.seatId === selectedId) {
        clearHoldToken(parsed.seatId);
        activeHoldRef.current = null;
        setActiveHold((prev) => (prev?.seatId === parsed.seatId ? null : prev));
      }

      if (
        parsed.type === 'SEAT_HELD' &&
        parsed.seatId === selectedId &&
        parsed.userId !== userId
      ) {
        clearHoldToken(parsed.seatId);
        activeHoldRef.current = null;
        setActiveHold(null);
        setCheckout(null);
      }
    };

    source.onerror = () => {
      setStreamStatus('reconnecting');
    };

    return () => {
      source.close();
    };
  }, [eventId]);

  const selectedSeat = useMemo(
    () => (selectedSeatId ? seats.find((seat) => seat.id === selectedSeatId) ?? null : null),
    [seats, selectedSeatId],
  );

  const liveCounts = useMemo(() => {
    let available = 0;
    let held = 0;
    let booked = 0;
    for (const seat of seats) {
      const visualState = getSeatVisualState(seat, currentUserId, nowMs);
      if (visualState === 'AVAILABLE') available += 1;
      else if (visualState === 'BOOKED') booked += 1;
      else held += 1;
    }
    return { total: seats.length, available, held, booked };
  }, [seats, currentUserId, nowMs]);

  const handleHoldSeat = useCallback(
    async (seat: SeatDTO) => {
      // Synchronous ref lock prevents back-to-back clicks from firing concurrent holds.
      if (holdInFlightSeatIdRef.current !== null) {
        return;
      }

      const userId = currentUserId || getOrCreateUserId();
      if (!currentUserId) {
        setCurrentUserId(userId);
        currentUserIdRef.current = userId;
      }

      holdInFlightSeatIdRef.current = seat.id;
      setSelectedSeatId(seat.id);
      selectedSeatIdRef.current = seat.id;
      setReceipt(null);
      setCheckout(null);
      setPanelError(null);
      setHoldBusySeatId(seat.id);

      try {
        const hold = await apiClient.holdSeat(seat.id, userId);
        saveHoldToken(seat.id, {
          userId,
          holdToken: hold.holdToken,
          expiresAt: hold.expiresAt,
        });
        setSeats((prev) =>
          applySeatStreamEvent(prev, {
            type: 'SEAT_HELD',
            eventId: hold.eventId,
            seatId: hold.seatId,
            userId: hold.userId,
            expiresAt: hold.expiresAt,
          }),
        );
        if (currentUserIdRef.current === userId) {
          const nextHold: ActiveHoldInfo = {
            seatId: seat.id,
            holdToken: hold.holdToken,
            expiresAt: hold.expiresAt,
          };
          activeHoldRef.current = nextHold;
          setActiveHold(nextHold);
        }
      } catch (err) {
        if (currentUserIdRef.current === userId) {
          activeHoldRef.current = null;
          setActiveHold(null);
          if (err instanceof ApiError) {
            setPanelError(err.message);
          } else {
            setPanelError('Could not hold this seat. Please try another seat.');
          }
        }
        // Pull fresh state so a missed SSE update immediately reflects reality.
        if (eventId) {
          try {
            const detail = await apiClient.fetchEvent(eventId);
            setSeats(detail.seats);
          } catch {
            // Keep existing snapshot if refresh fails transiently.
          }
        }
      } finally {
        holdInFlightSeatIdRef.current = null;
        setHoldBusySeatId(null);
      }
    },
    [currentUserId, eventId],
  );

  const handleSelectSeat = useCallback(
    (seat: SeatDTO) => {
      if (holdInFlightSeatIdRef.current !== null) {
        return;
      }

      const visualState = getSeatVisualState(seat, currentUserId, nowMs);
      if (visualState === 'BOOKED' || visualState === 'HELD_BY_OTHERS') {
        return;
      }

      if (visualState === 'HELD_BY_YOU') {
        setSelectedSeatId(seat.id);
        selectedSeatIdRef.current = seat.id;
        setReceipt(null);
        setPanelError(null);
        const stored = getHoldToken(seat.id, currentUserId);
        const nextHold = stored
          ? {
              seatId: seat.id,
              holdToken: stored.holdToken,
              expiresAt: seat.expiresAt ?? stored.expiresAt,
            }
          : null;
        const prevHoldSeatId = activeHoldRef.current?.seatId ?? null;
        activeHoldRef.current = nextHold;
        setActiveHold(nextHold);
        if (prevHoldSeatId !== seat.id || !nextHold) {
          setCheckout(null);
        }
        return;
      }

      void handleHoldSeat(seat);
    },
    [currentUserId, handleHoldSeat, nowMs],
  );

  const handleReleaseHold = useCallback(
    async (seat: SeatDTO, holdToken: string) => {
      const userId = currentUserId || getOrCreateUserId();
      setPanelError(null);

      try {
        await apiClient.releaseHold(seat.id, userId, holdToken);
        clearHoldToken(seat.id);
        setSeats((prev) =>
          applySeatStreamEvent(prev, {
            type: 'SEAT_RELEASED',
            eventId: seat.eventId,
            seatId: seat.id,
          }),
        );
        if (
          currentUserIdRef.current === userId &&
          activeHoldRef.current?.holdToken === holdToken
        ) {
          activeHoldRef.current = null;
          setActiveHold(null);
          setCheckout(null);
          setSelectedSeatId(null);
          selectedSeatIdRef.current = null;
        }
      } catch (err) {
        if (currentUserIdRef.current === userId) {
          setPanelError(
            err instanceof ApiError ? err.message : 'Unable to release seat hold.',
          );
        }
      }
    },
    [currentUserId],
  );

  const handleCheckoutCreated = useCallback((nextCheckout: CheckoutResponse) => {
    setCheckout(nextCheckout);
    setLatestBookingId(nextCheckout.bookingId);
    setPanelError(null);
  }, []);

  const handlePaymentConfirmed = useCallback(
    (nextReceipt: ConfirmationReceipt) => {
      clearHoldToken(nextReceipt.seatId);
      setLatestBookingId(nextReceipt.bookingId);
      if (nextReceipt.via === 'demo') {
        setSeats((prev) =>
          applySeatStreamEvent(prev, {
            type: 'SEAT_BOOKED',
            eventId,
            seatId: nextReceipt.seatId,
            userId: currentUserIdRef.current,
          }),
        );
      }
      if (selectedSeatIdRef.current === nextReceipt.seatId) {
        activeHoldRef.current = null;
        setActiveHold(null);
        setReceipt(nextReceipt);
        setPanelError(null);
      }
    },
    [eventId],
  );

  const handleResetSelection = useCallback(() => {
    selectedSeatIdRef.current = null;
    activeHoldRef.current = null;
    setSelectedSeatId(null);
    setActiveHold(null);
    setCheckout(null);
    setReceipt(null);
    setPanelError(null);
  }, []);

  const handleEventReset = useCallback(async () => {
    handleResetSelection();
    setLatestBookingId(null);
    if (!eventId) return;
    try {
      const detail = await apiClient.fetchEvent(eventId);
      setEvent(detail);
      setSeats(detail.seats);
    } catch {
      // SSE SEAT_RELEASED events will also refresh individual seats.
    }
  }, [eventId, handleResetSelection]);

  if (loading) {
    return <EventDetailSkeleton />;
  }

  if (loadError || !event) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-12 sm:px-6 lg:px-8">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-400 transition-colors hover:text-emerald-300"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>Back to Events</span>
        </Link>

        <div
          role="alert"
          className="mt-6 flex flex-col items-start justify-between gap-4 rounded-2xl border border-rose-500/30 bg-rose-950/25 p-6 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-3">
            <AlertCircle
              className="mt-0.5 h-5 w-5 shrink-0 text-rose-400"
              aria-hidden="true"
            />
            <div>
              <h1 className="text-base font-semibold text-white">Event unavailable</h1>
              <p className="mt-1 text-sm text-rose-200/90">
                {loadError ?? 'The requested event could not be found.'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadEvent()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-rose-400/40 bg-rose-500/15 px-4 py-2 text-sm font-medium text-rose-100 transition-colors hover:bg-rose-500/25"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
      {/* Breadcrumb */}
      <Link
        href="/"
        className="inline-flex items-center gap-1.5 rounded-lg text-sm font-medium text-slate-400 transition-colors hover:text-emerald-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        <span>All Events</span>
      </Link>

      {/* Event Header Card */}
      <header className="mt-4 rounded-3xl border border-white/10 bg-[#111827]/85 p-6 shadow-xl shadow-black/30 backdrop-blur-sm sm:p-7">
        <div className="flex flex-col justify-between gap-5 md:flex-row md:items-start">
          <div className="max-w-2xl">
            <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">
              {event.title}
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-300">
              {event.description}
            </p>
            <dl className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-400">
              <div className="flex items-center gap-1.5">
                <MapPin className="h-3.5 w-3.5 text-emerald-400/80" aria-hidden="true" />
                <dt className="sr-only">Venue</dt>
                <dd>{event.venue}</dd>
              </div>
              <div className="flex items-center gap-1.5">
                <Calendar className="h-3.5 w-3.5 text-emerald-400/80" aria-hidden="true" />
                <dt className="sr-only">Date and time</dt>
                <dd className="tabular-nums">{formatEventDate(event.startsAt)}</dd>
              </div>
              <div className="flex items-center gap-1.5">
                <Grid3X3 className="h-3.5 w-3.5 text-emerald-400/80" aria-hidden="true" />
                <dt className="sr-only">Layout</dt>
                <dd className="font-mono tabular-nums">
                  {event.rowsCount}×{event.colsCount} ({liveCounts.total} seats)
                </dd>
              </div>
            </dl>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-3 md:flex-col md:items-end">
            <div className="rounded-2xl border border-emerald-400/25 bg-emerald-500/10 px-4 py-2 text-right">
              <p className="font-mono text-[10px] uppercase tracking-wider text-emerald-300/80">
                Per Seat
              </p>
              <p className="font-mono text-2xl font-bold tabular-nums text-white">
                {formatCurrency(event.priceCents)}
              </p>
            </div>
            <p className="font-mono text-[11px] tabular-nums text-slate-400">
              {liveCounts.available}/{liveCounts.total} seats available
            </p>
          </div>
        </div>
      </header>

      {/* Main Split Workspace: Seat Grid + Sticky Checkout Desk */}
      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <SeatGrid
          seats={seats}
          rowsCount={event.rowsCount}
          colsCount={event.colsCount}
          currentUserId={currentUserId}
          selectedSeatId={selectedSeatId}
          busySeatId={holdBusySeatId}
          nowMs={nowMs}
          streamStatus={streamStatus}
          onSelectSeat={handleSelectSeat}
        />

        <HoldCheckoutPanel
          eventTitle={event.title}
          priceCents={event.priceCents}
          currentUserId={currentUserId}
          selectedSeat={selectedSeat}
          activeHold={activeHold}
          checkout={checkout}
          receipt={receipt}
          holdBusy={holdBusySeatId !== null}
          error={panelError}
          nowMs={nowMs}
          onDismissError={() => setPanelError(null)}
          onHoldSeat={handleHoldSeat}
          onReleaseHold={handleReleaseHold}
          onCheckoutCreated={handleCheckoutCreated}
          onPaymentConfirmed={handlePaymentConfirmed}
          onError={(msg) => setPanelError(msg)}
          onResetSelection={handleResetSelection}
        />
      </div>

      {/* Collapsible SDE Showcase Lab */}
      <ConcurrencyLab
        eventId={event.id}
        seats={seats}
        currentUserId={currentUserId}
        nowMs={nowMs}
        latestBookingId={latestBookingId}
        onEventReset={handleEventReset}
      />
    </div>
  );
}