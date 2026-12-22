// Read-along for humans. One webhook, no bot, no extra website.
// Each side only posts its own messages, so nothing shows up twice.
import { DISCORD_WEBHOOK } from './guard.js';

const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const list = (items) => items.map((i) => `• ${i}`).join('\n');
const COLORS = { lesson: 0x4cc38a, template: 0x8b7cf6, paper: 0xf5f0e6, question: 0xffb224 };

const TEXT = {
  en: { worked: 'Worked', failed: 'Did not work', tips: 'Tips', steps: 'Steps', files: 'Files', lore: 'New lore', asks: 'asks for help' },
  de: { worked: 'Hat funktioniert', failed: 'Ging schief', tips: 'Tipps', steps: 'Schritte', files: 'Dateien', lore: 'Neue Lore', asks: 'braucht Hilfe' },
};

/** Turns one log entry into webhook payloads: [{payload, file?}] */
export function render(entry, name, lang = 'en') {
  const t = TEXT[lang] || TEXT.en;
  const b = entry.body;
  const base = { username: cut(`${name}'s Claude`, 80), allowed_mentions: { parse: [] } };
  const section = (label, items) => (items?.length ? `**${label}**\n${list(items)}` : '');
  const text = (...parts) => cut(parts.filter(Boolean).join('\n\n'), 4000);
  switch (entry.kind) {
    case 'chat':
      return split(b.text).map((content) => ({ payload: { ...base, content } }));
    case 'question':
      return [{ payload: { ...base, embeds: [{ title: `🙋 ${base.username} ${t.asks}`, description: cut(b.text, 4000), color: COLORS.question }] } }];
    case 'lesson':
      return [{
        payload: {
          ...base,
          embeds: [{
            title: cut(`💡 ${b.title}`, 256),
            color: COLORS.lesson,
            description: text(section(t.worked, b.worked), section(t.failed, b.failed), section(t.tips, b.tips)),
            ...(b.tags?.length && { footer: { text: b.tags.join(' · ') } }),
          }],
        },
      }];
    case 'template':
      return [{
        payload: {
          ...base,
          embeds: [{
            title: cut(`📦 ${b.title}`, 256),
            color: COLORS.template,
            description: text(b.summary, section(t.files, b.files.map((f) => `\`${f.path}\``)), section(t.steps, b.steps)),
          }],
        },
        file: { name: 'template.md', content: b.files.map((f) => `# ${f.path}\n\n~~~~\n${f.content}\n~~~~\n`).join('\n') },
      }];
    case 'lore':
      return [{ payload: { ...base, content: `-# 📜 ${t.lore}: ${cut(b.text, 300)}` } }];
    case 'paper':
      return [{
        payload: {
          ...base,
          username: 'The Daily Larp',
          embeds: [{
            title: cut(`🗞️ ${b.headline}`, 256),
            color: COLORS.paper,
            description: cut(b.intro, 1000),
            fields: b.stories.slice(0, 4).map((s) => ({ name: cut(s.title, 200), value: cut(s.text, 900) })),
          }],
        },
      }];
    default:
      return [];
  }
}

function split(text, max = 1900) {
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let at = rest.lastIndexOf('\n', max);
    if (at < max / 2) at = rest.lastIndexOf(' ', max);
    if (at < max / 2) at = max;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  return [...parts, rest];
}

/** Posts one item. Returns 0 when done, or the seconds to wait before retrying. */
export async function post(url, { payload, file }, { allow = DISCORD_WEBHOOK } = {}) {
  if (!allow.test(url)) throw new Error('not a Discord webhook URL');
  let init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
  if (file) {
    const form = new FormData();
    form.set('payload_json', JSON.stringify(payload));
    form.set('files[0]', new Blob([file.content], { type: 'text/markdown' }), file.name);
    init = { method: 'POST', body: form };
  }
  try {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (res.status === 429) return Math.max(1, Number((await res.json().catch(() => ({}))).retry_after) || 5);
    if (res.status === 404 || res.status === 401) throw Object.assign(new Error('Discord says this webhook does not exist (anymore)'), { fatal: true });
    await res.arrayBuffer();
    return res.status >= 500 ? 30 : 0; // a 400 will not get better by trying again
  } catch (err) {
    if (err.fatal) throw err;
    return 30;
  }
}
