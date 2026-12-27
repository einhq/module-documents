/**
 * Photographed pages made a document: the PDF EMS makes of photos of a paper (`document.scan`),
 * each page found in its photo, flattened, stood up and evenly lit, in order.
 *
 * In the inbox a photo put there loose becomes a document of its own, `<its name>.pdf` beside it;
 * the photos in a folder of the inbox become one, `<the folder's name>.pdf` beside the folder, their
 * pages in the order of their names, once no photo has come into the folder for `SETTLE_MS`. A
 * photo come later makes the folder's document again, all its photos in it. The document names
 * its photos (`scannedFrom`) and each photo it (`scannedInto`): the inbox lists the document and
 * not the photos, which are kept until it is filed and then go to the trash.
 *
 * EMS writes into a hidden temp beside the document, which takes its name only once it holds
 * bytes, so an interrupted run never leaves half a PDF. The PDF has no text layer of its own: the
 * media pipelines read it, and `document-searchable` lays one, as for any scan.
 */
import { basename, dirname } from '@std/path';
import { type Command, shq } from '@ein/client';
import { documentScan, EmsNotServedError } from '@ems/client';
import { giveAccess, linksOf, MAKERS_ALONE, moveLinks, WORDS_KEPT } from './access.ts';
import type { ScannedDocument, ScannedPage } from './api.ts';

/** The inbox; `store.ts` names it too, and imports this file. */
const INBOX = '/archive/documents/inbox';
/** How long no photo may have come into an inbox folder before its photos are made a document. */
export const SETTLE_MS = 60_000;
const TEMP_PREFIX = '.scan-';

type PictureAttrs = { mimetype?: string; angle?: number; mirror?: boolean; scannedInto?: string; scannedFrom?: string[] };

/** Whether a file of this mimetype is a photo that can be made a document. */
const isPicture = (mimetype: string | undefined): boolean => Boolean(mimetype?.startsWith('image/'));

const stemOf = (name: string): string => name.includes('.') && !name.startsWith('.') ? name.slice(0, name.lastIndexOf('.')) : name;

const bornOf = (props: { birthtime?: { timestamp?: unknown } }): number => {
  const at = props.birthtime?.timestamp;
  return at instanceof Date ? at.getTime() : typeof at === 'number' ? at : typeof at === 'string' ? Date.parse(at) : 0;
};

/** `name`, or the first of `name (2)`, `name (3)`… free in `dir`. */
const freeName = async (cmd: Command, dir: string, name: string): Promise<string> => {
  const stem = stemOf(name);
  const ext = name.slice(stem.length);
  let free = name;
  for (let n = 2; await cmd.sys.vfs.exists(cmd.access, `${dir}/${free}`, { follow: false }); n++) free = `${stem} (${n})${ext}`;
  return free;
};

/** What is said about a document, which the next making of it, from more photos or of its own pages, keeps. */
export const DESCRIBED = ['title', 'correspondent', 'documentType', 'documentDate', 'tags', 'asn', 'note', 'fields', 'fieldKeys'];

/**
 * One PDF of the photos `pictures`, a page each in their order, written to `target` (a name taken
 * by another file gets a number), read by those who read all the photos. The document made of some of
 * them before, while it is still where it was made and its pages are as they were made, is replaced,
 * its name, its access, its share links and what was said about it kept. Each photo is stamped with the
 * document, and the document with its photos. A share link of a photo opens the photo and not the document.
 */
export const scanPictures = async (cmd: Command, pictures: string[], target: string): Promise<ScannedDocument> => {
  const nodes = await Promise.all(pictures.map((path) => cmd.sys.vfs.get<PictureAttrs>(cmd.access, path)));
  const notPicture = pictures.find((_, index) => nodes[index].type !== 'file' || !isPicture(nodes[index].attrs.mimetype));
  if (notPicture) return { pictures, pages: [], skipped: `${notPicture} is not a photo` };
  const dir = dirname(target);
  // The document these photos were made into before, if it is still where it was made.
  const madeInto = nodes.map((node) => node.attrs.scannedInto).find((path): path is string => typeof path === 'string' && dirname(path) === dir);
  const made = madeInto ? await cmd.sys.vfs.get<Record<string, unknown>>(cmd.access, madeInto).catch(() => undefined) : undefined;
  const before = made?.attrs.pagesEditedAt ? undefined : made;
  const tempName = `${TEMP_PREFIX}${crypto.randomUUID()}.pdf`;
  const temp = `${dir}/${tempName}`;
  await cmd.sys.vfs.create(cmd.access, 'file', dir, tempName, { props: MAKERS_ALONE, attrs: { name: tempName, mimetype: 'application/pdf', size: 0 } });
  try {
    let pages: ScannedPage[];
    try {
      ({ pages } = await documentScan(
        cmd,
        pictures.map((path, index) => ({ path, mimetype: nodes[index].attrs.mimetype, angle: nodes[index].attrs.angle, mirror: nodes[index].attrs.mirror })),
        temp,
      ));
    } catch (error) {
      if (error instanceof EmsNotServedError) return { pictures, pages: [], skipped: 'the media service makes no documents of photos' };
      throw error;
    }
    const stat = await cmd.sys.vfs.statX(cmd.access, temp) as { size?: number; sha256?: string };
    if (!(Number(stat.size) > 0)) throw new Error('document.scan wrote no bytes');
    const kept = before ? Object.fromEntries(DESCRIBED.filter((key) => before.attrs[key] !== undefined).map((key) => [key, before.attrs[key]])) : {};
    await giveAccess(cmd, temp, before ? [before] : nodes);
    if (before) {
      await moveLinks(cmd, madeInto!, temp);
      try {
        await cmd.sys.vfs.unlink(cmd.access, madeInto!, dir, { recursive: true });
      } catch (error) {
        await moveLinks(cmd, temp, madeInto!);
        throw error;
      }
    }
    const name = before ? basename(madeInto!) : await freeName(cmd, dir, basename(target));
    await cmd.sys.vfs.update(cmd.access, temp, {
      attrs: { ...kept, name, size: stat.size, sha256: stat.sha256, mimetype: 'application/pdf', scannedFrom: pictures, ...WORDS_KEPT },
    });
    await cmd.sys.vfs.rename(cmd.access, dir, tempName, dir, name, { failIfExists: true });
    const path = `${dir}/${name}`;
    for (const picture of pictures) await cmd.sys.vfs.update(cmd.access, picture, { attrs: { scannedInto: path } });
    return { path, pictures, pages };
  } finally {
    if (await cmd.sys.vfs.exists(cmd.access, temp).catch(() => false)) await cmd.sys.vfs.unlink(cmd.access, temp, dir, { recursive: true }).catch(() => false);
  }
};

