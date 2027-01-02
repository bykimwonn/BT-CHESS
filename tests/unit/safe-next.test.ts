import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeNextPath, landingPath, safeNextPath } from '../../web/src/lib/safeNext.js';

/**
 * Post-login redirect rules. `next` arrives from a URL, so it is untrusted:
 * an absolute or protocol-relative target must never leave the app, and a role
 * the account does not have must land on the play screen instead of a dead end.
 */

test('only relative same-origin paths survive as a next target', () => {
  assert.equal(isSafeNextPath('/wallet'), true);
  assert.equal(isSafeNextPath('/play?mode=stakes'), true);
  assert.equal(isSafeNextPath('/game/abc#moves'), true);

  assert.equal(isSafeNextPath('https://evil.example/steal'), false);
  assert.equal(isSafeNextPath('//evil.example/steal'), false);
  assert.equal(isSafeNextPath('/\\evil.example'), false);
  assert.equal(isSafeNextPath('javascript:alert(1)'), false);
  assert.equal(isSafeNextPath('wallet'), false);
  assert.equal(isSafeNextPath(''), false);
  assert.equal(isSafeNextPath(null), false);
  assert.equal(isSafeNextPath('/auth?mode=login'), false, 'signing in to reach sign-in is a loop');
});

test('the default landing destination is the play screen', () => {
  assert.equal(safeNextPath(null), '/play');
  assert.equal(landingPath(null, { role: 'player' }), '/play');
  assert.equal(landingPath(undefined, { role: 'admin' }), '/play');
  assert.equal(landingPath('https://evil.example', { role: 'player' }), '/play');
  assert.equal(landingPath('//evil.example', { role: 'player' }), '/play');
});

test('a regular player following a stale /admin link lands on the play screen', () => {
  assert.equal(landingPath('/admin', { role: 'player' }), '/play');
  assert.equal(landingPath('/admin?tab=users', { role: 'player' }), '/play');
  assert.equal(landingPath('/admin/', { role: 'player' }), '/play');
  assert.equal(landingPath('/agent', { role: 'player' }), '/play');
  assert.equal(landingPath('/agent/cash', { role: 'player' }), '/play');
});

test('roles that do match keep the requested page', () => {
  assert.equal(landingPath('/admin', { role: 'admin' }), '/admin');
  assert.equal(landingPath('/admin?tab=users', { role: 'admin' }), '/admin?tab=users');
  assert.equal(landingPath('/agent', { role: 'agent' }), '/agent');
  assert.equal(landingPath('/agent', { role: 'admin' }), '/agent', 'admins may open the teller console');
  assert.equal(landingPath('/wallet', { role: 'player' }), '/wallet');
  assert.equal(landingPath('/play?mode=stakes', { role: 'player' }), '/play?mode=stakes');
});

test('paths that merely start with the same letters are not admin paths', () => {
  assert.equal(landingPath('/administrator-handbook', { role: 'player' }), '/administrator-handbook');
  assert.equal(landingPath('/agents-of-chess', { role: 'player' }), '/agents-of-chess');
});
