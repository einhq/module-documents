/**
 * A document's pages changed: turned, removed, put in another order, merged with another document's,
 * or shown side by side to do it.
 *
 * A PDF is never changed in place. EMS copies the pages that are left into a new PDF
 * (`document.assemble`), which takes the old one's name, access and description, and the old one goes
 * to the caller's trash. The new file has none of what was made of the old one, so the pipelines read
 * its text, draw its first page and make its searchable copy as for any new document. It carries
 * `pagesReadAt`, so it is not cut again at a separator sheet left in it, and `pagesEditedAt`, so photos
 * come later do not make it again.
 *
 * The pictures of the pages are one sheet, the document's child `pages.avif`, drawn the first time
 * they are asked for and again when the document's bytes are others.
 */
import { basename, dirname } from '@std/path';
import { type Command, type Node, NodeAlreadyExistsError, type NodeAttrs, shq, verifyAccess } from '@ein/client';
import { documentAssemble, documentThumbnails, EmsNotServedError } from '@ems/client';
import { giveAccess, MAKERS_ALONE, moveLinks, WORDS_KEPT } from './access.ts';
import type { DocumentPages, MergedDocument, PageSheet } from './api.ts';
import { DESCRIBED, discardPictures } from './scan.ts';
import { discardRun, readPages } from './split.ts';
import { type DocumentAttrs, DocumentError, INBOX } from './store.ts';

const TEMP_PREFIX = '.pages-';
const SHEET_NAME = 'pages.avif';

type Turn = 0 | 90 | 180 | 270;
/** A page of the document, 1-based, and the degrees clockwise it is turned by. */
type PlannedPage = { page: number; turn: Turn };

/** What is asked of a document's pages, each by its number, 1-based, in the document as it is. */
type PageChanges = {
  /** Degrees clockwise for a page, or for every page when none is named. */
  rotate?: { page?: number; degrees: number }[];
  remove?: number[];
  order?: number[];
};

/**
 * The pages a document of `count` pages has after `changes`, in their order. An order names every
 * page that is left, each once, so none goes missing unsaid.
 */
export const planPages = (count: number, changes: PageChanges): PlannedPage[] => {
  const known = (page: number) => {
    if (!Number.isInteger(page) || page < 1 || page > count) throw new DocumentError(`it has ${count} ${count === 1 ? 'page' : 'pages'}; no page ${page}`);
    return page;
  };
  const removed = new Set((changes.remove ?? []).map(known));
  const left = Array.from({ length: count }, (_, index) => index + 1).filter((page) => !removed.has(page));
  if (left.length === 0) throw new DocumentError('that removes every page; put the document in the trash instead');
  const turns = new Map<number, number>();
  for (const { page, degrees } of changes.rotate ?? []) {
    if (degrees % 90 !== 0) throw new DocumentError(`a page is turned by 90, 180 or 270 degrees, got '${degrees}'`);
    for (const each of page === undefined ? left : [known(page)]) turns.set(each, (turns.get(each) ?? 0) + degrees);
  }
  let order = left;
  if (changes.order) {
    order = changes.order.map(known);
    const twice = order.find((page, index) => order.indexOf(page) !== index);
    if (twice !== undefined) throw new DocumentError(`the order names page ${twice} twice`);
    const gone = order.find((page) => removed.has(page));
    if (gone !== undefined) throw new DocumentError(`page ${gone} is both removed and in the order`);
    const missing = left.filter((page) => !order.includes(page));
    if (missing.length) {
      throw new DocumentError(`the order leaves out ${missing.length === 1 ? 'page' : 'pages'} ${missing.join(', ')}; name every page that stays, or remove those`);
    }
  }
  return order.map((page) => ({ page, turn: ((turns.get(page) ?? 0) % 360 + 360) % 360 as Turn }));
};

type PdfNode = Node<DocumentAttrs & NodeAttrs>;

/** The PDF at `path`, which the caller may change; a `DocumentError` for anything else. */
const readPdf = async (cmd: Command, path: string): Promise<PdfNode> => {
  const node = await cmd.sys.vfs.get<DocumentAttrs & NodeAttrs>(cmd.access, path).catch(() => {
    throw new DocumentError(`${path}: no such document`);
  });
  if (node.type !== 'file' || node.attrs.mimetype !== 'application/pdf') throw new DocumentError(`${path} is not a PDF`);
  if (!verifyAccess(cmd.access, node.props, 'w')) throw new DocumentError(`${path}: permission denied`);
  if (node.attrs.splitInto?.length) throw new DocumentError(`${path} is cut into its documents already`);
  return node;
};

