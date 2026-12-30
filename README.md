# SeatLock — Concurrency-Safe Ticket & Resource Booking Platform

SeatLock is a full-stack TypeScript monorepo engineered to guarantee **zero double-bookings** under high contention using **Redis atomic distributed holds (`SET NX EX 300`)**, **Lua ABA-safe lock releases**, **real-time Server-Sent Events (SSE) via Redis Pub/Sub and a `ZSET` expiry sweeper**, **PostgreSQL pessimistic locking (`SELECT ... FOR UPDATE`)**, and **idempotent checkout & payment webhook processing**.

---

## Tech Stack

- **Frontend:** Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS v4, Stripe Elements (`@stripe/react-stripe-js`) — deployed on **Vercel**
- **Backend API:** Node.js 22 LTS, Fastify 5, TypeScript, `pg` (node-postgres), `ioredis`, `stripe`, Zod — deployed via Docker on **Render**
- **Data Stores:** PostgreSQL 16 + Redis 7
- **Verification & Load Testing:** Vitest (`unit` + `integration` suites), `k6` (`contention-200.js`, `checkout-p95.js`, `webhook-idempotency.js`), Docker Compose, GitHub Actions CI

---

## Engineering Highlights

| Concern | Mechanism | Implementation |
| --- | --- | --- |
| **Atomic Seat Hold** | `SET seat:hold:{seatId} {userId}:{holdToken} EX 300 NX` sheds contention at Redis so 199 losing callers get `409 Conflict` without hitting PostgreSQL. | [`apps/api/src/redis/lock.ts`](apps/api/src/redis/lock.ts) |
| **ABA-Safe Hold Release** | Lua compare-and-delete (`RELEASE_HOLD_LUA`) checks `GET KEYS[1] == ARGV[1]` before `DEL`, so an expired caller can never delete a newer holder's lock. | [`apps/api/src/redis/lock.ts`](apps/api/src/redis/lock.ts) |
| **Distributed Expiry Broadcast** | Holds are indexed in Redis `ZSET` `seat:hold:expiries`; a 2-second sweeper runs `SWEEP_EXPIRED_HOLDS_LUA` and publishes `SEAT_RELEASED` on Redis Pub/Sub (`event:{eventId}:seats`) without requiring keyspace notifications. | [`apps/api/src/server.ts`](apps/api/src/server.ts) |
| **Real-Time Seat Map (SSE)** | `GET /api/events/:eventId/stream` subscribes before snapshot, merges Postgres + Redis `MGET`/`PTTL` state, buffers transitions during subscribe startup, emits `20s` heartbeats, and tears down cleanly in `preClose`. | [`apps/api/src/routes/events.ts`](apps/api/src/routes/events.ts) |
| **Idempotent Checkout** | `POST /api/bookings/checkout` requires `Idempotency-Key`, verifies live Redis hold ownership, and deduplicates retries via `bookings.idempotency_key` (`UNIQUE`). | [`apps/api/src/routes/bookings.ts`](apps/api/src/routes/bookings.ts) |
| **Webhook Deduplication** | `POST /api/webhooks/payment` (and `/api/webhooks/stripe`) verifies cryptographic signatures before opening a transaction, then inserts `event_id` into `processed_webhooks` (`ON CONFLICT DO NOTHING`). | [`apps/api/src/routes/webhooks.ts`](apps/api/src/routes/webhooks.ts) |
| **Database Double-Book Guard** | Confirmation locks the seat row with `SELECT ... FROM seats WHERE id = $1 FOR UPDATE`, and `bookings` enforces a partial unique index `uq_bookings_confirmed_seat ON bookings (seat_id) WHERE status = 'CONFIRMED'`. | [`apps/api/migrations/001_init.sql`](apps/api/migrations/001_init.sql) |
| **Interactive Concurrency Lab** | Built-in UI drawer on `/events/[id]` to fire a 50-request parallel race, replay a signed webhook 3× to verify idempotency, or reset an event live. | [`apps/web/src/components/ConcurrencyLab.tsx`](apps/web/src/components/ConcurrencyLab.tsx) |

---

## Architecture & Booking Sequence

### System Architecture

```mermaid
flowchart LR
  Browser["Next.js 15 App (Vercel)"] -->|"REST + Idempotency-Key"| API["Fastify 5 API (Render)"]
  Browser -->|"SSE (/api/events/:id/stream)"| API
  API -->|"SET NX EX / Lua / MGET / ZSET / PubSub"| Redis["Redis 7"]
  API -->|"SELECT ... FOR UPDATE / Partial Unique Index"| Postgres["PostgreSQL 16"]
  Stripe["Stripe or Demo HMAC Webhook"] -->|"POST /api/webhooks/payment"| API
```

