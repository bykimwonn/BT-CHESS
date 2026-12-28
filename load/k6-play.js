/**
 * Play-path load test: what does a board full of players actually cost?
 *
 * Each virtual user owns **two** accounts, pairs them through real matchmaking,
 * and then does exactly what the browser does while a game is open: board polls
 * every 1.2 s, presence every 5 s, chat every 10 s (the cadences in
 * `web/src/features/chess/polling.ts` — keep them in sync if the policy changes).
 *
 * So 25 VUs = 50 players on 25 boards. This is the number that matters for cost
 * and for database connections, because it runs for minutes rather than seconds.
 *
 * Run (accounts must be free-play accounts without MFA):
 *   BASE_URL=https://btchess.vercel.app \
 *   K6_EMAIL_A=loadA@example.com K6_PASSWORD_A=... \
 *   K6_EMAIL_B=loadB@example.com K6_PASSWORD_B=... \
 *   k6 run load/k6-play.js
 *
 * Note on realism: k6 does not generate legal moves. This measures the
 * steady-state cost of boards being *watched*, which is the dominant load by a
 * wide margin — a human moves every few seconds at best, so a move POST is noise
 * next to 50 snapshots a minute per board. If you want move pressure, that is a
 * separate test with a scripted PGN per board.
 *
 * Caveat that matters: pairing 25 VUs into 25 boards needs 50 distinct accounts.
 * Two accounts reused across VUs will pair with each other at random and produce
 * chaos rather than a clean measurement. Provision one pair per VU.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'https://btchess.vercel.app';
const PLAY_SECONDS = Number(__ENV.PLAY_SECONDS || 60);

const pairFailed = new Rate('pair_failed');

export const options = {
  scenarios: {
    play: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 10 },
        { duration: '2m', target: 25 },
        { duration: '3m', target: 25 },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '20s',
    },
  },
  thresholds: {
    pair_failed: ['rate<0.05'],
    'http_req_duration{expected:board}': ['p(95)<700'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const match = new RegExp(`${name}=([^;,\\s]+)`).exec(setCookie);
  return match ? match[1] : '';
}

/** Log in and return everything needed to call the API as that user. */
function login(email, password) {
  const res = http.post(
    `${BASE}/api/auth/login`,
    JSON.stringify({ email, password }),
    { headers: { 'content-type': 'application/json', accept: 'application/json' } },
  );
  const setCookie = res.headers['Set-Cookie'] || '';
  const session = cookieValue(setCookie, 'rs_session');
  const csrf = cookieValue(setCookie, 'rs_csrf');
  const ok = check(res, { 'login ok': (r) => r.status === 200 && session !== '' });
  if (!ok) return null;
  return {
    cookie: `rs_session=${session}; rs_csrf=${csrf}`,
    csrf,
  };
}

const asUser = (user, extra = {}) => ({
  ...extra,
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    cookie: user.cookie,
    'x-csrf-token': user.csrf,
    ...(extra.headers || {}),
  },
});

function joinQueue(user) {
  return http.post(
    `${BASE}/api/matchmaking`,
    JSON.stringify({
      timeControl: { category: 'blitz', baseMs: 300_000, incrementMs: 0 },
      stakeCents: 0,
      ratingRange: 1000,
    }),
    asUser(user, { tags: { expected: 'queue' } }),
  );
}

export default function () {
  const a = login(__ENV.K6_EMAIL_A, __ENV.K6_PASSWORD_A);
  const b = login(__ENV.K6_EMAIL_B, __ENV.K6_PASSWORD_B);
  if (!a || !b) {
    pairFailed.add(true);
    sleep(5);
    return;
  }

  // A queues, then B queues and is paired against A. Whichever response carries
  // the game id wins; the queued ticket is polled once as a fallback.
  joinQueue(a);
  const matched = joinQueue(b);
  let gameId = '';
  try {
    const body = matched.json();
    if (body && body.status === 'matched') gameId = body.gameId;
  } catch { /* fall through to polling */ }

  if (!gameId) {
    const queued = http.get(`${BASE}/api/matchmaking`, asUser(b));
    try {
      const body = queued.json();
      if (body && body.gameId) gameId = body.gameId;
    } catch { /* pairFailed records it below */ }
  }

  pairFailed.add(!gameId);
  if (!gameId) {
    sleep(5);
    return;
  }

  // Steady state: the two boards being watched, at the browser's real cadence.
  const end = Date.now() + PLAY_SECONDS * 1000;
  let lastPresence = 0;
  let lastChat = 0;
  while (Date.now() < end) {
    for (const user of [a, b]) {
      const snapshot = http.get(`${BASE}/api/games/${gameId}`, asUser(user, { tags: { expected: 'board' } }));
      check(snapshot, { 'board readable': (r) => r.status === 200 });
    }
    const now = Date.now();
    if (now - lastPresence >= 5000) {
      for (const user of [a, b]) {
        http.post(`${BASE}/api/games/${gameId}/presence`, '{}', asUser(user));
      }
      lastPresence = now;
    }
    if (now - lastChat >= 10_000) {
      for (const user of [a, b]) {
        http.get(`${BASE}/api/games/${gameId}/chat`, asUser(user));
      }
      lastChat = now;
    }
    sleep(1.2);
  }

  // Leave the table cleanly so the next iteration can pair again.
  http.post(`${BASE}/api/games/${gameId}/resign`, '{}', asUser(a));
}
