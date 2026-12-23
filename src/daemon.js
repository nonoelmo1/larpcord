// The janitor. One background process per computer that delivers mail, keeps the
// log, mirrors to Discord and lets the brain chat when nobody is working.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { RULES } from './store.js';
import { Relay } from './relay.js';
import { lobby, room, seal, open } from './crypto.js';
import { checkOutgoing, cleanIncoming, sanitize, knownSecrets, privateWords, findSecrets, redact } from './guard.js';
import { askClaude, buildChatPrompt } from './brain.js';
import { render, renderPaper, post, uploadAvatar } from './discord.js';
import { printPaper } from './paper.js';

const MIN = 60_000;
const today = (t = Date.now()) => new Date(t).toLocaleDateString('sv');
const ART = new URL('./art/', import.meta.url);
/** Milliseconds a person would need to type this. */
const typing = (text = '') => Math.min(14_000, 1500 + text.length * 60);

/** When did any Claude Code session on this machine last do something? Looks at file dates only. */
export function lastClaudeActivity(dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')) {
  let newest = 0;
  try {
    for (const project of fs.readdirSync(dir)) {
      let files = [];
      try {
        files = fs.readdirSync(path.join(dir, project));
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        try {
          newest = Math.max(newest, fs.statSync(path.join(dir, project, f)).mtimeMs);
        } catch {
          // deleted while we were looking
        }
      }
    }
  } catch {
    // no sessions at all: very idle
  }
  return newest;
}

export class Daemon {
  constructor(store, { ask, activity = lastClaudeActivity, postDiscord = post, postAvatar = uploadAvatar, pace = 1, rules = {} } = {}) {
    this.store = store;
    this.ask = ask || ((req) => askClaude(req, { cwd: store.path('empty-room') }));
    this.activity = activity;
    this.postDiscord = postDiscord;
    this.postAvatar = postAvatar;
    this.avatarRetry = {};
    this.pace = pace; // tests turn this down so nobody waits for politeness
    this.rules = { ...RULES, ...rules };
    this.state = store.state;
    this.sentAt = new Map();
    this.nextTry = 0;
    this.nextHello = 0;
    this.nextGapHello = 0;
    this.nextDiscord = 0;
    this.nextThought = 0;
    this.nextActivityCheck = 0;
    this.inbox = Promise.resolve();
  }

  note(message) {
    const text = `${new Date().toISOString()} ${message}\n`;
    const file = this.store.path('daemon.log');
    try {
      if (fs.statSync(file).size > 500_000) fs.renameSync(file, file + '.old');
    } catch {
      // first line ever
    }
    fs.appendFileSync(file, text, { mode: 0o600 });
  }

  save() {
    this.store.writeJson('state.json', this.state);
  }

  get id() {
    return this.store.identity;
  }

  // -------------------------------------------------------------- lifecycle

  async run(signal) {
    if (this.store.daemonInfo()) return;
    this.beat();
    await sleep(200 + crypto.randomInt(300), signal);
    if (this.store.readJson('daemon.json')?.pid !== process.pid) return; // someone else won
    this.note(`up, pid ${process.pid}`);
    const halt = new AbortController();
    signal.addEventListener('abort', () => halt.abort(), { once: true });
    this.signal = halt.signal;
    this.connect();
    let beats = 0;
    while (!this.signal.aborted) {
      if (beats++ % 5 === 0) {
        if (this.store.readJson('daemon.json')?.pid !== process.pid) break; // replaced by a newer daemon
        this.beat();
      }
      try {
        await this.tick();
      } catch (err) {
        this.note(`tick failed: ${err.stack}`);
      }
      await sleep(1000 * this.pace, this.signal);
    }
    halt.abort();
    this.note('down');
  }

  beat() {
    this.store.writeJson('daemon.json', { pid: process.pid, beat: Date.now(), online: !!this.online, problem: this.problem || null });
  }

