/**
 * Optional Web Audio move sounds. Synthesised, tiny and offline: no audio files
 * to download, no third-party requests. The mute preference lives in
 * localStorage and defaults to muted so a shared office machine stays quiet.
 */
const STORAGE_KEY = 'rookstone.sounds.v1';

type SoundName = 'move' | 'capture' | 'check' | 'gameover';

let context: AudioContext | null = null;

export function soundsEnabled(): boolean {
  try { return window.localStorage.getItem(STORAGE_KEY) === 'on'; } catch { return false; }
}

export function setSoundsEnabled(enabled: boolean): void {
  try { window.localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* storage may be blocked */ }
}

function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!context) context = new Ctor();
  // Browsers start the context suspended until a gesture; resume is a no-op when
  // it is already running.
  if (context.state === 'suspended') void context.resume().catch(() => undefined);
  return context;
}

function blip(frequency: number, durationMs: number, gain: number, type: OscillatorType = 'triangle'): void {
  const ctx = audioContext();
  if (!ctx) return;
  const oscillator = ctx.createOscillator();
  const envelope = ctx.createGain();
  oscillator.type = type;
  oscillator.frequency.value = frequency;
  envelope.gain.setValueAtTime(0.0001, ctx.currentTime);
  envelope.gain.exponentialRampToValueAtTime(gain, ctx.currentTime + 0.012);
  envelope.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + durationMs / 1000);
  oscillator.connect(envelope).connect(ctx.destination);
  oscillator.start();
  oscillator.stop(ctx.currentTime + durationMs / 1000);
}

/** A wooden click for a move, a lower thud for a capture, a rising pair for check. */
export function playSound(name: SoundName): void {
  if (!soundsEnabled()) return;
  switch (name) {
    case 'move': blip(320, 40, 0.05, 'triangle'); break;
    case 'capture': blip(180, 90, 0.07, 'sine'); break;
    case 'check': blip(520, 70, 0.06, 'sine'); setTimeout(() => blip(660, 90, 0.05, 'sine'), 70); break;
    case 'gameover': blip(300, 120, 0.05, 'sine'); setTimeout(() => blip(220, 180, 0.05, 'sine'), 120); break;
  }
}
