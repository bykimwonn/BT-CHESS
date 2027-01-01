/**
 * UniChess piece sounds, synthesised on the fly with Web Audio.
 *
 * There are no audio files and no network requests: every sound is a short
 * burst of filtered noise for the wood surface plus a fast-dropping pitched body
 * for the weight behind it. That is what makes a chess move read as a wooden
 * piece landing rather than a beep.
 *
 * Sound is ON for a first-time visitor (a chess board without a thock feels
 * broken), and the header toggle stores the choice in localStorage. Browsers only
 * allow audio after a real gesture, so the context is created and resumed on the
 * first tap/keypress; until then `playSound` stays silent instead of logging an
 * autoplay warning.
 */

const STORAGE_KEY = 'rookstone.sounds.v1';

export type SoundName =
  | 'move' | 'capture' | 'check' | 'castle' | 'gameover' | 'puzzleSuccess'
  /** A pawn reaching the last rank: a quick rising pair, never a fanfare. */
  | 'promotion'
  /** One tick per second under ten seconds on your own clock. */
  | 'lowTime'
  /** Post-game review badges, from the browser engine only. */
  | 'brilliant' | 'thud';
export type GameOverTone = 'win' | 'loss' | 'draw';

export function soundsEnabled(): boolean {
  try {
    // Missing key means a first-time visitor: default on.
    return localStorage.getItem(STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setSoundsEnabled(enabled: boolean): void {
  try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* storage may be disabled */ }
  if (enabled) unlockAudio();
}

type AudioContextCtor = typeof AudioContext;

function audioCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const scope = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

let context: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
/** False until the page has seen a real gesture, so autoplay policy is respected. */
let gestureSeen = false;
let unlockBound = false;

/**
 * Create (or reuse) the shared AudioContext. Exported so a gesture handler — or a
 * test — can warm the graph before the first move arrives.
 */
export function audioContext(): AudioContext | null {
  const Ctor = audioCtor();
  if (!Ctor) return null;
  if (!context) {
    try { context = new Ctor(); } catch { return null; }
  }
  if (context.state === 'suspended') void context.resume().catch(() => undefined);
  return context;
}

/** Resume audio after the first tap, keypress or touch. Safe to call any time. */
export function unlockAudio(): void {
  gestureSeen = true;
  if (!soundsEnabled()) return;
  const ctx = audioContext();
  if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
}

function bindUnlock(): void {
  if (unlockBound || typeof document === 'undefined') return;
  unlockBound = true;
  const handler = () => {
    unlockAudio();
    // One gesture is enough for the rest of the session.
    document.removeEventListener('pointerdown', handler);
    document.removeEventListener('keydown', handler);
    document.removeEventListener('touchend', handler);
  };
  document.addEventListener('pointerdown', handler, { passive: true });
  document.addEventListener('keydown', handler);
  document.addEventListener('touchend', handler, { passive: true });
}
bindUnlock();

/** A short vibration on phones that support it; silently ignored elsewhere. */
export function haptic(pattern: number | number[] = 12): void {
  try { navigator.vibrate?.(pattern); } catch { /* not supported */ }
}

function output(ctx: AudioContext): GainNode {
  if (!master) {
    master = ctx.createGain();
    master.gain.value = 0.85;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -18;
    limiter.knee.value = 12;
    limiter.ratio.value = 3.2;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.18;
    master.connect(limiter).connect(ctx.destination);
  }
  return master;
}

function noise(ctx: AudioContext): AudioBuffer {
  if (noiseBuffer) return noiseBuffer;
  const length = Math.max(1, Math.floor(ctx.sampleRate * 0.4));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
  noiseBuffer = buffer;
  return buffer;
}

/** The surface half: a very short, band-passed noise burst. */
function knock(
  ctx: AudioContext, out: AudioNode, at: number,
  { duration, gain, frequency, endFrequency, q = 0.9, type = 'bandpass' }: {
    duration: number; gain: number; frequency: number; endFrequency?: number; q?: number;
    type?: BiquadFilterType;
  },
): void {
  const source = ctx.createBufferSource();
  source.buffer = noise(ctx);
  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.setValueAtTime(frequency, at);
  if (endFrequency) filter.frequency.exponentialRampToValueAtTime(endFrequency, at + duration);
  filter.Q.value = q;
  const envelope = ctx.createGain();
  envelope.gain.setValueAtTime(0.0001, at);
  envelope.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + 0.004);
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  source.connect(filter).connect(envelope).connect(out);
  source.start(at);
  source.stop(at + duration + 0.02);
}

/** The body half: a pitched tone that drops fast, like a piece settling on wood. */
function thock(
  ctx: AudioContext, out: AudioNode, at: number,
  { pitch, drop = 0.5, duration, gain, type = 'triangle' }: {
    pitch: number; drop?: number; duration: number; gain: number; type?: OscillatorType;
  },
): void {
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(pitch, at);
  osc.frequency.exponentialRampToValueAtTime(Math.max(pitch * drop, 30), at + duration);
  const envelope = ctx.createGain();
  envelope.gain.setValueAtTime(0.0001, at);
  envelope.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + 0.003);
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  osc.connect(envelope).connect(out);
  osc.start(at);
  osc.stop(at + duration + 0.02);
}

