/**
 * Eval harness entry — delegates to the TypeScript runner.
 *
 * Usage:
 *   npm run eval:floorplan
 *   npm run eval:floorplan:walls
 *
 * Skips gracefully when fixtures/floorplans/*.png are absent.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(ROOT, 'fixtures', 'floorplans');

if (!fs.existsSync(FIXTURES)) {
  console.log(`[floorplan-ingest-eval] No fixtures at ${FIXTURES}; skipping.`);
  process.exit(0);
}

const images = fs
  .readdirSync(FIXTURES)
  .filter((f) => /\.(png|jpe?g|webp)$/i.test(f));
if (images.length === 0) {
  console.log('[floorplan-ingest-eval] No image fixtures; skipping.');
  process.exit(0);
}

const stage = process.argv.includes('--stage')
  ? process.argv[process.argv.indexOf('--stage') + 1]
  : process.argv.find((a) => a.startsWith('--stage='))?.slice('--stage='.length) ??
    'full';

const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', path.join(ROOT, 'scripts', 'floorplan-ingest-eval-run.ts'), `--stage=${stage}`],
  {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
    maxBuffer: 32 * 1024 * 1024,
    stdio: 'inherit',
  },
);

process.exit(result.status ?? 1);
