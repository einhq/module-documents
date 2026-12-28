/**
 * Who reads and changes a file made of other documents: no one who could not read each of them.
 *
 * A file made in a folder takes the folder's own access, which would show the pages of a payslip kept
 * to one person to the whole household. So a PDF made of a document's pages, of photos or of several
 * documents is given what they have.
 *
 * A share link is one document's, or one photo's: what is made of it is not opened by its link, but
 * for the file that takes its place, which the link moves to (`moveLinks`). A document made of photos
 * takes the place of none of them, as it can hold more pages than the photo that was shared.
 */
import { basename, dirname, join } from '@std/path';
import {
  ADMIN_ACCESS,
  type Command,
  isLinkUid,
  MODE_HIDDEN,
  type Node,
  type NodeChildEntry,
  type NodeEntry,
  NodeNotFoundError,
  type NodeProps,
  shq,
  USERS_GID,
  VISITOR_ATTRS_ATTR,
} from '@ein/client';
import type { ShareLink } from '@ein/api';

type Owned = Pick<NodeProps, 'uid' | 'gid' | 'mode' | 'acl'>;

/** What a file is made with before `giveAccess` has settled who reads it: its maker's alone. */
export const MAKERS_ALONE = { mode: 0o700, acl: [] };

/**
 * The access of a file made by `uid` of nodes with the access `sources`: theirs when they are alike.
 * Where their owners, groups or access lists differ it is its maker's; what any of them keeps from the
 * group or everyone is kept from them, and with other groups or access lists it is its maker's alone;
 * hidden when any is. Their share links are left out.
 */
export const accessOfAll = (made: Owned[], uid: Owned['uid']): Owned => {
  const sources = made.map((source) => ({ ...source, acl: source.acl?.filter((entry) => !isLinkUid(entry.uid)) }));
  const [first, ...rest] = sources;
  const alike = <T>(of: (source: Owned) => T) => rest.every((source) => JSON.stringify(of(source)) === JSON.stringify(of(first)));
  const listed = alike((source) => source.acl ?? []);
  const grouped = listed && alike((source) => source.gid);
  const hidden = sources.some((source) => source.mode & MODE_HIDDEN) ? MODE_HIDDEN : 0;
  const shared = sources.reduce((mode, source) => mode & source.mode, 0o777) & (grouped ? 0o077 : 0);
  return {
    uid: grouped && alike((source) => source.uid) ? first.uid : uid,
    gid: first.gid,
    mode: hidden | 0o700 | shared,
    acl: listed ? first.acl ?? [] : [],
  };
};

/**
 * Give the file at `path`, which the caller has just made of `sources`, the access they have together.
 * One made in a hidden folder stays hidden, and a share link that opens the folder and each source opens it too.
 */
export const giveAccess = async (cmd: Command, path: string, sources: { props: Owned }[]): Promise<void> => {
  // As the administrator: the owner may be another than the one who made it, who could change them.
  const { props: made } = await cmd.sys.vfs.get(ADMIN_ACCESS, path);
  const props = accessOfAll(sources.map((source) => source.props), cmd.access.uid);
  const { props: folder } = await cmd.sys.vfs.get(ADMIN_ACCESS, dirname(path));
  const readBy = (acl: Owned['acl'], uid?: number) => acl?.some((entry) => entry.uid === uid && entry.mode & 0o4);
  const links = folder.acl?.filter((entry) => isLinkUid(entry.uid) && entry.mode & 0o4 && sources.every((source) => readBy(source.props.acl, entry.uid))) ?? [];
  await cmd.sys.vfs.update(ADMIN_ACCESS, path, { props: { ...props, acl: [...props.acl ?? [], ...links], mode: props.mode | (made.mode & MODE_HIDDEN) } });
};

/** The share links that open the node at `path` itself, those that have ended left out. */
export const linksOf = async (cmd: Command, path: string): Promise<ShareLink[]> => {
  const { props } = await cmd.sys.vfs.get(ADMIN_ACCESS, path);
  if (!props.acl?.some((entry) => isLinkUid(entry.uid))) return [];
  const listed = await cmd.execute(`JSON_OUTPUT=1 share-link list ${shq(path)}`);
  if (listed.code !== 0) throw new Error(`the links that open ${path} could not be read: ${listed.stderr.trim()}`);
  return (JSON.parse(listed.stdout) as ShareLink[]).filter(({ expiresAt }) => expiresAt === undefined || expiresAt > Date.now());
};

/**
 * Have the share links that open the document at `from` open the one at `to`, which takes its place:
 * the addresses sent stay good, and show the document as it is now. With both the same, they pass
 * through the folder it was put in. A link that has ended, or that the caller may not let through,
 * stays where it is: it is no reason to refuse the change to the document. Answers how many that had
 * not ended were left so, and open the document no more.
 */
