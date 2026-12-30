/**
 * The default position: money tournaments are off.
 *
 * This file deliberately does NOT set the tournament flags. It is the guard that
 * stops a deployment from gaining paid or sponsored tournaments simply because
 * the code exists — a flag has to be turned on for a reason.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { createHarness, createAdmin } = await import('../helpers.js');
const { env } = await import('../../server/config/env.js');

const BLITZ = { category: 'blitz' as const, baseMs: 180_000, incrementMs: 2_000 };

test('staked and sponsored tournaments are refused while their flags are off', async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  assert.equal(env.tournamentStakedEnabled, false, 'the staked flag has no default-on behaviour');
  assert.equal(env.tournamentSponsoredEnabled, false, 'the sponsored flag has no default-on behaviour');

  const admin = await createAdmin(harness.ctx, 'OffAdmin', 'off-admin@example.com');
  await assert.rejects(
    () => harness.ctx.tournaments.create(admin.id, {
      name: 'Staked By Accident', timeControl: BLITZ, stakeCents: 100,
    }),
    /Staked tournaments are not enabled/,
  );
  await assert.rejects(
    () => harness.ctx.tournaments.create(admin.id, {
      name: 'Sponsored By Accident', timeControl: BLITZ, isSponsored: true, sponsorTotalCents: 5_000,
      prizes: [{ position: 1, kind: 'percent', value: 10_000 }],
    }),
    /Sponsored tournaments are not enabled/,
  );

  // Free tournaments are untouched by any of this.
  const free = await harness.ctx.tournaments.create(admin.id, {
    name: 'Free As Always', timeControl: BLITZ, format: 'arena',
    startsAt: '2026-12-31T16:30:00.000Z',
  });
  assert.equal(free.money, 'free');
  assert.equal(free.stakeCents, 0);
  assert.equal(free.isSponsored, false);
  assert.deepEqual(free.prizes, []);
  // A director may schedule the event; the server stores the instant as given and
  // every client renders it in the viewer's own timezone.
  assert.equal(free.startsAt, '2026-12-31T16:30:00.000Z');
  const open = await harness.ctx.tournaments.create(admin.id, {
    name: 'Free Open Start', timeControl: BLITZ, format: 'arena',
  });
  assert.equal(open.startsAt, null, 'no date means the director starts it');
});

test('the sponsor pool is a real system account, separate from player funds', async () => {
  const harness = await createHarness();
  try {
    const accounts = await harness.db.query(
      `SELECT id, owner_type, kind FROM wallet_accounts WHERE owner_type = 'platform_cash' ORDER BY id`, [],
    );
    const ids = accounts.rows.map((row) => String(row.id));
    assert.ok(ids.includes('00000000-0000-4000-8000-000000000006'), 'the sponsor pool account exists');
    const sponsor = accounts.rows.find((row) => String(row.id) === '00000000-0000-4000-8000-000000000006');
    assert.equal(String(sponsor?.kind), 'liability');
    // Nobody's wallet was merged into it.
    const users = await harness.db.query(`SELECT COUNT(*)::int AS n FROM wallet_accounts WHERE owner_type = 'user'`, []);
    assert.equal(Number(users.rows[0].n), 0);
  } finally {
    await harness.close();
  }
});

test('the tournament money tables and columns exist after migration', async () => {
  const harness = await createHarness();
  try {
    for (const table of [
      'game_berserk', 'sponsorship_funds', 'prize_pools', 'prize_allocations',
      'tournament_prizes', 'tournament_rounds', 'tournament_byes',
      'national_id_verifications', 'fraud_flags',
    ]) {
      const found = await harness.db.query('SELECT to_regclass($1) AS name', [`public.${table}`]);
      assert.ok(found.rows[0].name, `${table} should exist`);
    }
    const columns = await harness.db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'tournaments'`, [],
    );
    const names = columns.rows.map((row) => String(row.column_name));
    for (const column of ['format', 'is_sponsored', 'sponsor_total_cents', 'stake_cents', 'allow_berserk', 'cancelled_at']) {
      assert.ok(names.includes(column), `tournaments.${column} should exist`);
    }
    // A cancelled event can be stored: the status check was widened, not removed.
    const checks = await harness.db.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'tournaments_status_check'`, [],
    );
    assert.match(String(checks.rows[0]?.def ?? ''), /cancelled/);
  } finally {
    await harness.close();
  }
});