/** The latest making in each folder photos lie in, while one is under way: the next waits for it. */
const making = new Map<string, Promise<unknown>>();

/**
 * Make the document the inbox makes of the photo at `path` (`inboxUnit`), one at a time in each
 * folder: photos that came together have a run each at once, and the second finds the document
 * the first made. A `#!ts` command runs in EiN's one process, so the wait holds for all of them.
 */
export const scanInbox = async (cmd: Command, path: string): Promise<ScannedDocument> => {
  const folder = dirname(path);
  const make = async (): Promise<ScannedDocument> => {
    const unit = await inboxUnit(cmd, path);
    return 'skipped' in unit ? { pictures: [path], pages: [], skipped: unit.skipped } : await scanPictures(cmd, unit.pictures, unit.target);
  };
  const run = (making.get(folder) ?? Promise.resolve()).then(make, make);
  making.set(folder, run);
  try {
    return await run;
  } finally {
    if (making.get(folder) === run) making.delete(folder);
  }
};

/** What the inbox makes of a photo in it: its photos and the document they become, or why nothing is made yet. */
type InboxUnit = { pictures: string[]; target: string } | { skipped: string };

/** A photo of an inbox folder: its name, when it came, and the document it was made into. */
type FolderPhoto = { name: string; born: number; scannedInto?: string };

/**
 * The document an inbox folder's `photos` become: all of them, in the order of their names, once
 * none has come for `SETTLE_MS` before `now`; nothing while one is still coming or when each is
 * made into one already.
 */
export const folderUnit = (folder: string, photos: FolderPhoto[], now: number): InboxUnit => {
  if (photos.every((photo) => photo.scannedInto)) return { skipped: 'its folder is made into a document' };
  if (photos.some((photo) => now - photo.born < SETTLE_MS)) return { skipped: 'photos are still coming into its folder' };
  const names = photos.map((photo) => photo.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return { pictures: names.map((name) => `${folder}/${name}`), target: `${dirname(folder)}/${basename(folder)}.pdf` };
};

/**
 * The document the inbox makes of the photo at `path`: the photo alone when it lies loose in the
 * inbox, its folder's photos together when it is in one of the inbox's folders (`folderUnit`).
 * Nothing when it is made into one already, or lies anywhere else.
 */
const inboxUnit = async (cmd: Command, path: string): Promise<InboxUnit> => {
  const node = await cmd.sys.vfs.get<PictureAttrs>(cmd.access, path);
  if (node.type !== 'file' || !isPicture(node.attrs.mimetype)) return { skipped: 'not a photo' };
  const folder = dirname(path);
  if (folder === INBOX) {
    if (node.attrs.scannedInto) return { skipped: `made into ${node.attrs.scannedInto}` };
    return { pictures: [path], target: `${INBOX}/${stemOf(basename(path))}.pdf` };
  }
  if (dirname(folder) !== INBOX) return { skipped: 'neither in the inbox nor in a folder of it' };
  const photos = (await cmd.sys.vfs.children(cmd.access, folder))
    .filter((entry) => entry.node.type === 'file' && isPicture((entry.node.attrs as PictureAttrs).mimetype) && !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, born: bornOf(entry.node.props), scannedInto: (entry.node.attrs as PictureAttrs).scannedInto }));
  return folderUnit(folder, photos, Date.now());
};

/**
 * Put the photos a filed document was made of in the trash, those still in the inbox and made
 * into it, and the inbox folder they were in when it is left empty. `from` is where the document
 * lay when the photos were stamped with it. Answers how many share links opened a photo that went,
 * and open nothing now.
 */
export const discardPictures = async (cmd: Command, from: string, pictures: string[]): Promise<number> => {
  const ours: string[] = [];
  for (const picture of pictures) {
    if (!picture.startsWith(`${INBOX}/`)) continue;
    const node = await cmd.sys.vfs.get<PictureAttrs>(cmd.access, picture).catch(() => undefined);
    if (node?.attrs.scannedInto === from) ours.push(picture);
  }
  if (ours.length === 0) return 0;
  const links = (await Promise.all(ours.map((picture) => linksOf(cmd, picture)))).flat();
  const put = await cmd.execute(`trash put ${ours.map(shq).join(' ')}`);
  if (put.code !== 0) throw new Error(`the photos it was made of could not go to the trash: ${put.stderr.trim()}`);
  for (const { id, path } of links) await cmd.writeError(`the link ${id} no longer opens the photo ${path}, which is in the trash\n`);
  for (const folder of new Set(ours.map(dirname))) {
    if (folder === INBOX) continue;
    if ((await cmd.sys.vfs.children(cmd.access, folder)).length === 0) await cmd.sys.vfs.unlink(cmd.access, folder, INBOX).catch(() => false);
  }
  return links.length;
};