export const moveLinks = async (cmd: Command, from: string, to: string): Promise<number> => {
  let left = 0;
  for (const { id } of await linksOf(cmd, from)) {
    const moved = await cmd.execute(`share-link move ${shq(id)} ${shq(to)} > /dev/null`);
    if (moved.code === 0) continue;
    left++;
    await cmd.writeError(`the link ${id} no longer opens the document: ${moved.stderr.trim()}\n`);
  }
  return left;
};

/**
 * What whoever opened a document's share link reads of its attrs, besides what its bytes are served
 * by: what shows it, and not what the household says of it, nor which other documents and photos it
 * names. It is on the root and its folders, whose new files take it, and goes on a document with
 * whatever is written of it (`WORDS_KEPT`), so EiN keeps the rest from them.
 */
const LINK_SHOWS = ['title', 'angle', 'mirror', 'pages', 'searchable'];

/** The attr that keeps what is said of a document from whoever is not signed in. */
export const WORDS_KEPT = { [VISITOR_ATTRS_ATTR]: LINK_SHOWS };

/** Everyone else's reading and writing. */
const OTHERS = 0o006;

/** The attribute of a node that keeps its own access against changes made further up (`access-set --pin`). */
const PINNED_ATTR = 'accessPinned';

/** How many nodes of a folder are looked through, with all that is below them, before the next: what is held in memory at once. */
const BATCH = 500;

type AccessList = NonNullable<Owned['acl']>;

/** The share links that `acl` lets read. A store answers a node without a list with null. */
const readingLinks = (acl?: AccessList | null): AccessList => (acl ?? []).filter((entry) => isLinkUid(entry.uid) && entry.mode & 0o4);

/**
 * The access `props` with everyone else's reading and writing taken away: what they had is given to
 * the group `users`, which everyone with an account is in, and `links`, the share links that open
 * the folder or document the node is in, are let in beside those it has. Undefined when everyone else has neither.
 */
const closed = ({ mode, gid, ...own }: Owned, links: AccessList): Pick<Owned, 'mode' | 'acl'> | undefined => {
  if (!(mode & OTHERS)) return undefined;
  const acl = own.acl ?? [];
  const had = mode & 0o007;
  let list = [...acl, ...links.filter((link) => !acl.some((entry) => entry.uid === link.uid))];
  if (gid !== USERS_GID) {
    list = list.some((entry) => entry.gid === USERS_GID)
      ? list.map((entry) => entry.gid === USERS_GID ? { ...entry, mode: entry.mode | had } : entry)
      : [...list, { gid: USERS_GID, mode: had }];
  }
  return { mode: (gid === USERS_GID ? mode | had << 3 : mode) & ~OTHERS, ...(list.length ? { acl: list } : {}) };
};

/** The attrs that say what a file's bytes are, which whoever reads them is told whatever the file keeps from them. */
const FILE_ATTRS = [
  ...['name', 'mimetype', 'size', 'sha256', 'writtenAt', 'lostAt', 'immutable', 'frozen', 'sourceId', 'shown'],
  ...['takenAt', 'takenAtUtc', 'takenAtManual', 'width', 'height', 'duration'],
];

/** Whether anything is said in `attrs` that a link's visitor is not to read. */
const says = (attrs: Node['attrs']): boolean => Object.keys(attrs).some((name) => name !== VISITOR_ATTRS_ATTR && !FILE_ATTRS.includes(name) && !LINK_SHOWS.includes(name));

/** What could not be mended, or looked through: how much there is, and the first of it. */
type Left = { left: number; why?: string };

/** How many nodes everyone else could read or write, how many documents told a link's visitor what is said of them, and what is left so. */
type Closed = Left & { open: number; told: number };

/** Count the node at `path` in `answer` as left as it is for `reason`; one removed meanwhile is open to nobody. */
const leave = (answer: Left, path: string, reason: unknown): void => {
  if (reason instanceof NodeNotFoundError) return;
  answer.left++;
  answer.why ??= `${path}: ${reason instanceof Error ? reason.message : reason}`;
};

/**
 * Take reading and writing from everyone else, whoever is not signed in among them, on the node at
 * `path` and all below it, and keep what is said of each document from whoever opens its share link,
 * on every file and folder `isKept` holds for; or only count them, the documents alone, without `apply`. The
 * group `users`, which everyone with an account is in, gets what everyone else had, and a share
 * link that opens the folder or document a node is in reads the node still, unless that is pinned or
 * holds the comments on a document or a folder.
 * Softlinks are left: what one grants is its target's to say. What is mounted there is closed too, where
 * that takes nothing from who has an account: a host folder or an SFTP server keeps no access lists.
 * What cannot be closed is passed over and told of in the answer. Interrupted, it stops between batches,
 * and run again it does the rest.
 */
