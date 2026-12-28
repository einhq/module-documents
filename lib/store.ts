/**
 * Where documents live and how they are read, described and filed.
 *
 * A document is a plain file. What is known about it is in its attrs (`DocumentAttrs`), so a file
 * anywhere may carry them; `/archive/documents` is their home. A new one lands in its `inbox/`, by
 * upload, from a scanner's share or by hand, and filing moves it into the library under the path
 * `CFG_DOCUMENTS_PATH` makes of it (`{year}/{correspondent}`). Correspondents and document types are
 * YAML files in `correspondents/` and `types/`, a name and other names for it each, which a
 * document names by the file's name without `.yaml` (its slug).
 *
 * `/archive/documents` is unlisted, so the library's views (the photos, the timeline, search's
 * feed) leave scans and photographed receipts out, and wants only renditions and text
 * (`processing`), so the pipelines that read faces or picture vectors pass them by while every
 * document's text is read and indexed as soon as it lands. The root is the administrator's, so
 * both are set as the administrator, with the inbox and the folders for correspondents and types,
 * by the module's setup or the first documents command.
 */
import { basename, dirname, resolve } from '@std/path';
import { parse, stringify } from '@std/yaml';
import { ADMIN_ACCESS, type AttrCondition, type Command, isVisitor, PROCESSING_ATTR, systemDay, UNLISTED_ATTR } from '@ein/client';
import { closeToOthers, moveLinks, WORDS_KEPT } from './access.ts';
import type { DocumentCard, DocumentLabel, DocumentPage, DocumentSuggestions, DocumentTag, FiledDocument } from './api.ts';
import { DEFAULT_FIELDS, type FieldDef, type FieldFilter, fieldOf, fieldPath, fieldSlugOf, type FieldValue, filterTerm, offeredFor, parseValue, sortKeyOf } from './fields.ts';
import { ruleOf } from './rules.ts';
import { discardPictures } from './scan.ts';
import { discardRun } from './split.ts';
import { findWords, rankByText } from './text-search.ts';

export const DOCUMENTS_ROOT = '/archive/documents';
export const INBOX = `${DOCUMENTS_ROOT}/inbox`;
const CORRESPONDENTS = `${DOCUMENTS_ROOT}/correspondents`;
const TYPES = `${DOCUMENTS_ROOT}/types`;
const FIELDS = `${DOCUMENTS_ROOT}/fields`;
export const VIEWS = `${DOCUMENTS_ROOT}/views`;
/** The household's folders of YAML files that describe the documents, and are none. */
export const HOUSEHOLD_FOLDERS = [CORRESPONDENTS, TYPES, FIELDS, VIEWS];
/** Where filed documents go under the root unless `CFG_DOCUMENTS_PATH` says otherwise. */
const DEFAULT_PATH = '{year}/{correspondent}';

/** The processing the root wants: the documents' first pages and PDFs, and their text. */
const ROOT_PROCESSING = ['renditions', 'text'];
/**
 * The household's folders: the `users` group, everyone signed in, reads and adds to them, and what is
 * put in one takes the same. Everyone else, whoever holds a share link among them, only passes through.
 */
const SHARED_MODE = 0o771;
/** A correspondent's or a type's file: the household's to rename. */
const LABEL_MODE = 0o660;

/** The attrs a document carries. */
export type DocumentAttrs = {
  mimetype?: string;
  sha256?: string;
  width?: number;
  height?: number;
  title?: string;
  correspondent?: string;
  documentType?: string;
  documentDate?: string;
  tags?: string[];
  asn?: number;
  note?: string;
  suggested?: DocumentSuggestions;
  /** The name of its searchable PDF, a child of it (`searchable.ts`). */
  searchable?: string;
  /** The photos it was made of, and for a photo the document it was made into (`scan.ts`). */
  scannedFrom?: string[];
  scannedInto?: string;
  /** The batch scan it was cut from, and for a batch scan the documents cut from it (`split.ts`). */
  splitFrom?: string;
  splitInto?: string[];
  /** How many pages it has, once its text is read. */
  pages?: number;
  /** When its pages were changed, by hand (`pages.ts`). */
  pagesEditedAt?: string;
  /** Its fields' values, by the field's slug, and the numeric ones' keys that order them (`fields.ts`). */
  fields?: Record<string, FieldValue>;
  fieldKeys?: Record<string, string>;
};

/** What `document-set` changes: a field left out stays as it is, an empty one is taken away. */
export type DocumentFields = {
  title?: string;
  /** A correspondent by its slug, its name or one of its other names; a new name makes one. */
  correspondent?: string;
  /** A type as a correspondent is given. */
  documentType?: string;
  documentDate?: string;
  tags?: string[];
  /** A number, or `next` for one more than the highest any document has. */
  asn?: number | 'next' | null;
  note?: string;
  /** Fields' values as given, by the field's slug or name: an empty one takes the value away. */
  values?: Record<string, string>;
};

/** A documents command's failure, said to the caller as it is. */
export class DocumentError extends Error {}

/** The slug a name is kept under: lower case, dashes, never empty. */
export const slugOf = (name: string): string =>
  name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'unnamed';