const NOT_SERVED = 'the media service changes no pages: it needs version 0.6.8';

/** How many pages the PDF `node` has: as its text was read, or as EMS counts them. */
export const countPages = async (cmd: Command, path: string, node: { attrs: { pages?: number } }): Promise<number> => {
  const count = node.attrs.pages ?? (await readPages(cmd, path))?.count;
  if (!count) throw new DocumentError(NOT_SERVED);
  return count;
};

/** Move `paths` to the caller's trash, as one entry named `label` when they are several; the entry. */
const toTrash = async (cmd: Command, paths: string[], label?: string): Promise<string> => {
  const put = await cmd.execute(`JSON_OUTPUT=1 trash put ${paths.map(shq).join(' ')}${label ? ` --batch --label ${shq(label)}` : ''}`);
  if (put.code !== 0) throw new Error(`${paths.join(', ')} could not go to the trash: ${put.stderr.trim()}`);
  const result = JSON.parse(put.stdout) as { entries: { id: string }[]; batch?: string };
  return result.batch ?? result.entries[0].id;
};

/**
 * Put the pages `pages` of `sources` into a new PDF at `target`, with `attrs`, and the sources in the
 * trash: the sources go only once the new PDF is whole, and come back if it cannot take its name. The
 * share links of a single source open the new PDF; those of several open nothing more, as each was
 * for its own document alone.
 */
const replaceWith = async (
  cmd: Command,
  sources: { path: string; node: PdfNode }[],
  pages: { document: number; page: number; turn: Turn }[],
  target: string,
  attrs: Record<string, unknown>,
): Promise<{ count: number; trashed: string; linksLeft?: number }> => {
  const dir = dirname(target);
  const name = basename(target);
  const tempName = `${TEMP_PREFIX}${crypto.randomUUID()}.pdf`;
  const temp = `${dir}/${tempName}`;
  const now = new Date().toISOString();
  await cmd.sys.vfs.create(cmd.access, 'file', dir, tempName, {
    // Added when the document was, so the inbox keeps its place in the pile and an undated one its year.
    props: { ...MAKERS_ALONE, birthtime: sources[0].node.props.birthtime },
    attrs: { name: tempName, mimetype: 'application/pdf', size: 0, pagesReadAt: now, pagesEditedAt: now },
  });
  try {
    let count: number;
    try {
      ({ pages: count } = await documentAssemble(cmd, sources.map((source) => source.path), pages, temp));
    } catch (error) {
      if (error instanceof EmsNotServedError) throw new DocumentError(NOT_SERVED);
      throw error;
    }
    const stat = await cmd.sys.vfs.statX(cmd.access, temp) as { size?: number; sha256?: string };
    if (!(Number(stat.size) > 0)) throw new Error('document.assemble wrote no bytes');
    await cmd.sys.vfs.update(cmd.access, temp, { attrs: { ...attrs, name, size: stat.size, sha256: stat.sha256, ...WORDS_KEPT } });
    await giveAccess(cmd, temp, sources.map((source) => source.node));
    const linked = sources.length === 1;
    const linksLeft = linked ? await moveLinks(cmd, sources[0].path, temp) : 0;
    let trashed: string;
    try {
      trashed = await toTrash(cmd, sources.map((source) => source.path), sources.length > 1 ? `Merged into ${name}` : undefined);
    } catch (error) {
      if (linked) await moveLinks(cmd, temp, sources[0].path);
      throw error;
    }
    try {
      await cmd.sys.vfs.rename(cmd.access, dir, tempName, dir, name, { failIfExists: true });
    } catch (error) {
      const back = await cmd.execute(`JSON_OUTPUT=1 trash restore ${shq(trashed)}`);
      // It comes back beside whatever took its name.
      if (linked && back.code === 0) await moveLinks(cmd, temp, (JSON.parse(back.stdout) as { restored: { path: string }[] }).restored[0].path);
      if (error instanceof NodeAlreadyExistsError) throw new DocumentError(`${target} is there already`);
      throw error;
    }
    return { count, trashed, ...(linksLeft ? { linksLeft } : {}) };
  } finally {
    if (await cmd.sys.vfs.exists(cmd.access, temp).catch(() => false)) await cmd.sys.vfs.unlink(cmd.access, temp, dir, { recursive: true }).catch(() => false);
  }
};

