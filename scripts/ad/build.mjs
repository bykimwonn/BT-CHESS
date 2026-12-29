#!/usr/bin/env node
/**
 * Cuts the advert together from the frame sequences that `record.ts` captured.
 *
 *   node scripts/ad/build.mjs
 *
 * The capture is frame-based, so the on-screen events happened faster or slower
 * than the finished film wants them; each scene is re-timed to its narration
 * length instead of trusting the wall clock. Everything else is untouched: the
 * picture is the real app, one screenshot per frame, and the words on screen are
 * the same claims the voiceover makes.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const mediaDir = path.join(root, 'media');
const rawDir = path.join(mediaDir, 'raw');
const audioDir = path.join(mediaDir, 'audio');
const buildDir = path.join(mediaDir, 'build');
const outFile = path.join(mediaDir, 'unichess-advert.mp4');

const ffmpeg = path.join(root, 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg');
const fontBold = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

const WIDTH = 1080;
const HEIGHT = 1920;
const FPS = 30;
const CRF = '20';

const run = (args) => {
  try {
    execFileSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
      stdio: ['ignore', 'inherit', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    process.stderr.write(`${error.stderr ?? ''}\n`);
    throw error;
  }
};

/** ffmpeg prints the duration on stderr; there is no ffprobe in this build. */
const probeDuration = (file) => {
  try {
    execFileSync(ffmpeg, ['-hide_banner', '-i', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    // `ffmpeg -i` exits non-zero because there is no output file; the banner we
    // need is in stderr, which execFileSync attaches to the error.
    const match = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(`${error.stderr ?? ''}`);
    if (!match) throw new Error(`no duration for ${file}`);
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
  throw new Error(`ffmpeg printed no duration for ${file}`);
};

// ------------------------------------------------------------------ narration
const clipNames = ['vo-01', 'vo-02', 'vo-03', 'vo-04', 'vo-05', 'vo-06', 'vo-07', 'vo-08'];
const clips = clipNames.map((name) => {
  const file = path.join(audioDir, `${name}.mp3`);
  if (!fs.existsSync(file)) throw new Error(`missing narration ${file}`);
  return { name, file, duration: probeDuration(file) };
});

const LEAD_IN = 0.35;
const GAP = 0.3;
const TAIL = 1.2;

let cursor = 0;
const gaps = [];
const starts = [];
for (const [index, clip] of clips.entries()) {
  const gap = index === 0 ? LEAD_IN : GAP;
  gaps.push(gap);
  cursor += gap;
  starts.push(cursor);
  cursor += clip.duration;
}
const totalDuration = cursor + TAIL;

// --------------------------------------------------------------------- scenes
const manifest = JSON.parse(fs.readFileSync(path.join(rawDir, 'manifest.json'), 'utf8'));
const framesOf = new Map(manifest.map((entry) => [entry.name, entry.frames]));

const at = (index) => starts[index] - (index === 0 ? 0 : 0.25);
const montageStart = at(6); // vo-07 opens the review / ladder / puzzles run
const endCardStart = starts[7] - GAP;
const montageLength = endCardStart - montageStart;

const scenes = [
  { name: '01-hero', from: 0, to: at(1) },
  { name: '02-lobby', from: at(1), to: at(2) },
  { name: '03-entry', from: at(2), to: at(3) },
  { name: '04-board', from: at(3), to: at(4) },
  { name: '05-result', from: at(4), to: at(5) },
  { name: '06-wallet', from: at(5), to: at(6) },
  { name: '07-analysis', from: montageStart, to: montageStart + montageLength * 0.32 },
  { name: '08-ladder', from: montageStart + montageLength * 0.32, to: montageStart + montageLength * 0.66 },
  { name: '09-puzzles', from: montageStart + montageLength * 0.66, to: endCardStart },
  { name: '10-endcard', from: endCardStart, to: totalDuration },
].map((scene) => ({ ...scene, duration: scene.to - scene.from, frames: framesOf.get(scene.name) ?? 0 }));

for (const scene of scenes) {
  if (!scene.frames) throw new Error(`no frames for ${scene.name}; run scripts/ad/record.ts first`);
}

// ------------------------------------------------------------------- captions
// Each cue is [scene, startFraction, endFraction, text].
const cueSpec = [
  ['01-hero', 0.04, 0.96, "Luck can't save you"],
  ['02-lobby', 0.06, 0.48, "Nobody's ever paid you for it"],
  ['02-lobby', 0.5, 0.97, "Somebody owes you twenty and forgets"],
  ['03-entry', 0.02, 0.44, 'Same entry. Held in escrow.'],
  ['03-entry', 0.46, 0.98, 'The fee is on the table before you sit down'],
  ['04-board', 0.03, 0.5, "Cheats don't get paid"],
  ['04-board', 0.52, 0.97, 'Every finished game is screened'],
  ['05-result', 0.04, 0.97, "Nothing leaves escrow until it's clean"],
  ['06-wallet', 0.03, 0.48, 'Cash out to EcoCash or InnBucks'],
  ['06-wallet', 0.5, 0.97, 'Every cent on a ledger you can open'],
  ['07-analysis', 0.0, 1.35, 'Still chess. Free play, always.'],
];

const cues = cueSpec.map(([name, from, to, text]) => {
  const scene = scenes.find((entry) => entry.name === name);
  if (!scene) throw new Error(`caption for unknown scene ${name}`);
  return {
    text,
    start: scene.from + scene.duration * from,
    end: Math.min(scene.from + scene.duration * to, totalDuration - 0.15),
  };
});

// ------------------------------------------------------------------- assembly
fs.mkdirSync(buildDir, { recursive: true });

// 1. Narration, as plain 48k stereo WAV, laid out with the gaps the edit wants.
const wavFiles = [];
for (const [index, clip] of clips.entries()) {
  const wav = path.join(buildDir, `${clip.name}.wav`);
  run(['-i', clip.file, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', wav]);
  wavFiles.push({ wav, lead: gaps[index] });
}
const silence = (seconds, name) => {
  const file = path.join(buildDir, name);
  run(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', seconds.toFixed(3), '-c:a', 'pcm_s16le', file]);
  return file;
};
const gapFile = silence(GAP, 'gap.wav');
const leadFile = silence(LEAD_IN, 'lead.wav');
const tailFile = silence(TAIL, 'tail.wav');

const listLines = [`file '${leadFile.replace(/'/g, "'\\''")}'`];
for (const [index, entry] of wavFiles.entries()) {
  listLines.push(`file '${entry.wav}'`);
  if (index < wavFiles.length - 1) listLines.push(`file '${gapFile}'`);
}
listLines.push(`file '${tailFile}'`);
const audioList = path.join(buildDir, 'audio-list.txt');
fs.writeFileSync(audioList, `${listLines.join('\n')}\n`);
const voTrack = path.join(buildDir, 'narration.wav');
run(['-f', 'concat', '-safe', '0', '-i', audioList, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', voTrack]);

// 2. One clip per scene, each held for exactly its slot at a constant 30 fps.
const sceneFiles = [];
for (const scene of scenes) {
  const input = path.join(rawDir, scene.name, 'f%04d.jpg');
  const output = path.join(buildDir, `${scene.name}.mp4`);
  const sourceFps = scene.frames / scene.duration;
  run([
    '-framerate', sourceFps.toFixed(6),
    '-i', input,
    '-vf', `scale=${WIDTH}:${HEIGHT}:flags=lanczos,setsar=1,format=yuv420p`,
    '-r', String(FPS),
    '-frames:v', String(Math.round(scene.duration * FPS)),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', CRF,
    '-pix_fmt', 'yuv420p',
    output,
  ]);
  sceneFiles.push(output);
  console.log(`scene ${scene.name}: ${scene.frames} frames → ${scene.duration.toFixed(2)}s (${sourceFps.toFixed(1)} fps source)`);
}

const concatList = path.join(buildDir, 'scenes.txt');
fs.writeFileSync(concatList, sceneFiles.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
const silentFilm = path.join(buildDir, 'picture.mp4');
run(['-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', silentFilm]);

// 3. Captions, fades, and the narration on top.
// drawtext does not wrap, so break long captions into short lines by hand.
const wrap = (text, limit = 30) => {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (!line) line = word;
    else if (`${line} ${word}`.length <= limit) line = `${line} ${word}`;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.join('\n');
};

const filters = [];
for (const [index, cue] of cues.entries()) {
  const textFile = path.join(buildDir, `caption-${index}.txt`);
  fs.writeFileSync(textFile, `${wrap(cue.text)}\n`);
  filters.push(
    `drawtext=fontfile=${fontBold}:textfile=${textFile}:fontcolor=white:fontsize=52:`
    + `line_spacing=8:box=1:boxcolor=0x0d1024@0.80:boxborderw=26:`
    + `x=(w-text_w)/2:y=h-320:enable='between(t,${cue.start.toFixed(2)},${cue.end.toFixed(2)})'`,
  );
}
filters.push('fade=t=in:st=0:d=0.55');
filters.push(`fade=t=out:st=${(totalDuration - 0.85).toFixed(2)}:d=0.85`);
filters.push('format=yuv420p');

run([
  '-i', silentFilm,
  '-i', voTrack,
  '-filter_complex', `[0:v]${filters.join(',')}[v]`,
  '-map', '[v]',
  '-map', '1:a',
  '-c:v', 'libx264', '-preset', 'medium', '-crf', CRF, '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
  '-movflags', '+faststart',
  '-shortest',
  outFile,
]);

console.log(`\n${path.relative(root, outFile)} · ${totalDuration.toFixed(2)}s · ${WIDTH}x${HEIGHT}`);
console.log(cues.map((cue) => `  ${cue.start.toFixed(2)}–${cue.end.toFixed(2)}  ${cue.text}`).join('\n'));
