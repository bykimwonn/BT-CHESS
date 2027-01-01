import test from 'node:test';
import assert from 'node:assert/strict';
import { FairPlayService } from '../../server/fairplay/service.js';

function fixture(currentPly: number) {
  const writes: unknown[][] = [];
  let read = 0;
  const db = {
    async query() {
      read += 1;
      if (read === 1) return { rows: [{ id: 'game', status: 'active', white_id: 'white', black_id: 'black', terms: { stakeCents: 100 } }] };
      return { rows: [{ n: currentPly }] };
    },
    async transaction(fn: (tx: { query: (...args: unknown[]) => Promise<{ rows: unknown[] }> }) => unknown) {
      return fn({ async query(...args: unknown[]) { writes.push(args); return { rows: [] }; } });
    },
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
  return { service: new FairPlayService(db as never, {} as never, {} as never, logger as never), writes };
}

function persistedDetails(writes: unknown[][]) {
  const params = writes.at(-1)?.[1] as unknown[] | undefined;
  return JSON.parse(String(params?.[3]));
}

test('late focus batch uses the ply captured when the away span started', async () => {
  const { service, writes } = fixture(3);
  await service.ingestTelemetry('game', 'white', [{ type: 'visibility_hidden', atPly: 2 }]);
  assert.equal(persistedDetails(writes).turnSyncedSwitches, 1, 'white was on move at ply 2 although current ply is 3');
});

test('focus telemetry rejects a captured ply beyond the authoritative game', async () => {
  const { service, writes } = fixture(2);
  await service.ingestTelemetry('game', 'white', [{ type: 'visibility_hidden', atPly: 5 }]);
  assert.equal(persistedDetails(writes).turnSyncedSwitches, 0);
});
