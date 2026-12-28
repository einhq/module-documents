/**
 * A document's share link opens that document and nothing else of the paperwork, follows it as it is
 * filed and as its pages are changed, and opens nothing made of it with other documents; a
 * photo's opens nothing made of the photo. What earlier
 * releases left open to anyone who is not signed in is closed, once by EiN itself after the update.
 */
import { assert, assertEquals } from '@std/assert';
import type { ShareLink, ShareLinkCreated, ShareLinkOpened } from '@ein/api';
import { ADMIN_ACCESS, createTestContext, type NodeVFS, pgTest, pgTestContext, type ShellClient } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import { HOUSEHOLD_FOLDERS } from '@documents/store';
import type { DocumentCard, DocumentPages, DocumentsRepairAnswer, FiledDocument, MergedDocument, ScannedDocument, SplitDocument } from '@documents/api';

const testCtx = createTestContext({ modules: ['documents'], boot: true });
const ROOT = '/archive/documents';
const INBOX = `${ROOT}/inbox`;

Deno.test('the access dialog offers a link for the documents, not for the files that describe them', async () => {
  const { ui } = JSON.parse(await Deno.readTextFile(new URL('../mod.json', import.meta.url)));
  assertEquals(ui.shareLinks, {
    [`${ROOT}/`]: { shows: 'node', noun: 'document', types: ['file'] },
    ...Object.fromEntries(HOUSEHOLD_FOLDERS.map((folder) => [`${folder}/`, false])),
  });
});

Deno.test('Open leads to the documents page for the documents, not for the files that describe them', async () => {
  const { ui } = JSON.parse(await Deno.readTextFile(new URL('../mod.json', import.meta.url)));
  assertEquals(ui.open, {
    [`${ROOT}/`]: { route: '/documents?document={path}', types: ['file'] },
    ...Object.fromEntries(HOUSEHOLD_FOLDERS.map((folder) => [`${folder}/`, false])),
  });
});

