import { afterEach, describe, expect, it, vi } from 'vitest';
import { handOffBootSplash, SPLASH_FAILSAFE_MS, SPLASH_FADE_MS } from '../../web/src/lib/bootSplash';

/**
 * The splash must never outlive the app. A slow bundle, an offline session
 * check or a thrown error has to end in a visible page, not a logo forever.
 */

function mountSplash() {
  const splash = document.createElement('div');
  splash.id = 'boot-splash';
  document.body.appendChild(splash);
  return splash;
}

afterEach(() => {
  document.getElementById('boot-splash')?.remove();
});

describe('boot splash handoff', () => {
  it('fades and removes the splash after the first React frame', () => {
    const splash = mountSplash();
    const timers: (() => void)[] = [];
    handOffBootSplash({
      afterFirstPaint: (run) => run(),
      setTimeout: (run) => { timers.push(run); return 0; },
    });
    expect(splash.classList.contains('is-hidden')).toBe(true);
    // Removal happens on the fade timer, not in the same frame.
    expect(document.getElementById('boot-splash')).not.toBeNull();
    timers.forEach((run) => run());
    expect(document.getElementById('boot-splash')).toBeNull();
  });

  it('removes the splash even if the first frame never paints', () => {
    const splash = mountSplash();
    const timers: { run: () => void; ms: number }[] = [];
    handOffBootSplash({
      afterFirstPaint: () => { /* a hung or failed first paint */ },
      setTimeout: (run, ms) => { timers.push({ run, ms }); return 0; },
    });
    expect(splash.classList.contains('is-hidden')).toBe(false);
    const failsafe = timers.find((timer) => timer.ms === SPLASH_FAILSAFE_MS);
    expect(failsafe).toBeTruthy();
    failsafe!.run();
    expect(splash.classList.contains('is-hidden')).toBe(true);
    expect(timers.some((timer) => timer.ms === SPLASH_FADE_MS)).toBe(true);
  });

  it('clears on an uncaught error so a crash still shows the error boundary', () => {
    const splash = mountSplash();
    const target = new EventTarget() as unknown as Pick<Window, 'addEventListener'>;
    handOffBootSplash({
      afterFirstPaint: () => { /* nothing painted yet */ },
      setTimeout: () => 0,
      target,
    });
    expect(splash.classList.contains('is-hidden')).toBe(false);
    target.dispatchEvent(new Event('error'));
    expect(splash.classList.contains('is-hidden')).toBe(true);
  });

  it('is a no-op when the page has no splash element', () => {
    expect(() => handOffBootSplash({ afterFirstPaint: (run) => run() })).not.toThrow();
  });

  it('does not schedule work twice for a repeated call', () => {
    const splash = mountSplash();
    const timers = vi.fn();
    const clear = handOffBootSplash({
      afterFirstPaint: (run) => run(),
      setTimeout: (run) => { timers(run); return 0; },
    });
    expect(timers).toHaveBeenCalledTimes(2); // failsafe + fade
    clear();
    expect(timers).toHaveBeenCalledTimes(2);
    expect(splash.classList.contains('is-hidden')).toBe(true);
  });
});
