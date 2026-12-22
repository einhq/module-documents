/**
 * Photos of a paper made a document, with a stand-in media service: a photo loose in the inbox
 * becomes a document of its own and a folder's photos one together once none has come for a minute;
 * the inbox lists the document and not its photos, which go to the trash when it is filed; a photo
 * come later makes the folder's document again, what was said about it kept; and without the
 * media service's op the photos stay as they are.
 */
import { assert, assertEquals } from '@std/assert';
import { ADMIN_ACCESS, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import type { DocumentCard, DocumentPage, ScannedDocument } from '@documents/api';
import { folderUnit, SETTLE_MS } from '@documents/scan';

const testCtx = createTestContext({ modules: ['documents'], boot: true });
const INBOX = '/archive/documents/inbox';

Deno.test("a folder's photos are made one document, in the order of their names, once none has come for a minute", () => {
  const folder = `${INBOX}/Photos`;
  const at = 1_000_000;
  const photos = [{ name: 'Page 10.jpg', born: at }, { name: 'Page 2.jpg', born: at }, { name: 'Page 1.jpg', born: at + 30_000 }];
  assertEquals(folderUnit(folder, photos, at + 30_000 + SETTLE_MS - 1), { skipped: 'photos are still coming into its folder' });
  assertEquals(folderUnit(folder, photos, at + 30_000 + SETTLE_MS), {
    pictures: [`${folder}/Page 1.jpg`, `${folder}/Page 2.jpg`, `${folder}/Page 10.jpg`],
    target: `${INBOX}/Photos.pdf`,
  });
  // One come later makes the document again, with all of them.
  const made = photos.map((photo) => ({ ...photo, scannedInto: `${INBOX}/Photos.pdf` }));
  assertEquals(folderUnit(folder, made, at + 10 * SETTLE_MS), { skipped: 'its folder is made into a document' });
  assertEquals((folderUnit(folder, [...made, { name: 'Page 11.jpg', born: at }], at + 10 * SETTLE_MS) as { pictures: string[] }).pictures.length, 4);
});

Deno.test({ name: 'photos made documents', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const stub = startStubEms({
    ops: {
      'document.scan': async (body) => {
        const pages = body.pages as { file: { path: string } }[];
        // As the media service writes it: the bytes into the node the output names.
        const handle = await vfs.open(ADMIN_ACCESS, (body.output as { path: string }).path, { mode: 'w' });
        try {
          await handle.write(new TextEncoder().encode(`%PDF-1.7 ${pages.length} pages`));
        } finally {
          await handle.close();
        }
        return { result: { pages: pages.map(() => ({ corners: null, turns: 0, skew: 0, width: 1240, height: 1754 })), pdf: { path: 'x', bytes: 9 } }, producer: 'page/1' };
      },
    },
  });
  const scan = (args: string, url = stub.url) => admin.execJson<ScannedDocument>(`CFG_EMS_URL=${url} document-scan ${args}`);
  const inbox = async () => (await admin.execJson<DocumentPage>('documents --inbox')).documents.map((document) => document.name);
  const picture = (path: string) => vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'image/jpeg', angle: 90 } });
  try {
    await admin.execString(
      `documents --inbox > /dev/null; echo receipt > ${INBOX}/IMG_4003.jpg; mkdir "${INBOX}/Photos"; echo one > "${INBOX}/Photos/Page 1.jpg"; echo two > "${INBOX}/Photos/Page 2.jpg"`,
    );
    for (const path of [`${INBOX}/IMG_4003.jpg`, `${INBOX}/Photos/Page 1.jpg`, `${INBOX}/Photos/Page 2.jpg`]) await picture(path);

    await t.step('a photo loose in the inbox becomes a document of its own, which the inbox lists instead', async () => {
      const made = await scan(`--inbox ${INBOX}/IMG_4003.jpg`);
      assertEquals([made.path, made.pages.length], [`${INBOX}/IMG_4003.pdf`, 1]);
      assertEquals(await admin.execString(`cat ${INBOX}/IMG_4003.pdf`), '%PDF-1.7 1 pages');
      const sent = stub.requests.filter((request) => request.op === 'document.scan').at(-1)!.body as { pages: { file: { angle: number; mimetype: string } }[] };
      assertEquals(sent.pages[0].file.angle, 90);
      assertEquals(sent.pages[0].file.mimetype, 'image/jpeg');
      const card = await admin.execJson<DocumentCard>(`document-show ${INBOX}/IMG_4003.pdf`);
      assertEquals(card.photos, [`${INBOX}/IMG_4003.jpg`]);
      const names = await inbox();
      assert(names.includes('IMG_4003.pdf') && !names.includes('IMG_4003.jpg'), names.join(', '));
      assertEquals((await admin.execString(`ls -a ${INBOX}`)).split('\n').filter((name) => name.startsWith('.scan-')), []);
      // Made once: asked again, the inbox passes it by.
      assertEquals((await scan(`--inbox ${INBOX}/IMG_4003.jpg`)).skipped, `made into ${INBOX}/IMG_4003.pdf`);
    });

    await t.step("a folder's photos wait while they are still coming", async () => {
      assertEquals((await scan(`--inbox "${INBOX}/Photos/Page 2.jpg"`)).skipped, 'photos are still coming into its folder');
    });

    await t.step('photos that came together, each with a run at once, make one document', async () => {
      const folder = `${INBOX}/Notice`;
      const names = ['Page 1.jpg', 'Page 2.jpg'];
      await admin.execString(`mkdir ${folder}`);
      const settled = { timestamp: Date.now() - 2 * SETTLE_MS, uid: ADMIN_ACCESS.uid };
      for (const name of names) await vfs.create(ADMIN_ACCESS, 'file', folder, name, { props: { birthtime: settled }, attrs: { name, mimetype: 'image/jpeg', size: 1 } });
      const other = await testCtx.server.createShellClient();
      try {
        const runs = await Promise.all(names.map((name, index) => {
          const shell = index ? other : admin;
          return shell.execJson<ScannedDocument>(`CFG_EMS_URL=${stub.url} document-scan --inbox "${folder}/${name}"`);
        }));
        assertEquals(runs.map((run) => run.path ?? run.skipped).sort(), [`${INBOX}/Notice.pdf`, 'its folder is made into a document']);
        assertEquals((await inbox()).filter((name) => name.startsWith('Notice')), ['Notice.pdf']);
      } finally {
        other.close();
      }
    });

    await t.step('photos named together make one document of them in their order, and a later one makes it again', async () => {
      const first = await scan(`"${INBOX}/Photos/Page 1.jpg" --to ${INBOX}/Photos.pdf`);
      assertEquals(first.path, `${INBOX}/Photos.pdf`);
      await admin.execString(`document-set ${INBOX}/Photos.pdf --title "Housing association notice" --asn 7`);
      const again = await scan(`"${INBOX}/Photos/Page 1.jpg" "${INBOX}/Photos/Page 2.jpg" --to ${INBOX}/Photos.pdf`);
      assertEquals([again.path, again.pages.length], [`${INBOX}/Photos.pdf`, 2]);
      assertEquals(await admin.execString(`cat ${INBOX}/Photos.pdf`), '%PDF-1.7 2 pages');
      const card = await admin.execJson<DocumentCard & { asn?: number }>(`document-show ${INBOX}/Photos.pdf`);
      assertEquals([card.title, card.asn, card.photos], ['Housing association notice', 7, [`${INBOX}/Photos/Page 1.jpg`, `${INBOX}/Photos/Page 2.jpg`]]);
      const names = await inbox();
      assert(!names.some((name) => name.startsWith('Page ')), names.join(', '));
    });

    await t.step('filing the document puts its photos in the trash, and their emptied folder away', async () => {
      const [filed] = await admin.execJson<{ path: string }[]>(`document-file ${INBOX}/Photos.pdf`);
      assert(filed.path.endsWith('/Photos.pdf') && !filed.path.startsWith(INBOX), filed.path);
      assertEquals(await vfs.exists(ADMIN_ACCESS, `${INBOX}/Photos`), false);
      assertEquals((await admin.execJson<DocumentCard>(`document-show ${filed.path}`)).photos, undefined);
      // A document of a photo kept elsewhere leaves it be.
      assert(await vfs.exists(ADMIN_ACCESS, `${INBOX}/IMG_4003.jpg`));
    });

    await t.step('without the media service making documents of photos, they stay as they are', async () => {
      await admin.execString(`echo late > ${INBOX}/IMG_4009.jpg`);
      await picture(`${INBOX}/IMG_4009.jpg`);
      const old = startStubEms({ ops: { 'document.scan': { error: { code: 'op_not_served', message: 'is not served here' }, status: 404 } } });
      try {
        assertEquals((await scan(`--inbox ${INBOX}/IMG_4009.jpg`, old.url)).skipped, 'the media service makes no documents of photos');
      } finally {
        await old.close();
      }
      assert((await inbox()).includes('IMG_4009.jpg'));
      assertEquals(await vfs.exists(ADMIN_ACCESS, `${INBOX}/IMG_4009.pdf`), false);
    });
  } finally {
    admin.close();
    await stub.close();
  }
});
