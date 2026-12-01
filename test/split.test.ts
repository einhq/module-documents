/**
 * Batch scans cut into their documents. Without the VFS: where a run parts by each kind of
 * separator, blank backs left out, and which archive serial number each part's sticker gives. With
 * a stand-in media service: the parts beside the run, numbered, with their serial numbers; the run
 * hidden from the inbox and trashed once its last part is filed; a PDF of one document keeping its
 * sticker's number; a cut by hand; and a media service without the ops.
 */
import { assert, assertEquals } from '@std/assert';
import { ADMIN_ACCESS, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import type { DocumentCard, DocumentPage, SplitDocument } from '@documents/api';
import { asnOf, planAt, planSplit } from '@documents/split';

const testCtx = createTestContext({ modules: ['documents'], boot: true });
const INBOX = '/archive/documents/inbox';

type Marks = { blank: boolean; ink: number; barcodes: { format: string; text: string }[] };
const text: Marks = { blank: false, ink: 0.02, barcodes: [] };
const blank: Marks = { blank: true, ink: 0, barcodes: [] };
const code = (value: string): Marks => ({ blank: false, ink: 0.01, barcodes: [{ format: 'Code128', text: value }] });
const stuck = (value: string): Marks => ({ ...text, barcodes: [{ format: 'Code128', text: value }] });

// A simplex run parted by blank sheets, and a duplex run parted by PATCHT sheets with blank backs and
// ASN stickers, as the test content's two scanner runs are.
const SIMPLEX = [text, text, blank, text, blank, text];
const DUPLEX = [stuck('ASN00012'), blank, code('PATCHT'), blank, stuck('ASN00013'), text, code('PATCHT'), blank, stuck('ASN00014'), blank];

Deno.test('a run parts at its separators, its blank pages left out, each part with its sticker', () => {
  assertEquals(planSplit(SIMPLEX, 'blank', 'PATCHT'), { parts: [[1, 2], [4], [6]], separators: [3, 5], asns: [undefined, undefined, undefined] });
  assertEquals(planSplit(DUPLEX, 'barcode', 'PATCHT'), { parts: [[1], [5, 6], [9]], separators: [3, 7], asns: [12, 13, 14] });
  // Blank as a separator in a duplex run would take each blank back for one: only the barcodes part it.
  assertEquals(planSplit(DUPLEX, 'both', 'PATCHT').parts, [[1], [5, 6], [9]]);
  // A run with no separator sheet is one document; blank pages alone do not part it.
  assertEquals(planSplit(SIMPLEX, 'barcode', 'PATCHT').parts, [[1, 2, 4, 6]]);
  assertEquals(planSplit(DUPLEX, 'off', 'PATCHT').parts, [[1, 3, 5, 6, 7, 9]]);
  // A barcode of another text is no separator.
  assertEquals(planSplit(DUPLEX, 'barcode', 'SEPARATOR').parts.length, 1);
});

Deno.test('a cut by hand leaves out the pages named and keeps every other', () => {
  assertEquals(planAt(6, [5, 3]).parts, [[1, 2], [4], [6]]);
  assertEquals(planAt(4, [1]).parts, [[2, 3, 4]]);
});

Deno.test('an archive serial number is read off an ASN barcode', () => {
  assertEquals(asnOf(['PATCHT', 'ASN00042', 'ASN7']), 42);
  assertEquals(asnOf(['asn7']), 7);
  assertEquals(asnOf(['ASN', 'ASN00000', 'X-ASN1']), undefined);
});

Deno.test({ name: 'batch scans cut', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  // What the stand-in reads of each PDF, by its name.
  const runs: Record<string, Marks[]> = { 'run.pdf': DUPLEX, 'letter.pdf': [stuck('ASN00012'), text], 'simplex.pdf': SIMPLEX };
  const stub = startStubEms({
    ops: {
      'document.pages': (body) => {
        const name = (body.file as { path: string }).path.split('/').pop()!;
        const pages = runs[name] ?? [text];
        return { result: { count: pages.length, pages } };
      },
      'document.split': async (body) => {
        const parts = body.parts as { pages: number[]; output: { path: string } }[];
        for (const part of parts) {
          // As the media service writes it: the bytes into the node the output names.
          const handle = await vfs.open(ADMIN_ACCESS, part.output.path, { mode: 'w' });
          try {
            await handle.write(new TextEncoder().encode(`%PDF-1.7 pages ${part.pages.join(',')}`));
          } finally {
            await handle.close();
          }
        }
        return { result: { parts: parts.map((part) => ({ path: part.output.path, pages: part.pages, bytes: 9 })) }, producer: 'pypdfium2/5' };
      },
    },
  });
  const split = (args: string, url = stub.url) => admin.execJson<SplitDocument>(`CFG_EMS_URL=${url} document-split ${args}`);
  const inbox = async () => (await admin.execJson<DocumentPage>('documents --inbox')).documents.map((document) => document.name).sort();
  const pdf = (path: string) => vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'application/pdf', pages: 6 } });
  try {
    await admin.execString(`documents --inbox > /dev/null; echo run > ${INBOX}/run.pdf; echo letter > ${INBOX}/letter.pdf; echo simplex > ${INBOX}/simplex.pdf`);
    for (const name of ['run.pdf', 'letter.pdf', 'simplex.pdf']) await pdf(`${INBOX}/${name}`);

    await t.step('a run is cut at its separator sheets into numbered parts beside it, each with its sticker', async () => {
      const made = await split(`${INBOX}/run.pdf`);
      assertEquals(made.separators, [3, 7]);
      assertEquals(made.parts, [
        { path: `${INBOX}/run (1 of 3).pdf`, pages: [1], asn: 12 },
        { path: `${INBOX}/run (2 of 3).pdf`, pages: [5, 6], asn: 13 },
        { path: `${INBOX}/run (3 of 3).pdf`, pages: [9], asn: 14 },
      ]);
      assertEquals(await admin.execString(`cat "${INBOX}/run (2 of 3).pdf"`), '%PDF-1.7 pages 5,6');
      const card = await admin.execJson<DocumentCard>(`document-show "${INBOX}/run (2 of 3).pdf"`);
      assertEquals([card.asn, card.splitFrom], [13, `${INBOX}/run.pdf`]);
      // The inbox lists the parts, and not the run they were cut from.
      const names = await inbox();
      assert(names.includes('run (1 of 3).pdf') && !names.includes('run.pdf'), names.join(', '));
      assertEquals((await admin.execString(`ls -a ${INBOX}`)).split('\n').filter((name) => name.startsWith('.split-')), []);
    });

    await t.step('the run is kept until its last part is filed, and then goes to the trash', async () => {
      for (const n of [1, 2]) await admin.execString(`document-file "${INBOX}/run (${n} of 3).pdf"`);
      assert(await vfs.exists(ADMIN_ACCESS, `${INBOX}/run.pdf`));
      const [filed] = await admin.execJson<{ path: string }[]>(`document-file "${INBOX}/run (3 of 3).pdf"`);
      assertEquals(await vfs.exists(ADMIN_ACCESS, `${INBOX}/run.pdf`), false);
      assertEquals((await admin.execJson<DocumentCard>(`document-show "${filed.path}"`)).splitFrom, undefined);
    });

    await t.step('a PDF of one document is left whole, its sticker its archive serial number; one taken is said', async () => {
      const made = await split(`${INBOX}/letter.pdf`);
      assertEquals([made.skipped, made.parts, made.problems], ['it holds one document', [], [`${INBOX}/letter.pdf: archive serial number 12 is taken`]]);
      await admin.execString(`echo again > ${INBOX}/another.pdf`);
      await pdf(`${INBOX}/another.pdf`);
      runs['another.pdf'] = [stuck('ASN00099')];
      assertEquals((await split(`${INBOX}/another.pdf`)).asn, 99);
      assertEquals((await admin.execJson<DocumentCard>(`document-show ${INBOX}/another.pdf`)).asn, 99);
    });

    await t.step('a cut by hand at the pages named', async () => {
      const made = await split(`${INBOX}/simplex.pdf --at 3,5`);
      assertEquals(made.parts.map((part) => part.pages), [[1, 2], [4], [6]]);
    });

    await t.step('without the media service reading pages, a PDF is left whole', async () => {
      await admin.execString(`echo whole > ${INBOX}/whole.pdf`);
      await pdf(`${INBOX}/whole.pdf`);
      const old = startStubEms({ ops: { 'document.pages': { error: { code: 'op_not_served', message: 'is not served here' }, status: 404 } } });
      try {
        assertEquals((await split(`${INBOX}/whole.pdf`, old.url)).skipped, 'the media service reads no pages');
      } finally {
        await old.close();
      }
      assert((await inbox()).includes('whole.pdf'));
    });
  } finally {
    admin.close();
    await stub.close();
  }
});
