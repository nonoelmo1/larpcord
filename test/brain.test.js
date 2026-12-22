import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { askClaude, buildChatPrompt } from '../src/brain.js';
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

test('the chat knows what is news, how much time has passed, and varies in length', () => {
  const H = 3_600_000;
  const now = Date.now();
  const base = { mode: 'start', me: 'Ada', peer: 'Bob', lang: 'en' };
  const log = [
    { dir: 'in', kind: 'chat', t: now - 9 * H, body: { text: 'the build is red again' } },
    { dir: 'out', kind: 'chat', t: now - 5 * H, body: { text: 'oh no' } },
  ];
  const diary = [{ t: now - 7 * H, text: 'old story' }, { t: now - 2 * H, text: 'the fridge is fixed' }];
  const { prompt } = buildChatPrompt({ ...base, log, diary, dice: 0.1 });
  assert.match(prompt, /7 hours ago: old story/);
  assert.match(prompt, /2 hours ago, not told yet: the fridge is fixed/);
  assert.match(prompt, /red again\n\n\(4 hours later\)\n\[you\] oh no/);
  assert.match(prompt, /one short message/);
  assert.match(buildChatPrompt({ ...base, log: [], dice: 0.99 }).prompt, /nothing written down[\s\S]*a bit more to say/);
});