/** A date as a document carries it: a day, or a month when only that is known. */
const isDocumentDate = (value: string): boolean => {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(value);
  if (!match) return false;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day ?? 1)));
  return date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day ?? 1);
};

const isFolder = (path: string) => HOUSEHOLD_FOLDERS.some((folder) => path === folder || path.startsWith(`${folder}/`));

/** Whether what is said of the node at `path` has to be kept from whoever is not signed in: the root and what is in it, but for the household's folders, which hold no documents. */
export const isKeptPath = (path: string): boolean => path === DOCUMENTS_ROOT || isDocumentPath(path);

/** Whether `path` is a document of the library: a file under the root, not a label's file nor a file's own metadata. */
export const isDocumentPath = (path: string): boolean => path.startsWith(`${DOCUMENTS_ROOT}/`) && !isFolder(path) && !path.includes('/metadata/');

/**
 * Mark the root unlisted, wanting renditions and text, and keeping what is said of what is put in it
 * from whoever is not signed in, and make the inbox and the household's
 * folders, once, the fields' with the fields most paperwork asks for (`DEFAULT_FIELDS`); see the
 * file's comment.
 */
export const ensureRoot = async (cmd: Command): Promise<void> => {
  const root = await cmd.sys.vfs.get(ADMIN_ACCESS, DOCUMENTS_ROOT).catch(() => undefined);
  if (!root) throw new DocumentError(`${DOCUMENTS_ROOT} is missing: run mod setup documents`);
  const marks = { [UNLISTED_ATTR]: true, [PROCESSING_ATTR]: ROOT_PROCESSING, ...WORDS_KEPT };
  if (Object.entries(marks).some(([name, value]) => JSON.stringify(root.attrs[name]) !== JSON.stringify(value))) {
    await cmd.sys.vfs.update(ADMIN_ACCESS, DOCUMENTS_ROOT, { attrs: marks });
  }
  for (const dir of [INBOX, ...HOUSEHOLD_FOLDERS]) {
    if (await cmd.sys.vfs.exists(ADMIN_ACCESS, dir, { follow: false })) continue;
    await cmd.sys.vfs.ensure(ADMIN_ACCESS, 'directory', DOCUMENTS_ROOT, basename(dir), { props: { mode: SHARED_MODE, gid: root.props.gid } });
    if (dir !== FIELDS) continue;
    for (const [slug, field] of Object.entries(DEFAULT_FIELDS)) await writeText(cmd, `${FIELDS}/${slug}.yaml`, stringify(field), ADMIN_ACCESS, root.props.gid);
  }
};

export const readText = async (cmd: Command, path: string): Promise<string> => {
  const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
  try {
    return await new Response(handle.readable).text();
  } finally {
    await handle.close();
  }
};

/** The text read from the document at `path`, or '' when it has none (yet). */
export const extractedText = async (cmd: Command, path: string): Promise<string> => await readText(cmd, `${path}/metadata/content`).catch(() => '');

/** Rewrite a household's YAML file by its text, one not there made, empty, as `access` (the caller's unless given), in the group `gid` when given. */
const changeText = async (cmd: Command, path: string, change: (text: string) => string, access = cmd.access, gid?: number): Promise<void> => {
  if (!(await cmd.sys.vfs.exists(access, path, { follow: false }))) {
    await cmd.sys.vfs.ensure(access, 'file', dirname(path), basename(path), {
      props: { mode: LABEL_MODE, tier: 'db', ...(gid !== undefined ? { gid } : {}) },
      attrs: { name: basename(path), mimetype: 'application/yaml', size: 0 },
    });
  }
  await cmd.sys.vfs.rewrite(access, path, change);
};

/** Write a household's YAML file, made as `access` (the caller's unless given), in the group `gid` when given. */
export const writeText = async (cmd: Command, path: string, text: string, access = cmd.access, gid?: number): Promise<void> =>
  await changeText(cmd, path, () => text, access, gid);

type LabelKind = { folder: string; attr: 'correspondent' | 'documentType'; noun: string };
export const CORRESPONDENT: LabelKind = { folder: CORRESPONDENTS, attr: 'correspondent', noun: 'correspondent' };
export const DOCUMENT_TYPE: LabelKind = { folder: TYPES, attr: 'documentType', noun: 'type' };

/** A label's file read: its name and other names; a file that is not such YAML is named after its slug. */
const readLabel = async (cmd: Command, path: string): Promise<Omit<DocumentLabel, 'count'>> => {
  const slug = basename(path, '.yaml');
  let raw: unknown;
  try {
    raw = parse(await readText(cmd, path));
  } catch {
    raw = undefined;
  }
  const spec = raw && typeof raw === 'object' ? raw as { name?: unknown; aliases?: unknown; match?: unknown } : {};
  const rule = ruleOf(spec.match);
  return {
    slug,
    path,
    name: typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : slug,
    aliases: Array.isArray(spec.aliases) ? spec.aliases.filter((alias): alias is string => typeof alias === 'string' && alias.trim() !== '') : [],
    ...(typeof rule === 'string' ? { problem: rule } : rule ? { match: rule } : {}),
  };
};

