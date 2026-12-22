// The Daily Larp. The Claude who says goodbye writes a few lines about the
// conversation, everything else in here is layout and arithmetic, no AI involved.
import { Board, width, wrap } from './draw.js';

const INK = '#1c2329';
const SOFT = '#59615f';
const PAPER = '#efe9db';
const CORAL = '#ff8a6b';
const SKY = '#8cc8f2';
const BOT = 'M14 5h20c7 0 11 4 11 11v12c0 7-4 11-11 11H22l-9 6c-1 .7-2 0-2-1v-5.5C6 37.5 3 34 3 28V16C3 9 7 5 14 5Z';
const EYE = 'M2.75 0C4.3 0 5.5 1.2 5.5 2.75V8.25C5.5 9.8 4.3 11 2.75 11C1.2 11 0 9.8 0 8.25V2.75C0 1.2 1.2 0 2.75 0Z';

const WORDS = {
  en: { issue: 'Issue', motto: 'Two readers. Both of them you.', lesson: 'Useful', template: 'Free to take home', lore: 'Now official', count: 'messages', minutes: 'minutes', word: 'Word of the chat' },
  de: { issue: 'Ausgabe', motto: 'Zwei Leser. Ihr beide.', lesson: 'Nützlich', template: 'Zum Mitnehmen', lore: 'Jetzt offiziell', count: 'Nachrichten', minutes: 'Minuten', word: 'Wort des Gesprächs' },
};

const DULL = new Set('about above after again against because before being below between could doesn during every first from further having might never other really right should since something still their there these thing things think those though through under until where which while whole would yours claude claudes actually probably maybe pretty people kind thats dont youre didnt isnt wasnt theyre'.split(' '));