function promotionSound(ctx: AudioContext, out: AudioNode, at: number): void {
  // The piece still lands on wood, then two bright steps say "that changed".
  moveSound(ctx, out, at, 200, 0.36);
  note(ctx, out, at + 0.06, { frequency: 659.25, duration: 0.16, gain: 0.1 });
  note(ctx, out, at + 0.13, { frequency: 987.77, duration: 0.2, gain: 0.09 });
}

/** A clock ticking under ten seconds: short, quiet, and impossible to ignore. */
function lowTimeTickSound(ctx: AudioContext, out: AudioNode, at: number): void {
  note(ctx, out, at, { frequency: 1760, duration: 0.045, gain: 0.055, type: 'square', attack: 0.002 });
  knock(ctx, out, at, { duration: 0.02, gain: 0.12, frequency: 3000, endFrequency: 2200 });
}

/** A brilliant move: a soft two-note sparkle, no bell. */
function brilliantSound(ctx: AudioContext, out: AudioNode, at: number): void {
  note(ctx, out, at, { frequency: 1046.5, duration: 0.22, gain: 0.085 });
  note(ctx, out, at + 0.075, { frequency: 1567.98, duration: 0.3, gain: 0.07 });
  note(ctx, out, at + 0.15, { frequency: 2093, duration: 0.26, gain: 0.045 });
}

/** A blunder: one low, short thud. Quiet enough to hear in public. */
function thudSound(ctx: AudioContext, out: AudioNode, at: number): void {
  thock(ctx, out, at, { pitch: 92, drop: 0.55, duration: 0.16, gain: 0.34, type: 'sine' });
  knock(ctx, out, at, { duration: 0.06, gain: 0.16, frequency: 420, endFrequency: 260, q: 0.7 });
}

/** A clean, gently-decaying tone used for pings and win/loss chords. */
function note(
  ctx: AudioContext, out: AudioNode, at: number,
  { frequency, duration, gain, type = 'sine', attack = 0.008 }: {
    frequency: number; duration: number; gain: number; type?: OscillatorType; attack?: number;
  },
): void {
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, at);
  const envelope = ctx.createGain();
  envelope.gain.setValueAtTime(0.0001, at);
  envelope.gain.exponentialRampToValueAtTime(Math.max(gain, 0.0002), at + attack);
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  osc.connect(envelope).connect(out);
  osc.start(at);
  osc.stop(at + duration + 0.02);
}

/** Warm low-mid wooden thock: the ordinary move. */
function moveSound(ctx: AudioContext, out: AudioNode, at: number, pitch = 175, gain = 0.42): void {
  thock(ctx, out, at, { pitch, drop: 0.5, duration: 0.055, gain });
  knock(ctx, out, at, { duration: 0.032, gain: gain * 0.5, frequency: 1250, endFrequency: 700 });
}

