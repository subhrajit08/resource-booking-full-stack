'use client';

import {
  Check,
  Copy,
  LockKeyhole,
  RefreshCw,
  Ticket,
  CalendarDays,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  USER_CHANGED_EVENT,
  USER_ID_STORAGE_KEY,
  getOrCreateUserId,
  notifyUserChanged,
  switchDemoUser,
} from '@/lib/identity';

const NAV_LINKS = [
  { href: '/', label: 'Events', icon: CalendarDays },
  { href: '/bookings', label: 'My Bookings', icon: Ticket },
] as const;

export function Navbar() {
  const pathname = usePathname();
  const [userId, setUserId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setUserId(getOrCreateUserId());

    const handleUserChanged = (event: Event) => {
      const custom = event as CustomEvent<{ userId?: string }>;
      if (typeof custom.detail?.userId === 'string' && custom.detail.userId.length > 0) {
        setUserId(custom.detail.userId);
      } else {
        setUserId(getOrCreateUserId());
      }
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key === USER_ID_STORAGE_KEY) {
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

  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleSwitchUser = () => {
    const nextId = switchDemoUser();
    setUserId(nextId);
    setCopied(false);
    notifyUserChanged(nextId);
  };

  const handleCopyUserId = async () => {
    if (!userId || typeof navigator === 'undefined' || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(userId);
      setCopied(true);
    } catch {
      // Clipboard API may be blocked in non-secure contexts.
    }
  };

  return (
    <header className="sticky top-0 z-40 border-b border-white/10 bg-[#090D16]/85 backdrop-blur-xl">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
        <div className="flex items-center gap-6">
          <Link
            href="/"
            className="group flex items-center gap-2.5 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#090D16]"
            aria-label="SeatLock Home"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/15 text-emerald-300 shadow-[0_0_20px_-6px_rgba(16,185,129,0.55)] transition-colors group-hover:border-emerald-300/50 group-hover:bg-emerald-500/20">
              <LockKeyhole className="h-4.5 w-4.5" aria-hidden="true" />
            </span>
            <span className="flex items-center gap-2">
              <span className="text-base font-semibold tracking-tight text-white">
                SeatLock
              </span>
              <span className="hidden rounded-full border border-emerald-400/25 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wider text-emerald-300 sm:inline-flex">
                ACID + Redis
              </span>
            </span>
          </Link>

          <nav aria-label="Primary navigation" className="flex items-center gap-1">
            {NAV_LINKS.map(({ href, label, icon: Icon }) => {
              const isActive =
                href === '/' ? pathname === '/' || pathname.startsWith('/events') : pathname.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={isActive ? 'page' : undefined}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#090D16] ${
                    isActive
                      ? 'bg-white/10 text-white shadow-inner shadow-white/5'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-100'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{label}</span>
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
          <button
            type="button"
            onClick={handleCopyUserId}
            disabled={!userId}
            aria-label={userId ? `Copy active demo user ID ${userId}` : 'Loading demo user ID'}
            title="Click to copy active demo user ID"
            className="inline-flex min-w-0 items-center gap-2 rounded-lg border border-white/10 bg-[#111827] px-2.5 py-1.5 font-mono text-xs tabular-nums text-slate-200 transition-colors hover:border-white/20 hover:bg-slate-800/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#090D16] disabled:cursor-wait"
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]"
              aria-hidden="true"
            />
            {userId ? (
              <span className="truncate">{userId}</span>
            ) : (
              <span className="inline-block h-3.5 w-24 animate-pulse rounded bg-white/10" />
            )}
            {copied ? (
              <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={handleSwitchUser}
            aria-label="Switch to a new demo user identity"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 transition-all hover:border-emerald-400/40 hover:bg-emerald-500/15 hover:text-emerald-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#090D16] active:scale-[0.98]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Switch User</span>
          </button>
        </div>
      </div>
    </header>
  );
}
