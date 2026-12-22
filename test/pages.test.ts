/**
 * A document's pages changed. Without the VFS: which pages are left, in which order and how turned,
 * and who reads a file made of others. With a stand-in media service: a changed document keeps its
 * name, description and access, the old one restorable from the trash; pages shown on one sheet, drawn
 * once; documents merged, with what they were made of; a filed document cut in two; and what is refused.
 */
import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { ADMIN_ACCESS, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import type { DocumentCard, DocumentPage, DocumentPages, MergedDocument, SplitDocument } from '@documents/api';
import { rotationsOf } from '@documents/flags';
import { mergeDescriptions, planPages } from '@documents/pages';
import { planBefore } from '@documents/split';
import { accessOfAll } from '../lib/access.ts';

const testCtx = createTestContext({ modules: ['documents'], boot: true });
const INBOX = '/archive/documents/inbox';

Deno.test('pages are turned, removed and reordered by their numbers in the document as it is', () => {
  const plan = (count: number, changes: Parameters<typeof planPages>[1]) => planPages(count, changes).map(({ page, turn }) => turn ? `${page}:${turn}` : `${page}`).join(' ');
  assertEquals(plan(4, { rotate: rotationsOf('2:90'), remove: [3], order: [4, 1, 2] }), '4 1 2:90');
  assertEquals(plan(3, { remove: [1] }), '2 3');
  // Degrees alone turn every page, a page's own on top; a turn to the left is three to the right.
  assertEquals(plan(3, { rotate: rotationsOf('180,2:180,3:-90') }), '1:180 2 3:90');
  assertThrows(() => plan(3, { order: [3, 1] }), Error, 'leaves out page 2');
  assertThrows(() => plan(3, { order: [3, 1, 1, 2] }), Error, 'page 1 twice');
  assertThrows(() => plan(3, { remove: [2], order: [3, 2, 1] }), Error, 'both removed and in the order');
  assertThrows(() => plan(3, { remove: [4] }), Error, 'no page 4');
  assertThrows(() => plan(2, { remove: [1, 2] }), Error, 'every page');
  assertThrows(() => plan(2, { rotate: rotationsOf('1:45') }), Error, '90, 180 or 270');
  assertThrows(() => rotationsOf('2=90'), Error, '--rotate is');
});

Deno.test('a cut before pages keeps every page', () => {
  assertEquals(planBefore(5, [3]).parts, [[1, 2], [3, 4, 5]]);
  assertEquals(planBefore(4, [4, 1, 2]).parts, [[1], [2, 3], [4]]);
});

Deno.test('merged documents are described by the first that says a thing, with every tag', () => {
  const merged = mergeDescriptions([{ title: 'Lease', tags: ['home'], fields: { amount: 1 } }, {
    title: 'Appendix',
    asn: 4,
    tags: ['home', 'flat'],
    fields: { amount: 2, due: 'x' },
    pages: 3,
  }]);
  assertEquals(merged, { title: 'Lease', tags: ['home', 'flat'], fields: { amount: 1, due: 'x' }, asn: 4 });
});

Deno.test('what is made of several files is read by no one who could not read each', () => {
  const shared = { uid: 1001, gid: 100, mode: 0o775, acl: [] };
  assertEquals(accessOfAll([shared, shared], 1002), shared);
  assertEquals(accessOfAll([shared, { ...shared, uid: 1003 }], 1002), { ...shared, uid: 1002 });
  assertEquals(accessOfAll([shared, { ...shared, mode: 0o700 }], 1001).mode, 0o700);
  assertEquals(accessOfAll([shared, { ...shared, gid: 101 }], 1002), { uid: 1002, gid: 100, mode: 0o700, acl: [] });
  // Another access list may keep someone out that the group lets in.
  assertEquals(accessOfAll([shared, { ...shared, acl: [{ uid: 1004, mode: 0 }] }], 1002), { uid: 1002, gid: 100, mode: 0o700, acl: [] });
});

Deno.test({ name: 'pages changed', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  // As the media service writes: the bytes into the node the output names.
  const write = async (path: string, text: string) => {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(text));
    } finally {
      await handle.close();
    }
  };
  const stub = startStubEms({
    ops: {
      'document.assemble': async (body) => {
        const documents = (body.documents as { file: { path: string } }[]).map((each) => each.file.path.split('/').pop());
        const pages = body.pages as { document: number; page: number; turn: number }[];
        await write((body.output as { path: string }).path, `%PDF ${pages.map((each) => `${documents[each.document]}#${each.page}@${each.turn}`).join(' ')}`);
        return { result: { path: 'x', pages: pages.length, bytes: 9 }, producer: 'pypdfium2/5' };
      },
      'document.split': async (body) => {
        const parts = body.parts as { pages: number[]; output: { path: string } }[];
        for (const part of parts) await write(part.output.path, `%PDF pages ${part.pages.join(',')}`);
        return { result: { parts: parts.map((part) => ({ path: part.output.path, pages: part.pages, bytes: 9 })) } };
      },
      'document.thumbnails': async (body) => {
        await write((body.output as { path: string }).path, 'avif');
        return { result: { count: 3, tile: { width: 170, height: 240 }, columns: 3, rows: 1, pages: Array(3).fill({ width: 170, height: 240 }) } };
      },
    },
  });
  const url = `CFG_EMS_URL=${stub.url}`;
  const add = async (client: typeof admin, name: string, pages: number, attrs: Record<string, unknown> = {}, dir = INBOX) => {
    await client.execString(`echo ${name} > "${dir}/${name}"`);
    await vfs.update(ADMIN_ACCESS, `${dir}/${name}`, { attrs: { mimetype: 'application/pdf', pages, ...attrs } });
    return `${dir}/${name}`;
  };
  const inbox = async () => (await admin.execJson<DocumentPage>('documents --inbox')).documents.map((document) => document.name).sort();
  const clients = [admin];
  try {
    await admin.execString(`documents --inbox > /dev/null; for name in anna bo; do user-create $name && user-passwd $name --new-password hunter2; done`);
    const anna = await testCtx.server.createShellClient({ username: 'anna', password: 'hunter2' });
    const bo = await testCtx.server.createShellClient({ username: 'bo', password: 'hunter2' });
    clients.push(anna, bo);

    await t.step('a changed document keeps its name, description, access and place, and is read again; the old one is in the trash', async () => {
      const path = await add(anna, 'scan.pdf', 3, { textIndexedAt: 'then', searchableAt: 'then', suggestedAt: 'then' });
      await anna.execString(`chmod 700 ${path}`);
      await anna.execJson(`document-set ${path} --title Lease --asn 12 --tags home --field amount=100`);
      const before = await vfs.get(ADMIN_ACCESS, path);
      // By the administrator: it stays anna's.
      const made = await admin.execJson<DocumentPages>(`${url} document-pages ${path} --rotate 2:90 --delete 3 --order 2,1`);
      assertEquals([made.path, made.count], [path, 2]);
      assertEquals((await anna.execString(`cat ${path}`)).trim(), '%PDF scan.pdf#2@90 scan.pdf#1@0');
      const after = await vfs.get(ADMIN_ACCESS, path);
      assert(after.id !== before.id);
      assertEquals([after.props.uid, after.props.gid, after.props.mode, after.props.birthtime.timestamp], [
        before.props.uid,
        before.props.gid,
        before.props.mode,
        before.props.birthtime.timestamp,
      ]);
      const card = await anna.execJson<DocumentCard>(`document-show ${path}`);
      assertEquals([card.title, card.asn, card.tags, card.fields], ['Lease', 12, ['home'], { amount: { amount: 100 } }]);
      assertEquals([after.attrs.textIndexedAt, after.attrs.searchableAt, after.attrs.suggestedAt, after.attrs.pages], [undefined, undefined, undefined, undefined]);
      assert(after.attrs.pagesReadAt && after.attrs.sha256);
      assertEquals(await inbox(), ['scan.pdf']);
      // Its number is not taken by the one in the trash, and the old one comes back beside it.
      assertEquals((await anna.execJson<DocumentCard>(`document-set ${path} --asn 12`)).asn, 12);
      const back = await admin.execJson<{ restored: { path: string }[] }>(`trash restore ${made.trashed}`);
      assertEquals((await admin.execString(`cat "${back.restored[0].path}"`)).trim(), 'scan.pdf');
      await admin.execString(`rm -r "${back.restored[0].path}"`);
    });

    await t.step('one who may only read a document does not change its pages, and what is refused changes nothing', async () => {
      const path = await add(anna, 'bill.pdf', 2);
      await anna.execString(`chmod 755 ${path}`);
      await assertRejects(() => bo.execString(`${url} document-pages ${path} --delete 1`), Error, 'permission denied');
      await assertRejects(() => bo.execString(`${url} document-merge ${path} ${path}`), Error, 'named twice');
      await assertRejects(() => anna.execString(`${url} document-pages ${path} --delete 3`), Error, 'no page 3');
      await assertRejects(() => anna.execString(`${url} document-pages ${path} --order 1,2`), Error, 'as it is');
      const old = startStubEms({ ops: { 'document.assemble': { error: { code: 'op_not_served', message: 'is not served here' }, status: 404 } } });
      try {
        await assertRejects(() => anna.execString(`CFG_EMS_URL=${old.url} document-pages ${path} --delete 1`), Error, 'needs version 0.6.8');
      } finally {
        await old.close();
      }
      assertEquals((await anna.execString(`cat ${path}`)).trim(), 'bill.pdf');
      assertEquals((await admin.execString(`ls -a ${INBOX}`)).split(/\s+/).filter((name) => name.startsWith('.pages-')), []);
    });

    await t.step('the pages are drawn on one sheet, once, which is no document of its own', async () => {
      const path = `${INBOX}/bill.pdf`;
      const drawn = () => stub.requests.filter((request) => request.op === 'document.thumbnails').length;
      const shown = await anna.execJson<DocumentPages>(`${url} document-pages ${path}`);
      assertEquals([shown.count, shown.sheet?.path, shown.sheet?.columns, shown.sheet?.pages.length], [3, `${path}/pages.avif`, 3, 3]);
      assertEquals(await anna.execJson<DocumentPages>(`${url} document-pages ${path}`), shown);
      assertEquals(drawn(), 1);
      assertEquals((await inbox()).filter((name) => name.includes('pages')), []);
      // Other bytes are drawn again.
      await anna.execString(`echo other > ${path}`);
      await anna.execJson(`${url} document-pages ${path}`);
      assertEquals(drawn(), 2);
    });

    await t.step('merged documents become one, with their photos and the scan they were cut from kept until it is filed', async () => {
      const run = await add(admin, 'run.pdf', 3);
      const parts = await admin.execJson<SplitDocument>(`${url} document-split ${run} --before 2,3`);
      assertEquals(parts.parts.map((part) => part.pages), [[1], [2], [3]]);
      const [first, second, third] = parts.parts.map((part) => part.path);
      for (const part of [first, second, third]) await vfs.update(ADMIN_ACCESS, part, { attrs: { pages: 1 } });
      const photo = `${INBOX}/IMG_1.jpg`;
      await admin.execString(`echo photo > ${photo}`);
      const photographed = await add(admin, 'IMG_1.pdf', 1, { scannedFrom: [photo] });
      await vfs.update(ADMIN_ACCESS, photo, { attrs: { mimetype: 'image/jpeg', scannedInto: photographed } });

      const made = await admin.execJson<MergedDocument>(`${url} document-merge "${first}" "${second}" ${photographed} -o ${INBOX}/letter.pdf`);
      assertEquals([made.path, made.count], [`${INBOX}/letter.pdf`, 3]);
      assertEquals((await admin.execString(`cat ${INBOX}/letter.pdf`)).trim(), '%PDF run (1 of 3).pdf#1@0 run (2 of 3).pdf#1@0 IMG_1.pdf#1@0');
      assertEquals(await inbox(), ['bill.pdf', 'letter.pdf', 'run (3 of 3).pdf', 'scan.pdf']);
      const card = await admin.execJson<DocumentCard>(`document-show ${INBOX}/letter.pdf`);
      assertEquals([card.splitFrom, card.photos], [run, [photo]]);
      // The last part filed leaves the scan, which the merged document is still cut from.
      await admin.execString(`document-file "${third}"`);
      assert(await vfs.exists(ADMIN_ACCESS, run));
      await admin.execString(`document-file ${INBOX}/letter.pdf`);
      assertEquals([await vfs.exists(ADMIN_ACCESS, run), await vfs.exists(ADMIN_ACCESS, photo)], [false, false]);
      const back = await admin.execJson<{ restored: { path: string }[] }>(`trash restore ${made.trashed}`);
      assertEquals(back.restored.length, 3);
      await admin.execString(`rm -r ${back.restored.map((each) => `"${each.path}"`).join(' ')}`);
    });

    await t.step('a merge takes the name of the first document unless told, and never one that is taken', async () => {
      const [one, two] = [await add(anna, 'one.pdf', 1), await add(bo, 'two.pdf', 2)];
      await anna.execString(`chmod 775 ${one}`);
      await bo.execString(`chmod 775 ${two}`);
      await assertRejects(() => admin.execString(`${url} document-merge ${one} ${two} -o ${INBOX}/bill.pdf`), Error, 'is there already');
      await assertRejects(() => admin.execString(`${url} document-merge ${one} ${two} -o ${INBOX}/both.txt`), Error, 'named .pdf');
      assertEquals((await admin.execJson<MergedDocument>(`${url} document-merge ${one} ${two}`)).path, one);
      assertEquals([await vfs.exists(ADMIN_ACCESS, two), (await anna.execString(`cat ${one}`)).trim()], [false, '%PDF one.pdf#1@0 two.pdf#1@0 two.pdf#2@0']);
    });

    await t.step('a filed document is cut in two where it lies, the first part all it was, and goes to the trash', async () => {
      const path = await add(anna, 'letters.pdf', 4);
      await anna.execString(`chmod 700 ${path}`);
      await anna.execJson(`document-set ${path} --title 'Two letters' --correspondent 'Kowhai Energy' --date 2025-09-05 --asn 40`);
      const [filed] = await anna.execJson<{ path: string }[]>(`document-file ${path}`);
      const cut = await anna.execJson<SplitDocument>(`${url} document-split "${filed.path}" --before 3`);
      assert(cut.trashed);
      const cards = await Promise.all(cut.parts.map((part) => anna.execJson<DocumentCard>(`document-show "${part.path}"`)));
      assertEquals(cards.map((card) => [card.name, card.title, card.asn, card.correspondent, card.documentDate, card.splitFrom]), [
        ['letters (1 of 2).pdf', 'Two letters', 40, 'kowhai-energy', '2025-09-05', undefined],
        ['letters (2 of 2).pdf', 'letters (2 of 2)', undefined, 'kowhai-energy', '2025-09-05', undefined],
      ]);
      // The parts are as private as the document was.
      assertEquals((await vfs.get(ADMIN_ACCESS, cut.parts[1].path)).props.mode & 0o777, 0o700);
      assertEquals(await vfs.exists(ADMIN_ACCESS, filed.path), false);
    });
  } finally {
    for (const client of clients) client.close();
    await stub.close();
  }
});
