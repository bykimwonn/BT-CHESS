import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface BrowserEngineLine {
  multipv: number;
  depth: number;
  scoreCp: number | null;
  mate: number | null;
  pv: string[];
}

export interface BrowserEngineResult {
  bestMove: string | null;
  ponder: string | null;
  depth: number;
  scoreCp: number | null;
  mate: number | null;
  pv: string[];
  lines: BrowserEngineLine[];
  nodes: number | null;
  nps: number | null;
  engine: string;
}

export interface AnalyseInput {
  fen: string;
  moves?: string[];
  depth?: number;
  timeMs?: number;
  multipv?: number;
  /** UCI `Skill Level` (0 weakest, 20 full strength). Omit for full strength. */
  skillLevel?: number;
  /**
   * Stop after this many nodes. A node budget gives the same strength on a cheap
   * phone and a laptop, which a think time never does; the bots rely on it.
   */
  nodes?: number;
}

type EngineStatus = 'loading' | 'ready' | 'analysing' | 'error';

const ENGINE_URL = '/engine/stockfish-19-lite-single.js';
/**
 * The lite engine is a 1.8 MB WASM download that then has to compile. On a slow
 * phone that can take a while, so the handshake window is generous: giving up
 * after 12 s was marking working engines as "Unavailable" on mobile data.
 */
const HANDSHAKE_TIMEOUT_MS = 45_000;
export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function parseInfo(line: string): BrowserEngineLine | null {
  if (!line.startsWith('info ') || !line.includes(' pv ')) return null;
  const tokens = line.split(/\s+/);
  const get = (key: string) => {
    const index = tokens.indexOf(key);
    return index >= 0 ? tokens[index + 1] : undefined;
  };
  const scoreIndex = tokens.indexOf('score');
  const type = scoreIndex >= 0 ? tokens[scoreIndex + 1] : undefined;
  const value = scoreIndex >= 0 ? Number(tokens[scoreIndex + 2]) : NaN;
  const pvIndex = tokens.indexOf('pv');
  return {
    multipv: Number(get('multipv') ?? 1),
    depth: Number(get('depth') ?? 0),
    scoreCp: type === 'cp' && Number.isFinite(value) ? value : null,
    mate: type === 'mate' && Number.isFinite(value) ? value : null,
    pv: pvIndex >= 0 ? tokens.slice(pvIndex + 1).filter((m) => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m)) : [],
  };
}

