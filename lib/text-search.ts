/**
 * Documents found by their text: the text the media pipelines read from a file — a PDF's or a Word
 * file's own, or what OCR made of a scan or a photographed page — is embedded under
 * `<file>/metadata/content`, each vector node carrying the words it was made from (`text`). A query
 * is embedded into the same space and compared with the vectors of the files asked about alone
 * (`rankByText`), and its words are looked for in those texts as they stand (`findWords`).
 */
import type { Command } from '@ein/client';
import { embedQuery, isContentPartName, isTextVectorName, TEXT_VECTOR_NAMES } from '@ems/text-embedding';

/** Vectors fetched per result wanted, since one long document's parts can take several places. */
const PART_OVERFETCH = 5;

/** The children of `parents` with one of `names` (or any name), by parent. */
export const childrenOf = async (cmd: Command, parents: string[], names?: string[]): Promise<Map<string, string[]>> => {
  const links = parents.length === 0 ? new Map() : await cmd.sys.vfs.getChildLinksByIds(cmd.access, parents);
  const found = new Map<string, string[]>();
  for (const [parent, list] of links) {
    const ids = (list as { id: string; name: string }[]).filter((entry) => !names || names.includes(entry.name)).map((entry) => entry.id);
    if (ids.length > 0) found.set(parent as string, ids);
  }
  return found;
};

/**
 * Each file's text vectors, by vector id: the current space's `content/<type>`, and for a long
 * text its parts under it (`content/<type>/c<N>`).
 */
export const vectorsOf = async (cmd: Command, files: string[]): Promise<Map<string, string>> => {
  const metadata = await childrenOf(cmd, files, ['metadata']);
  const content = await childrenOf(cmd, [...metadata.values()].flat(), ['content']);
  const vectors = await childrenOf(cmd, [...content.values()].flat(), ['embedding', ...TEXT_VECTOR_NAMES]);
  const parts = await childrenOf(cmd, [...vectors.values()].flat());
  const fileOf = new Map<string, string>();
  for (const file of files) {
    for (const metadataId of metadata.get(file) ?? []) {
      for (const contentId of content.get(metadataId) ?? []) {
        for (const vectorId of vectors.get(contentId) ?? []) {
          fileOf.set(vectorId, file);
          for (const partId of parts.get(vectorId) ?? []) fileOf.set(partId, file);
        }
      }
    }
  }
  return fileOf;
};

/**
 * How well each of `files` (by id) is about `query`, the best `limit` of those above the text
 * space's floor: its similarity, and the same on the space's levels (`level`: 0 at its floor, 1 at
 * its strict level), as `search`'s `document` channel takes it. A file is as good as its best part.
 * None when none of them has text yet.
 */
export const rankByText = async (cmd: Command, files: string[], query: string, limit: number): Promise<Map<string, { similarity: number; level: number }>> => {
  const fileOf = await vectorsOf(cmd, files);
  const scores = new Map<string, { similarity: number; level: number }>();
  if (fileOf.size === 0) return scores;
  const embedded = await embedQuery(cmd, query);
  const matches = await cmd.sys.vfs.findSimilar(cmd.access, embedded.type, embedded.bytes, limit * PART_OVERFETCH, embedded.floor, [...fileOf.keys()]);
  for (const match of matches) {
    const file = fileOf.get(match.id);
    const level = (match.similarity - embedded.floor) / (embedded.strict - embedded.floor);
    if (file && (scores.get(file)?.similarity ?? -1) < match.similarity) scores.set(file, { similarity: match.similarity, level });
  }
  return scores;
};

/**
 * The scores of a text that holds the query as it is written, above every similarity, which is at
 * most 1: as words of their own, or inside a longer word ("4471" in "77204471030").
 */
export const SAID_WORDS = 1.2;
export const SAID_INSIDE = 1.1;

/** The shortest query looked for as written: a trigram index serves three characters and more. */
const SAID_MIN_LENGTH = 3;
/** Texts holding the words that are enough for one search, and how many are asked for at most. */
const SAID_WANTED = 200;
const SAID_ASKED_CAP = 32_000;

/** Whether `query` stands in `text` as words of its own, rather than inside a longer word. */
const saysAsWords = (text: string, query: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}])${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(text);

/** The file a text vector belongs to: `<file>/metadata/content/<type>`, or a part of it, `…/<type>/c<N>`. */
const fileOf = (vector: string): string | undefined => {
  const segments = vector.split('/');
  const at = isContentPartName(segments.at(-1)!) ? -2 : -1;
  if (!isTextVectorName(segments.at(at)!) || segments.at(at - 1) !== 'content' || segments.at(at - 2) !== 'metadata') return undefined;
  const file = segments.slice(0, at - 2).join('/');
  return file.includes('/metadata/') ? undefined : file;
};

/**
 * The files under `root` whose text holds `query` as written, ignoring case, by their path: a text
 * that holds it as words of its own is the document meant (`confident`). Served by the archive's
 * trigram index on the vectors' `text` where there is one, by a scan where there is not. A query
 * cannot ask for the vectors under one tree (a file's own children are not within its directory),
 * so it asks the whole store, for more each time, until enough of the texts are under `root`.
 */
export const findWords = async (cmd: Command, root: string, query: string): Promise<Map<string, { score: number; confident: boolean }>> => {
  const found = new Map<string, { score: number; confident: boolean }>();
  const wanted = query.trim();
  if (wanted.length < SAID_MIN_LENGTH) return found;
  let rows: { absPath: string; node: { attrs: Record<string, unknown> } }[] = [];
  for (let asked = SAID_WANTED * 2;; asked = Math.min(asked * 4, SAID_ASKED_CAP)) {
    const all = await cmd.sys.vfs.query(cmd.access, { types: ['embedding'], where: [{ ref: 'text', op: 'contains', value: wanted }], limit: asked });
    rows = all.filter((row) => row.absPath.startsWith(`${root}/`));
    if (all.length < asked || rows.length >= SAID_WANTED || asked >= SAID_ASKED_CAP) break;
  }
  for (const row of rows) {
    const file = fileOf(row.absPath);
    if (!file) continue;
    const confident = saysAsWords(String(row.node.attrs.text ?? ''), wanted);
    const score = confident ? SAID_WORDS : SAID_INSIDE;
    if ((found.get(file)?.score ?? 0) < score) found.set(file, { score, confident });
  }
  return found;
};