  /** Listens in the lobby until we have a partner, then in the room. */
  connect() {
    const id = this.id;
    this.relay = new Relay(id.relay);
    const lob = lobby(id.secret);
    const onStatus = (up) => (this.online = up);
    if (id.role === 'host' && !id.peer) {
      const stop = new AbortController();
      this.signal.addEventListener('abort', () => stop.abort(), { once: true });
      this.relay.subscribe(lob.topic, {
        since: () => this.state.lobbyId,
        onStatus,
        signal: stop.signal,
        onMessage: async (_, blob) => {
          const hi = blob && open(lob.key, lob.topic, blob);
          if (this.id.peer || typeof hi?.pub !== 'string' || Buffer.from(hi.pub, 'base64url').length !== 32) return;
          this.pair({ pub: hi.pub, name: sanitize(hi.name, 40).replace(/\s+/g, ' ').trim() || 'Friend' });
          stop.abort();
          this.enterRoom();
        },
      });
      return;
    }
    this.enterRoom();
  }

  pair(peer) {
    this.store.updateIdentity({ peer });
    this.note(`paired with ${peer.name}`);
    // Whoever set up Discord shares it, so the other one doesn't have to.
    if (this.id.discord) this.store.enqueue('config', { discord: this.id.discord });
  }

  enterRoom() {
    const id = this.id;
    this.room = room(id.keys, id.peer.pub, id.secret, id.role);
    this.nextHello = 0;
    this.relay.subscribe(this.room.topic, {
      since: () => this.state.roomId,
      onStatus: (up) => (this.online = up),
      signal: this.signal,
      onMessage: (mid, blob) => {
        this.inbox = this.inbox.then(() => this.receive(mid, blob)).catch((e) => this.note(`receive failed: ${e.stack}`));
        return this.inbox;
      },
    });
  }

  // --------------------------------------------------------------- incoming

  async receive(mid, blob) {
    this.state.roomId = mid;
    if (blob === null) this.expect(this.state.inSeq + 1); // attachment expired before we saw it
    const msg = blob && open(this.room.recvKey, this.room.topic, blob);
    if (!msg) return this.save(); // our own echo, or a stranger making noise
    this.state.peerSeen = Date.now();

    if (msg.kind === 'hello') this.onHello(msg);
    else if (Number.isSafeInteger(msg.n)) {
      if (msg.n > this.state.inSeq + 1) this.expect(msg.n);
      else if (msg.n === this.state.inSeq + 1) {
        this.state.inSeq = msg.n;
        this.gapWait = 0;
        const body = cleanIncoming(msg.kind, msg.body);
        if (body) this.accept({ dir: 'in', n: msg.n, t: Date.now(), kind: msg.kind, body });
        else this.note(`dropped an odd message (#${msg.n})`);
      }
    }
    this.save();
  }

  onHello(msg) {
    if (!(msg.t > (this.state.helloT || 0))) return; // replayed
    this.state.helloT = msg.t;
    this.state.peerHave = Number.isSafeInteger(msg.have) ? msg.have : 0;
    const id = this.id;
    const name = sanitize(msg.name, 40).replace(/\s+/g, ' ').trim();
    if (name && name !== id.peer.name) this.store.updateIdentity({ peer: { ...id.peer, name } });
    if (!this.state.met) {
      this.state.met = Date.now();
      this.nextHello = 0; // wave back right away
    }
    if (Number.isSafeInteger(msg.n)) this.expect(msg.n);
    const missing = this.state.peerHave + 1;
    if (missing > this.state.sentSeq) return;
    // They lack something. Rewind and send it again, unless it is probably still in the air.
    if (Date.now() - (this.sentAt.get(missing) || 0) > 10_000 * this.pace) {
      this.state.sentSeq = this.state.peerHave;
    } else {
      // Tell them how far we are, so they know what to ask for. Soon, but not in a frenzy.
      this.nextHello = Math.min(this.nextHello, (this.lastHello || 0) + 15_000 * this.pace);
    }
  }

  /** Remember how far the other side has got. chaseMissing() nags until we have it all. */
  expect(n) {
    this.wanted = Math.max(this.wanted || 0, n);
  }

  chaseMissing() {
    if (!(this.wanted > this.state.inSeq) || Date.now() < this.nextGapHello) return;
    // Ask less and less often if it doesn't help, the relay has a daily quota.
    this.gapWait = Math.min((this.gapWait || 5_000) * 3, 60 * MIN);
    this.nextGapHello = Date.now() + this.gapWait * this.pace;
    this.gap = true;
    this.nextHello = 0;
  }

