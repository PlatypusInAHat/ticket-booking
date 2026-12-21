import http from 'k6/http';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const base = (__ENV.API_URL || '').replace(/\/$/, '');
const headers = { Authorization: `Bearer ${__ENV.TEST_ACCESS_TOKEN}`, 'Content-Type': 'application/json' };
const duration = new Trend('waiting_status_duration', true);
const scenarios = {};
const thresholds = {
  http_req_failed: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '10s' }],
  checks: ['rate==1'],
  dropped_iterations: ['count==0']
};

for (const [index, rate] of [100, 200, 400, 800].entries()) {
  const name = `rate_${rate}`;
  scenarios[name] = {
    executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: '20s',
    startTime: `${index * 30}s`, preAllocatedVUs: 50, maxVUs: 250, gracefulStop: '10s'
  };
  thresholds[`waiting_status_duration{scenario:${name}}`] = ['p(95)<400'];
  thresholds[`http_req_failed{scenario:${name}}`] = ['rate<0.01'];
  thresholds[`dropped_iterations{scenario:${name}}`] = ['count==0'];
}

export const options = { scenarios, thresholds };

export function setup() {
  if (!base || !__ENV.TEST_ACCESS_TOKEN || !__ENV.TEST_EVENT_ID) throw new Error('Missing test configuration');
  const entries = [];
  const runId = Date.now();
  for (let i = 0; i < 50; i += 1) {
    const response = http.post(`${base}/api/waiting-room/join`, JSON.stringify({
      eventIds: [__ENV.TEST_EVENT_ID], deviceFingerprint: `k6-stress-${runId}-${i}`
    }), { headers, timeout: '10s' });
    if (response.status !== 202 || !response.json('data.entryToken')) {
      throw new Error(`Join ${i} failed with HTTP ${response.status}`);
    }
    entries.push(response.json('data.entryToken'));
  }
  return entries;
}

export default function (entries) {
  const entry = entries[(__VU + __ITER) % entries.length];
  const response = http.get(`${base}/api/waiting-room/${entry}/status`, { headers, timeout: '10s' });
  duration.add(response.timings.duration);
  check(response, {
    'status returns waiting or admitted': r => r.status === 200 &&
      ['waiting', 'admitted'].includes(r.json('data.state'))
  });
}
