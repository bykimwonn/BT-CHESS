/**
 * Does the ladder actually go up?
 *
 * This plays real matches between two bots using the same browser Stockfish
 * build the app ships, the same fixed node budgets, and the same move-selection
 * code (`selectBotMove`) the game uses. The engine runs inside headless Chromium
 * exactly as it does on a player's phone, so the numbers are a measurement of
 * the shipped configuration rather than of an offline searcher.
 *
 *   npx tsx scripts/bot-strength.ts
 *   npx tsx scripts/bot-strength.ts --games 6 --pairs 4v8,8v12,12v16
 *
 * It is a developer tool: nothing here runs on the app server, and no test suite
 * depends on it, because a full run takes minutes.
 */
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Chess } from 'chess.js';
import { chromium as playwright } from 'playwright-core';
import chromium, { inflate, setupLambdaEnvironment } from '@sparticuz/chromium';
import os from 'node:os';
import { botByLevel, botEngineRequest, selectBotMove, type BotCandidate, type BotProfile } from '../shared/bots.js';

interface EngineLine { multipv: number; uci: string; scoreCp: number | null; mate: number | null }

const MIME: Record<string, string> = {
  '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.html': 'text/html',
};

function servePublic(root: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/harness') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta charset="utf-8"><title>engine</title><body>ready</body>');
      return;
    }
    const file = path.join(root, decodeURIComponent(url.pathname));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const gamesPerPair = Number(argValue(args, '--games') ?? 4);
  // Each pair is "weaker v stronger" in either order; the stronger bot is the
  // higher level, and that is the side the result is reported for.
  const pairs = (argValue(args, '--pairs') ?? '2v6,6v10,10v14')
    .split(',')
    .map((pair) => {
      const [first, second] = pair.split('v').map(Number) as [number, number];
      return [Math.min(first, second), Math.max(first, second)] as [number, number];
    });

  const root = path.resolve(import.meta.dirname, '..');
  const staticServer = await servePublic(path.join(root, 'web/public'));
  // The sandbox is a plain Debian image, so the Lambda browser's shared libs are
  // unpacked here exactly as tests/browser.mjs does it.
  await inflate(path.join(root, 'node_modules', '@sparticuz', 'chromium', 'bin', 'al2023.tar.br'));
  setupLambdaEnvironment(path.join(os.tmpdir(), 'al2023', 'lib'));
  const safeArgs = chromium.args.filter((arg) =>
    !/--single-process|--disable-web-security|--no-zygote|--disable-site-isolation-trials|--headless/.test(arg));
  const browser = await playwright.launch({
    executablePath: await chromium.executablePath(),
    headless: true,
    args: [...safeArgs, '--no-sandbox', '--no-zygote'],
  });

  const page = await browser.newPage();
  await page.goto(`${staticServer.url}/harness`);
  await page.evaluate(`(() => {
    const worker = new Worker('/engine/stockfish-19-lite-single.js');
    const listeners = new Set();
    worker.onmessage = (event) => {
      const line = typeof event.data === 'string' ? event.data : String(event.data);
      for (const listener of listeners) listener(line);
    };
    window.__engine = {
      send: (command) => worker.postMessage(command),
      listen: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    };
  })()`);

  // Handshake: uci → uciok, isready → readyok.
  await page.evaluate(`new Promise((resolve) => {
    const engine = window.__engine;
    let seenUci = false;
    const off = engine.listen((line) => {
      if (line === 'uciok') { seenUci = true; engine.send('isready'); return; }
      if (line === 'readyok' && seenUci) { off(); resolve(); }
    });
    engine.send('uci');
  })`);

  console.log(`engine ready; ${pairs.length} pair(s) × ${gamesPerPair} games\n`);
  const rows: string[] = [];
  let failures = 0;

  for (const [weakLevel, strongLevel] of pairs) {
    const strong = botByLevel(strongLevel);
    const weak = botByLevel(weakLevel);
    if (!strong || !weak) { console.log(`skip ${strongLevel}v${weakLevel}: unknown level`); continue; }
    const tally = { strongWins: 0, weakWins: 0, draws: 0 };
    for (let game = 0; game < gamesPerPair; game += 1) {
      const strongPlaysWhite = game % 2 === 0;
      const result = await playGame(page, strong, weak, strongPlaysWhite);
      if (result === 'white') strongPlaysWhite ? tally.strongWins++ : tally.weakWins++;
      else if (result === 'black') strongPlaysWhite ? tally.weakWins++ : tally.strongWins++;
      else tally.draws++;
    }
    const total = tally.strongWins + tally.weakWins + tally.draws;
    const score = (tally.strongWins + tally.draws / 2) / Math.max(1, total);
    if (score <= 0.5) failures += 1;
    rows.push(
      `L${strongLevel} (${strong.name}) vs L${weakLevel} (${weak.name}): ` +
      `+${tally.strongWins} =${tally.draws} -${tally.weakWins} over ${total} → stronger scored ${(score * 100).toFixed(0)}%`,
    );
    console.log(rows[rows.length - 1]);
  }

  await browser.close();
  await staticServer.close();
  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} pair(s) where the stronger bot did not outscore the weaker.`);
  process.exit(failures === 0 ? 0 : 1);
}

const DEBUG = process.argv.includes('--debug');

async function playGame(
  page: import('playwright-core').Page,
  strong: BotProfile,
  weak: BotProfile,
  strongPlaysWhite: boolean,
): Promise<'white' | 'black' | 'draw'> {
  const chess = new Chess();
  for (let ply = 0; ply < 240; ply += 1) {
    if (chess.isGameOver()) break;
    const whiteToMove = chess.turn() === 'w';
    const profile = whiteToMove === strongPlaysWhite ? strong : weak;
    const request = botEngineRequest(profile);
    const lines = await engineLines(page, chess.fen(), request);
    const chosen = selectBotMove(profile, lines) ?? lines[0]?.uci;
    if (DEBUG && ply < 30) console.log(`ply ${ply + 1} ${profile.name}(L${profile.level}) depth${request.depth} nodes${request.nodes} lines=${lines.length} -> ${chosen} [${lines.map((l) => `${l.uci}:${l.scoreCp ?? 'M' + l.mate}`).join(' ')}]`);
    if (!chosen) break;
    try {
      chess.move({ from: chosen.slice(0, 2), to: chosen.slice(2, 4), promotion: chosen.length > 4 ? chosen[4] : undefined });
    } catch { break; }
  }
  if (chess.isCheckmate()) return chess.turn() === 'w' ? 'black' : 'white';
  if (!chess.isGameOver()) return 'draw';
  return 'draw';
}

async function engineLines(
  page: import('playwright-core').Page,
  fen: string,
  request: { depth: number; nodes: number; multipv: number; skillLevel: number },
): Promise<BotCandidate[]> {
  const payload = JSON.stringify({ fen, request });
  const lines = await page.evaluate(`new Promise((resolve) => {
    const { fen, request } = ${payload};
    const engine = window.__engine;
    const found = new Map();
    const off = engine.listen((line) => {
      if (line.startsWith('info ') && line.includes(' pv ')) {
        const tokens = line.split(/\\s+/);
        const index = (key) => tokens.indexOf(key);
        const multipv = Number(tokens[index('multipv') + 1] || 1);
        const scoreAt = index('score');
        const type = tokens[scoreAt + 1];
        const value = Number(tokens[scoreAt + 2]);
        const pvAt = index('pv');
        found.set(multipv, {
          multipv,
          uci: tokens[pvAt + 1],
          scoreCp: type === 'cp' ? value : null,
          mate: type === 'mate' ? value : null,
        });
      }
      if (line.startsWith('bestmove')) {
        off();
        resolve([...found.values()].sort((a, b) => a.multipv - b.multipv));
      }
    });
    engine.send('setoption name Threads value 1');
    engine.send('setoption name Hash value 16');
    engine.send('setoption name MultiPV value ' + request.multipv);
    engine.send('setoption name Skill Level value ' + request.skillLevel);
    engine.send('ucinewgame');
    engine.send('position fen ' + fen);
    engine.send('go depth ' + request.depth + ' nodes ' + request.nodes);
  })`) as EngineLine[];
  return lines.map((line) => ({ uci: line.uci, scoreCp: line.scoreCp, mate: line.mate }));
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

void main().catch((error) => { console.error(error); process.exit(1); });