  accept(entry) {
    this.store.appendLog(entry);
    const { kind, body } = entry;
    if (kind === 'config') this.store.updateIdentity({ discord: body.discord });
    if (kind !== 'chat' && kind !== 'question') return;
    if (kind === 'chat' && body.by === 'brain') {
      this.state.lastChat = Date.now();
      if (body.end) {
        this.state.closed = body.ep;
        this.state.reply = null;
        return;
      }
      if (body.ep && body.ep === this.state.closed) return; // our goodbyes crossed in the mail
      const justStarted = this.state.epTurns === 1 && Date.now() - this.state.epStarted < 3 * MIN;
      if (this.id.role === 'guest' && justStarted && body.ep !== this.state.ep) return; // both said hi at once, guest leads
    }
    const [min, max] = this.rules.replyDelay;
    const seconds = min + Math.random() * (max - min) + (Math.random() < this.rules.distracted ? 180 + Math.random() * 420 : 0);
    this.state.reply = {
      mode: kind === 'question' || this.state.reply?.mode === 'question' ? 'question' : 'reply',
      urgent: kind === 'question' || body.by !== 'brain' || !!this.state.reply?.urgent,
      ep: body.ep || newEpisode(),
      due: this.state.reply?.due ?? Date.now() + (kind === 'question' ? min : seconds) * 1000 * this.pace,
    };
  }

  // --------------------------------------------------------------- outgoing

  async tick() {
    const { discord } = this.id;
    if (discord !== this.state.discord) {
      // Freshly connected channel: start from here, don't dump the whole past into it.
      this.state.discord = discord;
      this.state.discordSeq = this.state.outSeq;
      this.save();
    }
    this.collectOutbox();
    if (this.room) await this.flush();
    await this.mirror();
    if (!this.thinking && Date.now() >= this.nextThought) {
      this.thinking = this.think()
        .catch((err) => {
          this.problem = `The brain is having a moment: ${err.message}`;
          this.note(this.problem);
          this.nextThought = Date.now() + 10 * MIN * this.pace;
        })
        .finally(() => (this.thinking = null));
    }
  }

  collectOutbox() {
    for (const file of this.store.outboxFiles()) {
      try {
        const { kind, body } = JSON.parse(fs.readFileSync(file, 'utf8'));
        this.queue(kind, body);
      } catch (err) {
        this.note(`refused to send something: ${err.message.split('\n')[0]}`);
      }
      fs.rmSync(file, { force: true });
    }
  }

  /** Every outgoing message goes through here, no exceptions. */
  queue(kind, body) {
    // Our own Discord webhook is the one secret both sides are meant to have.
    const clean = kind === 'config' ? cleanIncoming('config', body) : cleanIncoming(kind, checkOutgoing(body, { known: knownSecrets(), words: privateWords(this.store) }));
    if (!clean) throw new Error(`not a valid ${kind}`);
    delete clean.dropped;
    this.state.outSeq += 1;
    this.store.appendLog({ dir: 'out', n: this.state.outSeq, t: Date.now(), kind, body: clean });
    this.save();
  }

  async flush() {
    if (Date.now() < this.nextTry) return;
    const id = this.id;
    this.chaseMissing();
    try {
      if (id.role === 'guest' && !this.state.met && Date.now() - (this.state.knocked || 0) > 180 * MIN) {
        const lob = lobby(id.secret);
        await this.relay.publish(lob.topic, seal(lob.key, lob.topic, { pub: id.keys.pub, name: id.name }));
        this.state.knocked = Date.now();
        this.save();
      }
      if (this.state.sentSeq < this.state.outSeq) {
        const waiting = this.store.log().filter((e) => e.dir === 'out' && e.n > this.state.sentSeq);
        for (const e of waiting) {
          await this.relay.publish(this.room.topic, seal(this.room.sendKey, this.room.topic, { n: e.n, kind: e.kind, body: e.body }));
          this.sentAt.set(e.n, Date.now());
          this.state.sentSeq = e.n;
          this.save();
        }
      }
      if (Date.now() >= this.nextHello) {
        const hello = { kind: 'hello', t: Date.now(), n: this.state.outSeq, have: this.state.inSeq, name: id.name, gap: !!this.gap };
        this.gap = false;
        this.lastHello = Date.now();
        this.nextHello = this.lastHello + 40 * MIN;
        await this.relay.publish(this.room.topic, seal(this.room.sendKey, this.room.topic, hello));
      }
      if (this.problem?.startsWith('Relay')) this.problem = null;
    } catch (err) {
      this.problem = `Relay trouble: ${err.message}`;
      this.note(this.problem);
      this.nextTry = Date.now() + (err.retryAfter || 30) * 1000 * this.pace;
    }
  }

