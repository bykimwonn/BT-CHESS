import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BERSERK_RESERVE_CENTS, berserkJournal, berserkTable, berserkTransfers,
} from '../../server/finance/berserk.js';
import {
  allocatePool, assertTransition, autoPayable, canTransition, percentOfPool, PrizeTransitionError,
} from '../../server/tournament/prizes.js';
import { chooseBye, pairSwiss, tieBreaks } from '../../server/tournament/pairing.js';
import { pointsFor } from '../../server/tournament/scoring.js';
import { normaliseEmail, idHash, normaliseIdNumber, sniffImage } from '../../server/kyc/nationalId.js';
import { emailKey, confidenceFor } from '../../server/fraud/service.js';

/* ------------------------------------------------------------------ berserk */

test('Berserk pays exactly the published table and nothing else', () => {
  assert.deepEqual(berserkTransfers('white', { white: false, black: false }), []);
  assert.deepEqual(berserkTransfers('void', { white: true, black: true }), []);

  const oneWins = berserkTransfers('white', { white: true, black: false });
  assert.equal(oneWins.length, 1);
  assert.deepEqual({ from: oneWins[0].from, to: oneWins[0].to, cents: oneWins[0].cents }, { from: 'black', to: 'white', cents: 30 });

  const oneDraws = berserkTransfers('draw', { white: false, black: true });
  assert.deepEqual({ from: oneDraws[0].from, to: oneDraws[0].to, cents: oneDraws[0].cents }, { from: 'white', to: 'black', cents: 5 });

  const oneLoses = berserkTransfers('white', { white: false, black: true });
  assert.deepEqual({ from: oneLoses[0].from, to: oneLoses[0].to, cents: oneLoses[0].cents }, { from: 'black', to: 'white', cents: 10 });

  const bothWin = berserkTransfers('black', { white: true, black: true });
  assert.deepEqual({ from: bothWin[0].from, to: bothWin[0].to, cents: bothWin[0].cents }, { from: 'white', to: 'black', cents: 30 });

  assert.deepEqual(berserkTransfers('draw', { white: true, black: true }), []);
});

test('the Berserk journal releases the whole reserve and sums to zero', () => {
  const accounts = {
    white: { availableId: 'w-available', reservedId: 'w-reserved' },
    black: { availableId: 'b-available', reservedId: 'b-reserved' },
  };
  const scenarios = [
    { result: 'white' as const, activated: { white: true, black: false } },
    { result: 'draw' as const, activated: { white: false, black: true } },
    { result: 'white' as const, activated: { white: false, black: true } },
    { result: 'black' as const, activated: { white: true, black: true } },
    { result: 'draw' as const, activated: { white: true, black: true } },
    { result: 'void' as const, activated: { white: true, black: true } },
  ];
  for (const scenario of scenarios) {
    const entries = berserkJournal({
      ...scenario, accounts, reserved: { white: BERSERK_RESERVE_CENTS, black: BERSERK_RESERVE_CENTS },
    });
    const total = entries.reduce((sum, entry) => sum + entry.amountCents, 0);
    assert.equal(total, 0, `journal must balance for ${scenario.result}/${JSON.stringify(scenario.activated)}`);
    // The reserve is emptied in full, never part of it.
    for (const side of ['white', 'black'] as const) {
      const reserved = entries.find((entry) => entry.accountId === accounts[side].reservedId);
      assert.equal(reserved?.amountCents, -BERSERK_RESERVE_CENTS);
    }
    // Nobody can win more than the other side reserved.
    const whiteNet = entries.filter((entry) => entry.accountId.startsWith('w-')).reduce((s, e) => s + e.amountCents, 0);
    assert.ok(whiteNet <= BERSERK_RESERVE_CENTS && whiteNet >= -BERSERK_RESERVE_CENTS);
  }
});