function captureSound(ctx: AudioContext, out: AudioNode, at: number): void {
  // Two layers and a second, quieter clack: the piece that was taken lands first.
  thock(ctx, out, at, { pitch: 150, drop: 0.42, duration: 0.075, gain: 0.6 });
  knock(ctx, out, at, { duration: 0.05, gain: 0.5, frequency: 2200, endFrequency: 900, q: 1.1 });
  knock(ctx, out, at + 0.012, { duration: 0.03, gain: 0.24, frequency: 900, endFrequency: 600 });
}

function checkSound(ctx: AudioContext, out: AudioNode, at: number): void {
  moveSound(ctx, out, at, 205, 0.34);
  // A crisp harmonic ping over the thock, so "check" is audible before the eye
  // finds the red square.
  note(ctx, out, at + 0.02, { frequency: 1046.5, duration: 0.2, gain: 0.1 });
  note(ctx, out, at + 0.02, { frequency: 1568, duration: 0.16, gain: 0.05 });
}

function castleSound(ctx: AudioContext, out: AudioNode, at: number): void {
  // King then rook, 120 ms apart — the double settle everyone recognises.
  moveSound(ctx, out, at, 190, 0.34);
  moveSound(ctx, out, at + 0.12, 160, 0.3);
}

function gameOverSound(ctx: AudioContext, out: AudioNode, at: number, tone: GameOverTone): void {
  if (tone === 'win') {
    // Warm ascending C major: C4 E4 G4 C5.
    [261.63, 329.63, 392, 523.25].forEach((frequency, index) => {
      note(ctx, out, at + index * 0.075, { frequency, duration: 0.55, gain: 0.12, attack: 0.012 });
    });
    return;
  }
  if (tone === 'loss') {
    // Soft descending minor third, never harsh: a loss should not sting twice.
    [392, 329.63, 261.63].forEach((frequency, index) => {
      note(ctx, out, at + index * 0.13, { frequency, duration: 0.42, gain: 0.1, type: 'triangle', attack: 0.014 });
    });
    return;
  }
  // A draw is neutral: two calm tones settling on the same note.
  note(ctx, out, at, { frequency: 293.66, duration: 0.4, gain: 0.09, attack: 0.016 });
  note(ctx, out, at + 0.16, { frequency: 261.63, duration: 0.42, gain: 0.09, attack: 0.016 });
}

function puzzleSuccessSound(ctx: AudioContext, out: AudioNode, at: number): void {
  note(ctx, out, at, { frequency: 880, duration: 0.18, gain: 0.11 });
  note(ctx, out, at + 0.07, { frequency: 1318.51, duration: 0.24, gain: 0.1 });
  // A gentle streak tick, deliberately quiet: it is a nudge, not a fanfare.
  thock(ctx, out, at + 0.16, { pitch: 1760, drop: 0.94, duration: 0.06, gain: 0.05 });
}

/**
 * Play one board sound. `tone` only applies to `gameover`; an unrecognised or
 * missing tone is treated as a draw so a spectator's board stays calm.
 */
export function playSound(name: SoundName, tone: GameOverTone = 'draw'): void {
  if (!soundsEnabled()) return;
  if (!gestureSeen && !context) return; // no user gesture yet: stay quiet, never warn
  const ctx = audioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
  const out = output(ctx);
  const at = ctx.currentTime + 0.008;
  switch (name) {
    case 'move': moveSound(ctx, out, at); break;
    case 'capture': captureSound(ctx, out, at); break;
    case 'check': checkSound(ctx, out, at); break;
    case 'castle': castleSound(ctx, out, at); break;
    case 'gameover': gameOverSound(ctx, out, at, tone); break;
    case 'puzzleSuccess': puzzleSuccessSound(ctx, out, at); break;
    case 'promotion': promotionSound(ctx, out, at); break;
    case 'lowTime': lowTimeTickSound(ctx, out, at); break;
    case 'brilliant': brilliantSound(ctx, out, at); break;
    case 'thud': thudSound(ctx, out, at); break;
  }
}