/** Every correspondent or type, by name, with how many documents the caller can read name it. */
export const listLabels = async (cmd: Command, kind: LabelKind): Promise<DocumentLabel[]> => {
  await ensureRoot(cmd);
  const files = (await cmd.sys.vfs.children(cmd.access, kind.folder)).filter((entry) => entry.node.type === 'file' && entry.name.endsWith('.yaml'));
  const labels = await Promise.all(files.map((entry) => readLabel(cmd, `${kind.folder}/${entry.name}`)));
  const counts = new Map<string, number>();
  for (const bucket of await cmd.sys.vfs.aggregate(cmd.access, { types: ['file'], within: DOCUMENTS_ROOT, group: [{ ref: kind.attr }] })) {
    counts.set(String(bucket.key[0]), bucket.count);
  }
  return labels.map((label) => ({ ...label, count: counts.get(label.slug) ?? 0 })).sort((a, b) => a.name.localeCompare(b.name));
};

/** Every tag the caller's documents carry, with how many carry it, the most used first. */
export const listTags = async (cmd: Command): Promise<DocumentTag[]> => {
  const buckets = await cmd.sys.vfs.aggregate(cmd.access, { types: ['file'], within: DOCUMENTS_ROOT, group: [{ ref: 'tags', each: true }] });
  return buckets.map((bucket) => ({ name: String(bucket.key[0]), count: bucket.count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
};

/** The field `slug` as `text`, its file at `path`, says it; one that is not YAML is a field of its slug's name. */
const fieldIn = (slug: string, path: string, text: string): FieldDef => {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    raw = undefined;
  }
  return fieldOf(slug, path, raw);
};

/** Every field the household defines, by name, from its file in `fields/`. */
export const listFields = async (cmd: Command): Promise<FieldDef[]> => {
  await ensureRoot(cmd);
  const files = (await cmd.sys.vfs.children(cmd.access, FIELDS)).filter((entry) => entry.node.type === 'file' && entry.name.endsWith('.yaml'));
  const fields = await Promise.all(files.map(async (entry) => {
    const path = `${FIELDS}/${entry.name}`;
    return fieldIn(basename(entry.name, '.yaml'), path, await readText(cmd, path).catch(() => ''));
  }));
  return fields.sort((a, b) => a.name.localeCompare(b.name));
};

/** The field `given` names, by its slug or name, ignoring case. */
const findField = (fields: FieldDef[], given: string): FieldDef | undefined => {
  const folded = given.trim().toLocaleLowerCase();
  return fields.find((field) => field.slug === given.trim()) ?? fields.find((field) => field.name.toLocaleLowerCase() === folded || field.slug === fieldSlugOf(given));
};

/** What `document-field` writes of a field: the parts given, the rest kept as its file has them. */
type FieldSpec = Partial<Pick<FieldDef, 'kind' | 'types' | 'options' | 'currency' | 'find'>> & { name: string };

/** Define the field `spec` names, or change the one by that name or slug; its types are given by name, slug or other name. */
export const defineField = async (cmd: Command, spec: FieldSpec): Promise<FieldDef> => {
  const listed = findField(await listFields(cmd), spec.name);
  const slug = listed?.slug ?? fieldSlugOf(spec.name);
  const path = `${FIELDS}/${slug}.yaml`;
  const given = spec.types && await Promise.all(spec.types.map((type) => labelSlugIfAny(cmd, DOCUMENT_TYPE, type)));
  /** The field as `spec` makes it of `known`, what its file says. */
  const changed = (known: FieldDef | undefined): FieldDef => {
    const types = given ?? known?.types ?? [];
    const currency = spec.currency ?? known?.currency;
    const def = fieldOf(slug, path, {
      name: known && spec.name.trim().toLocaleLowerCase() === known.slug ? known.name : spec.name.trim(),
      kind: spec.kind ?? known?.kind ?? 'text',
      ...(types.length ? { types } : {}),
      options: spec.options ?? known?.options ?? [],
      ...(currency ? { currency } : {}),
      find: spec.find ?? known?.find ?? [],
    });
    if (def.problem) throw new DocumentError(`${def.name}: ${def.problem}`);
    return def;
  };
  // Refused before a new field's file is made.
  let def = changed(listed);
  await changeText(cmd, path, (text) => {
    def = changed(text.trim() ? fieldIn(slug, path, text) : undefined);
    const { slug: _slug, path: _path, problem: _problem, ...written } = def;
    return stringify(Object.fromEntries(Object.entries(written).filter(([, value]) => !(Array.isArray(value) && value.length === 0))));
  });
  return def;
};

/** The fields offered for a document of the type `documentType`, and those it has values of. */
export const fieldsFor = (fields: FieldDef[], documentType: string | undefined, values: Record<string, unknown> = {}): FieldDef[] =>
  fields.filter((field) => offeredFor(field, documentType) || field.slug in values);

/** The correspondent or type of `labels` that `given` names: by its slug, its name or one of its other names, ignoring case. */
const findLabel = (labels: DocumentLabel[], given: string): DocumentLabel | undefined => {
  const folded = given.toLocaleLowerCase();
  return labels.find((label) => label.slug === given) ?? labels.find((label) => [label.name, ...label.aliases].some((name) => name.toLocaleLowerCase() === folded));
};

/** The slug of the correspondent or type `given` names, or for one there is not its own slug, which no document names. */
export const labelSlugIfAny = async (cmd: Command, kind: LabelKind, given: string): Promise<string> =>
  findLabel(await listLabels(cmd, kind), given.trim())?.slug ?? slugOf(given);

/** How many names an error lists at most. */
const NAMES_LISTED = 40;

/**
 * The slug of the correspondent or type `given` names, for narrowing a list to it: by its slug or a
 * name, or by a part of one that only one of them has (`Kestrel` for Kestrel Mutual Insurance). One
 * that names none is refused with the names there are, those with that part first.
 */
export const knownLabelSlug = async (cmd: Command, kind: LabelKind, given: string): Promise<string> => {
  const labels = await listLabels(cmd, kind);
  const exact = findLabel(labels, given.trim());
  if (exact) return exact.slug;
  const folded = given.trim().toLocaleLowerCase();
  const holds = (label: DocumentLabel) => folded !== '' && [label.name, ...label.aliases].some((name) => name.toLocaleLowerCase().includes(folded));
  const near = labels.filter(holds);
  if (near.length === 1) return near[0].slug;
  const names = [...near, ...labels.filter((label) => !holds(label))].map((label) => label.name);
  const listed = names.length > NAMES_LISTED ? `${names.slice(0, NAMES_LISTED).join(', ')} and ${names.length - NAMES_LISTED} more` : names.join(', ');
  throw new DocumentError(
    `${near.length ? `more than one ${kind.noun} is called ${given}` : `no ${kind.noun} ${given}`}: there ${names.length === 1 ? 'is' : 'are'} ${listed || 'none'}`,
  );
};

/** The slug of the correspondent or type `given` names; a name none has makes a new one, its file named after the name. */
const labelSlug = async (cmd: Command, kind: LabelKind, given: string): Promise<string> => {
  const wanted = given.trim();
  const labels = await listLabels(cmd, kind);
  const found = findLabel(labels, wanted);
  if (found) return found.slug;
  const base = slugOf(wanted);
  let slug = base;
  for (let n = 2; labels.some((label) => label.slug === slug); n++) slug = `${base}-${n}`;
  await writeText(cmd, `${kind.folder}/${slug}.yaml`, stringify({ name: wanted }));
  return slug;
};

const titleOf = (name: string, attrs: DocumentAttrs): string => attrs.title?.trim() || (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name);

const cardOf = (path: string, attrs: DocumentAttrs, birth: number): DocumentCard => {
  const name = basename(path);
  return {
    path,
    name,
    title: titleOf(name, attrs),
    ...(attrs.mimetype ? { mimetype: attrs.mimetype } : {}),
    ...(attrs.width && attrs.height ? { width: attrs.width, height: attrs.height } : {}),
    ...(attrs.sha256 ? { version: attrs.sha256.slice(0, 12) } : {}),
    inbox: path.startsWith(`${INBOX}/`),
    ...(attrs.correspondent ? { correspondent: attrs.correspondent } : {}),
    ...(attrs.documentType ? { documentType: attrs.documentType } : {}),
    ...(attrs.documentDate ? { documentDate: attrs.documentDate } : {}),
    tags: attrs.tags ?? [],
    ...(attrs.asn !== undefined ? { asn: attrs.asn } : {}),
    ...(attrs.note ? { note: attrs.note } : {}),
    addedAt: new Date(birth).toISOString(),
    ...(attrs.suggested ? { suggested: attrs.suggested } : {}),
    ...(attrs.searchable ? { searchable: `${path}/${attrs.searchable}` } : {}),
    ...(attrs.scannedFrom?.length ? { photos: attrs.scannedFrom } : {}),
    ...(attrs.splitFrom ? { splitFrom: attrs.splitFrom } : {}),
    ...(attrs.fields && Object.keys(attrs.fields).length ? { fields: attrs.fields } : {}),
  };
};

/** When a node was made, in milliseconds: its birthtime, which the store gives as a number or a date. */
const bornOf = (props: { birthtime?: { timestamp?: unknown } }): number => {
  const at = props.birthtime?.timestamp;
  return at instanceof Date ? at.getTime() : typeof at === 'number' ? at : typeof at === 'string' ? Date.parse(at) : 0;
};

/** The document at `arg`, a path from the caller's directory; a `DocumentError` when it is no file the caller can read. */
export const readDocument = async (cmd: Command, arg: string | undefined): Promise<DocumentCard> => {
  if (!arg) throw new DocumentError('missing document');
  const path = resolve(cmd.cwd, arg);
  let node;
  try {
    node = await cmd.sys.vfs.get<DocumentAttrs>(cmd.access, path);
  } catch {
    throw new DocumentError(`${path}: no such document`);
  }
  if (node.type !== 'file') throw new DocumentError(`${path}: not a file`);
  const card = cardOf(path, node.attrs, bornOf(node.props));
  if (!isVisitor(cmd.access)) return card;
  const { name, title, mimetype, width, height, version, inbox, addedAt, searchable } = card;
  return { path, name, title, mimetype, width, height, version, inbox, addedAt, searchable, tags: [] };
};

/** The highest archive serial number any document has. */
const highestAsn = async (cmd: Command): Promise<number> => {
  const rows = await cmd.sys.vfs.query(ADMIN_ACCESS, {
    types: ['file'],
    where: [{ ref: 'asn', op: 'exists' }],
    orderBy: { ref: 'asn', dir: 'desc' },
    limit: 1,
  });
  const asn = rows[0]?.node.attrs.asn;
  return typeof asn === 'number' ? asn : 0;
};

/** Write `fields` to the document at `path`; an empty one takes its attr away. */
export const describeDocument = async (cmd: Command, path: string, fields: DocumentFields): Promise<DocumentCard> => {
  await ensureRoot(cmd);
  const attrs: Record<string, unknown> = {};
  if (fields.title !== undefined) attrs.title = fields.title.trim() || null;
  if (fields.note !== undefined) attrs.note = fields.note.trim() || null;
  if (fields.correspondent !== undefined) attrs.correspondent = fields.correspondent.trim() ? await labelSlug(cmd, CORRESPONDENT, fields.correspondent) : null;
  if (fields.documentType !== undefined) attrs.documentType = fields.documentType.trim() ? await labelSlug(cmd, DOCUMENT_TYPE, fields.documentType) : null;
  if (fields.documentDate !== undefined) {
    const date = fields.documentDate.trim();
    if (date && !isDocumentDate(date)) throw new DocumentError(`a document's date is YYYY-MM-DD or YYYY-MM, got '${date}'`);
    attrs.documentDate = date || null;
  }
  if (fields.tags !== undefined) {
    const tags = [...new Set(fields.tags.map((tag) => tag.trim()).filter(Boolean))];
    attrs.tags = tags.length ? tags : null;
  }
  if (fields.asn !== undefined) {
    const asn = fields.asn === 'next' ? await highestAsn(cmd) + 1 : fields.asn;
    if (asn !== null && (!Number.isInteger(asn) || asn < 1)) throw new DocumentError(`an archive serial number is a whole number from 1, got '${fields.asn}'`);
    if (asn !== null) {
      const taken = await cmd.sys.vfs.query(ADMIN_ACCESS, { types: ['file'], where: [{ ref: 'asn', op: 'eq', value: asn }], limit: 2 });
      const other = taken.find((row) => row.absPath !== path);
      if (other) throw new DocumentError(`archive serial number ${asn} is taken`);
    }
    attrs.asn = asn;
  }
  if (fields.values !== undefined && Object.keys(fields.values).length) {
    const defs = await listFields(cmd);
    const node = await cmd.sys.vfs.get<DocumentAttrs>(cmd.access, path);
    const values: Record<string, FieldValue> = { ...(node.attrs.fields ?? {}) };
    const today = systemDay();
    for (const [given, text] of Object.entries(fields.values)) {
      const def = findField(defs, given);
      if (!def) throw new DocumentError(`no field ${given}: ${defs.map((each) => each.slug).join(', ') || 'none is defined'}; define one with document-field`);
      if (!text.trim()) {
        delete values[def.slug];
        continue;
      }
      const parsed = parseValue(def, text, today);
      if ('problem' in parsed) throw new DocumentError(parsed.problem);
      if (def.kind === 'document') {
        const target = resolve(cmd.cwd, String(parsed.value));
        if (!(await cmd.sys.vfs.exists(cmd.access, target))) throw new DocumentError(`${def.name}: no document ${target}`);
        values[def.slug] = target;
      } else values[def.slug] = parsed.value;
    }
    attrs.fields = Object.keys(values).length ? values : null;
    const keys = Object.fromEntries(
      Object.entries(values).flatMap(([slug, value]) => {
        const def = defs.find((each) => each.slug === slug);
        const key = def && sortKeyOf(def, value);
        return key ? [[slug, key]] : [];
      }),
    );
    attrs.fieldKeys = Object.keys(keys).length ? keys : null;
  }
  if (Object.keys(attrs).length === 0) throw new DocumentError('nothing to change');
  await cmd.sys.vfs.update(cmd.access, path, { attrs: { ...attrs, ...WORDS_KEPT } });
  return readDocument(cmd, path);
};

/** A folder name made of a label's name: no slashes, never empty or a dot name. */
const folderName = (name: string): string => name.replace(/[/\\]/g, '-').replace(/^\.+/, '').trim() || 'unnamed';

/**
 * Where `document` is filed under the root, by `template`: `{year}`, `{month}`, `{correspondent}`
 * and `{type}`, each the document's own; a part whose value it lacks is left out.
 */
const filedFolder = (template: string, document: DocumentCard, names: { correspondent?: string; type?: string }): string => {
  const date = document.documentDate ?? document.addedAt.slice(0, 10);
  const values: Record<string, string | undefined> = {
    year: date.slice(0, 4),
    month: date.slice(5, 7),
    correspondent: names.correspondent,
    type: names.type,
  };
  const parts = template.split('/').map((part) =>
    part.replace(/\{(\w+)\}/g, (_, key: string) => {
      if (!(key in values)) throw new DocumentError(`${template}: no such part {${key}}; there are {year}, {month}, {correspondent} and {type}`);
      return values[key] ?? '';
    }).trim()
  ).filter(Boolean).map(folderName);
  return parts.join('/');
};

/**
 * File the document at `path`: move it under the root to the folder the path template makes of
 * it, keeping its name, with a number before its extension when that is taken. One filed already
 * moves when what decides its folder has changed. The photos a document was made of go to the
 * trash once it is filed, and the batch scan it was cut from once all its parts are.
 */
export const fileDocument = async (cmd: Command, path: string): Promise<FiledDocument> => {
  await ensureRoot(cmd);
  const document = await readDocument(cmd, path);
  if (!isDocumentPath(path)) throw new DocumentError(`${path} is not in ${DOCUMENTS_ROOT}`);
  const [correspondents, types] = await Promise.all([listLabels(cmd, CORRESPONDENT), listLabels(cmd, DOCUMENT_TYPE)]);
  const folder = filedFolder(cmd.env.CFG_DOCUMENTS_PATH?.trim() || DEFAULT_PATH, document, {
    correspondent: correspondents.find((label) => label.slug === document.correspondent)?.name,
    type: types.find((label) => label.slug === document.documentType)?.name,
  });
  const target = folder ? `${DOCUMENTS_ROOT}/${folder}` : DOCUMENTS_ROOT;
  if (target === INBOX || isFolder(target)) throw new DocumentError(`CFG_DOCUMENTS_PATH would file ${path} into ${target}`);
  /** Settle who reads the document where it is filed, `at`. */
  const settle = async (at: string): Promise<FiledDocument> => {
    // One put in the inbox with a mode of its own, by a move or over SFTP, may be anyone's to read.
    const { left, why } = await closeToOthers(cmd, at, true, isKeptPath);
    if (left) await cmd.writeError(`${left} of it could not be closed to whoever is not signed in, the first ${why}\n`);
    const linksLeft = await moveLinks(cmd, at, at);
    return { from: path, path: at, ...(linksLeft ? { linksLeft } : {}) };
  };
  if (dirname(path) === target) return await settle(path);
  let parent = DOCUMENTS_ROOT;
  for (const part of folder ? folder.split('/') : []) {
    const next = `${parent}/${part}`;
    if (!(await cmd.sys.vfs.exists(cmd.access, next, { follow: false }))) {
      await cmd.sys.vfs.create(cmd.access, 'directory', parent, part, { props: { mode: SHARED_MODE } });
    }
    parent = next;
  }
  const name = document.name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let free = name;
  for (let n = 2; await cmd.sys.vfs.exists(cmd.access, `${target}/${free}`, { follow: false }); n++) free = `${stem} (${n})${ext}`;
  await cmd.sys.vfs.rename(cmd.access, dirname(path), name, target, free, { failIfExists: true });
  const filed = `${target}/${free}`;
  const answer = await settle(filed);
  let photoLinksLeft = 0;
  if (document.photos) {
    photoLinksLeft += await discardPictures(cmd, path, document.photos);
    await cmd.sys.vfs.update(cmd.access, filed, { attrs: { scannedFrom: null } });
  }
  if (document.splitFrom) {
    await cmd.sys.vfs.update(cmd.access, filed, { attrs: { splitFrom: null } });
    photoLinksLeft += await discardRun(cmd, document.splitFrom);
  }
  return { ...answer, ...(photoLinksLeft ? { photoLinksLeft } : {}) };
};

export type ListOptions = {
  inbox?: boolean;
  /** What has been filed, without what waits in the inbox. */
  filed?: boolean;
  correspondent?: string;
  documentType?: string;
  tag?: string;
  from?: string;
  to?: string;
  text?: string;
  /** Filters on fields, each a field's value compared or whether a document has it. */
  fields?: FieldFilter[];
  /** What the library is sorted by: the documents' own dates, or a field's values. */
  sort?: { by: string; dir: 'asc' | 'desc' };
  after?: string;
  limit: number;
};

/** The `where` of a listing's filters. */
/** The `where` of filters on fields, by their definitions. */
const fieldWhere = (filters: FieldFilter[], defs: FieldDef[]): AttrCondition[] => {
  const today = systemDay();
  return filters.map((filter) => {
    const def = findField(defs, filter.field);
    if (!def) throw new DocumentError(`no field ${filter.field}: ${defs.map((each) => each.slug).join(', ') || 'none is defined'}`);
    const term = filterTerm(def, filter, today);
    if ('problem' in term) throw new DocumentError(term.problem);
    return { ref: term.ref, op: filter.op, ...(term.value !== undefined ? { value: term.value } : {}) } as AttrCondition;
  });
};

const filtersOf = (options: ListOptions) => [
  ...(options.correspondent ? [{ ref: 'correspondent', op: 'eq' as const, value: options.correspondent }] : []),
  ...(options.documentType ? [{ ref: 'documentType', op: 'eq' as const, value: options.documentType }] : []),
  ...(options.tag ? [{ ref: 'tags', op: 'has' as const, value: options.tag }] : []),
  ...(options.from ? [{ ref: 'documentDate', op: 'gte' as const, value: options.from }] : []),
  // A month's date sorts before its days, so `--to 2025-03` holds all of March.
  ...(options.to ? [{ ref: 'documentDate', op: 'lte' as const, value: options.to.length === 7 ? `${options.to}-31` : options.to }] : []),
];

/** How many documents the inbox lists at most: it is a queue to work through, not a library. */
const INBOX_LIMIT = 1000;
/** How many documents one query reads at most where all it matches are wanted: to look for words among, or those a date field names. */
const SEARCHED = 5000;

/** How well a document's title, name or note holds `words`: all of one, its start, or somewhere in it. */
const nameScore = (card: DocumentCard, words: string): number => {
  let best = 0;
  for (const value of [card.title, card.name, card.note ?? '']) {
    const folded = value.toLocaleLowerCase();
    if (folded.includes(words)) best = Math.max(best, folded === words ? 1 : folded.startsWith(words) ? 0.9 : 0.75);
  }
  return best;
};

/**
 * The documents among `cards` that `words` find, best first: those whose text holds them as
 * written, then by their title, name or note, and by what their text is about. Without the media
 * service, by what is written alone.
 */
const searchCards = async (cmd: Command, cards: (DocumentCard & { id: string })[], words: string, limit: number): Promise<DocumentCard[]> => {
  const folded = words.toLocaleLowerCase();
  const said = await findWords(cmd, DOCUMENTS_ROOT, words);
  let byText = new Map<string, { similarity: number }>();
  try {
    byText = await rankByText(cmd, cards.map((card) => card.id), words, limit);
  } catch {
    // The media service is down or there is none: the names and the words still find what they hold.
  }
  return cards
    .map((card) => ({ card, score: Math.max(nameScore(card, folded), said.get(card.path)?.score ?? 0, byText.get(card.id)?.similarity ?? 0) }))
    .filter((each) => each.score > 0)
    .sort((a, b) => b.score - a.score || a.card.path.localeCompare(b.card.path))
    .slice(0, limit)
    .map(({ card: { id: _id, ...card } }) => card);
};

/**
 * Where a page of the library starts: among the dated documents or the undated after them, and after which.
 * Percent-encoded in `next`, since a name or value may be outside what `btoa` takes.
 */
type Cursor = { undated?: true; after?: { value: string | null; id: string } };

/**
 * A page of documents. The inbox lists all that wait in it, the oldest first or by the sort asked
 * for; otherwise what has been filed, and what waits too unless `filed` is asked for, by the
 * documents' own dates, the newest first, or by a field's values either way, and then those without
 * by name. A filed document comes without what its text suggested, which `readDocument` has. Both narrow to a correspondent, a type, a tag, a span of dates and
 * fields' values. Words rank what is left, the best
 * first, in one page: a text that holds them as written, then the title, name or note, then what
 * the text is about.
 */
export const listDocuments = async (cmd: Command, options: ListOptions): Promise<DocumentPage> => {
  await ensureRoot(cmd);
  for (const date of [options.from, options.to]) {
    if (date && !isDocumentDate(date)) throw new DocumentError(`a date is YYYY-MM-DD or YYYY-MM, got '${date}'`);
  }
  let cursor: Cursor = {};
  if (options.after) {
    try {
      cursor = JSON.parse(decodeURIComponent(atob(options.after)));
    } catch {
      throw new DocumentError(`--after is not a page this command answered: '${options.after}'`);
    }
  }
  const words = options.text?.trim() ?? '';
  const defs = options.fields?.length || (options.sort && options.sort.by !== 'date') ? await listFields(cmd) : [];
  const onFields = fieldWhere(options.fields ?? [], defs);
  // What the library is sorted by, the documents' own dates unless a field is named; those without
  // it come after, by name.
  let sortRef: AttrCondition['ref'] = 'documentDate';
  if (options.sort && options.sort.by !== 'date') {
    const def = findField(defs, options.sort.by);
    if (!def) throw new DocumentError(`no field ${options.sort.by} to sort by: date, or ${defs.map((each) => each.slug).join(', ')}`);
    sortRef = { path: fieldPath(def) };
  }
  const sameRef = (ref: AttrCondition['ref']) => JSON.stringify(ref) === JSON.stringify(sortRef);
  const sortDir = options.sort?.dir ?? 'desc';
  // A span of dates, or a filter that asks for the sorted field's value, leaves the documents without one out.
  const dated = sortRef === 'documentDate' ? Boolean(options.from || options.to) : onFields.some((where) => sameRef(where.ref) && where.op !== 'missing');
  const ask = (undated: boolean, after: Cursor['after'], limit: number) =>
    cmd.sys.vfs.query(cmd.access, {
      types: ['file'],
      within: options.inbox ? INBOX : DOCUMENTS_ROOT,
      ...(options.inbox ? {} : { notWithin: [...(options.filed ? [INBOX] : []), ...HOUSEHOLD_FOLDERS] }),
      where: [
        ...filtersOf(options) as AttrCondition[],
        ...onFields,
        ...(undated ? [{ ref: options.inbox ? 'documentDate' : sortRef, op: 'missing' as const }] : []),
        // A photo made into a document waits beside it, and is not one of its own; nor is a batch
        // scan cut into the documents it holds.
        ...(options.filed ? [] : [{ ref: 'scannedInto', op: 'missing' as const }]),
        { ref: 'splitInto', op: 'missing' as const },
      ],
      orderBy: undated ? { ref: 'name', dir: 'asc' as const } : options.inbox ? { ref: 'documentDate', dir: 'desc' as const } : { ref: sortRef, dir: sortDir },
      ...(after ? { after } : {}),
      limit: limit + 1,
    });
  const cardsOf = (rows: Awaited<ReturnType<typeof ask>>) =>
    rows.filter((row) => isDocumentPath(row.absPath)).map((row) => {
      const { suggested, ...card } = cardOf(row.absPath, row.node.attrs as DocumentAttrs, bornOf(row.node.props));
      return { ...card, ...(card.inbox && suggested ? { suggested } : {}), id: row.id };
    });
  const plain = (cards: ReturnType<typeof cardsOf>) => cards.map(({ id: _id, ...card }) => card);

  if (options.inbox) {
    const rows = await ask(true, undefined, INBOX_LIMIT).then(async (undated) => [...await ask(false, undefined, INBOX_LIMIT), ...undated]);
    const cards = plain(cardsOf(rows)).sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.path.localeCompare(b.path));
    // A sort asked for orders what waits by it, those without the value after, as they came.
    if (options.sort) {
      const by = options.sort.by === 'date' ? undefined : findField(defs, options.sort.by);
      const keyOf = (card: DocumentCard): string | undefined => {
        if (!by) return card.documentDate;
        const value = card.fields?.[by.slug];
        return value === undefined ? undefined : sortKeyOf(by, value) ?? String(value);
      };
      const sign = options.sort.dir === 'asc' ? 1 : -1;
      cards.sort((a, b) => {
        const [ka, kb] = [keyOf(a), keyOf(b)];
        if (ka === undefined || kb === undefined) return ka === kb ? 0 : ka === undefined ? 1 : -1;
        return sign * ka.localeCompare(kb);
      });
    }
    return words ? { documents: await searchCards(cmd, cardsOf(rows), words, options.limit) } : { documents: cards };
  }
  if (words) {
    const rows = [...await ask(false, undefined, SEARCHED), ...(dated ? [] : await ask(true, undefined, SEARCHED))];
    return { documents: await searchCards(cmd, cardsOf(rows), words, options.limit) };
  }
  // The dated first, a page at a time, then the undated, which a span of dates leaves out.
  const page: ReturnType<typeof cardsOf> = [];
  let next: Cursor | undefined;
  if (!cursor.undated) {
    const rows = await ask(false, cursor.after, options.limit);
    page.push(...cardsOf(rows.slice(0, options.limit)));
    const last = rows[options.limit - 1];
    if (rows.length > options.limit && last) next = { after: { value: last.sortValue, id: last.id } };
    else if (!dated) next = { undated: true };
  }
  if (cursor.undated || (next?.undated && page.length < options.limit)) {
    const room = options.limit - page.length;
    const rows = await ask(true, cursor.undated ? cursor.after : undefined, room);
    page.push(...cardsOf(rows.slice(0, room)));
    const last = rows[room - 1];
    next = rows.length > room && last ? { undated: true, after: { value: last.sortValue, id: last.id } } : undefined;
  }
  return { documents: plain(page), ...(next ? { next: btoa(encodeURIComponent(JSON.stringify(next))) } : {}) };
};

/** A document and the day one of its date fields names: a month's last day when only the month is known. */
type DatedDocument = { day: string; card: DocumentCard };

const lastDayOf = (month: string): string => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);

