import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The sound engine has to be silent when muted, silent before the first gesture
 * (autoplay policy), and audible — with the right shape — after it. jsdom has no
 * Web Audio, so a tiny fake records what the engine schedules: oscillators are
 * pitched tones, buffer sources are the filtered noise "surface" of a piece.
 */

const created = { contexts: 0, oscillators: 0, sources: 0 };

class Param {
  value = 0;
  setValueAtTime() { return this; }
  linearRampToValueAtTime() { return this; }
  exponentialRampToValueAtTime() { return this; }
}

class FakeGain { gain = new Param(); connect(node: unknown) { return node; } }
class FakeFilter {
  type = 'lowpass'; frequency = new Param(); Q = new Param();
  connect(node: unknown) { return node; }
}
class FakeCompressor {
  threshold = new Param(); knee = new Param(); ratio = new Param(); attack = new Param(); release = new Param();
  connect(node: unknown) { return node; }
}
class FakeOscillator {
  type = 'sine'; frequency = new Param();
  constructor() { created.oscillators += 1; }
  connect(node: unknown) { return node; }
  start() { /* scheduled */ }
  stop() { /* scheduled */ }
}
class FakeBufferSource {
  buffer: unknown = null;
  constructor() { created.sources += 1; }
  connect(node: unknown) { return node; }
  start() { /* scheduled */ }
  stop() { /* scheduled */ }
}

class FakeAudioContext {
  destination = {};
  currentTime = 1;
  state: 'running' | 'suspended' = 'running';
  sampleRate = 44_100;
  constructor() { created.contexts += 1; }
  createGain() { return new FakeGain(); }
  createOscillator() { return new FakeOscillator(); }
  createBiquadFilter() { return new FakeFilter(); }
  createBufferSource() { return new FakeBufferSource(); }
  createDynamicsCompressor() { return new FakeCompressor(); }
  createBuffer(_channels: number, length: number) {
    return { getChannelData: () => new Float32Array(length) };
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
}

async function freshEngine() {
  vi.resetModules();
  return import('../../web/src/lib/sounds');
}

beforeEach(() => {
  created.contexts = 0; created.oscillators = 0; created.sources = 0;
  window.localStorage.clear();
  vi.stubGlobal('AudioContext', FakeAudioContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('piece sounds', () => {
  it('is on for a first-time visitor and off only when the player said so', async () => {
    const sounds = await freshEngine();
    expect(sounds.soundsEnabled()).toBe(true);

    sounds.setSoundsEnabled(false);
    expect(window.localStorage.getItem('rookstone.sounds.v1')).toBe('off');
    expect(sounds.soundsEnabled()).toBe(false);

    // A new page load reads the stored choice, not the default.
    const reloaded = await freshEngine();
    expect(reloaded.soundsEnabled()).toBe(false);

    reloaded.setSoundsEnabled(true);
    expect(window.localStorage.getItem('rookstone.sounds.v1')).toBe('on');
    expect(reloaded.soundsEnabled()).toBe(true);
  });

  it('stays completely silent — no audio context — when muted', async () => {
    const sounds = await freshEngine();
    sounds.setSoundsEnabled(false);
    await freshEngine();
    const muted = await freshEngine();
    muted.unlockAudio();
    muted.playSound('move');
    muted.playSound('gameover', 'win');
    expect(created.contexts).toBe(0);
    expect(created.oscillators).toBe(0);
  });

  it('waits for the first gesture before touching the audio device', async () => {
    const sounds = await freshEngine();
    sounds.playSound('move');
    expect(created.contexts).toBe(0);
  });

  it('schedules a wooden thock for a move and a heavier clack for a capture', async () => {
    const sounds = await freshEngine();
    sounds.unlockAudio();

    sounds.playSound('move');
    const moveTones = created.oscillators;
    const moveSurfaces = created.sources;
    expect(moveTones).toBeGreaterThanOrEqual(1);
    expect(moveSurfaces).toBeGreaterThanOrEqual(1);

    sounds.playSound('capture');
    expect(created.oscillators).toBeGreaterThan(moveTones);
    expect(created.sources).toBeGreaterThan(moveSurfaces);
  });

  it('layers a ping on check, a double thock on castling, and chords for the result', async () => {
    const sounds = await freshEngine();
    sounds.unlockAudio();
    const start = created.oscillators;

    sounds.playSound('check');
    const afterCheck = created.oscillators;
    expect(afterCheck).toBeGreaterThan(start + 1);

    sounds.playSound('castle');
    expect(created.oscillators).toBeGreaterThan(afterCheck + 1);

    // Win is a four-note rising chord, a loss three descending notes, a draw two.
    const beforeWin = created.oscillators;
    sounds.playSound('gameover', 'win');
    expect(created.oscillators - beforeWin).toBe(4);

    const beforeLoss = created.oscillators;
    sounds.playSound('gameover', 'loss');
    expect(created.oscillators - beforeLoss).toBe(3);

    const beforeDraw = created.oscillators;
    sounds.playSound('gameover', 'draw');
    expect(created.oscillators - beforeDraw).toBe(2);

    expect(() => sounds.playSound('puzzleSuccess')).not.toThrow();
  });

  it('never needs an audio file or a network request', async () => {
    const sounds = await freshEngine();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    sounds.unlockAudio();
    for (const name of ['move', 'capture', 'check', 'castle', 'gameover', 'puzzleSuccess'] as const) {
      sounds.playSound(name, 'win');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
