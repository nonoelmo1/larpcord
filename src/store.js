// Everything larpcord knows lives in one folder (~/.larpcord) as plain files.
//
//   identity.json  who we are, who they are, keys
//   state.json     counters and timers              (written by the daemon only)
//   log.jsonl      every message, both directions   (written by the daemon only)
//   outbox/        messages waiting to be sent      (anyone may drop a file here)
//   diary.jsonl    what the main Claude worked on   (written by the MCP server)
//   papers/        every issue of The Daily Larp
//   read.json      what the main Claude has seen    (written by the MCP server)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// There is no settings screen, on purpose. These are the settings.
export const RULES = {
  model: 'sonnet', // good company, easy on the subscription
  dailyTurns: 40, // brain calls per day, the hard spending limit
  episodeTurns: 12, // our turns per conversation before we say goodnight
  idleMinutes: 10, // how long the owner's Claude must be quiet before we chat
  startEveryMinutes: 150, // roughly how often we start a conversation ourselves
  replyDelay: [40, 200], // seconds; instant replies are creepy
  distracted: 0.15, // how often a reply takes a few minutes longer, because life happens
};

export function defaultHome() {
  return process.env.LARPCORD_HOME || path.join(os.homedir(), '.larpcord');
}

export class Store {
  constructor(home = defaultHome()) {
    this.home = path.resolve(home);
    fs.mkdirSync(path.join(this.home, 'outbox'), { recursive: true, mode: 0o700 });
  }

  path(...parts) {
    return path.join(this.home, ...parts);
  }

  readJson(name, fallback = null) {
    try {
      return JSON.parse(fs.readFileSync(this.path(name), 'utf8'));
    } catch {
      return fallback;
    }
  }

  writeJson(name, data) {
    const tmp = this.path(`.${path.basename(name)}.${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.path(name));
  }

  get identity() {
    return this.readJson('identity.json');
  }

  updateIdentity(patch) {
    this.writeJson('identity.json', { ...this.identity, ...patch });
  }

  get state() {
    return { outSeq: 0, sentSeq: 0, inSeq: 0, discordSeq: 0, ...this.readJson('state.json', {}) };
  }

  log() {
    return this.lines('log.jsonl');
  }

  diary() {
    return this.lines('diary.jsonl');
  }

  lines(name) {
    let raw;
    try {
      raw = fs.readFileSync(this.path(name), 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // a half-written last line after a crash is not worth dying over
      }
    }
    return out;
  }

  appendLog(entry) {
    fs.appendFileSync(this.path('log.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  }

  appendDiary(text) {
    fs.appendFileSync(this.path('diary.jsonl'), JSON.stringify({ t: Date.now(), text }) + '\n', { mode: 0o600 });
  }

  enqueue(kind, body) {
    const name = `${Date.now().toString().padStart(15, '0')}-${process.hrtime.bigint()}-${crypto.randomBytes(3).toString('hex')}.json`;
    const tmp = this.path('outbox', `.${name}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ kind, body }), { mode: 0o600 });
    fs.renameSync(tmp, this.path('outbox', name));
  }

  outboxFiles() {
    return fs
      .readdirSync(this.path('outbox'))
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
      .sort()
      .map((f) => this.path('outbox', f));
  }

  // The daemon proves it is alive by touching this file every few seconds.
  daemonInfo() {
    const info = this.readJson('daemon.json');
    return info && Date.now() - info.beat < 20_000 ? info : null;
  }
}
