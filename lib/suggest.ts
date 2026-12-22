/**
 * What a document's text suggests it is: its correspondent, its type and its own date.
 *
 * - **A rule** in a correspondent's or a type's file (`match`, `rules.ts`) that the text matches is
 *   sure, and wins.
 * - **A correspondent's name**, or one of its other names, standing in the text as words of its
 *   own is sure: a letterhead names its sender. The first in the text wins, as the sender stands
 *   above the addressee. A type's name says little (an invoice need not say "invoice"), so types
 *   are found by rules and by the documents like them alone.
 * - **The filed documents most like it**, by their text vectors: the label of the nearest that has
 *   one, from `SIMILAR_FLOOR`, and sure from `SIMILAR_SURE`. A household files few documents from
 *   each sender, often one, so the nearest filed document is the classifier: a trained direction
 *   per label would have nothing to learn from.
 * - **The date** the text gives as its own (`dates.ts`).
 * - **Fields' values**, of the fields offered for its type (its own, or the one suggested), read
 *   beside the labels each field names (`fields.ts`).
 *
 * Read with the caller's access: the text, the labels and the filed documents it may read.
 */
import { basename } from '@std/path';
import type { Command } from '@ein/client';
import type { DocumentLabel, DocumentSuggestions, SuggestedFieldValue, SuggestedValue } from './api.ts';
import { readDate } from './dates.ts';
import { formatValue, suggestField } from './fields.ts';
import { matchesRule, nameAt } from './rules.ts';
import {
  CORRESPONDENT,
  describeDocument,
  DOCUMENT_TYPE,
  type DocumentFields,
  DOCUMENTS_ROOT,
  fieldsFor,
  HOUSEHOLD_FOLDERS,
  INBOX,
  isDocumentPath,
  listFields,
  listLabels,
  readDocument,
} from './store.ts';
import { childrenOf, vectorsOf } from './text-search.ts';
import { isTextVectorName } from '@ems/text-embedding';

/**
 * How alike two documents' texts must be, in the text space, for the one filed to say what the
 * other is, and from where that is sure. Bills from one sender in one layout sit above 0.9; two
 * senders' bills of a kind near 0.8.
 */
const SIMILAR_FLOOR = 0.8;
const SIMILAR_SURE = 0.9;
/** Filed documents looked at, and nearest ones asked for. */
const FILED = 5000;
const NEAREST = 10;

