/**
 * Read-path load test: how many simultaneous browsers can ask questions at once?
 *
 * This is the "traffic" half of the load picture. It hammers the endpoints a
 * player hits while browsing — health, puzzles, leaderboard, history, wallet —
 * and ramps 25 → 50 → 100 virtual users so the ceiling shows up as a curve rather
 * than a cliff.
 *
 * Run:
 *   k6 run load/k6-read.js
 *   BASE_URL=https://btchess.vercel.app k6 run load/k6-read.js
 *
 * Signed-out requests are expected to 401 on the personal endpoints, so the
 * failure metric counts only 5xx. A 401 proves the function ran and authorised
 * correctly; a 503 or a timeout is what we are hunting.
 *
 * The numbers this prints are honest but not predictive on their own: Vercel
 * scales functions horizontally, so what breaks first is usually the *database*
 * connection ceiling (`DB_POOL_SIZE` × warm instances vs the Supabase pooler),
 * which shows up here as 500s on the endpoints that touch Postgres. Keep an eye
 * on `/api/health` while this runs — if it starts returning 503, stop: you have
 * found the real limit.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'https://btchess.vercel.app';

const serverError = new Rate('server_error');

export const options = {
  scenarios: {
    browse: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 25 },
        { duration: '2m', target: 25 },
        { duration: '1m', target: 50 },
        { duration: '2m', target: 50 },
        { duration: '1m', target: 100 },
        { duration: '3m', target: 100 },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '20s',
    },
  },
  thresholds: {
    // 0.2% of requests allowed to fail at the server, and only barely.
    server_error: ['rate<0.002'],
    'http_req_duration{expected:read}': ['p(95)<900', 'p(99)<2500'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const READ_PATHS = [
  '/api/health',
  '/api/puzzles/next',
  '/api/leaderboard',
  '/api/games/history',
  '/api/competitions',
  '/api/wallet/transactions',
];

export default function () {
  // One "page view" is a handful of reads in quick succession, which is what a
  // real dashboard load looks like, then think time.
  for (let i = 0; i < 3; i += 1) {
    const path = READ_PATHS[Math.floor(Math.random() * READ_PATHS.length)];
    const res = http.get(`${BASE}${path}`, {
      tags: { expected: 'read', path },
      headers: { accept: 'application/json' },
    });
    serverError.add(res.status >= 500 || res.status === 0);
    check(res, {
      'answered (not 5xx)': (r) => r.status > 0 && r.status < 500,
    });
    sleep(Math.random() * 0.6 + 0.2);
  }
  // Human think time between page views.
  sleep(Math.random() * 3 + 2);
}
