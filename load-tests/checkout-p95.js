import http from 'k6/http';
import { check, fail } from 'k6';

const BASE = (__ENV.API_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');

export const options = {
  scenarios: {
    checkout: {
      executor: 'per-vu-iterations',
      vus: 50,
      iterations: 1,
      maxDuration: '60s',
    },
  },
  thresholds: {
    http_req_failed: ['rate==0'],
    http_req_duration: ['p(95)<500'],
  },
};

export function setup() {
  const eventsRes = http.get(`${BASE}/api/events`);
  if (!check(eventsRes, { 'GET /api/events status 200': (r) => r.status === 200 })) {
    fail(`Failed to fetch events: status=${eventsRes.status} body=${eventsRes.body}`);
  }

  const events = eventsRes.json();
  if (!Array.isArray(events) || events.length === 0) {
    fail('No events available for checkout test');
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
  const seats = eventDetail.seats || [];
  if (seats.length < 50) {
    fail(`Expected at least 50 seats for 50-VU checkout test, found ${seats.length}`);
  }

  return {
    eventId,
    seatIds: seats.slice(0, 50).map((seat) => seat.id),
  };
}

export default function (data) {
  const seatId = data.seatIds[__VU - 1];
  const userId = `k6_checkout_vu_${__VU}`;

  const holdRes = http.post(
    `${BASE}/api/seats/${seatId}/hold`,
    JSON.stringify({ userId }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  const holdOk = check(holdRes, {
    'hold returns 201': (r) => r.status === 201,
    'hold includes holdToken': (r) => Boolean(r.json('holdToken')),
  });
  if (!holdOk) {
    fail(`VU ${__VU} hold failed: status=${holdRes.status} body=${holdRes.body}`);
  }
  const holdToken = holdRes.json('holdToken');

  const checkoutRes = http.post(
    `${BASE}/api/bookings/checkout`,
    JSON.stringify({ seatId, userId, holdToken }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `k6-checkout-${__VU}-${Date.now()}`,
      },
    },
  );
  const checkoutOk = check(checkoutRes, {
    'checkout returns 200 or 201': (r) => r.status === 200 || r.status === 201,
    'checkout includes bookingId': (r) => Boolean(r.json('bookingId')),
  });
  if (!checkoutOk) {
    fail(`VU ${__VU} checkout failed: status=${checkoutRes.status} body=${checkoutRes.body}`);
  }
  const bookingId = checkoutRes.json('bookingId');

  const simRes = http.post(
    `${BASE}/api/demo/simulate-payment`,
    JSON.stringify({ bookingId }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  const simOk = check(simRes, {
    'simulate-payment returns 200': (r) => r.status === 200,
    'simulate-payment outcome CONFIRMED': (r) => r.json('outcome') === 'CONFIRMED',
  });
  if (!simOk) {
    fail(`VU ${__VU} simulate-payment failed: status=${simRes.status} body=${simRes.body}`);
  }
}

export function teardown(data) {
  const res = http.get(`${BASE}/api/events/${data.eventId}`);
  if (!check(res, { 'teardown GET /api/events/:id status 200': (r) => r.status === 200 })) {
    fail(`Teardown failed to fetch event ${data.eventId}: status=${res.status}`);
  }

  const eventDetail = res.json();
  const ok = check(eventDetail, {
    'all 50 seats booked': (ev) => ev.counts && ev.counts.booked === 50,
  });
  if (!ok) {
    fail(`Expected 50 booked seats in teardown, got ${JSON.stringify(eventDetail.counts)}`);
  }
}