Deno.test({ name: 'a document shared by a link', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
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
        await write((body.output as { path: string }).path, `%PDF ${(body.pages as unknown[]).length} pages`);
        return { result: { path: 'x', pages: (body.pages as unknown[]).length, bytes: 9 } };
      },
      'document.scan': async (body) => {
        const pages = body.pages as unknown[];
        await write((body.output as { path: string }).path, `%PDF ${pages.length} photos`);
        return { result: { pages: pages.map(() => ({ corners: null, turns: 0, skew: 0, width: 1240, height: 1754 })), pdf: { path: 'x', bytes: 9 } } };
      },
      'document.split': async (body) => {
        const parts = body.parts as { pages: number[]; output: { path: string } }[];
        for (const part of parts) await write(part.output.path, `%PDF pages ${part.pages.join(',')}`);
        return { result: { parts: parts.map((part) => ({ path: part.output.path, pages: part.pages, bytes: 9 })) } };
      },
    },
  });
  const url = `CFG_EMS_URL=${stub.url}`;
  const clients = [admin];
  try {
    await admin.execString('documents > /dev/null; for name in anna bo; do user-create $name && user-passwd $name --new-password hunter2; done');
    const anna = await testCtx.server.createShellClient({ username: 'anna', password: 'hunter2' });
    const bo = await testCtx.server.createShellClient({ username: 'bo', password: 'hunter2' });
    const visitor = await testCtx.server.createShellClient({ login: false });
    clients.push(anna, bo, visitor);
    const may = async (command: string) => (await visitor.exec(command)).success;
    const add = async (name: string, pages = 2) => {
      await anna.execString(`echo ${name} > ${INBOX}/${name}`);
      await vfs.update(ADMIN_ACCESS, `${INBOX}/${name}`, { attrs: { mimetype: 'application/pdf', pages } });
      return `${INBOX}/${name}`;
    };
    let path = await add('bill.pdf');
    const other = await add('payslip.pdf');
    let link = {} as ShareLink;

    await t.step('it opens the document, and no other, nor the folders, the correspondents or the views', async () => {
      await anna.execJson(`document-set ${other} --correspondent 'Rowan Clinic'`);
      link = (await anna.execJson<ShareLinkCreated>(`share-link create ${path}`)).link;
      await visitor.execJson<ShareLinkOpened>(`share-link open ${link.token} --session`);
      assert(await may(`cat ${path}`));
      // Not what the household says of it.
      await anna.execJson(`document-set ${path} --note 'ours alone' --tags home`);
      const shown = await visitor.execJson<DocumentCard>(`document-show ${path}`);
      assertEquals([shown.title, shown.note, shown.tags], ['bill', undefined, []]);
      for (const command of [`attrs ${path}`, `stat ${path}`, `JSON_OUTPUT=1 attrs ${path}`, `JSON_OUTPUT=1 stat ${path}`]) {
        assertEquals((await visitor.execString(command)).match(/ours alone|home|visitorAttrs/), null, command);
      }
      assertEquals((await visitor.execJson<Record<string, unknown>>(`attrs ${path}`)).pages, 2);
      assertEquals((await bo.execJson<Record<string, unknown>>(`attrs ${path}`)).note, 'ours alone');
      for (
        const command of [
          `cat ${other}`,
          `stat ${other}`,
          `document-show ${other}`,
          `ls ${INBOX}`,
          `ls ${ROOT}/correspondents`,
          `cat ${ROOT}/correspondents/rowan-clinic.yaml`,
          `ls ${ROOT}/views`,
          'correspondents',
          'documents',
        ]
      ) assertEquals(await may(command), false, command);
      // Everyone with an account reads and adds to them as before.
      assertEquals((await bo.execString(`cat ${other}`)).trim(), 'payslip.pdf');
      await bo.execString(`echo mine > ${INBOX}/mine.pdf`);
    });

    await t.step('it follows the document as it is filed', async () => {
      await anna.execJson(`document-set ${path} --correspondent 'Kowhai Energy' --date 2025-09-05`);
      [{ path }] = await anna.execJson<FiledDocument[]>(`document-file ${path}`);
      const [{ path: filed }] = await anna.execJson<FiledDocument[]>(`document-file ${other}`);
      assertEquals((await visitor.execJson<ShareLinkOpened>(`share-link open ${link.token} --session`)).path, path);
      assert(await may(`cat "${path}"`));
      assertEquals([await may(`cat "${filed}"`), await may(`ls ${ROOT}/2025`), await may(`ls "${ROOT}/2025/Kowhai Energy"`)], [false, false, false]);
    });

    await t.step('it opens the document with its pages changed, at the same address, and the old one no more', async () => {
      // By another who may change it.
      const { trashed } = await bo.execJson<{ trashed: string }>(`${url} document-pages "${path}" --delete 2`);
      assertEquals((await visitor.execString(`cat "${path}"`)).trim(), '%PDF 1 pages');
      const [listed] = await anna.execJson<ShareLink[]>(`share-link list "${path}"`);
      assertEquals([listed.id, listed.token], [link.id, link.token]);
      assertEquals((await visitor.execJson<ShareLinkOpened>(`share-link open ${link.token}`)).path, path);
      const { restored } = await bo.execJson<{ restored: { path: string }[] }>(`trash restore ${trashed}`);
      assertEquals(await may(`cat "${restored[0].path}"`), false);
    });

    await t.step('it passes into a folder closed to everyone else, and one that cannot is no reason to refuse a change', async () => {
      await anna.execString(`chmod 750 ${ROOT}/2025`);
      assertEquals(await may(`cat "${path}"`), false);
      await vfs.update(ADMIN_ACCESS, path, { attrs: { pages: 1 } });
      const edited = await bo.execJson<DocumentPages>(`${url} document-pages "${path}" --rotate 90`);
      assertEquals(edited.linksLeft, 1);
      assertEquals((await bo.execString(`cat "${path}"`)).trim(), '%PDF 1 pages');
      await anna.execString(`mkdir -p ${ROOT}/2024 && chmod 750 ${ROOT}/2024`);
      const late = await add('late.pdf');
      const { link: lateLink } = await anna.execJson<ShareLinkCreated>(`share-link create ${late}`);
      await visitor.execJson(`share-link open ${lateLink.token} --session`);
      await anna.execJson(`document-set ${late} --date 2024-02-01`);
      const [{ path: filed }] = await anna.execJson<FiledDocument[]>(`document-file ${late}`);
      assert(await may(`cat "${filed}"`));
      assertEquals(await may(`ls ${ROOT}/2024`), false);
      // Filed again where it is, one anyone could read is closed.
      await anna.execString(`chmod 775 "${filed}"`);
      await anna.execJson(`document-file "${filed}"`);
      assertEquals((await vfs.get(ADMIN_ACCESS, filed)).props.mode & 0o006, 0);
    });

    await t.step('a link to a folder opens a document in it whose pages were changed', async () => {
      await anna.execString(`mkdir ${ROOT}/Car && echo car > ${ROOT}/Car/car.pdf`);
      await vfs.update(ADMIN_ACCESS, `${ROOT}/Car/car.pdf`, { attrs: { mimetype: 'application/pdf', pages: 2 } });
      const { link: folder } = await anna.execJson<ShareLinkCreated>(`share-link create ${ROOT}/Car`);
      await visitor.execJson(`share-link open ${folder.token} --session`);
      await anna.execJson(`${url} document-pages ${ROOT}/Car/car.pdf --delete 1`);
      assertEquals((await visitor.execString(`cat ${ROOT}/Car/car.pdf`)).trim(), '%PDF 1 pages');
    });

    await t.step('a change that finds its name taken leaves the link with the document it was for', async () => {
      const mine = await add('taken.pdf');
      const { link: kept } = await anna.execJson<ShareLinkCreated>(`share-link create ${mine}`);
      await visitor.execJson(`share-link open ${kept.token} --session`);
      const rename = vfs.rename.bind(vfs);
      vfs.rename = (async (...args: Parameters<typeof rename>) => {
        if (args[4] === 'taken.pdf' && String(args[2]).startsWith('.pages-')) await bo.execString(`echo theirs > ${mine}`);
        return await rename(...args);
      }) as typeof vfs.rename;
      try {
        assertEquals((await anna.exec(`${url} document-pages ${mine} --delete 1`)).success, false);
      } finally {
        vfs.rename = rename;
      }
      assertEquals((await bo.execString(`cat ${mine}`)).trim(), 'theirs');
      assertEquals(await may(`cat ${mine}`), false);
      const back = await visitor.execJson<ShareLinkOpened>(`share-link open ${kept.token}`);
      assertEquals((await visitor.execString(`cat "${back.path}"`)).trim(), 'taken.pdf');
    });

    await t.step('it opens neither what the document is merged into nor what is cut from it', async () => {
      const [first, second] = [await add('one.pdf'), await add('two.pdf')];
      const shared = (await anna.execJson<ShareLinkCreated>(`share-link create ${first}`)).link;
      await visitor.execJson(`share-link open ${shared.token} --session`);
      const { parts } = await anna.execJson<SplitDocument>(`${url} document-split ${first} --before 2`);
      assertEquals(await may(`cat "${parts[0].path}"`), false);
      await vfs.update(ADMIN_ACCESS, first, { attrs: { splitInto: null } });
      const merged = await anna.execJson<MergedDocument>(`${url} document-merge ${first} ${second} -o ${first}`);
      assertEquals(await may(`cat ${merged.path}`), false);
      assertEquals((await bo.execString(`cat ${merged.path}`)).trim(), '%PDF 4 pages');
      assertEquals(await may(`share-link open ${shared.token}`), false);
    });

    await t.step("a photo's link opens the photo and not the document made of it, and filing says that it ended", async () => {
      const photos = [`${INBOX}/page-1.jpg`, `${INBOX}/page-2.jpg`];
      for (const photo of photos) {
        await anna.execString(`echo photo > ${photo}`);
        await vfs.update(ADMIN_ACCESS, photo, { attrs: { mimetype: 'image/jpeg' } });
      }
      const shared = (await anna.execJson<ShareLinkCreated>(`share-link create ${photos[0]}`)).link;
      await visitor.execJson(`share-link open ${shared.token} --session`);
      const { path: made } = await anna.execJson<ScannedDocument>(`${url} document-scan ${photos.join(' ')} --to ${INBOX}/letter.pdf`);
      assertEquals([await may(`cat ${photos[0]}`), await may(`cat ${photos[1]}`), await may(`cat ${made}`)], [true, false, false]);
      const [filed] = await anna.execJson<FiledDocument[]>(`document-file ${made}`);
      assertEquals([filed.linksLeft, filed.photoLinksLeft], [undefined, 1]);
      assertEquals([await may(`share-link open ${shared.token}`), await may(`cat "${filed.path}"`)], [false, false]);
      // Also when the document was cut, and when it was merged into one filed already.
      const share = async (name: string) => {
        await anna.execString(`echo photo > ${INBOX}/${name}.jpg`);
        await vfs.update(ADMIN_ACCESS, `${INBOX}/${name}.jpg`, { attrs: { mimetype: 'image/jpeg' } });
        await anna.execJson(`share-link create ${INBOX}/${name}.jpg`);
        const { path: pdf } = await anna.execJson<ScannedDocument>(`${url} document-scan ${INBOX}/${name}.jpg`);
        await vfs.update(ADMIN_ACCESS, pdf!, { attrs: { pages: 2 } });
        return pdf!;
      };
      const { parts } = await anna.execJson<SplitDocument>(`${url} document-split ${await share('cut')} --before 2`);
      const counts: (number | undefined)[] = [];
      for (const part of parts) counts.push((await anna.execJson<FiledDocument[]>(`document-file "${part.path}"`))[0].photoLinksLeft);
      assertEquals(counts, [undefined, 1]);
      const late = await share('late-page');
      await vfs.update(ADMIN_ACCESS, filed.path, { attrs: { pages: 2 } });
      const merged = await anna.execJson<MergedDocument>(`${url} document-merge "${filed.path}" ${late} -o "${filed.path}"`);
      assertEquals(merged.photoLinksLeft, 1);
      // One whose photos had no link says nothing.
      await anna.execString(`echo photo > ${INBOX}/plain.jpg`);
      await vfs.update(ADMIN_ACCESS, `${INBOX}/plain.jpg`, { attrs: { mimetype: 'image/jpeg' } });
      const { path: plain } = await anna.execJson<ScannedDocument>(`${url} document-scan ${INBOX}/plain.jpg`);
      assertEquals((await anna.execJson<FiledDocument[]>(`document-file ${plain}`))[0].photoLinksLeft, undefined);
    });

    await t.step('what everyone else could read is closed to them and left to those with an account', async () => {
      // The module's setup has the root keep what is said of what is put in it.
      assert(Array.isArray((await vfs.get(ADMIN_ACCESS, ROOT)).attrs.visitorAttrs));
      const old = await add('old.pdf');
      const own = await add('own.pdf');
      const less = await add('less.pdf');
      // One described by an earlier release, whose link told what is said of it.
      const told = await add('told.pdf');
      await vfs.update(ADMIN_ACCESS, told, { attrs: { note: 'ours alone', visitorAttrs: null } });
      await anna.execString('echo away > ~/away.pdf');
      const away = '/home/anna/away.pdf';
      await vfs.update(ADMIN_ACCESS, away, { attrs: { mimetype: 'application/pdf', note: 'ours alone', documentDate: '2025-01-02' } });
      const { link: teller } = await anna.execJson<ShareLinkCreated>(`share-link create ${told}`);
      await admin.execString(`chmod 775 ${INBOX} ${old} && chmod 754 ${own} && chmod 704 ${less}`);
      await vfs.update(ADMIN_ACCESS, own, { props: { gid: 4242 } });
      const reader = await testCtx.server.createShellClient({ login: false });
      clients.push(reader);
      await reader.execJson(`share-link open ${teller.token} --session`);
      const noteOf = async (client: typeof admin) => (await client.execJson<{ note?: string }>(`attrs ${told}`)).note;
      assertEquals(await noteOf(reader), 'ours alone');
      assert(await may(`cat ${old}`));
      const found = await admin.execJson<DocumentsRepairAnswer>('documents-repair');
      assertEquals([found.open, found.applied], [4, false]);
      assert(found.told > 0);
      assertEquals(await noteOf(reader), 'ours alone');
      assert(await may(`cat ${old}`));
      assertEquals(await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply'), { ...found, applied: true });
      assertEquals([await noteOf(reader), await noteOf(bo)], [undefined, 'ours alone']);
      const listOf = async (path: string) => (await vfs.get(ADMIN_ACCESS, path)).attrs.visitorAttrs;
      assertEquals(await listOf(away), await listOf(told));
      // What lands in the library later is kept before anything is written of it.
      assertEquals(await listOf(await add('later.pdf')), await listOf(told));
      assertEquals(await admin.execJson<DocumentsRepairAnswer>('documents-repair'), { open: 0, told: 0, applied: false });
      for (const each of [old, own, less]) {
        assertEquals(await may(`cat ${each}`), false);
        assert((await bo.exec(`cat ${each}`)).success);
      }
      assertEquals((await anna.exec('documents-repair --apply')).success, false);
    });
  } finally {
    for (const client of clients) client.close();
    await stub.close();
    await testCtx.teardown();
  }
});