test('the published Berserk table is complete and conservative', () => {
  const table = berserkTable();
  assert.equal(table.length, 6);
  assert.deepEqual(table.map((row) => row.cents), [0, 30, 5, 10, 30, 0]);
  const max = Math.max(...table.map((row) => row.cents));
  assert.equal(BERSERK_RESERVE_CENTS, max);
});

/* ------------------------------------------------------------------- prizes */

test('prize pools split to the exact cent with no rounding drift', () => {
  const split = allocatePool(10_000, [
    { position: 1, kind: 'percent', value: 6_000 },
    { position: 2, kind: 'percent', value: 3_000 },
    { position: 3, kind: 'percent', value: 1_000 },
  ]);
  assert.deepEqual(split.map((row) => row.cents), [6_000, 3_000, 1_000]);

  // 1001 cents across three equal thirds: the remainder goes somewhere, but the
  // total is still exactly the pool.
  const thirds = allocatePool(1_001, [
    { position: 1, kind: 'percent', value: 3_334 },
    { position: 2, kind: 'percent', value: 3_333 },
    { position: 3, kind: 'percent', value: 3_333 },
  ]);
  assert.equal(thirds.reduce((sum, row) => sum + row.cents, 0), 1_001);
  assert.ok(thirds.every((row) => Number.isSafeInteger(row.cents)));

  assert.throws(() => allocatePool(1_000, [
    { position: 1, kind: 'fixed', value: 900 },
  ]), /add up to 900 cents but the pool is 1000 cents/);
  assert.throws(() => allocatePool(1_000, [
    { position: 1, kind: 'percent', value: 11_000 },
  ]), /more than the whole pool/);
  assert.throws(() => allocatePool(0, [{ position: 1, kind: 'fixed', value: 1 }]));
});

test('prize states only move forward in the allowed directions', () => {
  assert.equal(canTransition('pending', 'eligible'), true);
  assert.equal(canTransition('pending', 'pending_fair_play'), true);
  assert.equal(canTransition('pending_fair_play', 'eligible'), true);
  assert.equal(canTransition('pending_fair_play', 'disqualified'), true);
  assert.equal(canTransition('eligible', 'paid'), true);
  assert.equal(canTransition('paid', 'eligible'), false);
  assert.equal(canTransition('redistributed', 'paid'), false);
  assert.equal(canTransition('disqualified', 'paid'), false);
  assert.throws(() => assertTransition('paid', 'eligible'), PrizeTransitionError);
  assert.equal(autoPayable('eligible', false), true);
  assert.equal(autoPayable('eligible', true), false);
  assert.equal(autoPayable('pending_fair_play', false), false);
  assert.equal(percentOfPool(2_500, 10_000), 25);
  assert.equal(percentOfPool(1, 0), null);
});

/* ------------------------------------------------------- pairing and scoring */

test('Swiss pairing never repeats an opponent while a fresh one exists', () => {
  const seeds = [
    { userId: 'a', points: 4, rating: 1600 },
    { userId: 'b', points: 4, rating: 1580 },
    { userId: 'c', points: 3, rating: 1500 },
    { userId: 'd', points: 2, rating: 1450 },
  ];
  const previous = new Map<string, Set<string>>([
    ['a', new Set(['b'])], ['b', new Set(['a'])],
  ]);
  const round = pairSwiss(seeds, previous, new Map(), 2, { allowBye: true });
  assert.equal(round.pairs.length, 2);
  const flat = round.pairs.flatMap((pair) => [pair.whiteId, pair.blackId]);
  assert.equal(new Set(flat).size, 4);
  assert.equal(round.pairs.some((pair) => [pair.whiteId, pair.blackId].sort().join() === 'a,b'), false);
});

test('a bye goes to a player who has not had one, lowest score first', () => {
  const seeds = [
    { userId: 'a', points: 5, rating: 1600 },
    { userId: 'b', points: 3, rating: 1500 },
    { userId: 'c', points: 2, rating: 1400 },
  ];
  assert.equal(chooseBye(seeds, new Set(['c']), 3), 'b');
  assert.equal(chooseBye(seeds, new Set(), 3), 'c');
  assert.equal(chooseBye([], new Set(), 1), null);
});

