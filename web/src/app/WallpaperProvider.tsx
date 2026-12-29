import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

/**
 * App wallpaper. Everything is local: presets are CSS, an uploaded picture is
 * resized in the browser and kept in this device's storage, so personalising the
 * app costs no upload, no server storage and no privacy trade.
 *
 * Foreground cards stay on opaque surfaces and the chessboard paints its own
 * background, so a bright or busy wallpaper can never wash out a piece.
 */
export type WallpaperPresetId = 'default' | 'midnight-grid' | 'emerald-glow' | 'royal-slate' | 'chess-pattern';

export interface WallpaperPreset {
  id: WallpaperPresetId;
  label: string;
  note: string;
  /** CSS `background-image` value; `none` is the plain app background. */
  css: string;
}

export const WALLPAPER_PRESETS: WallpaperPreset[] = [
  { id: 'default', label: 'Default Clean', note: 'The plain app background.', css: 'none' },
  {
    id: 'midnight-grid',
    label: 'Midnight Grid',
    note: 'Deep indigo with a faint tactical grid.',
    css: 'radial-gradient(1200px 700px at 80% -10%, rgba(37,99,235,.22), transparent 60%), repeating-linear-gradient(0deg, rgba(143,182,255,.07) 0 1px, transparent 1px 48px), repeating-linear-gradient(90deg, rgba(143,182,255,.07) 0 1px, transparent 1px 48px), linear-gradient(160deg, #080a18, #101636)',
  },
  {
    id: 'emerald-glow',
    label: 'Emerald Glow',
    note: 'Soft green light behind the board.',
    css: 'radial-gradient(900px 600px at 15% 0%, rgba(52,211,153,.30), transparent 62%), radial-gradient(800px 600px at 90% 90%, rgba(16,185,129,.20), transparent 60%), linear-gradient(165deg, #061a16, #0a2620)',
  },
  {
    id: 'royal-slate',
    label: 'Royal Slate',
    note: 'Cool slate with a royal-blue wash.',
    css: 'radial-gradient(1000px 700px at 100% 0%, rgba(96,165,250,.26), transparent 60%), linear-gradient(200deg, #131a2e, #1b2340 55%, #0c1124)',
  },
  {
    id: 'chess-pattern',
    label: 'Subtle Chess Pattern',
    note: 'A quiet repeating board motif.',
    css: 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'96\' height=\'96\' viewBox=\'0 0 96 96\'%3E%3Crect width=\'96\' height=\'96\' fill=\'%23090b1a\'/%3E%3Crect width=\'48\' height=\'48\' fill=\'%23131a33\'/%3E%3Crect x=\'48\' y=\'48\' width=\'48\' height=\'48\' fill=\'%23131a33\'/%3E%3C/svg%3E")',
  },
];

const SETTINGS_KEY = 'rookstone.wallpaper.v1';
const IMAGE_KEY = 'rookstone.wallpaper.image.v1';
/** Anything bigger is refused: it is a background, not a photo library. */
export const MAX_WALLPAPER_BYTES = 2 * 1024 * 1024;

interface WallpaperSettings {
  preset: WallpaperPresetId;
  custom: string | null;
  /** 0–90: how much of the app background is laid over the wallpaper. */
  dim: number;
  /** 0–16px. */
  blur: number;
}

const DEFAULTS: WallpaperSettings = { preset: 'default', custom: null, dim: 35, blur: 0 };

interface WallpaperContextValue extends WallpaperSettings {
  /** True when a preset other than Default, or a custom picture, is active. */
  active: boolean;
  setPreset: (id: WallpaperPresetId) => void;
  setDim: (value: number) => void;
  setBlur: (value: number) => void;
  uploadImage: (file: File) => Promise<void>;
  clearImage: () => void;
  reset: () => void;
}

const WallpaperContext = createContext<WallpaperContextValue | null>(null);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function readStored(): WallpaperSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<WallpaperSettings>;
    const preset = WALLPAPER_PRESETS.some((entry) => entry.id === stored.preset) ? stored.preset as WallpaperPresetId : 'default';
    return {
      preset,
      custom: localStorage.getItem(IMAGE_KEY),
      dim: clamp(Number(stored.dim ?? DEFAULTS.dim), 0, 90),
      blur: clamp(Number(stored.blur ?? DEFAULTS.blur), 0, 16),
    };
  } catch {
    return { ...DEFAULTS };
  }
}

/**
 * Resize and re-encode a chosen picture so a phone photo becomes a small
 * landscape background: JPEG at 0.72 quality, at most 1920px wide.
 */
export async function prepareWallpaperImage(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file (JPG, PNG or WebP).');
  if (file.size > MAX_WALLPAPER_BYTES) {
    throw new Error('That image is larger than 2 MB. Pick a smaller picture, or use one of the presets.');
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('That file could not be read as an image.'));
      element.src = url;
    });
    const scale = Math.min(1, 1920 / Math.max(1, image.width));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser cannot prepare the image.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.72);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function WallpaperProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WallpaperSettings>(readStored);

  // The stylesheet reads these three variables, so one effect drives the whole
  // look and nothing has to re-render when a slider moves.
  useEffect(() => {
    const preset = WALLPAPER_PRESETS.find((entry) => entry.id === state.preset) ?? WALLPAPER_PRESETS[0];
    const image = state.custom ? `url("${state.custom}")` : preset.css;
    const root = document.documentElement;
    const active = image !== 'none';
    root.style.setProperty('--app-wallpaper', image);
    root.style.setProperty('--wallpaper-dim', `${(active ? state.dim : 0) / 100}`);
    root.style.setProperty('--wallpaper-blur', `${active ? state.blur : 0}px`);
    root.dataset.wallpaper = active ? 'on' : 'off';
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...state, custom: undefined }));
    } catch { /* storage may be full or blocked; the app still works */ }
  }, [state]);

  const setPreset = useCallback((preset: WallpaperPresetId) => {
    setState((current) => ({ ...current, preset, custom: null }));
    try { localStorage.removeItem(IMAGE_KEY); } catch { /* ignore */ }
  }, []);
  const setDim = useCallback((value: number) => setState((current) => ({ ...current, dim: clamp(value, 0, 90) })), []);
  const setBlur = useCallback((value: number) => setState((current) => ({ ...current, blur: clamp(value, 0, 16) })), []);
  const clearImage = useCallback(() => {
    setState((current) => ({ ...current, custom: null }));
    try { localStorage.removeItem(IMAGE_KEY); } catch { /* ignore */ }
  }, []);
  const uploadImage = useCallback(async (file: File) => {
    const dataUrl = await prepareWallpaperImage(file);
    try {
      localStorage.setItem(IMAGE_KEY, dataUrl);
    } catch {
      throw new Error('The picture is too large for this browser to store. Try a smaller image.');
    }
    setState((current) => ({ ...current, custom: dataUrl }));
  }, []);
  const reset = useCallback(() => {
    setState({ ...DEFAULTS, custom: null });
    try { localStorage.removeItem(IMAGE_KEY); } catch { /* ignore */ }
  }, []);

  const value = useMemo<WallpaperContextValue>(() => ({
    ...state,
    active: Boolean(state.custom) || state.preset !== 'default',
    setPreset, setDim, setBlur, uploadImage, clearImage, reset,
  }), [state, setPreset, setDim, setBlur, uploadImage, clearImage, reset]);

  return <WallpaperContext.Provider value={value}>{children}</WallpaperContext.Provider>;
}

export function useWallpaper(): WallpaperContextValue {
  const context = useContext(WallpaperContext);
  if (!context) throw new Error('useWallpaper must be used inside WallpaperProvider');
  return context;
}
