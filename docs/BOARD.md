# The board

How moving pieces works, and why. The conventions are deliberately the ones a
chess.com or Lichess player already has in their fingers — the rule of thumb
throughout is "do what those two do, and say nothing out loud".

## Moving

- **Tap a piece, tap a destination.** Legal destinations show a dot, captures a
  ring. Drag and drop works the same way.
- **Tapping another of your own pieces switches the selection.** It is a change of
  mind, never an error, so nothing is said about it.
- **Tapping the same square again clears the selection.**
- **A move that cannot be played is answered on the board**: the piece snaps back,
  the destination square flashes for a moment, and a screen-reader-only line says
  what happened (`role="status"`). There is no toast, no dialog and no sentence to
  dismiss — the old "Illegal move" popup fired on every fumbled tap and covered the
  board it was complaining about. Typed keyboard entry is the one exception: it has
  no square to flash, so it still prints a short message.
- Promotion opens the usual four-piece chooser, and the board is disabled while the
  chooser is open.

## Premoves

A premove is a reply chosen during the opponent's turn. It is executed the moment
the opponent's move lands, if it is legal in the new position, and dropped
otherwise.

- **One at a time** (the Lichess rule). A second premove replaces the first.
- **Placement is judged on the piece's own geometry**, not the current position
  (the chess.com rule): the point of a premove is that the opponent's move changes
  what is legal. So a recapture can be queued before the capture exists. Castling
  premoves additionally require the rook on its home square.
- **A tap on an empty square, or on the queued piece's origin, cancels it**, as on
  Lichess. A queued premove is drawn as a tint on both squares plus a line under
  the board: `Premove queued: e7–e5 · Cancel`.
- **Dropped premoves say so, quietly.** If the position turns out to forbid the
  move, a one-line notice appears under the board ("Premove dropped — it is not
  legal in this position.") instead of a toast.
- The server has the final say either way: a premove is submitted as an ordinary
  move and can still be refused.

## Feeling fast

- A move is drawn optimistically the instant it is dropped, and rolled back only if
  the server refuses it.
- The board polls every 1.2 s while a game is running and visible, every 5 s when
  nothing is moving, and every 15 s in a hidden tab. Those numbers are a billing
  decision, documented in `web/src/features/chess/polling.ts`.
- **A queued premove buys a short burst of fast polling** (350 ms) — it is the only
  moment where a second of latency is visible, because the player has already
  decided and is merely waiting for the opponent. The burst ends as soon as the
  premove fires or is cancelled.

## Puzzles

Same board, different rules: the solver plays only their own moves, the server
answers for the opponent, and a solved line records itself and advances to the next
position. There is no list of puzzles on the page — the board is the page. See
[PUZZLES.md](PUZZLES.md).

## Tests

- `tests/ui/chessboard.test.tsx` — selection switching, the silent refusal, premove
  placement, cancelling a premove, and the keyboard/manual-entry paths.
- `tests/ui/premove.test.tsx` — a premove queued during the opponent's turn is
  actually submitted through `GamePage` → `useGame` once the turn arrives.
- `tests/ui/puzzles-page.test.tsx` — no puzzle list, and auto-advance after a solve.
- `tests/unit/polling-policy.test.ts` — the premove burst, and the fact that it
  never applies to a finished game or a hidden tab.
