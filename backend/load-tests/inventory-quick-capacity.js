import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const url = (__ENV.CATALOG_SERVICE_URL || '').replace(/\/$/, '');
const ticketId = __ENV.HOT_SALE_TICKET_ID;
const userId = __ENV.HOT_SALE_USER_ID;
const headers = { 'Content-Type': 'application/json', 'x-internal-api-key': __ENV.INTERNAL_API_KEY };
const reserveTime = new Trend('quick_reserve_duration', true);
const scenarios = {};
const thresholds = { http_req_failed: ['rate<0.01'], checks: ['rate==1'], dropped_iterations: ['count==0'] };

for (const [index, rate] of [5, 10, 20].entries()) {
  const name = `rate_${rate}`;
  scenarios[name] = {
    executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: '20s',
    startTime: `${index * 40}s`, preAllocatedVUs: 30, maxVUs: 150, gracefulStop: '15s'
  };
  thresholds[`quick_reserve_duration{scenario:${name}}`] = ['p(95)<400'];
}

export const options = { scenarios, thresholds };

function inventory() {
  const response = http.get(`${url}/internal/catalog/tickets/${ticketId}/inventory`, { headers, timeout: '10s' });
  if (response.status !== 200) throw new Error(`Inventory returned HTTP ${response.status}`);
  return response.json('data.availableSeats');
}

export function setup() {
  if (!url || !ticketId || !userId || !__ENV.INTERNAL_API_KEY) throw new Error('Missing test configuration');
  return { initial: inventory() };
}

export default function () {
  const reserve = http.post(`${url}/internal/catalog/tickets/reserve`, JSON.stringify({
    tickets: [{ ticketId, quantity: 1 }], userId, expiresAt: new Date(Date.now() + 300000).toISOString()
  }), { headers, timeout: '20s' });
  reserveTime.add(reserve.timings.duration);
  const ok = check(reserve, { 'reserve succeeds': r => r.status === 200 });
  if (!ok) return;
  const data = reserve.json('data');
  const release = http.post(`${url}/internal/catalog/tickets/release`, JSON.stringify({
    tickets: data.items, reservationId: data.reservationId
  }), { headers, timeout: '20s' });
  check(release, { 'release succeeds': r => r.status === 200 });
}

export function teardown(data) {
  sleep(1);
  const final = inventory();
  if (final !== data.initial) throw new Error(`Inventory drift: before=${data.initial}, after=${final}`);
  console.log(`Inventory consistent: ${final}`);
}
