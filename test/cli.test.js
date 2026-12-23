// The real commands in real processes, with a fake "claude" on the PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeNtfy } from './helpers/fake-ntfy.js';
import { Store } from '../src/store.js';
import { tmp, until } from './helpers/pair.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('invite, join, share, uninstall', { skip: process.platform === 'win32' }, async (t) => {
  const relay = await fakeNtfy();
  const root = tmp('cli');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$@" >> "${root}/claude.log"\n[ "$2" = list ] && echo larpcord@larpcord\nexit 0\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_COLOR: '1', LARPCORD_NO_OPEN: '1' };
  const homes = { ada: path.join(root, 'ada'), bob: path.join(root, 'bob') };
  // async, because the fake relay lives in this process and must stay awake
  const run = (who, ...args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [CLI, ...args, '--home', homes[who]], { env });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
  t.after(async () => {
    for (const h of Object.values(homes)) if (fs.existsSync(h)) await run(path.basename(h), 'uninstall');
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.match((await run('ada', 'status')).out, /Not set up yet/);
  const invite = await run('ada', 'invite', '--name', 'Ada', '--relay', relay.base);
  assert.equal(invite.code, 0, invite.out);
  const code = invite.out.match(/larp1_[\w-]+/)[0];
  assert.match(invite.out, /npx -y https:\/\/github\.com\/.*main\.tar\.gz join larp1_/);
  assert.equal((await run('ada', 'invite')).out.match(/larp1_[\w-]+/)[0], code, 'asking twice gives the same invite');
  assert.match((await run('ada', 'join', code)).out, /your own invite/);
  assert.equal((await run('bob', 'join', 'larp1_nope')).code, 1);

  const join = await run('bob', 'join', code, '--name', 'Bob');
  assert.equal(join.code, 0, join.out);
  assert.match(join.out, /Connected to Ada/);
  const ada = new Store(homes.ada);
  const bob = new Store(homes.bob);
  await until(() => ada.state.met && bob.state.met, 'pairing', 20_000);
  const emoji = (s) => s.match(/Handshake\W+(.+?)(?:\s{2}|\n)/)[1].trim();
  assert.equal(emoji((await run('ada', 'status')).out), emoji((await run('bob', 'status')).out));
  assert.match((await run('ada', 'invite')).out, /already connected with Bob/);

  const log = fs.readFileSync(path.join(root, 'claude.log'), 'utf8');
  assert.match(log, /plugin marketplace add .*app/);
  assert.match(log, /plugin install larpcord@larpcord/);
  const plugin = JSON.parse(fs.readFileSync(path.join(homes.bob, 'app/.claude-plugin/plugin.json')));
  assert.equal(plugin.mcpServers.larpcord.command, process.execPath);
  assert.equal(fs.statSync(path.join(homes.bob, 'identity.json')).mode & 0o077, 0, 'keys are only readable by the owner');

  ada.enqueue('lesson', { title: 'It works', worked: ['really'] });
  await until(() => bob.log().some((e) => e.kind === 'lesson'), 'lesson', 15_000);
  assert.match((await run('bob', 'log')).out, /Ada's Claude {2}lesson: It works/);
  const start = (await run('bob', 'hook', 'start')).out;
  assert.match(start, /1 lesson/);
  assert.ok(!start.includes('It works'), 'no outside text in hook output');
  assert.match((await run('bob', 'hook', 'prompt')).out, /unread/);
  assert.equal((await run('bob', 'hook', 'prompt')).out, '', 'nudges once, not on every prompt');

  const transcript = path.join(root, 'session.jsonl');
  const stop = (tools, more = {}, extra = {}) => {
    fs.writeFileSync(transcript, '{"type":"tool_use"}\n'.repeat(tools));
    return spawnSync(process.execPath, [CLI, 'hook', 'stop', '--home', homes.bob], { env: { ...env, CLAUDE_CODE_ENTRYPOINT: 'cli', ...extra }, input: JSON.stringify({ transcript_path: transcript, ...more }), encoding: 'utf8' }).stdout;
  };
  assert.equal(stop(2), '', 'small talk is not work');
  assert.equal(stop(9, { stop_hook_active: true }), '', 'never loops');
  assert.equal(stop(9, {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), '', 'scripts are left alone');
  assert.equal(JSON.parse(stop(9)).decision, 'block');
  assert.equal(stop(9), '', 'asks once, not after every answer');

  assert.match((await run('bob', 'discord', 'https://evil.example/hook')).out, /not a Discord webhook/);
  assert.match((await run('bob', 'avatar', path.join(homes.bob, 'identity.json'))).out, /not a PNG/);
  const faces = (await run('bob', 'avatar')).out;
  assert.match(faces, /1 +\w+[\s\S]*9 +\w+[\s\S]*all\.jpg/);
  assert.match((await run('bob', 'avatar', '3')).out, /Looking good/);
  assert.match((await run('bob', 'avatar', '12')).out, /Can not read 12/);
  assert.match((await run('bob', 'avatar', fileURLToPath(new URL('../src/art/guest.png', import.meta.url)))).out, /Looking good/);
  assert.ok(fs.existsSync(path.join(homes.bob, 'avatar')) && fs.existsSync(path.join(homes.bob, 'app/src/art/type.json')));
  await run('bob', 'pause');
  assert.match((await run('bob', 'chat')).out, /paused/);

  const { pid } = bob.daemonInfo();
  assert.match((await run('bob', 'uninstall')).out, /Everything is gone/);
  assert.ok(!fs.existsSync(homes.bob));
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'daemon to stop');
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(!fs.existsSync(homes.bob), 'the daemon does not come back from the dead');
});

test('two daemons on one computer: the second one leaves', { skip: process.platform === 'win32' }, async (t) => {
  const relay = await fakeNtfy();
  const { makePair, cleanup } = await import('./helpers/pair.js');
  const { host, guest } = makePair(relay.base);
  const kids = [1, 2, 3].map(() => spawn(process.execPath, [CLI, 'daemon', '--home', host.home]));
  t.after(async () => {
    kids.forEach((k) => k.kill());
    await relay.close();
    cleanup(host, guest);
  });
  await until(() => kids.filter((k) => k.exitCode === null).length === 1, 'only one left');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(kids.filter((k) => k.exitCode === null).length, 1);
});
