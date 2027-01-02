import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * The rules that a screenshot cannot police.
 *
 * `backdrop-filter` is only affordable on surfaces that stop moving (a sticky
 * header, the dock, a toast); on a scrolling card list it costs frames on a
 * mid-range phone. The palette is fixed, the fonts are local, and digits that
 * tick must not reflow. Each is a single line of CSS to break, so each gets an
 * assertion.
 */

const css = readFileSync(new URL('../../web/src/styles/app.css', import.meta.url), 'utf8');
const lobbyCss = readFileSync(new URL('../../web/src/styles/lobby.css', import.meta.url), 'utf8');
const layout = readFileSync(new URL('../../web/src/app/Layout.tsx', import.meta.url), 'utf8');
const playPage = readFileSync(new URL('../../web/src/pages/PlayPage.tsx', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');

/** The selector block that owns each `backdrop-filter` declaration. */
function blurOwners(): string[] {
  const owners: string[] = [];
  for (const match of css.matchAll(/backdrop-filter:/g)) {
    const upTo = css.slice(0, match.index);
    const blockStart = upTo.lastIndexOf('{');
    const selectorStart = Math.max(upTo.lastIndexOf('}', blockStart), upTo.lastIndexOf('\n\n', blockStart));
    owners.push(upTo.slice(selectorStart + 1, blockStart).trim().split('\n').pop() ?? '');
  }
  return owners;
}

test('frosted glass is limited to surfaces that do not scroll', () => {
  const owners = blurOwners();
  assert.ok(owners.length > 0, 'the header and dock do use blur');
  for (const owner of owners) {
    assert.match(
      owner,
      /site-header|dock-nav|toast|popover|menu/i,
      `backdrop-filter is only for the header, the dock and toasts — found it on "${owner}"`,
    );
  }
  assert.equal(/promotion-overlay[^{]*\{[^}]*backdrop-filter/.test(css), false, 'the promotion overlay sits over a live board');
});

test('no font is downloaded, and the display face is a system sans', () => {
  assert.equal(/fonts\.googleapis|fonts\.gstatic|@import\s+url/i.test(css), false, 'the palette and type are served from the app itself');
  assert.equal(/fonts\.googleapis|fonts\.gstatic/i.test(indexHtml), false);
  assert.equal(/@font-face/i.test(css), false, 'no bundled webfont either');
  assert.match(css, /--font-display:\s*ui-sans-serif/, 'headings use a bold system sans');
  assert.match(css, /--tracking-display:\s*-\.025em/, 'headings are tightened by 0.025em');
});

test('digits that tick are tabular, and the emerald palette is the shipped one', () => {
  const tabular = /\.tabular,[\s\S]{0,400}font-variant-numeric:\s*tabular-nums/.test(css);
  assert.ok(tabular, 'clocks, ratings, scores and balances share one tabular rule');
  for (const selector of ['.clock', '.stat-value', '.match-contract-amount', '.pill strong']) {
    assert.ok(css.includes(selector), `${selector} keeps its tabular figures`);
  }
  // Emerald & Gold is `:root`, so the very first paint is the default look.
  assert.match(css, /--bg:\s*#081512/, 'the emerald background stays');
  assert.match(css, /--surface:\s*#10241F/i, 'surfaces are the emerald panel colour');
  assert.match(css, /--border:\s*#1E3A33/i, 'borders are the thin emerald rule');
  assert.match(css, /--accent:\s*#2F7A5E/i, 'green stays the primary action colour');
  assert.match(css, /--gold:\s*#D4AF37/i, 'champagne gold is reserved for the running clock and money');
  assert.match(css, /html\[data-theme='slate'\]/, 'Dark Slate restates the same variables');
  assert.match(css, /html\[data-theme='light'\]/, 'Clean Light restates the same variables');
});

test('nested surfaces use a hairline and an elevation step, not a second frame', () => {
  assert.match(css, /--hairline:\s*rgba\(148,\s*163,\s*184,\s*\.12\)/, 'the hairline is the one border colour');
  assert.match(css, /\.card \.card\s*\{[^}]*box-shadow:\s*none/, 'a card inside a card is not double-shadowed');
  assert.match(css, /\.card\s*\{[^}]*border:\s*1px solid var\(--hairline\)/, 'top-level cards use the hairline');
});

test('a phone gets its fifty pixels back', () => {
  assert.match(css, /@media \(max-width: 767px\) \{\s*:root \{ --header-height: 56px; \}/, 'the header drops to 56px below 768px');
  assert.match(css, /\.app-shell\[data-in-game='true'\] \{ padding-bottom: 0; \}/, 'no dock padding is reserved inside a game');
  assert.match(layout, /moneyPage && <StatusBanner \/>/, 'the compliance line is rendered only where money moves');
  assert.equal(/^\s*<StatusBanner \/>/m.test(layout), false, 'and never unconditionally');
  assert.match(layout, /!inActiveGame && <MobileTabBar/, 'a live game hides the dock');
});

test('the lobby is ordered for a thumb and the create form is a drawer on a phone', () => {
  // Mobile order, read straight off the page: greeting → unfinished boards →
  // quick match → three doors → watch live → invitations → open feed → create.
  // Quick match sits above the live strip because a tap that starts a game beats
  // a board you can only watch.
  const markers = [
    'className="dash-hero', 'className="dash-active', '<QuickMatch',
    'className="dash-actions', '<LiveNowStrip', 'className="dash-invites',
    'className="dash-open', 'className="dash-create',
  ];
  const order = markers.map((marker) => playPage.indexOf(marker));
  for (const index of order) assert.ok(index > 0, 'every lobby section is present');
  assert.match(playPage, /<LiveNowStrip bare heading="Watch live"/, 'the live strip keeps its lobby heading');
  assert.match(lobbyCss, /"quick   live"/, 'quick match is the left column beside the live strip on a laptop');
  assert.deepEqual([...order].sort((a, b) => a - b), order,
    'greeting → active games → quick match → actions → live → invitations → open → create');
  assert.match(playPage, /isMobile && \(\s*<button[\s\S]{0,600}\+ Create Game/, 'the create drawer is phone-only');
  assert.match(playPage, /createOpen \? '' : 'is-collapsed'/, 'and collapsed until asked for');
  assert.match(lobbyCss, /\.dash-create \.is-collapsed \{ display: none; \}/);
});

test('the dock is a five-tab bar and the game screen is not one of its tabs', () => {
  const tabs = ['Home', 'Play', 'Compete', 'Puzzles'];
  for (const tab of tabs) assert.ok(layout.includes(`label: '${tab}'`), `${tab} stays in the dock`);
  assert.match(layout, /label: 'Me'/, 'the fifth tab is the profile');
  assert.equal(layout.includes("to: '/game'"), false, 'a game is not a destination in the dock');
});
