import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter } from 'k6/metrics';
import crypto from 'k6/crypto';

const BASE = (__ENV.API_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');
const DEMO_WEBHOOK_SECRET = __ENV.DEMO_WEBHOOK_SECRET || 'dev_demo_webhook_secret';

const firstConfirm = new Counter('first_confirm');
const idempotentReplay = new Counter('idempotent_replay');

export const options = {
  scenarios: {
    replay: {
      executor: 'per-vu-iterations',
      vus: 20,
      iterations: 1,
      maxDuration: '30s',
    },
  },
  thresholds: {
    first_confirm: ['count==1'],
    idempotent_replay: ['count==19'],
    http_req_failed: ['rate==0'],
  },
};

export function setup() {
  const eventsRes = http.get(`${BASE}/api/events`);
  if (!check(eventsRes, { 'GET /api/events status 200': (r) => r.status === 200 })) {
    fail(`Failed to fetch events: status=${eventsRes.status} body=${eventsRes.body}`);
  }

  const events = eventsRes.json();
  if (!Array.isArray(events) || events.length === 0) {
    fail('No events available for webhook idempotency test');
  }

  const eventId = events[0].id;
  const resetRes = http.post(`${BASE}/api/demo/reset-event/${eventId}`, null);
  if (!check(resetRes, { 'POST /api/demo/reset-event status 200': (r) => r.status === 200 })) {
    fail(`Failed to reset event ${eventId}: status=${resetRes.status} body=${resetRes.body}`);
  }

  const detailRes = http.get(`${BASE}/api/events/${eventId}`);
  if (!check(detailRes, { 'GET /api/events/:id status 200': (r) => r.status === 200 })) {
    fail(`Failed to load event detail ${eventId}: status=${detailRes.status} body=${detailRes.body}`);
  }

  const eventDetail = detailRes.json();
  if (!Array.isArray(eventDetail.seats) || eventDetail.seats.length === 0) {
    fail(`Event ${eventId} has no seats`);
  }

  const seatId = eventDetail.seats[0].id;
  const userId = 'k6_webhook_user';

  const holdRes = http.post(
    `${BASE}/api/seats/${seatId}/hold`,
    JSON.stringify({ userId }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  if (!check(holdRes, { 'setup hold status 201': (r) => r.status === 201 })) {
    fail(`Setup hold failed: status=${holdRes.status} body=${holdRes.body}`);
  }
  const holdToken = holdRes.json('holdToken');

  const checkoutRes = http.post(
    `${BASE}/api/bookings/checkout`,
    JSON.stringify({ seatId, userId, holdToken }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `k6-webhook-setup-${Date.now()}`,
      },
    },
  );
  if (
    !check(checkoutRes, {
      'setup checkout status 200/201': (r) => r.status === 200 || r.status === 201,
    })
  ) {
    fail(`Setup checkout failed: status=${checkoutRes.status} body=${checkoutRes.body}`);
  }

  return {
    bookingId: checkoutRes.json('bookingId'),
    eventId,
    seatId,
    userId,
    holdToken,
    paymentIntentId: checkoutRes.json('paymentIntentId'),
    amountCents: checkoutRes.json('amountCents'),
    webhookEventId: `evt_k6_replay_${Date.now()}`,
  };
}

export default function (data) {
  const payload = JSON.stringify({
    id: data.webhookEventId,
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: data.paymentIntentId,
        amount: data.amountCents,
        metadata: {
          bookingId: data.bookingId,
          eventId: data.eventId,
          seatId: data.seatId,
          userId: data.userId,
          holdToken: data.holdToken,
        },
      },
    },
  });

  const signature = crypto.hmac('sha256', DEMO_WEBHOOK_SECRET, payload, 'hex');
  const res = http.post(`${BASE}/api/webhooks/payment`, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-Demo-Signature': signature,
    },
  });

  const ok = check(res, {
    'webhook status 200': (r) => r.status === 200,
    'webhook received true': (r) => r.json('received') === true,
  });
  if (!ok) {
    fail(`Webhook call failed: status=${res.status} body=${res.body}`);
  }

  const body = res.json();
  if (body.idempotentReplay === false) {
    check(body, {
      'first webhook outcome CONFIRMED': (b) => b.outcome === 'CONFIRMED',
    });
    firstConfirm.add(1);
  } else if (body.idempotentReplay === true) {
    idempotentReplay.add(1);
  }
}

export function teardown(data) {
  const detailRes = http.get(`${BASE}/api/events/${data.eventId}`);
  if (!check(detailRes, { 'teardown GET /api/events/:id 200': (r) => r.status === 200 })) {
    fail(`Teardown event fetch failed: status=${detailRes.status}`);
  }
  const eventDetail = detailRes.json();
  const seat = (eventDetail.seats || []).find((s) => s.id === data.seatId);

  const bookingsRes = http.get(
    `${BASE}/api/bookings?userId=${encodeURIComponent(data.userId)}`,
  );
  if (!check(bookingsRes, { 'teardown GET /api/bookings 200': (r) => r.status === 200 })) {
    fail(`Teardown bookings fetch failed: status=${bookingsRes.status}`);
  }
  const bookings = bookingsRes.json();
  const confirmed = (bookings || []).filter(
    (b) => b.id === data.bookingId && b.status === 'CONFIRMED',
  );

  const ok = check(seat, {
    'seat marked BOOKED': (s) => s && s.status === 'BOOKED',
    'single confirmed booking exists': () => confirmed.length === 1,
  });
  if (!ok) {
    fail(`Webhook idempotency teardown check failed: seat=${JSON.stringify(seat)}`);
  }
}