### Hold → Checkout → Webhook Confirmation Flow

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (Web / k6)
  participant API as Fastify API
  participant R as Redis
  participant PG as PostgreSQL
  participant P as Payment (Demo / Stripe)

  C->>API: POST /api/seats/:seatId/hold { userId }
  API->>R: SET seat:hold:{seatId} {userId}:{holdToken} EX 300 NX
  alt Lock acquired
    API->>R: ZADD seat:hold:expiries expiresAtMs member
    API->>R: PUBLISH event:{eventId}:seats SEAT_HELD
    API-->>C: 201 Created { holdToken, expiresAt }
  else Already held
    API-->>C: 409 Conflict { code: SEAT_ALREADY_HELD, ttlSeconds }
  end

  C->>API: POST /api/bookings/checkout (Idempotency-Key)
  API->>R: GET seat:hold:{seatId} (verify userId + holdToken)
  API->>P: Create PaymentIntent (with idempotencyKey)
  API->>PG: INSERT INTO bookings (status = 'PENDING', idempotency_key)
  API-->>C: 201 Created { bookingId, paymentIntentId, clientSecret }

  P->>API: POST /api/webhooks/payment (signed payment_intent.succeeded)
  API->>API: Verify HMAC / Stripe-Signature
  API->>PG: BEGIN; INSERT INTO processed_webhooks ON CONFLICT DO NOTHING
  API->>PG: SELECT ... FROM seats WHERE id = $1 FOR UPDATE
  API->>PG: UPDATE bookings SET status='CONFIRMED'; UPDATE seats SET status='BOOKED'; COMMIT
  API->>R: Lua RELEASE_HOLD_LUA + PUBLISH SEAT_BOOKED
  API-->>P: 200 OK { received: true, outcome: "CONFIRMED" }
```

---

## Monorepo Layout

```text
.
├── apps/
│   ├── api/                 # Fastify 5 API, SQL migrations, Redis lock/PubSub, Vitest suites
│   └── web/                 # Next.js 15 App Router UI, SSE seat grid, Concurrency Lab
├── packages/
│   └── shared/              # Shared TypeScript contracts, ErrorCodes, and Zod schemas
├── load-tests/              # k6 scripts (contention, checkout p95, webhook idempotency)
├── docker-compose.yml       # Full local stack: Postgres 16, Redis 7, API, Web, and k6 profile
├── render.yaml              # Render Blueprint (seatlock-api + Postgres 16 + Redis/Key Value)
└── .github/workflows/ci.yml # GitHub Actions CI (typecheck, unit tests, integration tests, build)
```

---

## Quickstart

### Option 1: Docker Compose (Recommended)

Clone the repository and start PostgreSQL 16, Redis 7, the Fastify API (auto-migrates and seeds 2 demo events × 80 seats), and the Next.js web app:

```bash
git clone https://github.com/subhrajit08/resource-booking-full-stack.git
cd resource-booking-full-stack
docker compose up -d --build
```

- Web UI: `http://localhost:3000`
- API Healthcheck: `http://localhost:4000/healthz`

### Option 2: Local Node.js Development

Prerequisites: Node.js 20+ (22 recommended), PostgreSQL 16, and Redis 7.

1. Start Postgres and Redis (locally or via Compose):

   ```bash
   docker compose up -d postgres redis
   ```

2. Configure environment variables for each app (neither reads a root `.env` automatically):
   - **`@seatlock/api`** reads environment variables from your shell (falling back to `.env.example` defaults when unset — export overrides in your shell as needed).
   - **`@seatlock/web`** reads `apps/web/.env.local`:

     ```bash
     printf 'NEXT_PUBLIC_API_URL=http://localhost:4000\n' > apps/web/.env.local
     ```

3. Install dependencies, build `@seatlock/shared`, migrate, and seed:

   ```bash
   npm ci
   npm run build -w @seatlock/shared
   npm run migrate -w @seatlock/api
   npm run seed -w @seatlock/api
   ```

4. Start API and Web in separate terminals:

   ```bash
   npm run dev -w @seatlock/api
   npm run dev -w @seatlock/web
   ```

---

## Verification & Testing

Run workspace typechecking, unit tests (`86` tests across `@seatlock/shared`, `@seatlock/api`, and `@seatlock/web`), and production builds:

```bash
npm run build -w @seatlock/shared
npm run typecheck
npm test
npm run build
```

Run the real PostgreSQL + Redis concurrency integration suite (`apps/api/test/integration`):

```bash
# Bash
DATABASE_URL=postgresql://seatlock:seatlock@localhost:5432/seatlock \
REDIS_URL=redis://localhost:6379 \
npm run test:integration -w @seatlock/api
```

```powershell
# PowerShell
$env:DATABASE_URL = "postgresql://seatlock:seatlock@localhost:5432/seatlock"
$env:REDIS_URL = "redis://localhost:6379"
npm run test:integration -w @seatlock/api
```

---

## `k6` Load-Test Suite

Three `k6` scripts in [`load-tests/`](load-tests) verify contention safety, checkout latency, and webhook idempotency under load.

1. **200-VU Single-Seat Contention (`load-tests/contention-200.js`)**
   Fires 200 concurrent `POST /api/seats/:seatId/hold` requests against the same seat.
   - **Thresholds:** `created_201: count==1`, `conflict_409: count==199`, `server_err: count==0`, and teardown verifies `1` `HELD` seat and `0` `BOOKED` seats.

