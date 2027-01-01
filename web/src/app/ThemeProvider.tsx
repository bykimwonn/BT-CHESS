import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

/**
 * The three app looks. `emerald` is the default: deep pine surfaces with
 * champagne gold for anything the player is meant to look at. `slate` is the
 * quiet neutral dark; `light` is a clean paper-white daytime look.
 *
 * The old build stored `dark`; that is migrated to `slate` on load, so nobody's
 * stored preference is thrown away when the extra theme arrives.
 */
export type ThemeName = 'emerald' | 'slate' | 'light';

export interface AppThemeOption {
  id: ThemeName;
  label: string;
  note: string;
  /** Colour of mobile browser chrome (``<meta name="theme-color">``). */
  chrome: string;
  /** The board palette this look is designed around, applied when it is picked. */
  signatureBoard: BoardTheme;
}

/**
 * Square palettes. `pine`, `sage` and `linen` are the three that belong to the
 * app themes; `green`, `brown` and `blue` are the familiar chess.com boards;
 * `midnight` and `wood` are the deeper, more textured looks.
 */
export type BoardTheme = 'pine' | 'sage' | 'linen' | 'green' | 'brown' | 'blue' | 'midnight' | 'wood';

/**
 * Piece art. `flat` is the project's own flat vector set and the default: solid
 * silhouettes with one shade, no heavy outline, legible at phone size. `chesscom`
 * is the Colin M. L. Burnett Staunton set (GPL-2.0-or-later), `merida`,
 * `chessnut` and `celtic` are vendored alternative sets, `meridian` is a
 * high-contrast recolour, and `staunton` is the vector set bundled with
 * react-chessboard.
 */
export type PieceTheme = 'flat' | 'chesscom' | 'merida' | 'chessnut' | 'celtic' | 'meridian' | 'staunton';

/** The three app looks, in the order Settings shows them. */
export const APP_THEMES: readonly AppThemeOption[] = [
  { id: 'emerald', label: 'Emerald & Gold', note: 'Deep pine and champagne gold. The default.', chrome: '#081512', signatureBoard: 'pine' },
  { id: 'slate', label: 'Dark Slate', note: 'Quiet slate grey with a sage board.', chrome: '#12161D', signatureBoard: 'sage' },
  { id: 'light', label: 'Clean Light', note: 'Paper white with a walnut board.', chrome: '#F5F6F4', signatureBoard: 'linen' },
];

export interface ThemeOption<T extends string> {
  id: T;
  label: string;
  /** One line describing the look, shown in the board studio. */
  note: string;
  /** Vendor / author for the licence file, or null for project-built art. */
  attribution: string | null;
}

export const BOARD_THEMES: Array<ThemeOption<BoardTheme> & { light: string; dark: string }> = [
  { id: 'pine', label: 'Matte pine', note: 'Soft ivory on pine — the default with Emerald & Gold.', attribution: 'Project palette', light: '#EAE5D5', dark: '#3D6B57' },
  { id: 'sage', label: 'Sage & cream', note: 'Muted sage and cream, easy at night.', attribution: 'Project palette', light: '#EEEED2', dark: '#769656' },
  { id: 'linen', label: 'Walnut & linen', note: 'Warm walnut and linen, the daytime board.', attribution: 'Project palette', light: '#F0E6D6', dark: '#A97D56' },
  { id: 'green', label: 'Tournament green', note: 'The classic chess.com board.', attribution: 'Project palette', light: '#ebecd0', dark: '#739552' },
  { id: 'brown', label: 'Warm wood', note: 'Soft maple and walnut, easy on the eyes.', attribution: 'Project palette', light: '#f0d9b5', dark: '#b58863' },
  { id: 'blue', label: 'Cool blue', note: 'Quiet slate blue for long sessions.', attribution: 'Project palette', light: '#dee3e6', dark: '#8ca2ad' },
  { id: 'midnight', label: 'Midnight gold', note: 'Charcoal and antique gold for a premium feel.', attribution: 'Project palette', light: '#c9a95c', dark: '#2d2c2a' },
  { id: 'wood', label: 'Dark walnut', note: 'Deep polished timber, like a real club board.', attribution: 'Project palette', light: '#e8cfa8', dark: '#5b3a24' },
];

export const PIECE_THEMES: Array<ThemeOption<PieceTheme>> = [
  { id: 'flat', label: 'Flat (default)', note: 'Solid modern silhouettes, no outline; crisp at any size.', attribution: 'Project art · MIT' },
  { id: 'chesscom', label: 'Classic Staunton', note: 'The set Lichess uses; the familiar chess.com look.', attribution: 'Colin M. L. Burnett · GPL-2.0-or-later' },
  { id: 'merida', label: 'Merida', note: 'Fine hatched engraving, the classic engine GUI set.', attribution: 'Armando Hernandez Marroquin · GPL-2.0-or-later' },
  { id: 'chessnut', label: 'Chessnut', note: 'Clean filled silhouettes with soft rounding.', attribution: 'Alexis Luengas · Apache-2.0' },
  { id: 'celtic', label: 'Celtic', note: 'Distinctive outlined shapes, good on dark boards.', attribution: 'Maurizio Monge · MIT' },
  { id: 'meridian', label: 'High contrast', note: 'The default set recoloured for low vision.', attribution: 'Colin M. L. Burnett · GPL-2.0-or-later' },
  { id: 'staunton', label: 'Vector outline', note: 'Bundled with react-chessboard; no image files.', attribution: 'react-chessboard · MIT' },
];

/** Root folder under `web/public` for a piece set; the Staunton set sits at the root. */
export function pieceSetFolder(theme: PieceTheme): string {
  if (theme === 'chesscom' || theme === 'meridian' || theme === 'staunton') return '';
  return `${PIECE_THEMES.find((entry) => entry.id === theme)?.id ?? ''}/`;
}

