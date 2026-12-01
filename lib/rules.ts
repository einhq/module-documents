/**
 * Whether a document's text is a correspondent's or a type's, by the label's own words: its
 * name and other names, found as words of their own, and the rule its file may give, as
 * Paperless-ngx has them. Ignoring case throughout. Free of imports.
 *
 *   match:
 *     any: thamesway tw-88        any of the words
 *     all: bill thamesway         every one of the words
 *     exact: Thamesway Energy     the phrase as written
 *     regex: TW-\d{8}             a regular expression
 *     fuzzy: Thamesway Energy     the phrase, nearly: a misread letter or two, as OCR leaves them
 */

/** The ways a rule matches a text. */
export const MATCH_KINDS = ['any', 'all', 'exact', 'regex', 'fuzzy'] as const;
export type MatchKind = (typeof MATCH_KINDS)[number];
export type MatchRule = { kind: MatchKind; value: string };

/** How alike a stretch of the text must be to a fuzzy rule's phrase, as Paperless's default. */
const FUZZY_RATIO = 0.9;
/** A name shorter than this is too common a string to say whose a text is. */
const MIN_NAME = 4;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const asWords = (phrase: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(phrase.trim()).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu');
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu) ?? [];

/** Levenshtein distance, for fuzzy rules. */
const distance = (a: string, b: string): number => {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[b.length];
};

/** Whether some run of the text's words is within `FUZZY_RATIO` of the phrase. */
const fuzzyIn = (text: string, phrase: string): boolean => {
  const wanted = wordsOf(phrase).join(' ');
  const count = wanted.split(' ').length;
  const words = wordsOf(text);
  for (let at = 0; at + count <= words.length; at++) {
    const stretch = words.slice(at, at + count).join(' ');
    if (1 - distance(stretch, wanted) / Math.max(stretch.length, wanted.length) >= FUZZY_RATIO) return true;
  }
  return false;
};

/** A rule as a label's YAML gives it, or a problem with it. */
export const ruleOf = (raw: unknown): MatchRule | string | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'match is a map of one of any, all, exact, regex or fuzzy to its words';
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length !== 1 || !MATCH_KINDS.includes(entries[0][0] as MatchKind) || typeof entries[0][1] !== 'string' || !entries[0][1].trim()) {
    return 'match is one of any, all, exact, regex or fuzzy, with its words';
  }
  const [kind, value] = entries[0] as [MatchKind, string];
  if (kind === 'regex') {
    try {
      new RegExp(value, 'iu');
    } catch (error) {
      return `match regex: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return { kind, value: value.trim() };
};

/** Whether `text` matches the rule. */
export const matchesRule = (text: string, rule: MatchRule): boolean => {
  switch (rule.kind) {
    case 'any':
      return wordsOf(rule.value).some((word) => asWords(word).test(text));
    case 'all':
      return wordsOf(rule.value).every((word) => asWords(word).test(text));
    case 'exact':
      return asWords(rule.value).test(text);
    case 'regex':
      return new RegExp(rule.value, 'iu').test(text);
    case 'fuzzy':
      return fuzzyIn(text, rule.value);
  }
};

/** Where in `text` one of `names` first stands as words of its own, or -1. */
export const nameAt = (text: string, names: string[]): number => {
  let first = -1;
  for (const name of names) {
    if (name.trim().length < MIN_NAME) continue;
    const at = text.search(asWords(name));
    if (at >= 0 && (first < 0 || at < first)) first = at;
  }
  return first;
};