/** Those of `keys` that `attrs` has. */
const pick = (attrs: Record<string, unknown>, keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.filter((key) => attrs[key] !== undefined).map((key) => [key, attrs[key]]));

/** Change the pages of the PDF at `path`; it keeps its name and what is known about it. */
export const editPages = async (cmd: Command, path: string, changes: PageChanges): Promise<DocumentPages> => {
  const node = await readPdf(cmd, path);
  const count = await countPages(cmd, path, node);
  const plan = planPages(count, changes);
  if (plan.length === count && plan.every(({ page, turn }, index) => page === index + 1 && turn === 0)) throw new DocumentError('that leaves every page as it is');
  // What its text suggested stands until the new text is read.
  const attrs = pick(node.attrs, [...DESCRIBED, 'suggested', 'scannedFrom', 'splitFrom']);
  const made = await replaceWith(cmd, [{ path, node }], plan.map((each) => ({ document: 0, ...each })), path, attrs);
  return { path, ...made };
};

/** What several documents' descriptions come to in one: each value the first of them that has it gives, and every tag. */
export const mergeDescriptions = (documents: Record<string, unknown>[]): Record<string, unknown> => {
  const merged: Record<string, unknown> = {};
  for (const attrs of documents) {
    for (const [key, value] of Object.entries(pick(attrs, DESCRIBED))) {
      if (key === 'tags') merged.tags = [...new Set([...(merged.tags as string[] ?? []), ...value as string[]])];
      else if (key === 'fields' || key === 'fieldKeys') merged[key] = { ...value as object, ...merged[key] as object | undefined };
      else merged[key] ??= value;
    }
  }
  return merged;
};

/**
 * Settle the batch scans the merged `sources` were cut from, each kept until its parts are filed:
 * the first source's counts `target` among its parts in their place, when `target` waits in the inbox;
 * any other goes to the trash with its last part. Answers how many share links opened a photo that
 * went with one (`discardPictures`).
 */
const settleRuns = async (cmd: Command, sources: { path: string; node: PdfNode }[], target: string, carried?: string): Promise<number> => {
  let photoLinks = 0;
  const gone = new Set(sources.map((source) => source.path).filter((path) => path !== target));
  for (const run of new Set(sources.flatMap((source) => source.node.attrs.splitFrom ?? []))) {
    const node = await cmd.sys.vfs.get<{ splitInto?: string[] }>(cmd.access, run).catch(() => undefined);
    if (!node?.attrs.splitInto) continue;
    const parts = node.attrs.splitInto.filter((part) => part !== target && !gone.has(part));
    if (run === carried) await cmd.sys.vfs.update(cmd.access, run, { attrs: { splitInto: [...parts, target] } });
    else {
      // A part at `target` is the merged document now, which does not belong to this scan.
      if (parts.length) await cmd.sys.vfs.update(cmd.access, run, { attrs: { splitInto: parts } });
      if (parts.length || !node.attrs.splitInto.includes(target)) photoLinks += await discardRun(cmd, run);
      else await toTrash(cmd, [run]);
    }
  }
  return photoLinks;
};

/**
 * Merge the PDFs at `paths` into one at `target`, their pages in the order given; described by all of
 * them, the first before the next, and read by those who read each. `target` may be one of them.
 */
export const mergeDocuments = async (cmd: Command, paths: string[], target: string): Promise<MergedDocument> => {
  const twice = paths.find((path, index) => paths.indexOf(path) !== index);
  if (twice) throw new DocumentError(`${twice} is named twice`);
  if (paths.length < 2) throw new DocumentError('name two documents or more');
  if (!target.toLowerCase().endsWith('.pdf')) throw new DocumentError(`the merged document is a PDF, named .pdf, got '${target}'`);
  if (!paths.includes(target) && await cmd.sys.vfs.exists(cmd.access, target, { follow: false })) throw new DocumentError(`${target} is there already`);
  const sources: { path: string; node: PdfNode }[] = [];
  for (const path of paths) sources.push({ path, node: await readPdf(cmd, path) });
  const pages: { document: number; page: number; turn: Turn }[] = [];
  for (const [document, { path, node }] of sources.entries()) {
    const count = await countPages(cmd, path, node);
    for (let page = 1; page <= count; page++) pages.push({ document, page, turn: 0 });
  }
  // What it was made of is kept while it waits in the inbox, as each source's was.
  const waits = dirname(target) === INBOX;
  const photos = sources.flatMap((source) => source.node.attrs.scannedFrom ?? []);
  const run = waits ? sources.map((source) => source.node.attrs.splitFrom).find(Boolean) : undefined;
  const { count, trashed } = await replaceWith(cmd, sources, pages, target, {
    ...mergeDescriptions(sources.map((source) => source.node.attrs)),
    ...(waits && photos.length ? { scannedFrom: photos } : {}),
    ...(run ? { splitFrom: run } : {}),
  });
  let photoLinksLeft = 0;
  for (const { path, node } of sources) {
    if (!node.attrs.scannedFrom?.length) continue;
    if (!waits) photoLinksLeft += await discardPictures(cmd, path, node.attrs.scannedFrom);
    else {
      for (const photo of node.attrs.scannedFrom) {
        if (await cmd.sys.vfs.exists(cmd.access, photo).catch(() => false)) await cmd.sys.vfs.update(cmd.access, photo, { attrs: { scannedInto: target } });
      }
    }
  }
  photoLinksLeft += await settleRuns(cmd, sources, target, run);
  return { path: target, count, from: paths, trashed, ...(photoLinksLeft ? { photoLinksLeft } : {}) };
};

