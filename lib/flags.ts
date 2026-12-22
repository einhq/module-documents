/** The flags the documents commands take: a document's fields, and its pages, as a command line gives them. */
import { DocumentError, type DocumentFields } from './store.ts';

/** The string flags, for `parseArgs`; `field` is given again for each field. */
export const FIELD_FLAGS = ['title', 'correspondent', 'type', 'date', 'tags', 'asn', 'note', 'field'];
export const FIELD_COLLECT = ['field'];

type Flags = Record<string, unknown>;

const text = (flags: Flags, name: string): string | undefined => flags[name] === undefined ? undefined : String(flags[name]);

/** The fields the flags give; a flag not given leaves its field as it is, an empty one takes it away. */
export const fieldsOf = (flags: Flags): DocumentFields => {
  const fields: DocumentFields = {};
  const put = <K extends keyof DocumentFields>(key: K, value: DocumentFields[K] | undefined) => {
    if (value !== undefined) fields[key] = value;
  };
  put('title', text(flags, 'title'));
  put('correspondent', text(flags, 'correspondent'));
  put('documentType', text(flags, 'type'));
  put('documentDate', text(flags, 'date'));
  put('note', text(flags, 'note'));
  const tags = text(flags, 'tags');
  if (tags !== undefined) fields.tags = tags.split(',');
  const given = flags.field === undefined ? [] : Array.isArray(flags.field) ? flags.field.map(String) : [String(flags.field)];
  if (given.length) {
    fields.values = {};
    for (const each of given) {
      const at = each.indexOf('=');
      if (at < 1) throw new DocumentError(`--field is <field>=<value>, or <field>= to take it away; got '${each}'`);
      fields.values[each.slice(0, at).trim()] = each.slice(at + 1);
    }
  }
  const asn = text(flags, 'asn')?.trim();
  if (asn !== undefined) {
    if (asn === '' || asn === 'next') fields.asn = asn === 'next' ? 'next' : null;
    else if (/^\d+$/.test(asn)) fields.asn = Number(asn);
    else throw new DocumentError(`--asn is a whole number or next, got '${asn}'`);
  }
  return fields;
};

/** The flags' entries for the command's spec. */
export const FIELD_SPECS = [
  { name: 'title', type: 'string' as const, description: 'what it is called; empty for its file name' },
  { name: 'correspondent', type: 'string' as const, description: 'who sent it, or whom it was sent to: a correspondent by name, other name or slug; a new name makes one' },
  { name: 'type', type: 'string' as const, description: 'what kind of document it is, as a correspondent is given: Invoice, Receipt' },
  { name: 'date', type: 'string' as const, description: 'its own date, YYYY-MM-DD, or YYYY-MM when only the month is known' },
  { name: 'tags', type: 'string' as const, description: 'its tags, separated by commas; they replace the ones it has' },
  { name: 'asn', type: 'string' as const, description: 'its archive serial number, the one on the paper copy, or next for the next free one' },
  { name: 'note', type: 'string' as const, description: 'a note about it' },
  {
    name: 'field',
    type: 'string' as const,
    description: "a field's value, as <field>=<value> by its name or slug, again for each field: amount=1250.00, due=2026-12-31; <field>= takes it away",
  },
];

/** The numbers `value` lists, separated by commas, as `flag` takes them: `3,5`. */
export const numbersOf = (flag: string, value: string): number[] => {
  const numbers = value.split(',').map((n) => n.trim()).filter(Boolean).map(Number);
  if (numbers.length === 0 || numbers.some((n) => !Number.isInteger(n))) throw new DocumentError(`${flag} is page numbers separated by commas, got '${value}'`);
  return numbers;
};

/** The turns `value` lists, as `--rotate` takes them: `2:90,3:180`, or `180` for every page. */
export const rotationsOf = (value: string): { page?: number; degrees: number }[] =>
  value.split(',').map((each) => {
    const match = /^(?:(\d+):)?(-?\d+)$/.exec(each.trim());
    if (!match) throw new DocumentError(`--rotate is <page>:<degrees>, or degrees for every page, got '${each.trim()}'`);
    return { ...(match[1] ? { page: Number(match[1]) } : {}), degrees: Number(match[2]) };
  });