export function useStockfish() {
  const workerRef = useRef<Worker | null>(null);
  const readyRef = useRef<Promise<void> | null>(null);
  const requestRef = useRef<{
    id: number;
    resolve: (result: BrowserEngineResult) => void;
    reject: (error: Error) => void;
    lines: BrowserEngineLine[];
    engine: string;
    nodes: number | null;
    nps: number | null;
    timer: number;
  } | null>(null);
  const [status, setStatus] = useState<EngineStatus>('loading');
  const [retryCount, setRetryCount] = useState(0);
  const [engineName, setEngineName] = useState<string>('');
  const [result, setResult] = useState<BrowserEngineResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Set as soon as `uci` produced any output at all. The handshake has to be
   * split this way because a loaded engine can take a while to answer `isready`
   * (it allocates the hash table and, on a phone, loads the NNUE). Answering
   * `isready` late was indistinguishable from a dead worker, so a working engine
   * was reported as "Unavailable" and a bot turn froze.
   */
  const engineAliveRef = useRef(false);
  /** A request is running, so a "did the worker ever answer" timer must not fire. */
  const workingRef = useRef(false);

  const boot = useCallback((attemptNumber: number) => {
    if (workerRef.current) return;
    // A retry uses a unique query string: if the first load died on a half-written
    // HTTP cache entry, the browser fetches fresh bytes instead of replaying it.
    const url = attemptNumber > 0 ? `${ENGINE_URL}?retry=${attemptNumber}` : ENGINE_URL;
    const worker = new Worker(url);
    workerRef.current = worker;
    setStatus('loading');
    setError(null);
    const ready = new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        // Free the half-initialised instance before reporting, otherwise the next
        // attempt competes with it for memory on a phone.
        try { worker.terminate(); } catch { /* already gone */ }
        workerRef.current = null;
        // `uci` answered (the engine script is alive and the WASM loaded) but the
        // `isready` reply never came: that is a slow hash/NNUE init, not a broken
        // worker. Say so and leave the worker alive for the next question.
        if (engineAliveRef.current) {
          const message = 'Stockfish is still starting up. Tap Retry in a few seconds if it stays slow.';
          setError(message);
          setStatus('error');
          reject(new Error(message));
          return;
        }
        const message = 'Stockfish did not finish loading in time. This is usually a slow connection — tap Retry, or use server analysis.';
        setError(message);
        setStatus('error');
        reject(new Error(message));
      }, HANDSHAKE_TIMEOUT_MS);
      worker.onerror = (event) => {
        window.clearTimeout(timeout);
        const detail = [event?.message, event?.filename ? ` (${String(event.filename).split('/').pop()}:${String(event.lineno ?? '?')})` : '']
          .filter(Boolean).join('');
        const message = detail || 'The Stockfish worker could not be loaded. The engine assets may be blocked or missing.';
        setError(message);
        setStatus('error');
        reject(new Error(message));
      };
      worker.onmessageerror = () => {
        window.clearTimeout(timeout);
        const message = 'The Stockfish worker sent a message the browser could not decode.';
        setError(message);
        setStatus('error');
        reject(new Error(message));
      };
      worker.onmessage = (event: MessageEvent<string>) => {
        const line = String(event.data);
        // Any output at all means the worker script parsed and the engine ran.
        engineAliveRef.current = true;
        if (line.startsWith('id name ')) setEngineName(line.slice(8));
        const req = requestRef.current;
        if (req) {
          const info = parseInfo(line);
          if (info) {
            const existing = req.lines.findIndex((l) => l.multipv === info.multipv);
            if (existing >= 0) req.lines[existing] = info; else req.lines.push(info);
          }
          const nodeMatch = / nodes (\d+)/.exec(line);
          const npsMatch = / nps (\d+)/.exec(line);
          if (nodeMatch) req.nodes = Number(nodeMatch[1]);
          if (npsMatch) req.nps = Number(npsMatch[1]);
          if (line.startsWith('bestmove ')) {
            window.clearTimeout(req.timer);
            const parts = line.split(/\s+/);
            const bestMove = parts[1] && parts[1] !== '0000' && parts[1] !== '(none)' ? parts[1] : null;
            const lines = [...req.lines].sort((a, b) => a.multipv - b.multipv);
            const best = lines[0] ?? null;
            const payload: BrowserEngineResult = {
              bestMove,
              ponder: parts[3] && parts[3] !== '0000' ? parts[3] : null,
              depth: best?.depth ?? 0,
              scoreCp: best?.scoreCp ?? null,
              mate: best?.mate ?? null,
              pv: best?.pv ?? (bestMove ? [bestMove] : []),
              lines,
              nodes: req.nodes,
              nps: req.nps,
              engine: req.engine,
            };
            requestRef.current = null;
            workingRef.current = false;
            setResult(payload);
            setStatus((s) => s === 'error' ? s : 'ready');
            req.resolve(payload);
          }
        } else if (line === 'uciok') {
          worker.postMessage('isready');
        } else if (line === 'readyok') {
          window.clearTimeout(timeout);
          setStatus((s) => s === 'analysing' ? s : 'ready');
          resolve();
        }
      };
    });
    readyRef.current = ready;
    ready.catch((err: Error) => {
      // The specific handlers above already set a precise message; never replace
      // it with a generic one here.
      setError((current) => current ?? err.message);
      setStatus('error');
    });
    worker.postMessage('uci');
  }, []);

  useEffect(() => {
    // Boot on the next task, so React's development double-mount (mount → cleanup
    // → mount) cannot start two engines at once — two 1.8 MB WASM downloads were
    // both slow and memory-hungry on mobile.
    const timer = window.setTimeout(() => boot(retryCount), 0);
    return () => {
      window.clearTimeout(timer);
      const req = requestRef.current;
      if (req) {
        window.clearTimeout(req.timer);
        req.reject(new Error('Analysis worker was closed'));
        requestRef.current = null;
      }
      workerRef.current?.postMessage('quit');
      workerRef.current?.terminate();
      workerRef.current = null;
      readyRef.current = null;
    };
  }, [boot, retryCount]);

  /** Re-create the worker from scratch after a failed handshake. */
  const retry = useCallback(() => {
    // Tear the old instance down before the retry boots: two live WASM engines
    // on one phone is how a working engine turned into an "Unavailable" one.
    const previous = workerRef.current;
    workerRef.current = null;
    readyRef.current = null;
    engineAliveRef.current = false;
    try { previous?.postMessage('quit'); } catch { /* already gone */ }
    previous?.terminate();
    setError(null);
    setStatus('loading');
    setRetryCount((count) => count + 1);
  }, []);

  const analyse = useCallback(async (input: AnalyseInput): Promise<BrowserEngineResult> => {
    const worker = workerRef.current;
    if (!worker) throw new Error('Stockfish is not available');
    if (readyRef.current) {
      await readyRef.current;
    } else if (!engineAliveRef.current) {
      // No handshake in progress and no worker output yet: boot now rather than
      // throwing, which used to surface as a permanently "Waiting" bot board.
      boot(0);
      if (!readyRef.current) throw new Error('Stockfish is not available');
      await readyRef.current;
    }
    if (requestRef.current) worker.postMessage('stop');
    const id = Date.now();
    setStatus('analysing');
    setError(null);
    return new Promise<BrowserEngineResult>((resolve, reject) => {
      workingRef.current = true;
      const timer = window.setTimeout(() => {
        worker.postMessage('stop');
        const req = requestRef.current;
        workingRef.current = false;
        if (req && req.id === id) {
          requestRef.current = null;
          setStatus('ready');
          req.reject(new Error('Stockfish analysis timed out'));
        }
      }, Math.max(12_000, (input.timeMs ?? 1000) + 8_000));
      requestRef.current = { id, resolve, reject, lines: [], engine: engineName || 'Stockfish UCI', nodes: null, nps: null, timer };
      const depth = Math.min(Math.max(input.depth ?? 14, 1), 22);
      const timeMs = Math.min(Math.max(input.timeMs ?? 900, 100), 8000);
      // Bots above the beginner range ask for up to six candidate moves.
      const multipv = Math.min(Math.max(input.multipv ?? 1, 1), 6);
      const moves = input.moves ?? [];
      const position = input.fen === START_FEN
        ? `position startpos${moves.length ? ` moves ${moves.join(' ')}` : ''}`
        : `position fen ${input.fen}${moves.length ? ` moves ${moves.join(' ')}` : ''}`;
      const skillLevel = Math.min(20, Math.max(0, Math.round(input.skillLevel ?? 20)));
      worker.postMessage('setoption name Threads value 1');
      worker.postMessage('setoption name Hash value 32');
      worker.postMessage(`setoption name MultiPV value ${multipv}`);
      // Always set the skill level explicitly: a weakened search must never
      // leak into a later analysis request.
      worker.postMessage(`setoption name Skill Level value ${skillLevel}`);
      worker.postMessage('ucinewgame');
      worker.postMessage(position);
      const nodes = input.nodes && input.nodes > 0 ? Math.min(Math.round(input.nodes), 5_000_000) : null;
      worker.postMessage(nodes
        ? `go depth ${depth} nodes ${nodes} movetime ${timeMs}`
        : `go depth ${depth} movetime ${timeMs}`);
    });
  }, [engineName]);

  const stop = useCallback(() => {
    workerRef.current?.postMessage('stop');
  }, []);

  const reset = useCallback(() => {
    stop();
    setResult(null);
    setStatus(workerRef.current ? 'ready' : 'loading');
  }, [stop]);

  return useMemo(() => ({
    status, engineName, result, error, analyse, stop, reset, retry,
    /** Ready only when the UCI handshake completed; still loading is not a failure. */
    available: status !== 'error',
    /** One line a panel can show instead of guessing why the pill is red. */
    detail: status === 'error'
      ? (error ?? 'The engine could not start.')
      : status === 'loading'
        ? 'Loading engine (1.8 MB WASM)…'
        : status === 'analysing' ? 'Analysing…' : engineName || 'Stockfish 19 Lite WASM',
    source: {
      name: 'Stockfish 19 Lite WASM',
      licence: 'GPL-3.0-or-later',
      upstream: 'https://github.com/official-stockfish/Stockfish',
      port: 'https://github.com/nmrugg/stockfish.js',
    },
  }), [status, engineName, result, error, analyse, stop, reset, retry]);
}