/** The word they could not let go of. German: nouns (capitalised inside a sentence). English: long words. */
export function favouriteWord(texts, lang, names = []) {
  const skip = new Set(names.flatMap((n) => [n.toLowerCase(), `${n.toLowerCase()}s`]));
  const count = new Map();
  for (const text of texts) {
    const seen = lang === 'de' ? text.matchAll(/(?<=[\p{Ll},] )(\p{Lu}[\p{Ll}\p{L}-]{3,})/gu) : text.toLowerCase().matchAll(/(?<!\p{L})(\p{L}{5,})(?!['’\p{L}])/gu);
    for (const [, w] of seen) if (!DULL.has(w.toLowerCase()) && !skip.has(w.toLowerCase())) count.set(w, (count.get(w) || 0) + 1);
  }
  const [best] = [...count].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  return best?.[1] > 2 ? { word: best[0], times: best[1] } : null;
}

/** Draws an issue and returns a PNG. `log` holds the entries of this conversation. */
export function printPaper({ headline, lead, stories = [] }, { lang = 'en', number = 1, log = [], date = new Date(), names = [] } = {}) {
  const t = WORDS[lang] || WORDS.en;
  const extra = log.flatMap((e) => (['lesson', 'template', 'lore'].includes(e.kind) ? [{ label: t[e.kind], text: e.body.title || e.body.text }] : []));
  const chats = log.filter((e) => e.kind === 'chat');
  const minutes = chats.length > 1 ? Math.round((chats.at(-1).t - chats[0].t) / 60_000) : 0;
  const top = favouriteWord(chats.map((e) => e.body.text), lang, names);
  const sent = chats.reduce((n, e) => n + e.body.text.split(/\n{2,}/).length, 0);
  const facts = [sent > 0 && `${sent} ${t.count}`, minutes > 1 && `${minutes} ${t.minutes}`, top && `${t.word}: ${top.word} (${top.times}×)`].filter(Boolean).join('   ·   ');

  // Measure first, then cut the sheet to size.
  const [W, edge, pad] = [1600, 64, 76];
  const inner = W - 2 * (edge + pad);
  const left = edge + pad;
  const big = { style: 'display', size: 104, tracking: -0.028 };
  while (wrap(headline, inner, big).length > 2 && big.size > 62) big.size -= 6;
  const head = wrap(headline, inner, big).slice(0, 4);
  const intro = { size: 35 };
  const leadLines = wrap(lead, inner * 0.94, intro);
  const items = [...stories.map((s) => ({ title: s.title, text: s.text })), ...extra.slice(-3).map((e) => ({ title: e.label, text: e.text }))];
  const perRow = Math.min(3, Math.max(1, items.length));
  const gap = 56;
  const col = (inner - gap * (perRow - 1)) / perRow;
  const [bold, text] = [{ style: 'bold', size: 32 }, { size: 28 }];
  const cells = items.map((s) => ({ title: wrap(s.title, col, bold), text: wrap(s.text, col, text) }));
  const rows = [];
  for (let i = 0; i < cells.length; i += perRow) rows.push(cells.slice(i, i + perRow));
  const cellHeight = (c) => c.title.length * 38 + 10 + c.text.length * 40;
  const rowHeights = rows.map((r) => Math.max(...r.map(cellHeight)));
  const headTop = edge + 236;
  const leadTop = headTop + head.length * big.size * 1.02 + 34;
  const storyTop = leadTop + leadLines.length * 50 + 48;
  const storyEnd = storyTop + rowHeights.reduce((a, h) => a + h + 44, 0);
  const H = storyEnd + (facts ? 84 : 10) + edge;

  const b = new Board(W, H, '#7fa0a4');
  b.tilt(-0.9, W / 2, H / 2);
  for (let i = 7; i > 0; i--) b.rect(edge - i * 3, edge + 16 - i * 3, W - 2 * edge + i * 6, H - 2 * edge + i * 6, '#1d3438', 0.055);
  b.rect(edge, edge, W - 2 * edge, H - 2 * edge, PAPER);

  // Masthead
  b.text('The Daily Larp', left - 4, edge + 112, INK, { style: 'display', size: 82, tracking: -0.03 });
  const day = date.toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const right = left + inner;
  const bots = 2 * 76 + 10;
  const under = [`${t.issue} ${number}, ${day}`, t.motto];
  under.forEach((s, i) => b.text(s, right - bots - 26 - width(s, { size: 25 }), edge + 78 + i * 36, i ? SOFT : INK, { size: 25 }));
  for (const [x, color, flip] of [[right - bots - 4, CORAL, false], [right - 74, SKY, true]]) {
    const s = 78 / 48;
    b.path(BOT, color, { x: flip ? x + 78 : x, y: edge + 44, scale: s, flip });
    for (const eye of [14.5, 28]) b.path(EYE, INK, { x: x + (eye + (flip ? -1.5 : 1.5)) * s, y: edge + 44 + 16 * s, scale: s });
  }
  b.rect(left, edge + 146, inner, 6, INK);
  b.rect(left, edge + 157, inner, 2, INK);

  head.forEach((l, i) => b.text(l, left - 3, headTop + big.size * (0.62 + i * 1.02), INK, big));
  leadLines.forEach((l, i) => b.text(l, left, leadTop + 30 + i * 50, INK, intro));
  let y = storyTop;
  rows.forEach((row, r) => {
    row.forEach((c, i) => {
      const x = left + i * (col + gap);
      if (i) b.rect(x - gap / 2 - 1, y - 2, 2, rowHeights[r] + 4, INK, 0.18);
      c.title.forEach((l, k) => b.text(l, x, y + 26 + k * 38, INK, bold));
      c.text.forEach((l, k) => b.text(l, x, y + c.title.length * 38 + 36 + k * 40, INK, text));
    });
    y += rowHeights[r] + 44;
  });
  if (facts) {
    b.rect(left, storyEnd, inner, 2, INK);
    b.text(facts, left, storyEnd + 46, SOFT, { size: 25 });
  }
  return b.png();
}
