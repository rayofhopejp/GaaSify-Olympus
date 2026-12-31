export interface ChronicleText {
  title: string;
  summary: string;
  tags: string[];
  links: string[];
}

export interface ReflectionInput {
  title: string;
  summary: string;
  memory: string[];
}

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function sensitive(text: string) {
  const value = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b\d{12,19}\b|\b(?:mfa\.|sk_live_|rk_live_|xapp-|npm_|glpat-|hf_|AIza|AKIA|ASIA)[a-z0-9_-]{10,}/i.test(value)) return true;
  return /(?:\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|ya29\.|eyJ)[\w.-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:bearer|api[ _-]?key|token|password|secret|パスワード|秘密鍵|認証キー)\s*[:=： ]\s*["']?[^\s、。]{4,}|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|(?:\+?81[- ]?|0)\d{1,4}[- (]?\d{2,4}[- )]?\d{4}\b|〒\s*\d{3}-?\d{4}|(?:都|道|府|県).{1,20}(?:市|区|町|村).{0,20}\d|(?:氏名|住所|電話番号|本名)\s*[:：]|hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks|[a-z0-9_-]{32,}\.[a-z0-9_-]{6,}\.[a-z0-9_-]{20,}|[a-f0-9]{32,}|[a-z0-9_-]{48,})/iu.test(value);
}

function field(raw: unknown, limit: number, multiline = false) {
  if (typeof raw !== 'string' || !raw.trim() || Array.from(raw).length > limit ||
      /[\x00-\x09\x0b-\x1f\x7f\p{Cs}\p{Cf}]/u.test(raw) || (!multiline && raw.includes('\n'))) return;
  return raw.trim();
}

function validLink(url: string) {
  // Only public project references. Credentials, queries, fragments and arbitrary paths are excluded.
  return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:commit\/[0-9a-f]{7,40}|pull\/[1-9]\d{0,12})$/i.test(url) ||
    /^https:\/\/gitlab\.com\/[\w.-]+\/[\w.-]+\/-\/(?:commit\/[0-9a-f]{7,40}|merge_requests\/[1-9]\d{0,12})$/i.test(url);
}

export function parseChronicle(raw: unknown): ChronicleText | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const data = raw as Record<string, unknown>;
  if (Object.keys(data).some(k => !['title', 'summary', 'links', 'tags'].includes(k))) return;
  const title = field(data.title, 100);
  const summary = field(data.summary, 2000, true);
  const { tags = [], links = [] } = data;
  if (!title || !summary || !Array.isArray(tags) || tags.length > 5 || !Array.isArray(links) || links.length > 5 ||
      !tags.every(tag => field(tag, 32) && tag === tag.trim()) ||
      !links.every(link => field(link, 240) && validLink(link))) return;
  return { title, summary, tags, links };
}

export function safeChronicle(data: ChronicleText) {
  return !sensitive([data.title, data.summary, ...data.tags].join('\n')) &&
    !data.links.some(link => sensitive(link.replace(/\/[a-f0-9]{7,40}$/i, '')));
}

// The model chooses a literal excerpt and reactions. Only the original entry can supply factual claims.
const reactions = [
  'ふふん、我はこういう工夫が好きだぞ！', 'おおっ、おぬしの着眼点が面白いのだ！',
  'むむっ、我も一緒に考えたくなるぞ。', 'おぬしが何を大切にしたか、我にも伝わるぞ。',
  'ふふん、我もこの先が楽しみなのだ。', 'おおっ、我までわくわくするぞ！',
  '我はおぬしの願いを応援しているぞ。', 'むむっ、我ももっと学ばねば！',
  'おぬしのこだわりを、もっと聞かせてくれ！', '我も次の一歩を一緒に考えたいぞ。',
  'ふふん、我にも手伝わせるがよい！', 'おぬしのペースで進めるがよいぞ。',
];
export const reflectionSchema = {
  type: 'object', additionalProperties: false, required: ['focus', 'first', 'second', 'third'],
  properties: {
    focus: { type: 'string' }, first: { type: 'string', enum: reactions },
    second: { type: ['string', 'null'], enum: [...reactions, null] },
    third: { type: ['string', 'null'], enum: [...reactions, null] },
  },
};

export function reflection(raw: unknown, input: ReflectionInput) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { focus, first, second, third } = raw as Record<string, unknown>;
  if (Object.keys(raw).length !== 4 || typeof focus !== 'string' || !focus.trim() ||
      Array.from(focus).length > 60 || /[\r\n。！？!?「」\d０-９金額円件数回ドル個]/u.test(focus) ||
      ![input.title, input.summary].some(t => t.includes(focus)) ||
      typeof first !== 'string' || (second === null && third !== null)) return;
  const phrases = [first, second, third].filter(v => v !== null);
  if (new Set(phrases).size !== phrases.length ||
      !phrases.every(v => typeof v === 'string' && reactions.includes(v))) return;
  const result = 'おぬしの「' + focus + '」に我は目を留めたぞ。' + phrases.join('');
  if (Array.from(result).length <= 200 && !sensitive(result)) return result;
}