test('Arena adds a streak bonus from the second consecutive win; Swiss does not', () => {
  const first = pointsFor('arena', 'white', { white: 0, black: 0 });
  assert.deepEqual([first.whitePoints, first.blackPoints, first.whiteStreak], [2, 0, 1]);
  const second = pointsFor('arena', 'white', { white: 1, black: 0 });
  assert.deepEqual([second.whitePoints, second.whiteStreak, second.bonus], [3, 2, true]);
  const third = pointsFor('arena', 'white', { white: 2, black: 0 });
  assert.deepEqual([third.whitePoints, third.whiteStreak], [4, 3]);
  const draw = pointsFor('arena', 'draw', { white: 3, black: 0 });
  assert.deepEqual([draw.whitePoints, draw.blackPoints, draw.whiteStreak], [1, 1, 0]);
  const swiss = pointsFor('swiss', 'white', { white: 2, black: 0 });
  assert.deepEqual([swiss.whitePoints, swiss.bonus], [2, false]);
  const voided = pointsFor('arena', 'void', { white: 2, black: 1 });
  assert.deepEqual([voided.whitePoints, voided.blackPoints, voided.whiteStreak, voided.blackStreak], [0, 0, 2, 1]);
});

test('tie-breaks use real opponents and real results', () => {
  const entries = [
    { userId: 'a', points: 4, rating: 1600 },
    { userId: 'b', points: 3, rating: 1550 },
    { userId: 'c', points: 2, rating: 1500 },
  ];
  const results = [
    { whiteId: 'a', blackId: 'b', whitePoints: 2, blackPoints: 0 },
    { whiteId: 'b', blackId: 'c', whitePoints: 2, blackPoints: 0 },
  ];
  const breaks = tieBreaks(entries, results);
  assert.equal(breaks.get('a')?.buchholz, 3);
  assert.equal(breaks.get('b')?.buchholz, 6);
  assert.equal(breaks.get('a')?.sonnebornBerger, 3);
});

/* -------------------------------------------------------- identity and fraud */

test('National ID numbers are normalised then hashed, never stored raw', () => {
  assert.equal(normaliseIdNumber(' 63-123456 y 78 '), '63123456Y78');
  const secret = 'test-secret';
  assert.equal(idHash('63123456Y78', secret), idHash('63123456Y78', secret));
  assert.notEqual(idHash('63123456Y78', secret), idHash('63123456Y79', secret));
  assert.notEqual(idHash('63123456Y78', secret), idHash('63123456Y78', 'other'));
  assert.throws(() => idHash('63123456Y78', ''), /ID_HASH_SECRET/);
});

test('document images are identified by their bytes', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(sniffImage(jpeg)?.mime, 'image/jpeg');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  assert.equal(sniffImage(png)?.mime, 'image/png');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
  assert.equal(sniffImage(webp)?.mime, 'image/webp');
  assert.equal(sniffImage(Buffer.from('%PDF-1.7\n%')), null);
  assert.equal(sniffImage(Buffer.from('PK\u0003\u0004 script')), null);
});

test('cosmetic email differences do not hide a second account', () => {
  assert.equal(normaliseEmail('Tendai.Moyo+chess@gmail.com'), 'tendaimoyo@gmail.com');
  assert.equal(emailKey('Tendai.Moyo+chess@gmail.com'), 'tendaimoyo@gmail.com');
  assert.notEqual(emailKey('tendai@example.com'), emailKey('tdendai@example.com'));
  assert.equal(confidenceFor(70, true), 'high');
  assert.equal(confidenceFor(70, false), 'medium');
  assert.equal(confidenceFor(20, true), 'low');
});
