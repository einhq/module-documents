/**
 * A scanned document's searchable copy, with a stand-in media service: the PDF it writes becomes
 * the document's `searchable.pdf` and its card names it, a PDF with its own text is stamped and
 * left alone, and what the service does not make, or what is no PDF or picture, is passed by.
 */
import { assert, assertEquals } from '@std/assert';
import { ADMIN_ACCESS, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import type { DocumentCard } from '@documents/api';

const testCtx = createTestContext({ modules: ['documents'], boot: true });
const INBOX = '/archive/documents/inbox';

type Made = { path: string; copy?: string; read: number; skipped?: string };

Deno.test({ name: 'searchable copies', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const answer = { result: { pages: 2, read: 2, lines: 9, turned: 0, pdf: { path: 'x', bytes: 9 } }, producer: 'pypdfium2/5+PP-OCRv6_medium' };
  const stub = startStubEms({
    ops: {
      'document.searchable': async (body) => {
        const file = (body.file as { path: string }).path;
        if (file.endsWith('letter.pdf')) return { result: { pages: 1, read: 0, lines: 0, turned: 0, pdf: null } };
        // As the media service writes it: the bytes into the node the output names.
        const handle = await vfs.open(ADMIN_ACCESS, (body.output as { path: string }).path, { mode: 'w' });
        try {
          await handle.write(new TextEncoder().encode('%PDF-1.7 searchable'));
        } finally {
          await handle.close();
        }
        return answer;
      },
    },
  });
  const run = (args: string, url = stub.url) => admin.execJson<Made[]>(`CFG_EMS_URL=${url} document-searchable ${args}`);
  try {
    await admin.execString(`documents --inbox > /dev/null; echo scan > ${INBOX}/scan.pdf; echo text > ${INBOX}/letter.pdf; echo words > ${INBOX}/notes.txt`);

    await t.step("a scan's copy is its searchable.pdf, and its card names it", async () => {
      const [made] = await run(`${INBOX}/scan.pdf`);
      assertEquals([made.copy, made.read], [`${INBOX}/scan.pdf/searchable.pdf`, 2]);
      assertEquals(await admin.execString(`cat ${INBOX}/scan.pdf/searchable.pdf`), '%PDF-1.7 searchable');
      const card = await admin.execJson<DocumentCard>(`document-show ${INBOX}/scan.pdf`);
      assertEquals(card.searchable, `${INBOX}/scan.pdf/searchable.pdf`);
      // The temp it was written into is gone, and a second run replaces the copy.
      assertEquals((await admin.execString(`ls ${INBOX}/scan.pdf`)).split('\n').filter((name) => name.startsWith('.searchable')), []);
      assertEquals((await run(`${INBOX}/scan.pdf`))[0].copy, `${INBOX}/scan.pdf/searchable.pdf`);
      const sent = stub.requests.filter((request) => request.op === 'document.searchable').at(-1)!.body as { file: { mimetype?: string } };
      assertEquals(sent.file.mimetype, 'application/pdf');
    });

    await t.step('a lost copy is made again, and goes when there is none to make', async () => {
      const lose = (path: string) => vfs.update(ADMIN_ACCESS, path, { attrs: { size: 0, sha256: null, lostAt: '2026-12-01T10:00:00Z' } });
      await lose(`${INBOX}/scan.pdf/searchable.pdf`);
      await run(`${INBOX}/scan.pdf`);
      const { attrs } = await vfs.get(ADMIN_ACCESS, `${INBOX}/scan.pdf/searchable.pdf`);
      assertEquals([attrs.size, attrs.lostAt], [19, undefined]);

      await admin.execString(`mkfile ${INBOX}/letter.pdf/searchable.pdf`);
      await lose(`${INBOX}/letter.pdf/searchable.pdf`);
      await run(`${INBOX}/letter.pdf`);
      assertEquals(await vfs.exists(ADMIN_ACCESS, `${INBOX}/letter.pdf/searchable.pdf`), false);
    });

    await t.step('a PDF with its own text is stamped and left without a copy', async () => {
      const [made] = await run(`${INBOX}/letter.pdf`);
      assertEquals([made.copy, made.read], [undefined, 0]);
      const card = await admin.execJson<DocumentCard & { searchableAt?: string }>(`document-show ${INBOX}/letter.pdf`);
      assertEquals(card.searchable, undefined);
      const stat = await admin.execJson<{ attrs: { searchableAt?: string } }>(`stat ${INBOX}/letter.pdf`);
      assert(stat.attrs.searchableAt);
    });

    await t.step('what is no PDF or picture, or what the media service does not make, is passed by', async () => {
      assertEquals((await run(`${INBOX}/notes.txt`))[0].skipped, 'not a PDF or a picture');
      const old = startStubEms({ ops: { 'document.searchable': { error: { code: 'op_not_served', message: 'is not served here' }, status: 404 } } });
      try {
        const [made] = await run(`${INBOX}/scan.pdf`, old.url);
        assertEquals(made.skipped, 'the media service makes no searchable PDFs');
      } finally {
        await old.close();
      }
    });
  } finally {
    admin.close();
    await stub.close();
  }
});
