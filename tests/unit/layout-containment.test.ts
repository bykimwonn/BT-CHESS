import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Layout guard for the phone screenshots that came back clipped.
 *
 * The verification tab put a sentence-long `.pill` (nowrap by default) inside a
 * single-column grid track (`grid-template-columns: 1fr`, whose automatic
 * minimum is the min-content width). The track grew past the viewport, and
 * because `body { overflow-x: hidden }`, the right-hand side of every paragraph
 * on the page was simply cut off. These assertions keep both halves of that
 * combination from coming back.
 */

const css = readFileSync(new URL('../../web/src/styles/app.css', import.meta.url), 'utf8');

test('single-column media queries cannot grow to their content width', () => {
  const bareSingleColumn = [...css.matchAll(/grid-template-columns:\s*1fr;/g)];
  assert.equal(
    bareSingleColumn.length, 0,
    'use `minmax(0, 1fr)` for single-column tracks: `1fr` has an automatic min-content floor and lets one nowrap child widen the page',
  );
});

test('the verification money pill may wrap, and the rows stay inside the card', () => {
  const moneyPill = /\.verify-money \.pill\s*\{[^}]*white-space:\s*normal/.test(css);
  assert.ok(moneyPill, '`.verify-money .pill` must opt out of the nowrap default');
  for (const selector of ['.verify-row', '.verify-answer']) {
    const rule = new RegExp(`${selector.replace('.', '\\.')}[^{]*\\{[^}]*min-width:\\s*0`).test(css);
    assert.ok(rule, `${selector} must be allowed to shrink below its content width`);
  }
});

test('the move verdict marks used by the analysis report are styled', () => {
  assert.match(css, /\.verdict-mark\s*\{/, 'the analysis move list needs a mark style');
});