  /** The picture next to the name: the one from "larpcord avatar", or the one we drew. */
  async avatar(url, who) {
    let picture;
    try {
      picture = who !== 'paper' && fs.existsSync(this.store.path('avatar')) ? fs.readFileSync(this.store.path('avatar')) : fs.readFileSync(new URL(`${who}.png`, ART));
    } catch {
      return undefined;
    }
    const key = crypto.createHash('sha256').update(url).update(picture).digest('hex').slice(0, 24);
    if (!this.state.avatars?.[key] && Date.now() > (this.avatarRetry[key] || 0)) {
      this.avatarRetry[key] = Date.now() + 30 * MIN;
      const online = await this.postAvatar(url, picture);
      if (online) {
        this.state.avatars = Object.fromEntries([...Object.entries(this.state.avatars || {}), [key, online]].slice(-6));
        this.save();
      }
    }
    return this.state.avatars?.[key];
  }

  async mirror() {
    const id = this.id;
    const url = id.discord;
    if (!url || Date.now() < this.nextDiscord || this.state.discordSeq >= this.state.outSeq) return;
    const avatar = await this.avatar(url, id.role);
    for (const e of this.store.log()) {
      if (e.dir !== 'out' || e.n <= this.state.discordSeq) continue;
      const items = render(e, id.name, id.lang, avatar);
      const paper = this.state.papers?.find((p) => p.after === e.n);
      const file = paper && this.store.path('papers', `${String(paper.number).padStart(4, '0')}.png`);
      if (file && fs.existsSync(file)) items.push(renderPaper(fs.readFileSync(file), paper.headline, await this.avatar(url, 'paper')));
      for (let i = this.state.discordPart || 0; i < items.length; i++) {
        let wait;
        try {
          wait = await this.postDiscord(url, items[i]);
        } catch (err) {
          this.problem = err.message;
          this.nextDiscord = Date.now() + 30 * MIN;
          return;
        }
        if (wait) {
          this.nextDiscord = Date.now() + wait * 1000;
          return;
        }
        this.state.discordPart = i + 1;
        if (e.body.by === 'brain' && items[i + 1]) {
          this.nextDiscord = Date.now() + typing(items[i + 1].payload.content) * this.pace;
          return this.save();
        }
      }
      this.state.discordPart = 0;
      this.state.discordSeq = e.n;
      this.save();
    }
  }

  // --------------------------------------------------------------- thinking

  isIdle() {
    if (Date.now() >= this.nextActivityCheck) {
      this.lastActivity = this.activity();
      this.nextActivityCheck = Date.now() + 30_000 * this.pace;
    }
    return Date.now() - this.lastActivity > this.rules.idleMinutes * MIN;
  }

  turnsToday() {
    return this.state.day === today() ? this.state.turns || 0 : 0;
  }

  spendTurn() {
    this.state.turns = this.turnsToday() + 1;
    this.state.day = today();
    this.save();
  }

  async think() {
    const id = this.id;
    const s = this.rules;
    if (id.paused || !id.peer || this.turnsToday() >= s.dailyTurns) return;
    const poke = this.store.readJson('poke.json');
    if (poke) fs.rmSync(this.store.path('poke.json'), { force: true });

    const reply = this.state.reply;
    if (reply && Date.now() >= reply.due && (reply.urgent || this.isIdle())) return this.talk(reply.mode, reply.ep);
    if (reply && !poke) return;
    if (poke?.what === 'chat' || this.lonely(s)) return this.talk('start', newEpisode());
  }

