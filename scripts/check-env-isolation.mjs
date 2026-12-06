#!/usr/bin/env node
/**
 * Isolated configuration checks for local/staging vs production labels.
 * Runs the env schema unit suite (no cloud calls, no secrets printed).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(
  process.execPath,
  [
    './node_modules/jest/bin/jest.js',
    'src/config/env.schema.spec.ts',
    'src/modules/staff/staff-realm',
    '--runInBand',
  ],
  { cwd: root, stdio: 'inherit', env: process.env },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
console.log('check-env-isolation: ok');
