import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { useStockfish } from '../../web/src/features/engine/useStockfish';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

class MockWorker {
  static instances: MockWorker[] = [];
  /** When set, the next worker reports a load failure instead of a handshake. */
  static failNext = false;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  posted: string[] = [];
  closed = false;
  private failLoad = false;
  constructor() {
    MockWorker.instances.push(this);
    this.failLoad = MockWorker.failNext;
    MockWorker.failNext = false;
  }
  private emit(line: string) { this.onmessage?.({ data: line }); }
  postMessage(command: string) {
    this.posted.push(String(command));
    queueMicrotask(() => {
      if (command === 'uci' && this.failLoad) {
        // A blocked or missing asset fails asynchronously, like a real worker.
        this.onerror?.({ message: 'engine asset blocked', filename: '/engine/stockfish.js', lineno: 7 });
        return;
      }
      if (command === 'uci') {
        this.emit('id name Stockfish 19 Lite WASM');
        this.emit('uciok');
      } else if (command === 'isready') {
        this.emit('readyok');
      } else if (command.startsWith('go ')) {
        this.emit('info depth 8 score cp 29 nodes 100 pv e2e4');
        this.emit('bestmove e2e4 ponder e7e5');
      } else if (command === 'stop') {
        this.emit('bestmove e2e4');
      }
    });
  }
  terminate() { this.closed = true; }
}

function Probe() {
  const engine = useStockfish();
  // Exposed so the retry path is exercised the way the panel's button uses it.
  const started = useRef(false);
  const [best, setBest] = useState('none');
  useEffect(() => {
    if (engine.status !== 'ready' || started.current) return;
    started.current = true;
    void engine.analyse({ fen: START_FEN, depth: 8, timeMs: 100 }).then((result) => setBest(result.bestMove ?? 'none'));
  }, [engine.status]);
  return (
    <div>
      <span data-testid="status">{engine.status}</span>
      <span data-testid="engine">{engine.engineName}</span>
      <span data-testid="detail">{engine.detail}</span>
      <span data-testid="best">{best}</span>
      <button onClick={engine.retry}>retry</button>
    </div>
  );
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); MockWorker.instances.length = 0; MockWorker.failNext = false; });

describe('browser Stockfish UCI worker', () => {
  it('performs a real UCI handshake and parses a bestmove response', async () => {
    vi.stubGlobal('Worker', MockWorker);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('best').textContent).toBe('e2e4'));
    expect(screen.getByTestId('engine').textContent).toContain('Stockfish 19 Lite WASM');
    cleanup(); // triggers the hook's worker shutdown path
    const worker = MockWorker.instances[0];
    expect(worker.posted).toContain('uci');
    expect(worker.posted).toContain('isready');
    expect(worker.posted.some((command) => command.startsWith('go '))).toBe(true);
    expect(worker.posted).toContain('quit');
  });

  it('reports a load failure honestly and recovers when the player taps retry', async () => {
    MockWorker.failNext = true;
    vi.stubGlobal('Worker', MockWorker);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('error'));
    // The message must name the failure instead of a generic "Unavailable".
    expect(screen.getByTestId('detail').textContent).toMatch(/engine asset blocked/);
    expect(MockWorker.instances).toHaveLength(1);
    cleanup();

    // Retry boots a fresh worker (unique URL) and the handshake then completes.
    MockWorker.instances.length = 0;
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('ready'), { timeout: 4000 });
    const retried = MockWorker.instances[0];
    expect(retried.posted).toContain('uci');
    expect(screen.getByTestId('engine').textContent).toContain('Stockfish');
  });
});