/**
 * Settle a PDF at `path` cut by hand outside the inbox into `parts`: there is no filing to wait for,
 * so it goes to the trash. The first part takes all that was known about it; the others whom it is
 * from, its type, date and tags, which place them, and not what one document alone has.
 */
export const settleParts = async (cmd: Command, path: string, parts: string[]): Promise<string> => {
  const { attrs } = await cmd.sys.vfs.get<Record<string, unknown>>(cmd.access, path);
  const trashed = await toTrash(cmd, [path]);
  for (const [index, part] of parts.entries()) {
    const known = pick(attrs, index === 0 ? DESCRIBED : ['correspondent', 'documentType', 'documentDate', 'tags']);
    await cmd.sys.vfs.update(cmd.access, part, { attrs: { ...known, splitFrom: null } });
  }
  return trashed;
};

/** What the sheet's node keeps of how to read it, and the bytes it was drawn from. */
type SheetAttrs = { size?: number; pageSheet?: Omit<PageSheet, 'path'> & { count: number; of?: string } };

/** How many pages the PDF at `path` has, and their pictures, drawn unless they are there. */
export const showPages = async (cmd: Command, path: string): Promise<DocumentPages> => {
  const node = await readPdf(cmd, path);
  const of = node.attrs.sha256 as string | undefined;
  const sheetPath = `${path}/${SHEET_NAME}`;
  const there = await cmd.sys.vfs.get<SheetAttrs>(cmd.access, sheetPath).catch(() => undefined);
  if (there?.attrs.pageSheet && there.attrs.pageSheet.of === of && Number(there.attrs.size ?? 0) > 0) {
    const { count, of: _of, ...sheet } = there.attrs.pageSheet;
    return { path, count, sheet: { path: sheetPath, ...sheet } };
  }
  const tempName = `${TEMP_PREFIX}${crypto.randomUUID()}.avif`;
  const temp = `${path}/${tempName}`;
  await cmd.sys.vfs.create(cmd.access, 'file', path, tempName, { attrs: { sourceId: node.id, mimetype: 'image/avif' } });
  try {
    let drawn;
    try {
      drawn = await documentThumbnails(cmd, path, temp);
    } catch (error) {
      if (error instanceof EmsNotServedError) throw new DocumentError(NOT_SERVED);
      throw error;
    }
    const { count, columns, tile, pages } = drawn;
    const stat = await cmd.sys.vfs.statX(cmd.access, temp) as { size?: number; sha256?: string };
    if (!(Number(stat.size) > 0)) throw new Error('document.thumbnails wrote no bytes');
    await cmd.sys.vfs.update(cmd.access, temp, { attrs: { size: stat.size, sha256: stat.sha256, pageSheet: { count, columns, tile, pages, of } } });
    if (there) await cmd.sys.vfs.unlink(cmd.access, sheetPath, path, { recursive: true });
    await cmd.sys.vfs.rename(cmd.access, path, tempName, path, SHEET_NAME, { failIfExists: true });
    return { path, count, sheet: { path: sheetPath, columns, tile, pages } };
  } finally {
    if (await cmd.sys.vfs.exists(cmd.access, temp).catch(() => false)) await cmd.sys.vfs.unlink(cmd.access, temp, path, { recursive: true }).catch(() => false);
  }
};
