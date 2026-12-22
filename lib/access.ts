/**
 * Who reads and changes a file made of other documents: no one who could not read each of them.
 *
 * A file made in a folder takes the folder's own access, which would show the pages of a payslip kept
 * to one person to the whole household. So a PDF made of a document's pages, of photos or of several
 * documents is given what they have.
 */
import { ADMIN_ACCESS, type Command, MODE_HIDDEN, type NodeProps } from '@ein/client';

type Owned = Pick<NodeProps, 'uid' | 'gid' | 'mode' | 'acl'>;

/** What a file is made with before `giveAccess` has settled who reads it: its maker's alone. */
export const MAKERS_ALONE = { mode: 0o700, acl: [] };

/**
 * The access of a file made by `uid` of nodes with the access `sources`: theirs when they are alike.
 * Where their owners, groups or access lists differ it is its maker's; what any of them keeps from the
 * group or everyone is kept from them, and with other groups or access lists it is its maker's alone;
 * hidden when any is.
 */
export const accessOfAll = (sources: Owned[], uid: Owned['uid']): Owned => {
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

/** Give the file at `path`, which the caller has just made of `sources`, the access they have together. */
export const giveAccess = async (cmd: Command, path: string, sources: { props: Owned }[]): Promise<void> => {
  // As the administrator: the owner may be another than the one who made it, who could change them.
  await cmd.sys.vfs.update(ADMIN_ACCESS, path, { props: accessOfAll(sources.map((source) => source.props), cmd.access.uid) });
};
