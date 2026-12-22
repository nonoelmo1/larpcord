import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { askClaude } from '../src/brain.js';
import { tmp } from './helpers/pair.js';

const request = { system: 's', prompt: 'hello', schema: {}, model: 'sonnet' };

function fakeClaude(t, script) {
  const dir = tmp('claude');
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env.LARPCORD_CLAUDE = file;
  t.after(() => {
    delete process.env.LARPCORD_CLAUDE;
    fs.rmSync(dir, { recursive: true });
  });
  return dir;
}

test('reads the structured answer', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = fakeClaude(t, `cat >/dev/null; echo '{"structured_output":{"say":"hi","end":false}}'`);
  assert.deepEqual(await askClaude(request, { cwd }), { say: 'hi', end: false });
});

test('reports errors instead of making something up', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = fakeClaude(t, `cat >/dev/null; echo '{"is_error":true,"result":"limit reached"}'; exit 1`);
  await assert.rejects(askClaude(request, { cwd }), /exit 1.*limit reached/);
});

test('a stuck claude is stopped, including its children', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = fakeClaude(t, 'sleep 60 & echo $! > child.pid; wait');
  await assert.rejects(askClaude(request, { cwd, timeout: 400 }), /too long/);
  const pid = Number(fs.readFileSync(path.join(cwd, 'child.pid'), 'utf8'));
  await new Promise((r) => setTimeout(r, 200));
  const state = fs.existsSync(`/proc/${pid}/stat`) ? fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2] : 'gone';
  assert.ok(['gone', 'Z'].includes(state));
});
