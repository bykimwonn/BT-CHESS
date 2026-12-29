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

test('the phone footer is a 2x2 grid, not four tall columns', () => {
  const block = css.slice(css.indexOf('@media (max-width: 640px)'));
  const footer = /@media \(max-width: 640px\)[\s\S]*?\.footer-grid \{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/.test(css);
  assert.ok(footer, 'under 640px the footer must become Play | Account / Company | Legal');
  assert.match(block, /\.footer-brand \{\s*grid-column:\s*1 \/ -1/, 'the brand strip spans the full phone width');
});

test('history rows become stacked cards on a phone, so no column can clip', () => {
  const phone = css.slice(css.lastIndexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.history-table thead \{\s*display:\s*none/, 'the header row is dropped on phones');
  assert.match(phone, /\.history-table tr \{[^}]*display:\s*grid/, 'each row is its own card');
  for (const cell of ['.cell-opponent', '.cell-result', '.cell-actions']) {
    assert.ok(phone.includes(`.history-table ${cell}`), `${cell} must be placed explicitly in the card`);
  }
  assert.ok(!/white-space:\s*nowrap/.test(phone), 'no phone rule may force a row wider than the screen');
});

test('the wallpaper sits behind the shell and never paints over the board', () => {
  const layer = /\.app-wallpaper \{[^}]*position:\s*fixed[^}]*pointer-events:\s*none/.exec(css);
  assert.ok(layer, 'the wallpaper layer is fixed, so scroll cannot reveal an edge');
  assert.match(css, /html\[data-wallpaper='on'\] \.app-shell \{[^}]*z-index:\s*1/, 'content stacks above the wallpaper');
  assert.match(css, /\.app-wallpaper-image \{[^}]*background-size:\s*cover/, 'pictures cover the viewport');
});

test('the move verdict marks used by the analysis report are styled', () => {
  assert.match(css, /\.verdict-mark\s*\{/, 'the analysis move list needs a mark style');
});