export const closeToOthers = async (cmd: Command, path: string, apply: boolean, isKept: (path: string) => boolean): Promise<Closed> => {
  const { vfs } = cmd.sys;
  const open = new Set<string>();
  const told = new Set<string>();
  const seen = new Set<string>();
  const mounted = vfs.mounts(ADMIN_ACCESS);
  const mounts = new Set(mounted.map((mount) => mount.point.absPath));
  const readOnly = new Set<NodeEntry['vfs']>(mounted.filter((mount) => mount.options?.readonly).map((mount) => mount.vfs));
  /** Whether a VFS keeps the access lists and attrs a node is given, once one was. */
  const keepsGiven = new Map<NodeEntry['vfs'], boolean>();
  const answer: Closed = { open: 0, told: 0, left: 0 };

  type Change = { ref: NodeEntry; props?: Pick<Owned, 'mode' | 'acl'>; attrs?: typeof WORDS_KEPT };

  /**
   * Whether the VFS of `change` keeps the access list and attrs in it. They are written alone the first time
   * some are given in a VFS, to see them kept before everyone else's bits are taken.
   */
  const isKeeping = async ({ ref, props, attrs }: Change): Promise<boolean> => {
    const acl = props?.acl;
    if (!acl && !attrs) return true;
    let keeps = keepsGiven.get(ref.vfs);
    if (keeps === undefined) {
      const [outcome] = await vfs.updateEach(ADMIN_ACCESS, [{ ref, ...(acl ? { props: { acl } } : {}), ...(attrs ? { attrs } : {}) }]);
      if (outcome.status === 'rejected') throw outcome.reason;
      keeps = acl ? Boolean(outcome.value.props.acl?.length) : Array.isArray(outcome.value.attrs[VISITOR_ATTRS_ATTR]);
      keepsGiven.set(ref.vfs, keeps);
    }
    return keeps;
  };

  /** Write `changes`, passing over those that cannot be. */
  const write = async (changes: Change[]): Promise<void> => {
    const writable: Change[] = [];
    for (const change of changes) {
      const { ref, props } = change;
      try {
        if (await isKeeping(change)) writable.push(change);
        else if (props?.acl) leave(answer, ref.absPath, 'what it is mounted from keeps no access lists, so it has to be closed there');
        // What keeps no attrs has none that say anything.
        else if (props) writable.push({ ref, props });
      } catch (error) {
        leave(answer, ref.absPath, error);
      }
    }
    for (const [at, outcome] of (await vfs.updateEach(ADMIN_ACCESS, writable)).entries()) {
      const { ref: { absPath }, props } = writable[at];
      if (outcome.status === 'rejected') leave(answer, absPath, outcome.reason);
      else if (props && outcome.value.props.mode & OTHERS) leave(answer, absPath, 'what it is mounted from did not let its mode be changed');
    }
  };

  /** A node to look through: `inDocument` when it is a document or lies in one, and `links` are those that read it. */
  type Folder = { entry: NodeEntry; inDocument: boolean; links: AccessList };
  type Found = { entry: NodeEntry; node: Node; childCount: number; within?: Folder };

  /** Settle the nodes `found`; answers those among them to look through. */
  const settle = async (found: Found[]): Promise<Folder[]> => {
    const next: Folder[] = [];
    const changes: Change[] = [];
    for (const { entry, node: { type, props, attrs }, childCount, within } of found) {
      if (within && props.softlink !== undefined) continue;
      // An id is one node's only in the VFS it is in.
      const id = `${entry.absPath.slice(0, -entry.vfsAbsPath.length)}\0${entry.id}`;
      const isSaying = says(attrs);
      // What is under a document, its renditions and its text, is no document. In a read-only mount nothing
      // more will be said, so what says nothing now can stay as it is.
      const telling = !within?.inDocument && (type === 'file' || type === 'directory') && isKept(entry.absPath) &&
        JSON.stringify(attrs[VISITOR_ATTRS_ATTR]) !== JSON.stringify(LINK_SHOWS) && (isSaying || !readOnly.has(entry.vfs));
      if (telling && isSaying && type === 'file') told.add(id);
      // A node may be in more than one folder: its access is settled once.
      // The comments folder of a document, or a comment on a folder: core gives no link an entry on them.
      const isSaid = within?.inDocument ? basename(entry.absPath) === 'comments' : props.tier === 'db' && basename(dirname(entry.absPath)) === 'comments';
      const change = open.has(id) ? undefined : closed(props, attrs[PINNED_ATTR] === true || isSaid ? [] : within?.links ?? []);
      if (change) open.add(id);
      if (change || telling) changes.push({ ref: entry, ...(change ? { props: change } : {}), ...(telling ? { attrs: WORDS_KEPT } : {}) });
      if (seen.has(id)) continue;
      seen.add(id);
      // What is made in a node before it is settled takes what it had, its thumbnails say, so each
      // one changed is looked through afterwards, one that was empty too.
      if (!within || childCount > 0 || (apply && (change || telling))) {
        next.push({ entry, inDocument: within?.inDocument || type === 'file', links: readingLinks(change?.acl ?? props.acl) });
      }
    }
    if (apply) await write(changes);
    return next;
  };

  /** What is in `folder`, as it was listed; what is mounted in it is another VFS's. */
  const inside = async (folder: Folder, listing: NodeChildEntry[]): Promise<Found[]> => {
    const found: Found[] = [];
    for (const { name, node, childCount } of listing) {
      const absPath = join(folder.entry.absPath, name);
      if (!mounts.has(absPath)) {
        found.push({ entry: { id: node.id, vfs: folder.entry.vfs, vfsAbsPath: join(folder.entry.vfsAbsPath, name), absPath }, node, childCount, within: folder });
        continue;
      }
      try {
        // A mount whose storage is away is listed as empty: only the mount says so.
        const entry = await vfs.resolveEntry(ADMIN_ACCESS, absPath);
        found.push({ entry, node: await vfs.get(ADMIN_ACCESS, entry), childCount: await vfs.childCount(ADMIN_ACCESS, entry), within: folder });
      } catch (error) {
        leave(answer, absPath, `what is mounted there cannot be read: ${error instanceof Error ? error.message : error}`);
      }
    }
    return found;
  };

  // To write, which refuses the administrator a softlink that someone else laid: it may lead anywhere.
  const top = await vfs.resolveEntry(ADMIN_ACCESS, path, { write: apply });
  const [first] = await settle([{ entry: top, node: await vfs.get(ADMIN_ACCESS, top), childCount: 0 }]);
  for (let after: string | undefined, more = true; more && !cmd.interrupted;) {
    const page = await vfs.children(ADMIN_ACCESS, top, { page: { limit: BATCH, after } });
    let folders = await settle(await inside(first, page));
    while (folders.length > 0 && !cmd.interrupted) {
      const some = folders.splice(0, BATCH);
      const found: Found[] = [];
      for (const [at, listing] of (await vfs.childrenMany(ADMIN_ACCESS, some.map((folder) => folder.entry))).entries()) {
        if (listing.status === 'fulfilled') {
          found.push(...await inside(some[at], listing.value));
          continue;
        }
        const { absPath } = some[at].entry;
        // What is not found may be a mount in it, with the folder there still, as is one whose storage does not answer.
        const isThere = await vfs.exists(ADMIN_ACCESS, absPath).catch(() => true);
        if (isThere) leave(answer, absPath, `it cannot be listed: ${listing.reason instanceof Error ? listing.reason.message : listing.reason}`);
      }
      folders = [...await settle(found), ...folders];
    }
    after = page.at(-1)?.name;
    more = page.length === BATCH;
  }
  return { ...answer, open: open.size, told: told.size };
};

