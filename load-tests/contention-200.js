import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = (__ENV.API_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');

const created201 = new Counter('created_201');
const conflict409 = new Counter('conflict_409');
const serverErr = new Counter('server_err');

export const options = {
  scenarios: {
    contention: {
      executor: 'per-vu-iterations',
      vus: 200,
      iterations: 1,
      maxDuration: '30s',
    },
  },
  thresholds: {
    created_201: ['count==1'],
    conflict_409: ['count==199'],
    server_err: ['count==0'],
  },
};

export function setup() {
  const eventsRes = http.get(`${BASE}/api/events`);
  if (!check(eventsRes, { 'GET /api/events status 200': (r) => r.status === 200 })) {
    fail(`Failed to fetch events: status=${eventsRes.status} body=${eventsRes.body}`);
  }

  const events = eventsRes.json();
  if (!Array.isArray(events) || events.length === 0) {
    fail('No events available for contention test');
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

  // Register custom metric with 0 so count==0 threshold is always evaluated cleanly.
  serverErr.add(0);

  return {
    eventId,
    seatId: eventDetail.seats[0].id,
  };
}

export default function (data) {
  const res = http.post(
    `${BASE}/api/seats/${data.seatId}/hold`,
    JSON.stringify({ userId: `k6_vu_${__VU}` }),
    {
      headers: { 'Content-Type': 'application/json' },
      responseCallback: http.expectedStatuses(201, 409),
    },
  );

  if (res.status === 201) {
    created201.add(1);
  } else if (res.status === 409) {
    conflict409.add(1);
  } else {
    serverErr.add(1);
  }
}

export function teardown(data) {
  const res = http.get(`${BASE}/api/events/${data.eventId}`);
  if (!check(res, { 'teardown GET /api/events/:id status 200': (r) => r.status === 200 })) {
    fail(`Teardown failed to fetch event ${data.eventId}: status=${res.status}`);
  }

  const eventDetail = res.json();
  const targetSeat = (eventDetail.seats || []).find((seat) => seat.id === data.seatId);
  const ok = check(targetSeat, {
    'target seat exists': (seat) => seat !== undefined,
    'target seat is HELD': (seat) => seat && seat.status === 'HELD',
    'exactly 1 seat held and 0 booked': () =>
      eventDetail.counts &&
      eventDetail.counts.held === 1 &&
      eventDetail.counts.booked === 0,
  });

  if (!ok) {
    fail(`Contention invariant violated for seat ${data.seatId}: ${JSON.stringify(targetSeat)}`);
  }
}
