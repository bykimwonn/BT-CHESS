import { useMediaQuery } from './useMediaQuery';

/**
 * "Is this a thumb, not a mouse?"
 *
 * `(pointer: coarse)` is the honest CSS answer, but it is not the whole answer:
 * an embedded browser, a devtools device emulation and a touchscreen laptop all
 * disagree about it. `navigator.maxTouchPoints` is the other half of the same
 * question, and `(hover: none)` catches the phones that report a fine pointer.
 *
 * The only thing this decides is whether to offer a typing interface for a chess
 * board, so being generous is the right way to be wrong: no touch screen should
 * ever be shown "Keyboard mode", and a desktop that does show it is unharmed.
 */
export function useTouchInput(): boolean {
  const coarse = useMediaQuery('(pointer: coarse)');
  const noHover = useMediaQuery('(hover: none)');
  const touchPoints = typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0;
  const hasTouchEvent = typeof window !== 'undefined' && 'ontouchstart' in window;
  return coarse || noHover || touchPoints || hasTouchEvent;
}
