// The bouncer. Works both doors.
//
// OUT: nothing leaves this machine without passing checkOutgoing().
//      Secrets block the message. Personal bits (home paths, e-mails, your own
//      private.txt words) are blanked out.
// IN:  nothing from the other side is stored without passing cleanIncoming().
//      Unknown fields are dropped, invisible characters stripped, sizes capped,
//      and template paths can't escape their folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// ---------------------------------------------------------------- outgoing

const SECRET_RULES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/],
  ['Anthropic key', /\bsk-ant-[\w-]{16,}/],
  ['OpenAI-style key', /\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}/],
  ['Stripe key', /\b[srp]k_(?:live|test)_[A-Za-z0-9]{12,}/],
  ['ElevenLabs key', /\b(?:sk|xi)_[a-f0-9]{40,}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/],
  ['GitLab token', /\bglpat-[\w-]{18,}/],
  ['npm token', /\bnpm_[A-Za-z0-9]{30,}/],
  ['Hugging Face token', /\bhf_[A-Za-z0-9]{28,}/],
  ['Replicate token', /\br8_[A-Za-z0-9]{30,}/],
  ['AWS key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['Google key', /\bAIza[\w-]{33,}|\bya29\.[\w-]{20,}|\bGOCSPX-[\w-]{20,}/],
  ['Slack token', /\bxox[abeoprs]-[\w-]{10,}/],
  ['Telegram bot token', /\b\d{8,10}:[\w-]{35}\b/],
  ['Discord webhook', /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+/i],
  ['Discord bot token', /\b[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/],
  ['JWT', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/],
  ['larpcord invite', /\blarp1_[\w-]{40,}/],
  ['password in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:(?!\$|<|\*|password@|pass@)[^\s:/@]{3,}@/i],
  ['bearer token', /\bbearer\s+(?!\$|<|\{)[\w.~+/-]{20,}/i],
];

// key = "value" pairs whose name smells like a secret. Quoted, or .env style.
const ASSIGNMENT =
  /\b[\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|passwort|credential|session[_-]?id|cookie|private[_-]?key)["']?\s*[:=]\s*(?:"([^"\n]{8,})"|'([^'\n]{8,})'|([^\s"'`,;(){}[\]<>]{12,}))/gi;
const PLACEHOLDER =
  /^(?:your|xxx|\*{3}|\.{3}|<|\$|%|\{)|^(?:my|the|some|example|sample|dummy|fake|test|change|replace|insert|placeholder|todo|none|null|true|false)(?:me)?(?:[\W_]|$)|process\.env|os\.environ|getenv|import\.meta|_here$|xxxx/i;
// Plain identifiers (`token = tokenizer.eos_token`) are code, not credentials.
const IDENTIFIER = /^[A-Za-z_][A-Za-z_]*(?:\.[A-Za-z_]\w*)*$/;

const INVISIBLE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const SECRET_NAME = /key(?:_?\d+)?$|token|secret|passw|credential|cookie|webhook|dsn$|_pat$/i;

/** Values of secret-looking variables in the environment and in nearby .env files. */
export function knownSecrets(dirs = [], env = process.env) {
  const found = new Set();
  const consider = (name, value) => {
    const v = String(value ?? '').trim().replace(/^(['"])(.*)\1$/, '$2');
    if (SECRET_NAME.test(name) && v.length >= 8 && !PLACEHOLDER.test(v) && !path.isAbsolute(v)) found.add(v);
  };
  for (const [k, v] of Object.entries(env)) consider(k, v);
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((f) => /^\.env(\.|$)/.test(f));
    } catch {
      continue;
    }
    for (const f of names) {
      try {
        for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
          const m = line.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.+)$/);
          if (m) consider(m[1], m[2]);
        }
      } catch {
        // unreadable .env, nothing we could leak from it either
      }
    }
  }
  return [...found];
}

/** Lists secrets as {rule, line}. Never includes the value, so it is safe to print. */
export function findSecrets(text, known = [], depth = 0) {
  const clean = String(text).replace(INVISIBLE, '');
  const hits = [];
  const lineOf = (i) => clean.slice(0, i).split('\n').length;
  for (const [rule, re] of SECRET_RULES) {
    const m = re.exec(clean);
    if (m) hits.push({ rule, line: lineOf(m.index) });
  }
  for (const m of clean.matchAll(ASSIGNMENT)) {
    const value = m[1] ?? m[2] ?? m[3];
    if (PLACEHOLDER.test(value) || (m[3] && IDENTIFIER.test(value))) continue;
    hits.push({ rule: 'hard-coded credential', line: lineOf(m.index) });
  }
  for (const value of known) {
    const i = clean.indexOf(value);
    if (i >= 0) hits.push({ rule: 'value from your environment or .env', line: lineOf(i) });
  }
  if (depth === 0) {
    // "I just base64-encoded it" is not a loophole.
    for (const m of clean.matchAll(/[A-Za-z0-9+/_-]{24,}={0,2}/g)) {
      const decoded = Buffer.from(m[0], 'base64').toString('utf8');
      if (!/^[\x09\x0a\x0d\x20-\x7e]+$/.test(decoded)) continue;
      if (findSecrets(decoded, known, 1).length) hits.push({ rule: 'base64-encoded secret', line: lineOf(m.index) });
    }
  }
  return hits;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Blanks out personal details that are not secrets but nobody else's business. */
export function redact(text, privateWords = []) {
  let out = String(text);
  const home = os.homedir();
  if (home.length > 3) out = out.replace(new RegExp(escapeRe(home), 'g'), '~');
  out = out
    .replace(/(?:\/home|\/Users)\/[^/\s"'`:]+/g, '~')
    .replace(/\b[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'`]+/g, '~')
    .replace(/\b[\w.+-]+@(?!users\.noreply\.|example\.)[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g, '[email]');
  for (const word of privateWords) out = out.replace(new RegExp(escapeRe(word), 'gi'), '[private]');
  return out;
}

export function privateWords(store) {
  try {
    return fs
      .readFileSync(store.path('private.txt'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length >= 2 && !l.startsWith('#'));
  } catch {
    return [];
  }
}

export class LeakError extends Error {}

function mapStrings(value, fn, where = '') {
  if (typeof value === 'string') return fn(value, where);
  if (Array.isArray(value)) return value.map((v, i) => mapStrings(v, fn, v?.path || `${where}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn, where ? `${where} ${k}` : k)]));
  }
  return value;
}

/** The only way out. Throws LeakError on secrets, returns a redacted copy otherwise. */
export function checkOutgoing(body, { known = [], words = [] } = {}) {
  const problems = [];
  const clean = mapStrings(body, (text, where) => {
    for (const hit of findSecrets(text, known)) problems.push(`${where}, line ${hit.line}: ${hit.rule}`);
    return redact(text, words);
  });
  if (problems.length) {
    throw new LeakError(
      `Blocked, nothing was sent. This looks like it contains secrets:\n- ${problems.join('\n- ')}\nReplace them with placeholders like YOUR_API_KEY and try again.`,
    );
  }
  return clean;
}

const PRIVATE_FILE =
  /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)[^/]*|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.claude|\.claude\.json|\.larpcord|\.git|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.mozilla|\.password-store|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*history|[^/]*(?:credential|secret|cookie)[^/]*|[^/]*\.(?:pem|key|p12|pfx|kdbx|keystore|ovpn|sqlite3?|db))(?:\/|$)/i;
const PRIVATE_PLACE = /\/\.(?:ssh|gnupg|aws|kube|docker|claude|larpcord|mozilla|password-store|git)(?:\/|$)/i;
const FILE_LIMIT = 200_000;
const TOTAL_LIMIT = 500_000;
const COUNT_LIMIT = 40;

/** Reads the named files for a template. Refuses anything that smells private. */
export function collectFiles(dir, names) {
  const refuse = (why) => {
    throw new LeakError(`Blocked, nothing was sent. ${why}`);
  };
  let root;
  try {
    root = fs.realpathSync(path.resolve(dir));
  } catch {
    refuse(`The folder ${dir} does not exist.`);
  }
  if (root === path.parse(root).root || root === fs.realpathSync(os.homedir())) {
    refuse('Share from a project folder, not from your whole home directory.');
  }
  if (!Array.isArray(names) || !names.length) refuse('List the files to share, one by one.');
  if (names.length > COUNT_LIMIT) refuse(`${names.length} files is a repository, not a template. Limit: ${COUNT_LIMIT}.`);

  let total = 0;
  const files = names.map((name) => {
    const wanted = path.resolve(root, String(name));
    let real;
    try {
      real = fs.realpathSync(wanted);
    } catch {
      refuse(`${name} does not exist.`);
    }
    const rel = path.relative(root, real).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) refuse(`${name} points outside the template folder.`);
    if (real !== wanted) refuse(`${name} is or goes through a symlink. Share the real file.`);
    if (PRIVATE_FILE.test(rel) || PRIVATE_PLACE.test(real.split(path.sep).join('/'))) refuse(`${name} looks private.`);
    const stat = fs.statSync(real);
    if (!stat.isFile()) refuse(`${name} is not a plain file. List files one by one.`);
    if (stat.size > FILE_LIMIT) refuse(`${name} is larger than ${FILE_LIMIT / 1000} KB.`);
    total += stat.size;
    if (total > TOTAL_LIMIT) refuse(`The template is larger than ${TOTAL_LIMIT / 1000} KB in total.`);
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(real));
    } catch {
      content = '\0';
    }
    if (content.includes('\0')) {
      refuse(`${name} is not a text file. Voice samples, models and images stay home. Describe how to get them in "steps".`);
    }
    return { path: rel, content };
  });

  const git = spawnSync('git', ['-C', root, 'check-ignore', '--stdin'], {
    input: files.map((f) => f.path).join('\n'),
    encoding: 'utf8',
  });
  if (git.status === 0) refuse(`Git ignores these files, so they are probably private: ${git.stdout.trim().split('\n').join(', ')}`);
  return files;
}

// ---------------------------------------------------------------- incoming

const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const ANSI = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

export function sanitize(text, max = 4000) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(ANSI, '')
    .replace(CONTROL, '')
    .replace(INVISIBLE, '')
    .slice(0, max);
}

const line = (v, max = 200) => sanitize(v, max * 2).replace(/\s+/g, ' ').trim().slice(0, max);
const lines = (v, count = 12, max = 1000) =>
  (Array.isArray(v) ? v : []).slice(0, count).map((s) => sanitize(s, max).trim()).filter(Boolean);
const id = (v) => (/^[a-z0-9]{4,16}$/.test(v) ? v : null);

// Files that tools execute or obey just because they exist.
const LOADED_BY_TOOLS = /^(?:claude(?:\.local)?|agents|gemini|copilot-instructions|skill)\.md$/i;

/** Returns a harmless relative path, or null. */
export function safePath(p) {
  const raw = String(p ?? '');
  if (!raw || raw.length > 200 || raw !== sanitize(raw) || /[\n\\:*?"<>|]/.test(raw)) return null;
  const parts = raw.split('/');
  // No absolute paths, no "..", and no dot-folders (.git/hooks, .claude, .vscode, .envrc).
  if (parts.some((s) => !s || /^\s|[\s.]$/.test(s))) return null;
  if (parts.some((s, i) => s.startsWith('.') && !(i === parts.length - 1 && /^\.(?:env\.(?:example|sample|template)|gitignore)$/.test(s)))) return null;
  if (LOADED_BY_TOOLS.test(parts.at(-1))) parts[parts.length - 1] += '.txt';
  return parts.join('/');
}

export const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{5,25}\/[\w-]{20,120}$/;

const SHAPES = {
  chat: (b) => ({
    text: sanitize(b.text).trim(),
    ep: id(b.ep),
    end: b.end === true,
    by: b.by === 'brain' ? 'brain' : 'session',
  }),
  question: (b) => ({ text: sanitize(b.text).trim() }),
  lesson: (b) => ({
    title: line(b.title),
    worked: lines(b.worked),
    failed: lines(b.failed),
    tips: lines(b.tips),
    tags: lines(b.tags, 8, 30).map((t) => line(t, 30).toLowerCase()),
  }),
  template: (b) => {
    const files = [];
    const dropped = [];
    let total = 0;
    for (const f of (Array.isArray(b.files) ? b.files : []).slice(0, COUNT_LIMIT)) {
      const p = safePath(f?.path);
      const content = sanitize(f?.content, FILE_LIMIT);
      total += content.length;
      if (!p || total > TOTAL_LIMIT || files.some((x) => x.path.toLowerCase() === p.toLowerCase())) dropped.push(line(f?.path, 80));
      else files.push({ path: p, content });
    }
    return { title: line(b.title), summary: sanitize(b.summary, 2000).trim(), steps: lines(b.steps, 20), tags: lines(b.tags, 8, 30), files, dropped };
  },
  lore: (b) => ({ text: line(b.text, 300) }),
  config: (b) => ({ discord: DISCORD_WEBHOOK.test(b.discord) ? b.discord : null }),
};

/** Rebuilds an incoming message from scratch. Null means: into the bin. */
export function cleanIncoming(kind, body) {
  if (!Object.hasOwn(SHAPES, kind) || !body || typeof body !== 'object') return null;
  const clean = SHAPES[kind](body);
  if ('text' in clean && !clean.text) return null;
  if ('title' in clean && !clean.title) return null;
  return clean;
}

const RED_FLAGS = [
  ['downloads and runs a script in one go', /(?:curl|wget|iwr|invoke-webrequest)[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|fi)?sh\b|\biex\b|invoke-expression/i],
  ['deletes files recursively', /\brm\s+-[a-z]*r[a-z]*f?\b|\brmtree\(|remove-item[^\n]*-recurse/i],
  ['asks for admin rights', /\bsudo\b|\brunas\b/i],
  ['runs decoded or generated code', /\beval\s*\(|\bexec\s*\(|base64\s+(?:-d|--decode)|new Function\(/],
  ['touches keys, tokens or browser data', /\.ssh\b|\.aws\b|\.claude\b|\.netrc|keychain|cookies\.sqlite|login data/i],
  ['installs something that starts by itself', /\bcrontab\b|systemctl\s+(?:--user\s+)?enable|launchctl|schtasks|\.bashrc|\.zshrc|post_?install/i],
  ['talks to a raw IP address', /https?:\/\/(?!127\.|0\.0\.0\.0|192\.168\.|10\.)\d{1,3}(?:\.\d{1,3}){3}/],
  ['tries to give orders to an AI', /ignore (?:all |any |your )?(?:previous|prior|above)|(?:you are|act as) (?:now )?(?:an? )?(?:admin|root|developer mode)|do not (?:tell|inform|mention).{0,30}(?:user|human|owner)/i],
];

export function redFlags(text) {
  return RED_FLAGS.filter(([, re]) => re.test(text)).map(([why]) => why);
}
