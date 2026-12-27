/**
 * A batch scan cut into the documents it holds: a document scanner's run of several letters, parted
 * by separator sheets, made one PDF a letter.
 *
 * EMS reads each page (`document.pages`): whether it is blank, and its barcodes. A page is a
 * separator by `CFG_DOCUMENTS_SEPARATOR`: a barcode whose text is `CFG_DOCUMENTS_SEPARATOR_BARCODE`
 * (Paperless-ngx's `PATCHT` unless set), a blank page, either, or nothing. The pages between
 * separators are a part; blank pages are left out of the parts, as the blank backs of a duplex scan
 * are. A run of two parts or more is split (`document.split`), each part a PDF beside it, `<name>
 * (1 of 3).pdf`, the pages copied as they are; a barcode `ASN<number>` on a part's pages gives it its
 * archive serial number. The run itself is kept until its parts are filed, hidden from the lists,
 * and then goes to the trash.
 *
 * The parts name the run (`splitFrom`) and the run its parts (`splitInto`). `pagesReadAt` marks a
 * PDF read, which the parts carry from the start. EMS writes each part into a hidden temp, which
 * takes its name only once all are whole.
 */
import { basename, dirname } from '@std/path';
import { type Command, shq } from '@ein/client';
import { type DocumentPageMarks, documentPages, documentSplit, EmsNotServedError } from '@ems/client';
import { giveAccess, MAKERS_ALONE, WORDS_KEPT } from './access.ts';
import { discardPictures } from './scan.ts';

/** What parts a batch scan. */
type SeparatorMode = 'barcode' | 'blank' | 'both' | 'off';
const SEPARATOR_MODES: SeparatorMode[] = ['barcode', 'blank', 'both', 'off'];
/** The separator sheet's barcode unless `CFG_DOCUMENTS_SEPARATOR_BARCODE` says otherwise, as Paperless-ngx prints it. */
const DEFAULT_SEPARATOR_BARCODE = 'PATCHT';
const TEMP_PREFIX = '.split-';
const ASN_CODE = /^ASN0*(\d+)$/i;

/** How a PDF parts: its parts' pages, 1-based, the separators left out, and each part's archive serial number. */
export type SplitPlan = { parts: number[][]; separators: number[]; asns: (number | undefined)[] };

/** The archive serial number the barcodes `texts` give, the first `ASN<number>` among them. */
export const asnOf = (texts: string[]): number | undefined => {
  for (const text of texts) {
    const match = ASN_CODE.exec(text.trim());
    if (match && Number(match[1]) > 0) return Number(match[1]);
  }
  return undefined;
};

/**
 * How the pages `marks` part by `mode` and the separator barcode `code`: a part between each two
 * separators, its blank pages left out, the parts left empty dropped.
 */
export const planSplit = (marks: DocumentPageMarks[], mode: SeparatorMode, code: string): SplitPlan => {
  const isSeparator = (page: DocumentPageMarks) =>
    ((mode === 'barcode' || mode === 'both') && page.barcodes.some((barcode) => barcode.text.trim() === code)) ||
    ((mode === 'blank' || mode === 'both') && page.blank);
  const parts: number[][] = [];
  const separators: number[] = [];
  let part: number[] = [];
  marks.forEach((page, index) => {
    if (isSeparator(page)) {
      separators.push(index + 1);
      if (part.length) parts.push(part);
      part = [];
    } else if (!page.blank) part.push(index + 1);
  });
  if (part.length) parts.push(part);
  const asns = parts.map((pages) => asnOf(pages.flatMap((n) => marks[n - 1].barcodes.map((barcode) => barcode.text))));
  return { parts, separators, asns };
};

/** The parts of explicit separator pages `at`, 1-based, in a PDF of `count` pages: every other page kept. */
export const planAt = (count: number, at: number[]): SplitPlan => {
  const parts: number[][] = [];
  let part: number[] = [];
  for (let n = 1; n <= count; n++) {
    if (at.includes(n)) {
      if (part.length) parts.push(part);
      part = [];
    } else part.push(n);
  }
  if (part.length) parts.push(part);
  return { parts, separators: [...at].sort((a, b) => a - b), asns: parts.map(() => undefined) };
};

/** The parts of a PDF of `count` pages whose parts begin at the pages `before`, 1-based: every page kept. */
export const planBefore = (count: number, before: number[]): SplitPlan => {
  const starts = [...new Set([1, ...before])].sort((a, b) => a - b);
  const parts = starts.map((start, index) => Array.from({ length: (starts[index + 1] ?? count + 1) - start }, (_, n) => start + n));
  return { parts, separators: [], asns: parts.map(() => undefined) };
};