const repairSteps = async (t: Deno.TestContext, vfs: NodeVFS, connect: (login?: { username?: string; password?: string; login?: boolean }) => Promise<ShellClient>) => {
  const admin = await connect();
  await admin.execString('documents > /dev/null; user-create bo && user-passwd bo --new-password hunter2');
  const bo = await connect({ username: 'bo', password: 'hunter2' });
  const visitor = await connect({ login: false });
  const may = async (command: string) => (await visitor.exec(command)).success;
  /** Leave `path` as an earlier release made it: anyone's to read, its words told. */
  const reopen = (path: string) => vfs.update(ADMIN_ACCESS, path, { props: { mode: 0o775 }, attrs: { visitorAttrs: null } });
  const FOLDER = `${ROOT}/Car`;
  try {
    await admin.execString(`mkdir ${FOLDER} ${FOLDER}/empty && for name in bill lease; do echo $name > ${FOLDER}/$name.pdf; done`);

    await t.step('what is made in a document or a folder while it runs is closed too', async () => {
      const holders = [FOLDER, `${FOLDER}/empty`, `${FOLDER}/bill.pdf`];
      for (const holder of holders) await reopen(holder);
      const updateEach = vfs.updateEach.bind(vfs);
      const made: string[] = [];
      vfs.updateEach = (async (...args: Parameters<typeof updateEach>) => {
        // As late as can be: each is listed as it was, and about to be closed.
        for (const { ref, props } of args[1]) {
          const at = typeof ref === 'object' && 'absPath' in ref && props?.mode !== undefined ? String(ref.absPath) : '';
          if (!holders.includes(at) || made.includes(`${at}/late`)) continue;
          made.push(`${at}/late`);
          await vfs.create(ADMIN_ACCESS, 'directory', at, 'late');
          assert((await vfs.get(ADMIN_ACCESS, `${at}/late`)).props.mode & 0o004);
        }
        return await updateEach(...args);
      }) as typeof vfs.updateEach;
      try {
        await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply');
      } finally {
        vfs.updateEach = updateEach;
      }
      assertEquals(made.toSorted(), holders.map((holder) => `${holder}/late`).toSorted());
      for (const path of [...holders, ...made]) assertEquals((await vfs.get(ADMIN_ACCESS, path)).props.mode & 0o006, 0, path);
      assertEquals(await admin.execJson<DocumentsRepairAnswer>('documents-repair'), { open: 0, told: 0, applied: false });
    });

    await t.step('a link to a folder reads on what it was not let into, but for what is pinned, until it is turned off', async () => {
      const { link } = await admin.execJson<ShareLinkCreated>(`share-link create ${FOLDER}`);
      await visitor.execJson(`share-link open ${link.token} --session`);
      const [kept, pinned, away] = [`${FOLDER}/late.pdf`, `${FOLDER}/pinned.pdf`, `${INBOX}/away.pdf`];
      for (const path of [kept, pinned, away]) {
        await admin.execString(`echo text > ${path}`);
        await vfs.update(ADMIN_ACCESS, path, { props: { mode: 0o755, gid: 4242, acl: [] } });
        assert(await may(`cat ${path}`));
      }
      await vfs.update(ADMIN_ACCESS, pinned, { attrs: { accessPinned: true } });
      // What the media pipeline has made in them is open too.
      assert((await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply')).open >= 3);
      assertEquals([await may(`cat ${kept}`), await may(`cat ${pinned}`), await may(`cat ${away}`)], [true, false, false]);
      for (const path of [kept, pinned, away]) assert((await bo.exec(`cat ${path}`)).success, path);
      await admin.execString(`share-link remove ${link.id}`);
      assertEquals(await may(`cat ${kept}`), false);
    });

    await t.step("a document's link is not let into the comments on it, which are closed too", async () => {
      const path = `${FOLDER}/lease.pdf`;
      const { link } = await admin.execJson<ShareLinkCreated>(`share-link create ${path}`);
      await visitor.execJson(`share-link open ${link.token} --session`);
      const { slug } = await admin.execJson<{ slug: string }>(`comment add ${path} --body quiet`);
      for (const [each, mode] of [[`${path}/comments`, 0o775], [`${path}/comments/${slug}`, 0o664]] as const) {
        await vfs.update(ADMIN_ACCESS, each, { props: { mode, acl: [] } });
      }
      assert(await may(`cat ${path}/comments/${slug}`));
      await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply');
      assertEquals([await may(`cat ${path}`), await may(`cat ${path}/comments/${slug}`), await may(`ls ${path}/comments`)], [true, false, false]);
      // Nor is a folder's link into those on the folder.
      const { link: whole } = await admin.execJson<ShareLinkCreated>(`share-link create ${FOLDER}`);
      const { slug: said } = await admin.execJson<{ slug: string }>(`comment add ${FOLDER} --body quiet`);
      await vfs.update(ADMIN_ACCESS, `${FOLDER}/comments/${said}`, { props: { mode: 0o664, acl: [] } });
      await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply');
      await visitor.execJson(`share-link open ${whole.token} --session`);
      assertEquals([await may(`cat ${path}`), await may(`cat ${FOLDER}/comments/${said}`)], [true, false]);
      await admin.execString(`share-link remove ${whole.id}`);
      assertEquals((await bo.execJson<{ body: string }[]>(`comment list ${path}`)).map(({ body }) => body), ['quiet']);
    });

    await t.step('what is mounted in the library is closed too', async () => {
      const mnt = `${ROOT}/mnt`;
      await admin.execString(`mkdir ${mnt} && mount ${mnt} memory && mkdir ${mnt}/sub && echo a > ${mnt}/a.pdf && echo b > ${mnt}/sub/b.pdf`);
      const mounted = [mnt, `${mnt}/a.pdf`, `${mnt}/sub`, `${mnt}/sub/b.pdf`];
      for (const path of mounted) await reopen(path);
      // What a file's bytes are is no word of the household's.
      await vfs.update(ADMIN_ACCESS, `${mnt}/a.pdf`, { attrs: { sha256: 'abc' } });
      assertEquals((await admin.execJson<DocumentsRepairAnswer>('documents-repair')).told, 0);
      assert((await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply')).open >= mounted.length);
      for (const path of mounted) assertEquals((await vfs.get(ADMIN_ACCESS, path)).props.mode & 0o006, 0, path);
      await admin.execString(`unmount ${mnt}`);
    });

    await t.step('what cannot be closed without taking it from accounts is left as it is and told of, and the rest is closed', async () => {
      const host = await Deno.makeTempDir();
      const [kept, locked, last] = [`${ROOT}/kept`, `${ROOT}/locked`, `${ROOT}/zz`];
      try {
        await Deno.writeTextFile(`${host}/a.pdf`, 'a');
        await Deno.chmod(`${host}/a.pdf`, 0o644);
        await Deno.chmod(host, 0o755);
        await admin.execString(`mkdir ${kept} ${locked} ${last} && mount ${kept} filesystem filesPath=${host} && mount ${locked} filesystem filesPath=${host},readonly`);
        await reopen(last);
        // Nothing is said of a file that keeps no attrs.
        assertEquals(await admin.execJson<DocumentsRepairAnswer>('documents-repair'), { open: 5, told: 0, applied: false });
        const { success, error } = await admin.exec('documents-repair --apply');
        assertEquals(success, false);
        assert(String(error).includes(`4 could not be closed, kept or looked through, the first ${kept}: `), String(error));
        assertEquals([(await Deno.stat(host)).mode! & 0o777, (await Deno.stat(`${host}/a.pdf`)).mode! & 0o777], [0o755, 0o644]);
        assertEquals((await bo.execString(`cat ${kept}/a.pdf`)).trim(), 'a');
        assertEquals((await vfs.get(ADMIN_ACCESS, last)).props.mode & 0o006, 0);
        // Filed where it lies, it is told of and filed all the same.
        const filed = await admin.execString(`CFG_DOCUMENTS_PATH=kept document-file ${kept}/a.pdf 2>&1`);
        assert(filed.includes(`1 of it could not be closed to whoever is not signed in, the first ${kept}/a.pdf: `), filed);
        assertEquals((await Deno.stat(`${host}/a.pdf`)).mode! & 0o777, 0o644);
        // One closed already is no failure, in a mount that is read-only too.
        await Deno.chmod(`${host}/a.pdf`, 0o640);
        await Deno.chmod(host, 0o750);
        assertEquals(await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply'), { open: 0, told: 0, applied: true });
      } finally {
        for (const path of [kept, locked]) await admin.exec(`unmount ${path}`);
        await Deno.remove(host, { recursive: true });
      }
      // As EiN runs it by itself after an update.
      await admin.execString('repairs run documents/others');
    });

    await t.step('a document outside the library that cannot be written is told of, and the others are kept', async () => {
      const said = { mimetype: 'application/pdf', note: 'ours alone', documentDate: '2025-01-02' };
      const paths = ['/srv/shelf/a.pdf', '/srv/shelf/b.pdf'];
      await admin.execString('mkdir -p /srv/shelf && echo a > /srv/shelf/a.pdf && echo b > /srv/shelf/b.pdf');
      for (const path of paths) await vfs.update(ADMIN_ACCESS, path, { attrs: said });
      const update = vfs.update.bind(vfs);
      vfs.update = ((...args: Parameters<typeof update>) => args[1] === paths[0] ? Promise.reject(new Error('no answer')) : update(...args)) as typeof vfs.update;
      try {
        const { success, error } = await admin.exec('documents-repair --apply');
        assertEquals(success, false);
        assert(String(error).includes(`1 could not be closed, kept or looked through, the first ${paths[0]}: no answer`), String(error));
      } finally {
        vfs.update = update;
      }
      assert(Array.isArray((await vfs.get(ADMIN_ACCESS, paths[1])).attrs.visitorAttrs));
      assertEquals(await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply'), { open: 0, told: 1, applied: true });
    });

    await t.step('a mount whose folder is gone is told of, and all beside it is closed', async () => {
      const host = await Deno.makeTempDir();
      const [holder, other] = [`${ROOT}/holder`, `${ROOT}/other`];
      await admin.execString(`mkdir -p ${holder}/gone ${holder}/beside ${other}/sub && mount ${holder}/gone filesystem filesPath=${host}`);
      await Deno.remove(host);
      try {
        for (const path of [`${holder}/beside`, other, `${other}/sub`]) await reopen(path);
        const { success, error } = await admin.exec('documents-repair --apply');
        assertEquals(success, false);
        assert(String(error).includes(`the first ${holder}/gone: `), String(error));
        for (const path of [`${holder}/beside`, other, `${other}/sub`]) assertEquals((await vfs.get(ADMIN_ACCESS, path)).props.mode & 0o006, 0, path);
      } finally {
        await admin.exec(`unmount ${holder}/gone`);
      }
    });

    await t.step('a folder whose storage stops answering is told of, and what is beside it is closed', async () => {
      const [away, beside] = [`${ROOT}/away`, `${ROOT}/beside`];
      await admin.execString(`mkdir -p ${away}/sub ${beside}/sub`);
      await vfs.update(ADMIN_ACCESS, `${beside}/sub`, { props: { mode: 0o775 } });
      const childrenMany = vfs.childrenMany.bind(vfs);
      const exists = vfs.exists.bind(vfs);
      const lost = new Error('connection lost');
      vfs.childrenMany = (async (...args: Parameters<typeof childrenMany>) => {
        const listings = await childrenMany(...args);
        return listings.map((listing, at) => {
          const ref = args[1][at];
          return typeof ref === 'object' && ref.absPath === away ? { status: 'rejected', reason: lost } : listing;
        });
      }) as typeof vfs.childrenMany;
      vfs.exists = ((...args: Parameters<typeof exists>) => args[1] === away ? Promise.reject(lost) : exists(...args)) as typeof vfs.exists;
      try {
        const { success, error } = await admin.exec('documents-repair --apply');
        assertEquals(success, false);
        assert(String(error).includes(`the first ${away}: it cannot be listed: connection lost`), String(error));
      } finally {
        vfs.childrenMany = childrenMany;
        vfs.exists = exists;
      }
      assertEquals((await vfs.get(ADMIN_ACCESS, `${beside}/sub`)).props.mode & 0o006, 0);
    });

    await t.step('a folder that cannot be listed fails it, so that it is not taken for done', async () => {
      const childrenMany = vfs.childrenMany.bind(vfs);
      vfs.childrenMany = ((_access, refs) => Promise.resolve(refs.map(() => ({ status: 'rejected', reason: new Error('no answer') })))) as typeof vfs.childrenMany;
      try {
        const { success, error } = await admin.exec('documents-repair --apply');
        assertEquals(success, false);
        assert(String(error).includes('no answer'), String(error));
      } finally {
        vfs.childrenMany = childrenMany;
      }
    });

    await t.step("filing someone's softlink changes nothing of what it leads to", async () => {
      await admin.execString('mkdir -p /srv/elsewhere && echo theirs > /srv/elsewhere/f.pdf && chmod 755 /srv/elsewhere/f.pdf');
      await bo.execString(`ln -s /srv/elsewhere/f.pdf ${INBOX}/leads.pdf`);
      await bo.exec(`document-file ${INBOX}/leads.pdf`);
      const { props } = await vfs.get(ADMIN_ACCESS, '/srv/elsewhere/f.pdf');
      assertEquals([props.mode & 0o777, props.acl ?? []], [0o755, []]);
    });

    await t.step('all of them are closed and kept, however many there are', async () => {
      await admin.execString(`mkdir ${ROOT}/many`);
      const nodes = (letter: string) => Array.from({ length: 1100 }, (_, n) => ({ type: 'directory' as const, name: `${letter}${n}`, props: { mode: 0o775 } }));
      await vfs.createTree(ADMIN_ACCESS, await vfs.resolveEntry(ADMIN_ACCESS, `${ROOT}/many`), nodes('n'));
      await vfs.createTree(ADMIN_ACCESS, await vfs.resolveEntry(ADMIN_ACCESS, ROOT), nodes('r'));
      assertEquals((await admin.execJson<DocumentsRepairAnswer>('documents-repair')).open, 2200);
      assertEquals((await admin.execJson<DocumentsRepairAnswer>('documents-repair --apply')).open, 2200);
      assertEquals(await admin.execJson<DocumentsRepairAnswer>('documents-repair'), { open: 0, told: 0, applied: false });
    });
  } finally {
    for (const client of [admin, bo, visitor]) client.close();
  }
};

const repairCtx = createTestContext({ modules: ['documents'], boot: true });

Deno.test({ name: 'closing the documents of an earlier release', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await repairCtx.setup();
  try {
    await repairSteps(t, vfs, (login) => repairCtx.server.createShellClient(login));
  } finally {
    await repairCtx.teardown();
  }
});

pgTest('closing the documents of an earlier release on PostgreSQL', async (t) => {
  const { pool, prefix, teardown } = pgTestContext();
  const pgCtx = createTestContext({ modules: ['documents'], boot: true, pg: { pool, prefix } });
  try {
    const { vfs } = await pgCtx.setup();
    await repairSteps(t, vfs, (login) => pgCtx.server.createShellClient(login));
  } finally {
    await pgCtx.teardown();
    await teardown();
  }
});
