/**
 * A scanned document's searchable copy: the PDF EMS makes of a PDF with pages that carry no text,
 * or of a picture (`document.searchable`), its text laid invisibly over the words, kept as the
 * document's child `searchable.pdf`. The original is never changed.
 *
 * EMS writes into a hidden temp beside it, which becomes `searchable.pdf` only once it holds bytes,
 * so an interrupted run never leaves half a copy. The document is stamped `searchableAt` whatever
 * came of it, so a PDF with its own text is asked once; `searchable` names the copy when there is one.
 */
import type { Command } from '@ein/client';
import { documentSearchable, EmsNotServedError } from '@ems/client';

/** The copy's name, a child of the document. */
const SEARCHABLE_NAME = 'searchable.pdf';
const TEMP_PREFIX = '.searchable-';

/** Whether a document of this mimetype can have a searchable copy: a PDF or a picture. */
const searchableKind = (mimetype: string | undefined): boolean => mimetype === 'application/pdf' || Boolean(mimetype?.startsWith('image/'));

export type SearchableOutcome = { path: string; copy?: string; pages: number; read: number; turned: number; skipped?: string };

/** Make the searchable copy of the document at `path`, replacing one there is. */
export const makeSearchable = async (cmd: Command, path: string): Promise<SearchableOutcome> => {
  const node = await cmd.sys.vfs.get(cmd.access, path);
  const attrs = node.attrs as { mimetype?: string; angle?: number; mirror?: boolean };
  if (node.type !== 'file' || !searchableKind(attrs.mimetype)) return { path, pages: 0, read: 0, turned: 0, skipped: 'not a PDF or a picture' };
  const tempName = `${TEMP_PREFIX}${crypto.randomUUID()}.pdf`;
  const temp = `${path}/${tempName}`;
  await cmd.sys.vfs.create(cmd.access, 'file', path, tempName, { attrs: { sourceId: node.id, mimetype: 'application/pdf' } });
  try {
    let made;
    try {
      made = await documentSearchable(cmd, path, temp, { mimetype: attrs.mimetype, angle: attrs.angle, mirror: attrs.mirror });
    } catch (error) {
      if (error instanceof EmsNotServedError) return { path, pages: 0, read: 0, turned: 0, skipped: 'the media service makes no searchable PDFs' };
      throw error;
    }
    const final = `${path}/${SEARCHABLE_NAME}`;
    if (!made.written) {
      // An earlier copy whose bytes were lost, and which is not made any more.
      const old = await cmd.sys.vfs.get(cmd.access, final).catch(() => undefined);
      if (old?.attrs.lostAt) await cmd.sys.vfs.unlink(cmd.access, final, path, { recursive: true });
    } else {
      const stat = await cmd.sys.vfs.statX(cmd.access, temp) as { size?: number; sha256?: string };
      if (!(Number(stat.size) > 0)) throw new Error('document.searchable wrote no bytes');
      await cmd.sys.vfs.update(cmd.access, temp, { attrs: { size: stat.size, sha256: stat.sha256, mimetype: 'application/pdf' } });
      if (await cmd.sys.vfs.exists(cmd.access, final)) await cmd.sys.vfs.unlink(cmd.access, final, path, { recursive: true });
      await cmd.sys.vfs.rename(cmd.access, path, tempName, path, SEARCHABLE_NAME, { failIfExists: true });
    }
    await cmd.sys.vfs.update(cmd.access, path, { attrs: { searchableAt: new Date().toISOString(), searchable: made.written ? SEARCHABLE_NAME : null } });
    return { path, ...(made.written ? { copy: final } : {}), pages: made.pages, read: made.read, turned: made.turned };
  } finally {
    if (await cmd.sys.vfs.exists(cmd.access, temp).catch(() => false)) await cmd.sys.vfs.unlink(cmd.access, temp, path, { recursive: true }).catch(() => false);
  }
};
