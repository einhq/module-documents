/**
 * Fields of a document's own: an invoice's amount and due date, a policy's or a guarantee's expiry,
 * a reference number, the document another refers to.
 *
 * A field is defined by a YAML file in `/archive/documents/fields/`, named by its slug (letters,
 * digits and underscores, as an attr's name is: `policy_number`): what it is
 * called (`name`), its `kind`, the types of document it is offered for (`types`, slugs; every
 * document when none), a choice's `options`, a money field's `currency` when a value names none,
 * and the labels its value stands beside in a text (`find`), which suggest it. A document holds its
 * values in the attr `fields`, by slug: a number, a money's `{ amount, currency }`, a date as
 * `YYYY-MM-DD`, a yes or no, a document's path, a text or one of the options. A number's or an
 * amount's is kept again in `fieldKeys` as text that orders as the number does (`numberKey`), which
 * filters and sorts compare, the stores comparing attrs as text.
 *
 * Free of the VFS, so the page and the tests read values the same way.
 */
import type { DocumentFieldDef, FieldValue, MoneyValue, SuggestedFieldValue } from './api.ts';
import { datesIn } from './dates.ts';

export type { FieldValue, MoneyValue };
export type FieldDef = DocumentFieldDef;
export type FieldKind = DocumentFieldDef['kind'];
export const FIELD_KINDS: FieldKind[] = ['text', 'number', 'money', 'date', 'yesno', 'document', 'choice'];

/** A field's value, or why the text given is none. */
export type ParsedValue = { value: FieldValue } | { problem: string };

/** The fields made the first time the fields' folder is: what household paperwork asks most. */
export const DEFAULT_FIELDS: Record<string, { name: string; kind: FieldKind; find: string[] }> = {
  amount: {
    name: 'Amount',
    kind: 'money',
    find: [
      'Total to pay',
      'Amount due',
      'Att betala',
      'Summa att betala',
      'Du får tillbaka',
      'Att få tillbaka',
      'Nettolön',
      'Att utbetala',
      'Årspremie',
      'Premium',
      'Premie',
      'Totalt',
      'Total',
      'Summa',
      'Belopp',
      'Mottaget',
      'Received',
      'Price',
      'Pris',
      'Köpeskilling',
    ],
  },
  due: {
    name: 'Due',
    kind: 'date',
    find: ['Due date', 'Payment due', 'Pay by', 'Förfallodatum', 'Betala senast', 'Sista betalningsdag', 'Förfaller', 'Due', 'on or after', 'Instalments', 'Delbetalningar'],
  },
  expires: {
    name: 'Expires',
    kind: 'date',
    find: [
      'Expires',
      'Expiry date',
      'Valid until',
      'Guarantee until',
      'Giltig till',
      'Gäller till',
      'Garanti till',
      'Garantin gäller till',
      'Försäkringsperiod',
      'Period of cover',
      'Cover ends',
      'Renewal date',
    ],
  },
};

const stringList = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : [];

/** A field's definition from its file's parsed YAML; a file that is no such YAML is a text field named after its slug, with what is wrong. */
export const fieldOf = (slug: string, path: string, raw: unknown): FieldDef => {
  const spec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const kind = (typeof spec.kind === 'string' ? spec.kind.trim() : 'text') as FieldKind;
  const def: FieldDef = {
    slug,
    path,
    name: typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : slug,
    kind: FIELD_KINDS.includes(kind) ? kind : 'text',
    types: stringList(spec.types),
    options: stringList(spec.options),
    ...(typeof spec.currency === 'string' && spec.currency.trim() ? { currency: spec.currency.trim().toUpperCase() } : {}),
    find: stringList(spec.find),
  };
  if (!FIELD_KINDS.includes(kind)) def.problem = `kind is one of ${FIELD_KINDS.join(', ')}, not '${kind}'`;
  else if (kind === 'choice' && def.options.length === 0) def.problem = 'a choice has its options';
  return def;
};

/** Whether `def` is offered for a document of the type `documentType`. */
export const offeredFor = (def: FieldDef, documentType: string | undefined): boolean =>
  def.types.length === 0 || (documentType !== undefined && def.types.includes(documentType));

/** Currency symbols and words, and the code each stands for. */
const CURRENCIES: Record<string, string> = {
  '£': 'GBP',
  '€': 'EUR',
  '$': 'USD',
  'kr': 'SEK',
  'kr.': 'SEK',
  'kronor': 'SEK',
  ':-': 'SEK',
  'sek': 'SEK',
  'nok': 'NOK',
  'dkk': 'DKK',
  'eur': 'EUR',
  'gbp': 'GBP',
  'usd': 'USD',
};
const CURRENCY = '(£|€|\\$|kronor|kr\\.?|:-|SEK|NOK|DKK|EUR|GBP|USD)';
/** An amount: digits grouped by threes with spaces, commas or dots, and one or two decimals after a comma or a dot, or none. */
const NUMBER = '(\\d{1,3}(?:[ \\u00a0\\u202f.,]\\d{3})+|\\d+)(?:[.,](\\d{1,2}))?(?![\\d])';
const MONEY = new RegExp(`(?:${CURRENCY}\\s?)?(?<![\\d.,])${NUMBER}(?:\\s?${CURRENCY})?`, 'gi');

