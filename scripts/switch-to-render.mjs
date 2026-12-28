#!/usr/bin/env node
/**
 * Cut the Vercel frontend over to the Render backend (or roll it back).
 *
 *   node scripts/switch-to-render.mjs --url https://rookstone-api.onrender.com
 *   node scripts/switch-to-render.mjs --rollback
 *
 * Writes vercel.json only when every invariant still holds, and prints what
 * changed. Nothing here touches secrets: both deployments read the same
 * DATABASE_URL and SESSION_SECRET from their own dashboards.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toLocalConfig, toRenderConfig, validateConfig } from './lib/render-cutover.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'vercel.json');
const args = process.argv.slice(2);
const urlIndex = args.indexOf('--url');
const rollback = args.includes('--rollback');

if (!rollback && urlIndex === -1) {
  console.error('usage: node scripts/switch-to-render.mjs --url https://<service>.onrender.com | --rollback');
  process.exit(2);
}

const current = JSON.parse(fs.readFileSync(file, 'utf8'));
const next = rollback ? toLocalConfig(current) : toRenderConfig(current, args[urlIndex + 1]);
const { mode, problems } = validateConfig(next);
if (problems.length) {
  console.error('refusing to write an invalid vercel.json:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
console.log(mode === 'render'
  ? 'vercel.json now proxies /api to Render, except /api/auth and /api/admin/email, which stay on the Vercel function (mail cannot leave Render).'
  : 'vercel.json now proxies all of /api to the Vercel function.');
console.log(JSON.stringify(next.rewrites, null, 2));
