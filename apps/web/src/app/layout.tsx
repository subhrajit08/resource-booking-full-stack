import type { Metadata } from 'next';
import { Navbar } from '@/components/Navbar';
import './globals.css';

export const metadata: Metadata = {
  title: 'SeatLock — High-Concurrency Event Ticketing',
  description:
    'Race-free seat reservation powered by Redis SET NX EX holds, webhook idempotency, and PostgreSQL SELECT FOR UPDATE transactions.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="flex min-h-screen flex-col bg-[#090D16] font-sans text-slate-100 antialiased selection:bg-emerald-500/30 selection:text-emerald-100">
        <Navbar />
        <main className="bg-obsidian-grid flex-1">{children}</main>
        <footer className="border-t border-white/10 bg-[#090D16]">
          <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-2 px-4 py-6 text-xs text-slate-400 sm:flex-row sm:items-center sm:px-6 lg:px-8">
            <p className="font-mono tracking-tight text-slate-300">
              SeatLock Engineering Demo
            </p>
            <p className="tabular-nums text-slate-500">
              Next.js · Fastify · Redis NX EX 300 · PostgreSQL SELECT FOR UPDATE
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}