/** A file's extracted text, or '' when it has none (yet). */
const textOf = async (cmd: Command, path: string): Promise<string> => {
  try {
    const handle = await cmd.sys.vfs.open(cmd.access, `${path}/metadata/content`, { mode: 'r' });
    try {
      return await new Response(handle.readable).text();
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
};

/** The label a rule or a name in the text gives, the sure kind of suggestion. */
const byWords = (text: string, labels: DocumentLabel[], names: boolean): SuggestedValue | undefined => {
  const ruled = labels.find((label) => label.match && matchesRule(text, label.match));
  if (ruled) return { value: ruled.slug, by: 'rule', score: 1, sure: true, because: `${ruled.match!.kind}: ${ruled.match!.value}` };
  if (!names) return undefined;
  let best: { label: DocumentLabel; at: number } | undefined;
  for (const label of labels) {
    const at = nameAt(text, [label.name, ...label.aliases]);
    if (at >= 0 && (!best || at < best.at)) best = { label, at };
  }
  return best && { value: best.label.slug, by: 'name', score: 1, sure: true, because: best.label.name };
};

/** The vector a file's text is compared by: its one vector, or its first part's. */
const vectorOf = async (cmd: Command, file: string): Promise<{ id: string; type: string } | undefined> => {
  const node = await cmd.sys.vfs.get(cmd.access, file);
  const metadata = (await childrenOf(cmd, [node.id], ['metadata'])).get(node.id) ?? [];
  const content = (await childrenOf(cmd, metadata, ['content'])).get(metadata[0] ?? '') ?? [];
  const links = content.length ? await cmd.sys.vfs.getChildLinksByIds(cmd.access, content) : new Map();
  const vector = ([...links.values()].flat() as { id: string; name: string }[]).find((entry) => isTextVectorName(entry.name));
  if (!vector) return undefined;
  const parts = (await childrenOf(cmd, [vector.id], ['c0'])).get(vector.id);
  return { id: parts?.[0] ?? vector.id, type: vector.name };
};

/** The filed documents' labels, by the ids of their text vectors. */
const filedLabels = async (cmd: Command): Promise<Map<string, { file: string; correspondent?: string; documentType?: string }>> => {
  const rows = await cmd.sys.vfs.query(cmd.access, {
    types: ['file'],
    within: DOCUMENTS_ROOT,
    notWithin: [INBOX, ...HOUSEHOLD_FOLDERS],
    limit: FILED,
  });
  const files = new Map(
    rows.filter((row) => isDocumentPath(row.absPath) && (row.node.attrs.correspondent || row.node.attrs.documentType)).map((row) => [row.id, {
      file: row.absPath,
      correspondent: row.node.attrs.correspondent as string | undefined,
      documentType: row.node.attrs.documentType as string | undefined,
    }]),
  );
  const byVector = new Map<string, { file: string; correspondent?: string; documentType?: string }>();
  for (const [vector, file] of await vectorsOf(cmd, [...files.keys()])) byVector.set(vector, files.get(file)!);
  return byVector;
};

/** The nearest filed documents' correspondent and type, from their similarity to this one's text. */
const bySimilar = async (cmd: Command, path: string): Promise<{ correspondent?: SuggestedValue; documentType?: SuggestedValue }> => {
  const own = await vectorOf(cmd, path);
  if (!own) return {};
  const filed = await filedLabels(cmd);
  if (filed.size === 0) return {};
  const bytes = (await cmd.sys.vfs.getVectors(cmd.access, own.type, [own.id])).get(own.id);
  if (!bytes) return {};
  const nearest = await cmd.sys.vfs.findSimilar(cmd.access, own.type, bytes, NEAREST, SIMILAR_FLOOR, [...filed.keys()]);
  const found: { correspondent?: SuggestedValue; documentType?: SuggestedValue } = {};
  for (const match of nearest.sort((a, b) => b.similarity - a.similarity)) {
    const labels = filed.get(match.id);
    if (!labels || labels.file === path) continue;
    for (const field of ['correspondent', 'documentType'] as const) {
      const value = labels[field];
      if (value && !found[field]) {
        found[field] = { value, by: 'similar', score: match.similarity, sure: match.similarity >= SIMILAR_SURE, because: basename(labels.file) };
      }
    }
  }
  return found;
};

/** What the document at `path` suggests it is; nothing for a text not read yet. */
export const suggestFor = async (cmd: Command, path: string, today = new Date().toISOString().slice(0, 10)): Promise<DocumentSuggestions> => {
  const text = await textOf(cmd, path);
  const suggested: DocumentSuggestions = { at: new Date().toISOString() };
  if (!text.trim()) return suggested;
  const [correspondents, types] = await Promise.all([listLabels(cmd, CORRESPONDENT), listLabels(cmd, DOCUMENT_TYPE)]);
  const similar = await bySimilar(cmd, path).catch(() => ({} as Awaited<ReturnType<typeof bySimilar>>));
  const correspondent = byWords(text, correspondents, true) ?? similar.correspondent;
  const documentType = byWords(text, types, false) ?? similar.documentType;
  const date = readDate(text, today);
  // The fields offered for its type, the one it has or the one suggested, with labels to read them by.
  const own = await cmd.sys.vfs.get<{ documentType?: string; fields?: Record<string, unknown> }>(cmd.access, path);
  const values: Record<string, SuggestedFieldValue> = {};
  for (const def of fieldsFor(await listFields(cmd), own.attrs.documentType ?? documentType?.value, own.attrs.fields)) {
    const found = suggestField(def, text);
    if (found) values[def.slug] = found;
  }
  return {
    ...(correspondent ? { correspondent } : {}),
    ...(documentType ? { documentType } : {}),
    ...(date ? { documentDate: { value: date.date, by: 'text' as const, score: date.score, sure: date.sure, because: date.line } } : {}),
    ...(Object.keys(values).length ? { fields: values } : {}),
    at: suggested.at,
  };
};

/** What is suggested as a person reads it, a line each: the value, and where it came from. */
export const suggestionLines = (suggested: DocumentSuggestions | undefined): string[] => {
  if (!suggested) return [];
  const { at: _, fields, ...labels } = suggested;
  return [
    ...Object.entries(labels).map(([name, { value, by, score, sure, because }]) =>
      `${name}: ${value}  (${by}${sure ? ', sure' : ''}, ${score.toFixed(2)}${because ? `: ${because}` : ''})`
    ),
    ...Object.entries(fields ?? {}).map(([slug, { value, line }]) => `${slug}: ${formatValue(value)}  (text: ${line})`),
  ];
};

/**
 * Keep `suggested` on the document at `path`, stamped `suggestedAt`, which the pipeline that
 * suggests passes a file by. With `CFG_DOCUMENTS_SUGGESTIONS` at `apply`, the sure ones are also set
 * as the document's own, in the fields it has none of.
 */
export const keepSuggestions = async (cmd: Command, path: string, suggested: DocumentSuggestions): Promise<void> => {
  await cmd.sys.vfs.update(cmd.access, path, { attrs: { suggested, suggestedAt: suggested.at } });
  if (cmd.env.CFG_DOCUMENTS_SUGGESTIONS !== 'apply') return;
  const document = await readDocument(cmd, path);
  const fields: DocumentFields = {};
  if (suggested.correspondent?.sure && !document.correspondent) fields.correspondent = suggested.correspondent.value;
  if (suggested.documentType?.sure && !document.documentType) fields.documentType = suggested.documentType.value;
  if (suggested.documentDate?.sure && !document.documentDate) fields.documentDate = suggested.documentDate.value;
  const values = Object.entries(suggested.fields ?? {}).filter(([slug]) => document.fields?.[slug] === undefined);
  if (values.length) fields.values = Object.fromEntries(values.map(([slug, found]) => [slug, formatValue(found.value)]));
  if (Object.keys(fields).length > 0) await describeDocument(cmd, path, fields);
};
