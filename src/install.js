// Puts larpcord where it survives (npx caches don't) and introduces it to Claude Code.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const claude = (...args) =>
  spawnSync('claude', args, { encoding: 'utf8', timeout: 90_000, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });

/** Copies the app and pins the absolute Node path, so it also works when Node is not on Claude's PATH. */
export function copyApp(home) {
  const app = path.join(home, 'app');
  if (path.resolve(app) === ROOT) return app;
  fs.rmSync(app, { recursive: true, force: true });
  for (const item of ['src', 'hooks', 'skills', '.claude-plugin', 'package.json']) {
    fs.cpSync(path.join(ROOT, item), path.join(app, item), { recursive: true });
  }
  const cli = path.join(app, 'src', 'cli.js');
  const edit = (file, fn) => {
    const f = path.join(app, file);
    const json = JSON.parse(fs.readFileSync(f, 'utf8'));
    fn(json);
    fs.writeFileSync(f, JSON.stringify(json, null, 2));
  };
  edit('.claude-plugin/plugin.json', (j) => {
    j.mcpServers.larpcord = { command: process.execPath, args: [cli, 'mcp', '--home', home] };
  });
  edit('hooks/hooks.json', (j) => {
    for (const [event, arg] of [['SessionStart', 'start'], ['UserPromptSubmit', 'prompt'], ['Stop', 'stop']]) {
      j.hooks[event][0].hooks[0].command = `"${process.execPath}" "${cli}" hook ${arg} --home "${home}"`;
    }
  });
  const skill = path.join(app, 'skills', 'larpcord', 'SKILL.md');
  fs.writeFileSync(skill, fs.readFileSync(skill, 'utf8').replaceAll('LARPCORD_CLI', `"${process.execPath}" "${cli}" --home "${home}"`));
  return app;
}

/** Returns null on success, or a sentence about what went wrong. */
export function installPlugin(app) {
  if (claude('--version').status !== 0) return 'Could not find the "claude" command. Install Claude Code, then run this again.';
  const add = claude('plugin', 'marketplace', 'add', app);
  const install = claude('plugin', 'install', 'larpcord@larpcord');
  const listed = claude('plugin', 'list').stdout || '';
  if (listed.includes('larpcord@larpcord')) return null;
  return `Claude Code did not accept the plugin: ${(install.stderr || install.stdout || add.stderr || 'no idea why').trim().slice(0, 400)}`;
}

export function uninstallPlugin() {
  claude('plugin', 'uninstall', 'larpcord@larpcord');
  claude('plugin', 'marketplace', 'remove', 'larpcord');
}

export function stopDaemon(store) {
  const info = store.daemonInfo();
  if (info) {
    try {
      process.kill(info.pid);
    } catch {
      // already gone
    }
  }
  fs.rmSync(store.path('daemon.json'), { force: true });
}

/** Safe to call as often as you like: a second daemon notices the first one and leaves. */
export function ensureDaemon(store) {
  if (!store.identity || store.daemonInfo()) return;
  const installed = store.path('app', 'src', 'cli.js');
  const cli = fs.existsSync(installed) ? installed : path.join(ROOT, 'src', 'cli.js');
  spawn(process.execPath, [cli, 'daemon', '--home', store.home], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: store.home,
  }).unref();
}
