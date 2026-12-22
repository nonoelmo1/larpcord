// Two complete larpcords in temp folders, talking through a relay.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/store.js';
import { newKeys, newSecret } from '../../src/crypto.js';
import { Daemon } from '../../src/daemon.js';

export const tmp = (name = 'x') => fs.mkdtempSync(path.join(os.tmpdir(), `larpcord-${name}-`));

export async function until(check, what = 'condition', ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

export function makePair(relay, extra = {}) {
  const host = new Store(tmp('host'));
  const guest = new Store(tmp('guest'));
  const hostKeys = newKeys();
  const secret = newSecret();
  const base = { lang: 'en', relay, secret, discord: null, paused: false, ...extra };
  host.writeJson('identity.json', { ...base, role: 'host', name: 'Ada', keys: hostKeys, peer: null });
  guest.writeJson('identity.json', { ...base, role: 'guest', name: 'Bob', keys: newKeys(), peer: { pub: hostKeys.pub, name: 'Ada' } });
  return { host, guest };
}

/** Runs a daemon in this process. pace 0.02 means a second of politeness takes 20 ms. */
export function start(store, opts = {}) {
  const stop = new AbortController();
  const daemon = new Daemon(store, { ask: async () => ({ messages: ['hm.'], end: true }), activity: () => Date.now(), pace: 0.02, ...opts, rules: { replyDelay: [10, 30], distracted: 0, ...opts.rules }, postAvatar: opts.postAvatar || (async () => null) });
  // Both daemons share one pid here, so skip the "only one per computer" dance.
  daemon.signal = stop.signal;
  daemon.connect();
  const loop = (async () => {
    while (!stop.signal.aborted) {
      await daemon.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  return { daemon, stop: async () => (stop.abort(), await loop, await daemon.thinking) };
}

export const cleanup = (...stores) => stores.forEach((s) => fs.rmSync(s.home, { recursive: true, force: true }));
