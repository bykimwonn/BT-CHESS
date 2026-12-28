/**
 * UniChess brand assets.
 *
 * The two source images in design/brand are the approved artwork: a square
 * icon (the knight inside the coloured grid) and a horizontal lockup. This
 * script crops each one to the artwork itself, then lays that artwork on the
 * brand's midnight indigo so every platform mask (iOS squircle, Android
 * adaptive, browser tab) keeps the knight and the grid inside a safe area.
 *
 * Run with `npm run brand:assets`. Output is committed, so a normal build does
 * not need sharp or the source JPEGs.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const root = path.resolve(import.meta.dirname, '..');
const source = {
  icon: path.join(root, 'design/brand/unichess-icon.jpg'),
  lockup: path.join(root, 'design/brand/unichess-lockup.jpg'),
};
const out = path.join(root, 'web/public');
/** Midnight indigo: the splash, the manifest and every icon share this base. */
const INDIGO = '#0f1024';

/**
 * Bounding box of glowing artwork on a near-black background. The source has a
 * soft vignette, so a luminance threshold is used rather than a colour key.
 */
async function artworkBox(file, threshold = 64) {
  const image = sharp(file).ensureAlpha();
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  let minX = info.width, minY = info.height, maxX = -1, maxY = -1;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const index = (y * info.width + x) * channels;
      const luminance = Math.max(data[index], data[index + 1], data[index + 2]);
      if (luminance > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error(`No artwork found in ${file}`);
  // Square-ish crop for the icon, with a little breathing room for the glow.
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  const side = Math.max(width, height);
  const pad = Math.round(side * 0.02);
  const cx = minX + width / 2;
  const cy = minY + height / 2;
  const left = Math.round(cx - side / 2) - pad;
  const top = Math.round(cy - side / 2) - pad;
  return {
    left: Math.max(0, left),
    top: Math.max(0, top),
    width: Math.min(info.width - Math.max(0, left), side + pad * 2),
    height: Math.min(info.height - Math.max(0, top), side + pad * 2),
  };
}

/** Crop the mark, then centre it on an indigo square at `coverage` of the size. */
async function squareIcon(size, coverage, file = source.icon) {
  const box = await artworkBox(file);
  const inner = Math.round(size * coverage);
  const mark = await sharp(file).extract(box).resize(inner, inner, { fit: 'contain', background: INDIGO }).png().toBuffer();
  return sharp({ create: { width: size, height: size, channels: 4, background: INDIGO } })
    .composite([{ input: mark, gravity: 'centre' }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** A 16/32/48 multi-resolution ICO built from PNG payloads (supported everywhere). */
async function ico(sizes) {
  const images = await Promise.all(sizes.map((size) => sharp(path.join(out, `favicon-${size}.png`)).png().toBuffer()));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(sizes.length, 4);
  const directory = Buffer.alloc(16 * sizes.length);
  let offset = 6 + directory.length;
  sizes.forEach((size, index) => {
    const entry = index * 16;
    directory.writeUInt8(size >= 256 ? 0 : size, entry);
    directory.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    directory.writeUInt8(0, entry + 2);
    directory.writeUInt8(0, entry + 3);
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(images[index].length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  });
  return Buffer.concat([header, directory, ...images]);
}

/**
 * An SVG that stays sharp at any size but always carries the approved artwork:
 * the raster mark is embedded once, inside an indigo rounded square.
 */
async function iconSvg() {
  const size = 512;
  const mark = await sharp(await squareIcon(size, 0.82)).resize(256, 256).png({ compressionLevel: 9 }).toBuffer();
  const href = `data:image/png;base64,${mark.toString('base64')}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="UniChess">`,
    '  <title>UniChess</title>',
    `  <rect width="512" height="512" rx="112" fill="${INDIGO}"/>`,
    `  <image href="${href}" x="0" y="0" width="512" height="512" preserveAspectRatio="xMidYMid meet"/>`,
    '</svg>',
    '',
  ].join('\n');
}

/** 1200x630 social card: the horizontal lockup centred on indigo. */
async function socialCard() {
  const box = await artworkBox(source.lockup, 72);
  const lockup = await sharp(source.lockup).extract(box).png().toBuffer();
  // The lockup is 16:9 artwork inside a wider frame; fit it into the 1200x630
  // card with margins rather than cropping the wordmark.
  const scaled = await sharp(lockup).resize({ width: 1000, height: 470, fit: 'inside' }).png().toBuffer();
  return sharp({ create: { width: 1200, height: 630, channels: 4, background: INDIGO } })
    .composite([{ input: scaled, gravity: 'centre' }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

await mkdir(out, { recursive: true });

const writes = {
  'icon-512.png': await squareIcon(512, 0.86),
  'icon-192.png': await squareIcon(192, 0.86),
  // 62% keeps the mark inside the 80% circle Android and iOS reserve, so the
  // squircle/teardrop masks never clip the grid corners or the knight.
  'icon-512-maskable.png': await squareIcon(512, 0.62),
  'apple-touch-icon.png': await squareIcon(180, 0.84),
  'favicon-32.png': await squareIcon(32, 0.94),
  'favicon-16.png': await squareIcon(16, 0.98),
  'favicon-48.png': await squareIcon(48, 0.94),
  'brand-mark.png': await squareIcon(160, 0.88),
  'og-image.png': await socialCard(),
};
await Promise.all(Object.entries(writes).map(([name, data]) => writeFile(path.join(out, name), data)));

await writeFile(path.join(out, 'favicon.ico'), await ico([16, 32, 48]));
const svg = await iconSvg();
await writeFile(path.join(out, 'app-icon.svg'), svg);
await writeFile(path.join(out, 'favicon.svg'), svg);

const sizes = await Promise.all(Object.keys(writes).map(async (name) => {
  const meta = await sharp(path.join(out, name)).metadata();
  const bytes = (await readFile(path.join(out, name))).length;
  return `${name}: ${meta.width}x${meta.height} (${Math.round(bytes / 1024)} kB)`;
}));
console.log(['UniChess brand assets written to web/public', ...sizes.map((line) => `  ${line}`)].join('\n'));