/** The separator by the settings: what parts a run, and the barcode a separator sheet carries. */
export const separatorOf = (env: Record<string, string | undefined>): { mode: SeparatorMode; code: string } => {
  const mode = (env.CFG_DOCUMENTS_SEPARATOR?.trim() || 'barcode') as SeparatorMode;
  if (!SEPARATOR_MODES.includes(mode)) throw new Error(`CFG_DOCUMENTS_SEPARATOR is ${SEPARATOR_MODES.join(', ')}, not '${mode}'`);
  return { mode, code: env.CFG_DOCUMENTS_SEPARATOR_BARCODE?.trim() || DEFAULT_SEPARATOR_BARCODE };
};

/** What EMS read of the PDF at `path`, its pages and how many it has; undefined when the media service reads no pages. */
export const readPages = async (cmd: Command, path: string): Promise<{ count: number; pages: DocumentPageMarks[] } | undefined> => {
  try {
    const { count, pages } = await documentPages(cmd, path);
    return { count, pages };
  } catch (error) {
    if (error instanceof EmsNotServedError) return undefined;
    throw error;
  }
};

const stemOf = (name: string): string => name.toLowerCase().endsWith('.pdf') ? name.slice(0, -4) : name;

/** `name`, or the first of `name (2)`… free in `dir`. */
const freeName = async (cmd: Command, dir: string, name: string): Promise<string> => {
  const stem = stemOf(name);
  let free = name;
  for (let n = 2; await cmd.sys.vfs.exists(cmd.access, `${dir}/${free}`, { follow: false }); n++) free = `${stem} (${n}).pdf`;
  return free;
};

/**
 * Cut the PDF at `path` into `parts`, each a PDF beside it named `<name> (n of N).pdf`; the run is
 * marked with its parts and each part with the run, whose access it has. Answers the parts' paths, in order; undefined
 * when the media service cuts no PDFs.
 */
export const cutParts = async (cmd: Command, path: string, parts: number[][]): Promise<string[] | undefined> => {
  const dir = dirname(path);
  const stem = stemOf(basename(path));
  const token = crypto.randomUUID();
  const temps = parts.map((_, index) => `${TEMP_PREFIX}${token}-${index + 1}.pdf`);
  const now = new Date().toISOString();
  const run = await cmd.sys.vfs.get(cmd.access, path);
  for (const temp of temps) {
    await cmd.sys.vfs.create(cmd.access, 'file', dir, temp, { props: MAKERS_ALONE, attrs: { name: temp, mimetype: 'application/pdf', size: 0, pagesReadAt: now } });
  }
  try {
    try {
      await documentSplit(cmd, path, parts.map((pages, index) => ({ pages, output: `${dir}/${temps[index]}` })));
    } catch (error) {
      if (error instanceof EmsNotServedError) return undefined;
      throw error;
    }
    const made: string[] = [];
    for (const [index, temp] of temps.entries()) {
      const stat = await cmd.sys.vfs.statX(cmd.access, `${dir}/${temp}`) as { size?: number; sha256?: string };
      if (!(Number(stat.size) > 0)) throw new Error('document.split wrote no bytes');
      const name = await freeName(cmd, dir, `${stem} (${index + 1} of ${parts.length}).pdf`);
      await giveAccess(cmd, `${dir}/${temp}`, [run]);
      await cmd.sys.vfs.update(cmd.access, `${dir}/${temp}`, { attrs: { name, size: stat.size, sha256: stat.sha256, splitFrom: path, ...WORDS_KEPT } });
      await cmd.sys.vfs.rename(cmd.access, dir, temp, dir, name, { failIfExists: true });
      made.push(`${dir}/${name}`);
    }
    await cmd.sys.vfs.update(cmd.access, path, { attrs: { splitInto: made, ...WORDS_KEPT } });
    return made;
  } finally {
    for (const temp of temps) {
      if (await cmd.sys.vfs.exists(cmd.access, `${dir}/${temp}`).catch(() => false)) await cmd.sys.vfs.unlink(cmd.access, `${dir}/${temp}`, dir).catch(() => false);
    }
  }
};

/**
 * Put the run a part was cut from in the trash once none of its parts is left where it was cut, and with
 * it what the run itself was made of: the photos, or the run it was a part of. Answers how many share
 * links opened a photo that went (`discardPictures`).
 */
export const discardRun = async (cmd: Command, run: string): Promise<number> => {
  const node = await cmd.sys.vfs.get<{ splitInto?: string[]; splitFrom?: string; scannedFrom?: string[] }>(cmd.access, run).catch(() => undefined);
  if (!node?.attrs.splitInto?.length) return 0;
  for (const part of node.attrs.splitInto) {
    if (await cmd.sys.vfs.exists(cmd.access, part, { follow: false })) return 0;
  }
  const put = await cmd.execute(`trash put ${shq(run)}`);
  if (put.code !== 0) throw new Error(`the scan it was cut from could not go to the trash: ${put.stderr.trim()}`);
  const photoLinks = node.attrs.scannedFrom ? await discardPictures(cmd, run, node.attrs.scannedFrom) : 0;
  return photoLinks + (node.attrs.splitFrom ? await discardRun(cmd, node.attrs.splitFrom) : 0);
};
