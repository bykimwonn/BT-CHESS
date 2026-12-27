#!/usr/bin/env node
/**
 * Rasterise the brand mark into the PNG sizes the web manifest and iOS need.
 *
 * The SVG is the source of truth (crisp at 16px, used inline for the splash and
 * the header); the PNGs exist because Android/iOS home screens do not accept an
 * SVG icon. Run `node scripts/build-icons.mjs` after editing app-icon.svg.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'web', 'public', 'app-icon.svg');
const targets = [
  { file: 'icon-192.png', size: 192 },
  { file: 'icon-512.png', size: 512 },
  { file: 'apple-touch-icon.png', size: 180 },
];

if (!fs.existsSync(source)) {
  console.error(`[icons] missing ${source}`);
  process.exit(1);
}
const svg = fs.readFileSync(source);
for (const { file, size } of targets) {
  const output = path.join(root, 'web', 'public', file);
  await sharp(svg, { density: 384 }).resize(size, size).png({ compressionLevel: 9 }).toFile(output);
  console.log(`[icons] wrote ${file} (${size}px)`);
}
// A maskable icon needs safe padding: Android can crop to a circle, so the mark
// is scaled into the middle 80% over the same obsidian background.
const padded = await sharp(svg, { density: 384 })
  .resize(410, 410)
  .extend({ top: 51, bottom: 51, left: 51, right: 51, background: '#0B1220' })
  .png({ compressionLevel: 9 })
  .toBuffer();
fs.writeFileSync(path.join(root, 'web', 'public', 'icon-512-maskable.png'), padded);
console.log('[icons] wrote icon-512-maskable.png (512px, padded)');