2. **50-VU End-to-End Checkout Latency (`load-tests/checkout-p95.js`)**
   Runs 50 virtual users through `hold -> checkout -> simulate-payment` across 50 distinct seats.
   - **Thresholds:** `http_req_failed: rate==0`, `http_req_duration: p(95)<500`, and teardown verifies all `50` seats are `BOOKED`.

3. **20-VU Concurrent Webhook Replay (`load-tests/webhook-idempotency.js`)**
   Sends 20 concurrent HMAC-signed `payment_intent.succeeded` webhooks sharing the exact same `event.id`.
   - **Thresholds:** `first_confirm: count==1`, `idempotent_replay: count==19`, `http_req_failed: rate==0`, and teardown verifies `1` `BOOKED` seat and `1` `CONFIRMED` booking.

Run all three scripts against the Compose stack:

```powershell
# PowerShell
.\load-tests\run-all.ps1
```

```bash
# Bash
./load-tests/run-all.sh
```

---

## API Surface

| Method & Path | Purpose |
| --- | --- |
| `GET /healthz` | Live PostgreSQL (`SELECT 1`) and Redis (`PING`) healthcheck |
| `GET /api/events` | List events with live `available` / `held` / `booked` counts |
| `GET /api/events/:eventId` | Fetch event details and seat map merged with live Redis holds |
| `GET /api/events/:eventId/stream` | SSE stream pushing initial snapshot, `SEAT_HELD`, `SEAT_RELEASED`, `SEAT_BOOKED`, `EVENT_RESET` |
| `POST /api/seats/:seatId/hold` | Atomically acquire a 5-minute hold (`201` or `409`) |
| `DELETE /api/seats/:seatId/hold` | Release a hold safely via Lua compare-and-delete |
| `POST /api/bookings/checkout` | Idempotent checkout (`Idempotency-Key` header required) |
| `GET /api/bookings?userId=...` | List bookings for a user |
| `POST /api/webhooks/payment` | Verified webhook handler (`POST /api/webhooks/stripe` alias) |
| `POST /api/demo/simulate-payment` | Dispatches a signed demo `payment_intent.succeeded` webhook (when enabled) |
| `POST /api/demo/reset-event/:eventId` | Resets an event's seats, bookings, and Redis holds for demos/load tests |

---

## Cloud Deployment Guide (Render + Vercel)

### 1. Deploy the Backend with Render Blueprint (`render.yaml`)

[`render.yaml`](render.yaml) provisions:
- `seatlock-db` (PostgreSQL 16)
- `seatlock-redis` (Render Key Value / Redis)
- `seatlock-api` (Docker web service built from [`apps/api/Dockerfile`](apps/api/Dockerfile) with `/healthz` check and auto-generated `DEMO_WEBHOOK_SECRET`)

Steps:
1. Open the [Render Dashboard](https://dashboard.render.com/), click **New + → Blueprint**, and connect `subhrajit08/resource-booking-full-stack`.
2. Review the resources defined in `render.yaml` and click **Apply**.
3. Wait for `seatlock-api` to become healthy and copy its public HTTPS URL (e.g., `https://seatlock-api.onrender.com`). Confirm `https://<your-api>.onrender.com/healthz` returns `{"ok":true,...}`.

### 2. Deploy the Frontend on Vercel (`apps/web/vercel.json`)

[`apps/web/vercel.json`](apps/web/vercel.json) configures Vercel for the Next.js workspace.

Steps:
1. Open [Vercel](https://vercel.com/new) and import `subhrajit08/resource-booking-full-stack`.
2. Set **Root Directory** to `apps/web`.
3. Add environment variable:
   - `NEXT_PUBLIC_API_URL` = `https://<your-render-api>.onrender.com` *(no trailing slash)*
   - *(Optional, for Stripe Test Mode)* `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` = `pk_test_...`
4. Click **Deploy** and copy your Vercel production URL (e.g., `https://your-app.vercel.app`).
5. Return to **Render → `seatlock-api` → Environment**, set `CORS_ORIGIN` to your exact Vercel URL (comma-separated if adding preview/local URLs), and save to redeploy.

### 3. Optional: Enable Stripe Test Mode

By default, `PAYMENT_MODE=demo` enables one-click simulated payments without external accounts. To switch to real Stripe Test Mode:
1. On Render (`seatlock-api`), set:
   - `PAYMENT_MODE=stripe`
   - `STRIPE_SECRET_KEY=sk_test_...`
   - `STRIPE_WEBHOOK_SECRET=whsec_...`
2. On Vercel (`apps/web`), set:
   - `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...`
   and redeploy so Next.js bundles the public key.
3. In the Stripe Dashboard (**Developers → Webhooks**), add an endpoint pointing to `https://<your-render-api>.onrender.com/api/webhooks/stripe` subscribed to `payment_intent.succeeded` and `payment_intent.payment_failed`.