/** The attrs only this module writes, each of which marks a file as one it has described. */
const MARKS = ['suggested', 'correspondent', 'documentType', 'documentDate', 'asn', 'fields'];

/** Files read per query of `keepElsewhere`. */
const PAGE = 500;

/**
 * Keep what is said of every document that lies outside the library from whoever opens its share link,
 * or only count them without `apply`. One in a trash has no path and is passed over, and so is one that
 * cannot be written, which the answer tells of.
 */
export const keepElsewhere = async (cmd: Command, apply: boolean): Promise<Left & { told: number }> => {
  const found = new Set<string>();
  const answer: Left = { left: 0 };
  for (const ref of MARKS) {
    let after: { value: null; id: string } | undefined;
    for (;;) {
      const where = [{ ref, op: 'exists' as const }, { ref: VISITOR_ATTRS_ATTR, op: 'missing' as const }];
      const rows = await cmd.sys.vfs.query(ADMIN_ACCESS, { types: ['file'], where, limit: PAGE, ...(after ? { after } : {}) });
      for (const { id, absPath } of rows) {
        if (cmd.interrupted) return { ...answer, told: found.size };
        if (found.has(id) || absPath.startsWith('/archive/documents/')) continue;
        found.add(id);
        if (!apply) continue;
        try {
          await cmd.sys.vfs.update(ADMIN_ACCESS, absPath, { attrs: WORDS_KEPT });
        } catch (error) {
          leave(answer, absPath, error);
        }
      }
      if (rows.length < PAGE) break;
      after = { value: null, id: rows[rows.length - 1].id };
    }
  }
  return { ...answer, told: found.size };
};
