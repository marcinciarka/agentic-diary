import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './helpers.js';

// web/app.js and friends need a browser and are not imported by any test:
// at least make sure every browser module parses.
test('every web/*.js file parses', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'web')).filter((n) => n.endsWith('.js'))) {
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, 'web', f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});