/** Public URL of a piece, e.g. `wK` -> `/pieces/merida/wK.svg`. */
export function pieceSrc(theme: PieceTheme, piece: string): string {
  const folder = pieceSetFolder(theme);
  return folder ? `/pieces/${folder}${piece}.svg` : `/pieces/${piece}.svg`;
}

// Older builds stored different ids; keep those preferences working.
const LEGACY_BOARD: Record<string, BoardTheme> = { forest: 'green', walnut: 'brown', slate: 'blue' };
const LEGACY_PIECES: Record<string, PieceTheme> = { classic: 'chesscom' };
/** The two-theme build stored `dark`/`light`; a dark preference becomes slate. */
const LEGACY_THEME: Record<string, ThemeName> = { dark: 'slate', light: 'light' };

export function resolveThemeName(value: unknown): ThemeName | null {
  if (typeof value !== 'string') return null;
  if (APP_THEMES.some((entry) => entry.id === value)) return value as ThemeName;
  return LEGACY_THEME[value] ?? null;
}

interface Preferences {
  theme: ThemeName;
  boardTheme: BoardTheme;
  pieceTheme: PieceTheme;
  showCoordinates: boolean;
  showLegalMoves: boolean;
  animations: boolean;
  /** Live-game premoves. Off means the board refuses to queue one. */
  premoves: boolean;
  reducedMotion: boolean;
  setTheme: (theme: ThemeName) => void;
  toggleTheme: () => void;
  set: <K extends keyof Omit<Preferences, 'theme' | 'setTheme' | 'toggleTheme' | 'set' | 'reducedMotion'>>(key: K, value: Preferences[K]) => void;
}

const STORAGE_KEY = 'rookstone.preferences.v1';
const defaults = {
  theme: 'emerald' as ThemeName,
  boardTheme: 'pine' as BoardTheme,
  pieceTheme: 'flat' as PieceTheme,
  showCoordinates: true,
  showLegalMoves: true,
  animations: true,
  premoves: true,
};

const BOARD_IDS = new Set<string>(BOARD_THEMES.map((entry) => entry.id));
const PIECE_IDS = new Set<string>(PIECE_THEMES.map((entry) => entry.id));

export function resolveBoardTheme(value: unknown): BoardTheme {
  if (typeof value === 'string') {
    if (BOARD_IDS.has(value)) return value as BoardTheme;
    if (LEGACY_BOARD[value]) return LEGACY_BOARD[value];
  }
  return defaults.boardTheme;
}

export function resolvePieceTheme(value: unknown): PieceTheme {
  if (typeof value === 'string') {
    if (PIECE_IDS.has(value)) return value as PieceTheme;
    if (LEGACY_PIECES[value]) return LEGACY_PIECES[value];
  }
  return defaults.pieceTheme;
}

function load(): typeof defaults {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<typeof defaults>;
    // Emerald & Gold is the brand, so it is what a first visit gets — not the
    // operating system's preference, which would give two new players two
    // different first impressions of the same product. Once the player picks a
    // look it is theirs, in this browser, until they pick another.
    const theme = resolveThemeName(stored.theme) ?? defaults.theme;
    return {
      ...defaults,
      ...stored,
      theme,
      boardTheme: resolveBoardTheme(stored.boardTheme),
      pieceTheme: resolvePieceTheme(stored.pieceTheme),
    };
  } catch { return defaults; }
}

const PreferencesContext = createContext<Preferences | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState(load);
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
    document.documentElement.style.colorScheme = prefs.theme;
    // Mobile browser chrome follows the app, not a fixed brand colour: an
    // indigo toolbar above a white page reads as a rendering bug.
    const meta = document.querySelector('meta[name="theme-color"]');
    const chrome = APP_THEMES.find((entry) => entry.id === prefs.theme)?.chrome ?? '#081512';
    if (meta) meta.setAttribute('content', chrome);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  }, [prefs]);

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  /**
   * Choosing a look also chooses the board it was designed around — but only when
   * the current board is one of the signature palettes. A player who deliberately
   * picked "Tournament green" keeps it through every theme change.
   */
  const setTheme = useCallback((theme: ThemeName) => setPrefs((p) => {
    const signature = APP_THEMES.find((entry) => entry.id === theme)?.signatureBoard;
    const usingSignature = !signature || APP_THEMES.some((entry) => entry.signatureBoard === p.boardTheme);
    return { ...p, theme, boardTheme: usingSignature && signature ? signature : p.boardTheme };
  }), []);
  const toggleTheme = useCallback(() => setPrefs((p) => {
    const index = APP_THEMES.findIndex((entry) => entry.id === p.theme);
    const next = APP_THEMES[(index + 1) % APP_THEMES.length];
    const usingSignature = APP_THEMES.some((entry) => entry.signatureBoard === p.boardTheme);
    return { ...p, theme: next.id, boardTheme: usingSignature ? next.signatureBoard : p.boardTheme };
  }), []);
  const set = useCallback(<K extends keyof Omit<Preferences, 'theme' | 'setTheme' | 'toggleTheme' | 'set' | 'reducedMotion'>>(key: K, value: Preferences[K]) => {
    setPrefs((p) => ({ ...p, [key]: value }));
  }, []);

  const value = useMemo<Preferences>(() => ({
    ...prefs, reducedMotion, setTheme, toggleTheme, set,
  }), [prefs, reducedMotion, setTheme, toggleTheme, set]);
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences(): Preferences {
  const context = useContext(PreferencesContext);
  if (!context) throw new Error('usePreferences must be used inside ThemeProvider');
  return context;
}
