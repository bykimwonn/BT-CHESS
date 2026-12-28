import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_DETAIL, providerFailureReason, sanitiseProviderDetail } from '../../server/kyc/detail.js';

/**
 * These lock in the property that mattered during the production 400: whatever
 * the vendor says, a short printable sentence must survive into the database so
 * an operator can act without opening runtime logs — and nothing else must.
 */

test('the vendor sentence is kept and the JSON envelope is dropped', () => {
  assert.equal(sanitiseProviderDetail('{"detail":"Workflow not found"}'), 'Workflow not found');
});

test('a field-keyed validation error names the field', () => {
  // Django REST framework style, which is what a bad workflow id looks like.
  const reason = sanitiseProviderDetail('{"workflow_id":["Invalid pk \\"abc\\" - object does not exist."]}');
  assert.equal(reason, 'workflow_id: Invalid pk abc - object does not exist.');
  assert.doesNotMatch(reason, /[{}"]/);
});

test('nested error arrays are unwrapped', () => {
  const reason = sanitiseProviderDetail('{"errors":[{"message":"callback is not allowed"}]}');
  assert.equal(reason, 'callback is not allowed');
});

test('an HTML error page becomes plain words', () => {
  const reason = sanitiseProviderDetail('<html><body><h1>502 Bad Gateway</h1><p>nginx</p></body></html>');
  assert.match(reason, /502 Bad Gateway/);
  assert.doesNotMatch(reason, /[<>]/);
});

test('plain text and whitespace survive but stay single-line', () => {
  assert.equal(sanitiseProviderDetail('  vendor exploded\n\ton line 2  '), 'vendor exploded on line 2');
});

test('nothing useful is an empty string, never the raw body', () => {
  assert.equal(sanitiseProviderDetail(''), '');
  assert.equal(sanitiseProviderDetail('   '), '');
  // Unparseable but non-JSON-looking input still gets cleaned rather than dropped.
  assert.equal(sanitiseProviderDetail('{"broken": '), 'broken');
});

test('the stored reason is capped so a table row stays readable', () => {
  const reason = sanitiseProviderDetail(`{"detail":"${'x'.repeat(400)}"}`);
  assert.equal(reason.length, MAX_DETAIL);
});

test('the reason keeps the provider_http_ prefix every parser relies on', () => {
  assert.equal(providerFailureReason(400, ''), 'provider_http_400');
  assert.match(providerFailureReason(400, '{"detail":"bad workflow"}'), /^provider_http_400: bad workflow$/);
  // A 5xx from a proxy with an HTML body still produces something useful.
  assert.match(providerFailureReason(503, '<html>upstream unavailable</html>'), /^provider_http_503: upstream unavailable$/);
});
