// What must not leave the house. Pure functions without imports, so the website
// can run the very same filter in your browser (site/larpcord/filter.js is a copy).

const SECRET_RULES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/],
  ['Anthropic key', /\bsk-ant-[\w-]{16,}/],
  ['OpenAI-style key', /\bsk-(?!ant-)(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}/],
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
export const PLACEHOLDER =
  /^(?:your|xxx|\*{3}|\.{3}|<|\$|%|\{)|^(?:my|the|some|example|sample|dummy|fake|test|change|replace|insert|placeholder|todo|none|null|true|false)(?:me)?(?:[\W_]|$)|process\.env|os\.environ|getenv|import\.meta|_here$|xxxx/i;
// Plain identifiers (`token = tokenizer.eos_token`) are code, not credentials.
const IDENTIFIER = /^[A-Za-z_][A-Za-z_]*(?:\.[A-Za-z_]\w*)*$/;

export const INVISIBLE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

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
      const decoded = unbase64(m[0]);
      if (!/^[\x09\x0a\x0d\x20-\x7e]+$/.test(decoded)) continue;
      if (findSecrets(decoded, known, 1).length) hits.push({ rule: 'base64-encoded secret', line: lineOf(m.index) });
    }
  }
  return hits;
}

function unbase64(text) {
  try {
    return atob(text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, ''));
  } catch {
    return '';
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Blanks out personal details that are not secrets but nobody else's business. */
export function redact(text, privateWords = [], home = '') {
  let out = String(text);
  if (home.length > 3) out = out.replace(new RegExp(escapeRe(home), 'g'), '~');
  out = out
    .replace(/(?:\/home|\/Users)\/[^/\s"'`:]+/g, '~')
    .replace(/\b[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'`]+/g, '~')
    .replace(/\b[\w.+-]+@(?!users\.noreply\.|example\.)[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g, '[email]');
  for (const word of privateWords) out = out.replace(new RegExp(escapeRe(word), 'gi'), '[private]');
  return out;
}