/** The amounts written on a line, with their currency where one stands beside them, in order. */
export const amountsIn = (line: string): MoneyValue[] => {
  const found: MoneyValue[] = [];
  for (const match of line.matchAll(MONEY)) {
    const [, before, whole, cents, after] = match;
    const amount = Number(whole.replace(/[   .,]/g, '')) + (cents ? Number(`0.${cents}`) : 0);
    const sign = (before ?? after)?.toLowerCase();
    // A bare whole number is a count or a year, not an amount: an amount has decimals or a currency.
    if (!cents && !sign) continue;
    found.push({ amount: Math.round(amount * 100) / 100, ...(sign ? { currency: CURRENCIES[sign] ?? sign.toUpperCase() } : {}) });
  }
  return found;
};

const DATE = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/;
const isDate = (value: string): boolean => {
  const match = DATE.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(+match[1], +match[2] - 1, +(match[3] ?? 1)));
  return date.getUTCFullYear() === +match[1] && date.getUTCMonth() === +match[2] - 1;
};

/** `today`, `today+30` or `today-7` (days) as a date from `today`, else the text as it is. */
export const relativeDate = (text: string, today: string): string => {
  const match = /^today(?:([+-])(\d+))?$/i.exec(text.trim());
  if (!match) return text.trim();
  const date = new Date(`${today}T00:00:00Z`);
  if (match[1]) date.setUTCDate(date.getUTCDate() + (match[1] === '-' ? -1 : 1) * Number(match[2]));
  return date.toISOString().slice(0, 10);
};

/**
 * The value `text` gives the field `def`; a document's path is the caller's to check. A money
 * value takes the field's currency when it names none.
 */
export const parseValue = (def: FieldDef, text: string, today = new Date().toISOString().slice(0, 10)): ParsedValue => {
  const given = text.trim();
  switch (def.kind) {
    case 'number': {
      const number = Number(given.replace(/[  ]/g, '').replace(',', '.'));
      return Number.isFinite(number) && given !== '' ? { value: number } : { problem: `${def.name} is a number, not '${given}'` };
    }
    case 'money': {
      const [money] = amountsIn(/[.,]\d{2}\b|[^\d\s.,]/.test(given) ? given : `${given},00`);
      if (!money) return { problem: `${def.name} is an amount, as 1250.00 or 1 250,00 kr, not '${given}'` };
      const currency = money.currency ?? def.currency;
      return { value: { amount: money.amount, ...(currency ? { currency } : {}) } };
    }
    case 'date': {
      const date = relativeDate(given, today);
      return isDate(date) ? { value: date } : { problem: `${def.name} is a date, YYYY-MM-DD or YYYY-MM, not '${given}'` };
    }
    case 'yesno': {
      const folded = given.toLowerCase();
      if (['yes', 'y', 'true', 'ja', '1'].includes(folded)) return { value: true };
      if (['no', 'n', 'false', 'nej', '0'].includes(folded)) return { value: false };
      return { problem: `${def.name} is yes or no, not '${given}'` };
    }
    case 'choice': {
      const option = def.options.find((each) => each.toLowerCase() === given.toLowerCase());
      return option ? { value: option } : { problem: `${def.name} is one of ${def.options.join(', ')}, not '${given}'` };
    }
    default:
      return { value: given };
  }
};

/** A value as a person reads it: `96.40 GBP`, `2025-09-25`, `yes`. */
export const formatValue = (value: FieldValue): string => {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') return `${value.amount.toFixed(2)}${value.currency ? ` ${value.currency}` : ''}`;
  return String(value);
};

/** A filter on a field: its value compared, or whether a document has it at all. */
export type FieldFilter = { field: string; op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'exists' | 'missing'; value?: string };

const OPS: [string, FieldFilter['op']][] = [['<=', 'lte'], ['>=', 'gte'], ['!=', 'ne'], ['<', 'lt'], ['>', 'gt'], ['=', 'eq']];

/** `due<2026-12-31`, `amount>=1000`, `paid=no`, `due` (has one) or `!due` (has none). */
export const parseFilter = (text: string): FieldFilter | { problem: string } => {
  const given = text.trim();
  if (/^!?[\p{L}\d_-]+$/u.test(given)) return given.startsWith('!') ? { field: given.slice(1), op: 'missing' } : { field: given, op: 'exists' };
  for (const [sign, op] of OPS) {
    const at = given.indexOf(sign);
    const value = given.slice(at + sign.length).trim();
    if (at > 0 && value) return { field: given.slice(0, at).trim(), op, value };
  }
  return { problem: `a field filter is <field><op><value>, with =, !=, <, <=, > or >=, or a field alone; got '${given}'` };
};