/**
 * The documents the caller can read whose field `slug` names a day from `from` to `to`, both
 * YYYY-MM-DD, the earliest first. Those in the inbox count; a photo or a scan made into other
 * documents does not.
 */
export const documentsDated = async (cmd: Command, slug: string, from: string, to: string): Promise<DatedDocument[]> => {
  const ref = { path: ['fields', slug] };
  const rows = await cmd.sys.vfs.query(cmd.access, {
    types: ['file'],
    within: DOCUMENTS_ROOT,
    notWithin: HOUSEHOLD_FOLDERS,
    where: [
      // A month sorts before its days, so the month of `from` holds every value that may reach it.
      { ref, op: 'gte', value: from.slice(0, 7) },
      { ref, op: 'lte', value: to },
      { ref: 'scannedInto', op: 'missing' },
      { ref: 'splitInto', op: 'missing' },
    ],
    orderBy: { ref, dir: 'asc' },
    limit: SEARCHED,
  });
  return rows.filter((row) => isDocumentPath(row.absPath)).flatMap((row) => {
    const card = cardOf(row.absPath, row.node.attrs as DocumentAttrs, bornOf(row.node.props));
    const value = card.fields?.[slug];
    if (typeof value !== 'string' || !isDocumentDate(value)) return [];
    const day = value.length === 7 ? lastDayOf(value) : value;
    return day >= from && day <= to ? [{ day, card }] : [];
  });
};

/** Say `error` on stderr as `name`'s failure, and answer the exit code for it. */
export const fail = async (cmd: Command, name: string, error: unknown): Promise<number> => {
  await cmd.writeError(`${name}: ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
};