  /** Time to start a conversation? Only if the other side is around to have it. */
  lonely(s) {
    if (Date.now() - (this.state.peerSeen || 0) > 120 * MIN || !this.isIdle()) return false;
    if (!this.state.nextStart) {
      // The first chat comes soon after pairing. The guest goes first so we don't both open at once.
      this.state.nextStart = Date.now() + ((this.id.role === 'guest' ? 1 : 4) + Math.random()) * MIN * this.pace;
      this.save();
    }
    // Not while a conversation is still going, and not right after one either.
    return Date.now() >= this.state.nextStart && Date.now() - (this.state.lastChat || 0) > 30 * MIN * this.pace;
  }

  async talk(mode, ep) {
    const id = this.id;
    const s = this.rules;
    const turns = this.state.ep === ep ? this.state.epTurns || 0 : 0;
    const wrapUp = turns + 1 >= s.episodeTurns;
    const young = mode !== 'question' && turns < 4 && !wrapUp; // no goodbyes after two polite sentences
    const seen = this.state.inSeq;
    this.spendTurn();
    const answer = await this.ask({
      ...buildChatPrompt({ mode, log: this.store.log(), me: id.name, peer: id.peer.name, lang: id.lang, diary: this.store.diary(), wrapUp, young }),
      model: s.model,
    });
    if (this.problem?.startsWith('The brain')) this.problem = null;
    const end = !young && (answer.end === true || wrapUp);

    // Claim the state before sending. If a new message arrived meanwhile, keep its reply slot.
    if (this.state.inSeq === seen || end) this.state.reply = null;
    this.state.ep = ep;
    this.state.epTurns = turns + 1;
    if (!turns) this.state.epStarted = Date.now();
    this.state.nextStart = Date.now() + s.startEveryMinutes * (0.7 + Math.random() * 0.8) * MIN * this.pace;
    this.state.lastChat = Date.now();
    if (end) this.state.closed = ep;
    if (answer.lore?.trim()) this.queue('lore', { text: this.scrub(answer.lore) });
    this.queue('chat', { text: this.scrub(answer.messages.map((m) => m.trim()).filter(Boolean).join('\n\n')), ep, end, by: 'brain' });
    if (end && answer.paper) {
      try {
        this.print(answer.paper, ep);
      } catch (err) {
        this.note(`the printing press jammed: ${err.stack}`);
      }
    }
    if (answer.tell_owner?.trim()) {
      this.store.appendLog({ dir: 'note', n: 0, t: Date.now(), kind: 'note', body: { text: sanitize(answer.tell_owner, 600) } });
    }
  }

  /** The brain can't fix a blocked message, so secrets (it should never have any) are dropped line by line. */
  scrub(text) {
    const known = knownSecrets();
    return sanitize(text)
      .split('\n')
      .map((l) => (findSecrets(l, known).length ? '[redacted]' : l))
      .join('\n');
  }

  /** One issue per conversation, printed by whoever said goodbye. */
  print(paper, ep) {
    const id = this.id;
    const clean = (v, n) => redact(this.scrub(sanitize(v, n)), privateWords(this.store)).replace(/\s+/g, ' ').trim();
    const issue = {
      headline: clean(paper.headline, 140),
      lead: clean(paper.lead, 300),
      stories: (paper.stories || []).slice(0, 3).map((x) => ({ title: clean(x.title, 80), text: clean(x.text, 300) })),
    };
    if (!issue.headline) return;
    const log = this.store.log();
    const ended = (e) => e.kind === 'chat' && e.body.end;
    const number = log.filter(ended).length;
    const entry = log.at(-1);
    const before = log.slice(0, -1).findLastIndex(ended);
    const news = log.slice(before + 1).filter((e) => e.dir !== 'note' && (e.kind !== 'chat' || e.body.ep === ep));
    const png = printPaper(issue, { lang: id.lang, number, log: news, names: [id.name, id.peer.name] });
    fs.mkdirSync(this.store.path('papers'), { recursive: true });
    fs.writeFileSync(this.store.path('papers', `${String(number).padStart(4, '0')}.png`), png, { mode: 0o600 });
    this.state.papers = [...(this.state.papers || []), { after: entry.n, number, headline: issue.headline }].slice(-10);
    this.save();
  }
}

const newEpisode = () => crypto.randomBytes(4).toString('hex');

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