/** Whether a field's values are numbers, an amount's or a count's, which the stores order as text. */
const numeric = (def: FieldDef): boolean => def.kind === 'money' || def.kind === 'number';

/**
 * A number as text that orders as the number does, the stores comparing attrs as text: hundredths,
 * shifted past zero and padded to one width, from minus to plus five thousand billion.
 */
export const numberKey = (value: number): string => String(Math.round(value * 100) + 5e14).padStart(16, '0');

/** What a document keeps to filter and sort a numeric field by (`fieldKeys`), for its value. */
export const sortKeyOf = (def: FieldDef, value: FieldValue): string | undefined =>
  !numeric(def) ? undefined : typeof value === 'object' ? numberKey(value.amount) : typeof value === 'number' ? numberKey(value) : undefined;

/** The attr a field is filtered and sorted by, as a path of names: a numeric field's key, else its value. */
export const fieldPath = (def: FieldDef): string[] => numeric(def) ? ['fieldKeys', def.slug] : ['fields', def.slug];

/** A field's slug: letters, digits and underscores, as an attr's name is. */
export const fieldSlugOf = (name: string): string =>
  name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'field';

/** The attr a filter on `def` compares, and the value it compares with; a problem with the value given. */
export const filterTerm = (def: FieldDef, filter: FieldFilter, today?: string): { ref: { path: string[] }; value?: string | number | boolean } | { problem: string } => {
  const ref = { path: fieldPath(def) };
  if (filter.value === undefined) return { ref };
  if (def.kind === 'document' || def.kind === 'text') return { ref, value: filter.value };
  const parsed = parseValue(def, filter.value, today);
  if ('problem' in parsed) return parsed;
  return { ref, value: sortKeyOf(def, parsed.value) ?? (typeof parsed.value === 'object' ? parsed.value.amount : parsed.value) };
};

export type SuggestedField = SuggestedFieldValue;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A line about an earlier value than the document's own: last year's premium, a previous balance. */
const EARLIER = /\b(last year'?s?|previous|previously|förra årets|föregående|tidigare)\b/i;

/** The currency a text writes its amounts in most, for an amount that names none. */
const currencyOf = (lines: string[]): string | undefined => {
  const counts = new Map<string, number>();
  for (const line of lines) for (const { currency } of amountsIn(line)) if (currency) counts.set(currency, (counts.get(currency) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
};

/**
 * The value of `def` that `text` gives beside one of its labels, the most telling label first: on
 * the label's line after it, or else on the next line, as under a heading or a table's column. On
 * the label's own line an amount is the last, as a total stands at its end; on the next, the
 * first. A date is the first after the label, or a span's end; a text what follows the label. A
 * line about an earlier value (`last year's`) is passed by, and an amount with no currency takes the
 * one the text writes most, else the field's. Kinds without labels, or with none found, suggest nothing.
 */
export const suggestField = (def: FieldDef, text: string): SuggestedField | undefined => {
  if (def.find.length === 0 || !['money', 'date', 'text', 'number'].includes(def.kind)) return undefined;
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const currency = def.kind === 'money' ? currencyOf(lines) ?? def.currency : undefined;
  for (const label of def.find) {
    const pattern = new RegExp(`(?<![\\p{L}\\d])${escape(label)}(?![\\p{L}])`, 'iu');
    for (const [index, line] of lines.entries()) {
      const match = pattern.exec(line);
      if (!match || EARLIER.test(line)) continue;
      const after = line.slice(match.index + match[0].length).replace(/^[\s:.\-–]+/, '');
      const next = lines[index + 1] ?? '';
      const value = (after.trim() ? valueIn(def, after, 'last') : undefined) ?? (EARLIER.test(next) ? undefined : valueIn(def, next, 'first'));
      if (value === undefined) continue;
      if (typeof value === 'object' && !value.currency && currency) return { value: { ...value, currency }, line };
      return { value, line };
    }
  }
  return undefined;
};

const valueIn = (def: FieldDef, line: string, which: 'first' | 'last'): FieldValue | undefined => {
  if (!line.trim()) return undefined;
  if (def.kind === 'money') {
    const amounts = amountsIn(line);
    const picked = which === 'last' ? amounts.at(-1) : amounts[0];
    if (!picked) return undefined;
    const currency = picked.currency ?? amounts.find((each) => each.currency)?.currency;
    return { amount: picked.amount, ...(currency ? { currency } : {}) };
  }
  if (def.kind === 'date') {
    const dates = datesIn(line).filter((found) => found.date.length === 10);
    if (dates.length === 0) return undefined;
    // A span's end is when a cover or a guarantee runs out.
    const span = dates.length > 1 && /\s(–|—|-|to|till|until|t\.o\.m\.)\s/i.test(line.slice(dates[0].at, dates[1].at + 1));
    return span ? dates[1].date : dates[0].date;
  }
  if (def.kind === 'number') {
    const match = /-?\d+(?:[.,]\d+)?/.exec(line);
    return match ? Number(match[0].replace(',', '.')) : undefined;
  }
  return line.trim();
};
