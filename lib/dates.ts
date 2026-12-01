/**
 * A document's own date, read from its text: the date it is dated, issued or bought on, not the
 * day it falls due, a period it covers, a date of birth or how long a guarantee lasts.
 *
 * Every date the text writes is found, in the forms Swedish and English paperwork writes them
 * (`2025-09-05`, `5 September 2025`, `den 5 september 2025`, `September 5, 2025`, `05/09/2025`,
 * `05.09.2025`, `5/9 2025`, and a month alone, `June 2024`), and weighed by the line it stands on:
 * a label that names the document's date (`Fakturadatum`, `Date of issue`, `Köpdatum`) or a line
 * that is the date alone, as a letter is dated, counts for it; a label of another date
 * (`Förfallodatum`, `due`, `Period`, `Giltig till`) or a span of two dates counts against it. The
 * best wins, the earliest of equals; none counts unless it scored above nothing. Free of imports,
 * so the page and the tests read the same rules.
 */

/** A date read from a text: the date, YYYY-MM-DD or YYYY-MM, the line it stands on, and how sure the reading is. */
export type ReadDate = { date: string; line: string; score: number; sure: boolean };

const MONTHS: Record<string, number> = {};
[
  ['january', 'jan', 'januari'],
  ['february', 'feb', 'februari'],
  ['march', 'mar', 'mars'],
  ['april', 'apr'],
  ['may', 'maj'],
  ['june', 'jun', 'juni'],
  ['july', 'jul', 'juli'],
  ['august', 'aug', 'augusti'],
  ['september', 'sep', 'sept'],
  ['october', 'oct', 'oktober', 'okt'],
  ['november', 'nov'],
  ['december', 'dec'],
].forEach((names, index) => names.forEach((name) => MONTHS[name] = index + 1));
const MONTH = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

/** Labels of the document's own date, and of the other dates a document carries. */
const OWN =
  /\b(fakturadatum|datum|utskriftsdatum|utfärdat|köpdatum|kvitto|date|dated|bill date|date of issue|date issued|issued|invoice date|date of purchase|utbetalningsdag|payment date|edition|utgåva)\b/i;
const OTHER =
  /\b(förfallodatum|förfaller|förföll|betala senast|senast|due|pay by|on or after|period|försäkringsperiod|period of cover|giltig till|valid until|expires|renews|tillträde|born|född|födelsedatum|from|to|till|beskattningsår)\b/i;
/** Between two dates on one line, a span: `2025-08-01 – 2025-08-31`, `1 August to 31 August 2025`. */
const SPAN = /\s(–|—|-|to|till|until|t\.o\.m\.)\s/i;

const pad = (n: number) => String(n).padStart(2, '0');

/** A real day of a month, as YYYY-MM-DD, or undefined. */
const dayOf = (year: number, month: number, day: number): string | undefined => {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 ? `${year}-${pad(month)}-${pad(day)}` : undefined;
};

/** A date found on a line: the date, where it stands, and how long its writing is. */
export type Found = { date: string; at: number; length: number };

/** Every date written on one line, where it stands, and how long the writing of it is. */
export const datesIn = (line: string): Found[] => {
  const found: Found[] = [];
  const add = (date: string | undefined, match: RegExpExecArray) => date && found.push({ date, at: match.index, length: match[0].length });
  const each = (pattern: RegExp, read: (m: RegExpExecArray) => string | undefined) => {
    for (const match of line.matchAll(pattern)) add(read(match), match);
  };
  // 2025-09-05, and not a part of a longer number such as an OCR reference.
  each(/(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?![\d-])/g, (m) => dayOf(+m[1], +m[2], +m[3]));
  // 5 September 2025, den 5 september 2025, 5th of June 2025.
  each(new RegExp(`(?<![\\p{L}\\d])(\\d{1,2})(?:st|nd|rd|th)?(?: of)?\\.? (${MONTH})\\.?,? (\\d{4})(?!\\d)`, 'giu'), (m) => dayOf(+m[3], MONTHS[m[2].toLowerCase()], +m[1]));
  // September 5, 2025.
  each(new RegExp(`(?<![\\p{L}])(${MONTH})\\.? (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})(?!\\d)`, 'giu'), (m) => dayOf(+m[3], MONTHS[m[1].toLowerCase()], +m[2]));
  // 05/09/2025 and 05.09.2025, day first; 5/9 2025, as Swedish handwriting dates a receipt.
  each(/(?<![\d/.])(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?![\d/.])/g, (m) => dayOf(+m[3], +m[2], +m[1]));
  each(/(?<![\d/.])(\d{1,2})\/(\d{1,2}) (\d{4})(?!\d)/g, (m) => dayOf(+m[3], +m[2], +m[1]));
  // A month alone, June 2024, where no day stands before it.
  each(new RegExp(`(?<!\\d\\.? ?)(?<![\\p{L}])(${MONTH}) (\\d{4})(?!\\d)`, 'giu'), (m) => {
    const year = +m[2];
    return year >= 1900 && year <= 2100 ? `${year}-${pad(MONTHS[m[1].toLowerCase()])}` : undefined;
  });
  // Where two readings overlap (a day and its month alone), the longer is the date written.
  return found
    .sort((a, b) => b.length - a.length)
    .filter((date, index, all) => !all.slice(0, index).some((other) => date.at < other.at + other.length && other.at < date.at + date.length))
    .sort((a, b) => a.at - b.at);
};

/** A line's score above which a date is read as the document's for sure. */
const SURE = 3;

/**
 * The document's own date, read from `text`, or undefined when it writes none that is not some
 * other date. `today` (YYYY-MM-DD) leaves out dates after it, which are due dates and renewals.
 */
export const readDate = (text: string, today?: string): ReadDate | undefined => {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  let best: ReadDate | undefined;
  let rank = 0;
  for (const [index, line] of lines.entries()) {
    const dates = datesIn(line);
    if (dates.length === 0) continue;
    const span = dates.length > 1 && SPAN.test(line.slice(dates[0].at + dates[0].length, dates[1].at + 1));
    for (const found of dates) {
      if (span) continue;
      if (today && found.date.slice(0, 10) > today) continue;
      const before = line.slice(0, found.at);
      const rest = line.slice(0, found.at) + line.slice(found.at + found.length);
      let score = 1;
      if (OWN.test(before)) score += 3;
      if (OTHER.test(before)) score -= 4;
      // The date alone on its line, or after a place and before a time, as a letter or a receipt is dated.
      if (!/[\p{L}\d]/u.test(rest.replace(/^(den|the)\b/i, '').replace(/\b\d{1,2}[:.]\d{2}\b/g, '').replace(/^[\p{L} ]+,?\s*$/u, ''))) score += 2;
      // A date with its time is when something was bought or printed, as a receipt says it.
      if (/\b\d{1,2}:\d{2}\b/.test(rest)) score += 2;
      // The earlier in the text, the likelier the letterhead's or the heading's date.
      score += Math.max(0, 1 - index / 20);
      if (score <= 1) continue;
      if (!best || score > best.score || (score === best.score && index < rank)) {
        best = { date: found.date, line, score, sure: score >= SURE };
        rank = index;
      }
    }
  }
  return best;
};
