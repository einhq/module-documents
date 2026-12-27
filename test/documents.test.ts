/**
 * Documents through their commands: the root is set up the first time, a document in the inbox is
 * described and filed into the folders its date and correspondent make, the library is listed by
 * date, narrowed and paged, and search finds documents in the unlisted root. The same steps run on
 * the memory store and, in the PostgreSQL tier, on PostgreSQL. No media service runs here, so
 * words find what the documents' names, notes and texts hold as written, not what they are about.
 */
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestContext, pgTest, pgTestContext, type ShellClient, SystemTestHarness } from '@ein/testing';
import type { SearchProviderResponse } from '@ein/api';
import type { DocumentCard, DocumentLabel, DocumentPage, DocumentTag, FiledDocument, SuggestedDocument, SuggestedValue } from '@documents/api';

type Connect = (login?: { username: string; password: string }) => Promise<ShellClient>;

const INBOX = '/archive/documents/inbox';

const steps = async (t: Deno.TestContext, connect: Connect) => {
  const admin = await connect();
  const clients: ShellClient[] = [admin];

  try {
    for (const name of ['anna', 'bo']) await admin.execString(`user-create ${name} && user-passwd ${name} --new-password hunter2`);
    const anna = await connect({ username: 'anna', password: 'hunter2' });
    const bo = await connect({ username: 'bo', password: 'hunter2' });
    clients.push(anna, bo);
    const titles = (page: DocumentPage) => page.documents.map((document) => document.title);

    await t.step('the root is unlisted, wants renditions and text, and holds an inbox anyone signed in adds to', async () => {
      assertEquals((await anna.execJson<DocumentPage>('documents --inbox')).documents, []);
      const root = await admin.execJson<{ attrs: Record<string, unknown> }>('stat /archive/documents');
      assertEquals(root.attrs.unlisted, true);
      assertEquals(root.attrs.processing, ['renditions', 'text']);
      for (const name of ['electricity.pdf', 'insurance.pdf', 'receipt.jpg']) await anna.execString(`echo paper > ${INBOX}/${name}`);
      await bo.execString(`echo paper > ${INBOX}/payslip.pdf`);
      const inbox = await anna.execJson<DocumentPage>('documents --inbox');
      assertEquals(titles(inbox).sort(), ['electricity', 'insurance', 'payslip', 'receipt']);
      assert(inbox.documents.every((document) => document.inbox && document.tags.length === 0));
    });

    await t.step('a document is described, a new correspondent or type made of a name it is given', async () => {
      const bill = await anna.execJson<DocumentCard>(
        `document-set ${INBOX}/electricity.pdf --correspondent 'Kowhai Energy' --type Invoice --date 2025-09-05 --tags home,electricity --note 'paid by autogiro'`,
      );
      assertEquals([bill.correspondent, bill.documentType, bill.documentDate, bill.tags, bill.note], [
        'kowhai-energy',
        'invoice',
        '2025-09-05',
        ['home', 'electricity'],
        'paid by autogiro',
      ]);
      const text = await anna.execString('cat /archive/documents/correspondents/kowhai-energy.yaml');
      assertEquals(text.trim(), 'name: Kowhai Energy');
    });

    await t.step('a correspondent is named by its slug, its name in any case, or another name its file gives it', async () => {
      await anna.execString("echo $'name: Kowhai Energy\\naliases:\\n  - Kowhai Energy AB' > /archive/documents/correspondents/kowhai-energy.yaml");
      for (const given of ['kowhai-energy', 'kowhai energy', 'Kowhai Energy AB']) {
        assertEquals((await anna.execJson<DocumentCard>(`document-set ${INBOX}/insurance.pdf --correspondent '${given}'`)).correspondent, 'kowhai-energy');
      }
      await anna.execJson(`document-set ${INBOX}/insurance.pdf --correspondent 'Trygghem Försäkring' --type Policy --date 2025-10`);
      const correspondents = await anna.execJson<DocumentLabel[]>('correspondents');
      assertEquals(correspondents.map((label) => [label.slug, label.name, label.aliases, label.count]), [
        ['kowhai-energy', 'Kowhai Energy', ['Kowhai Energy AB'], 1],
        ['trygghem-forsakring', 'Trygghem Försäkring', [], 1],
      ]);
      assertEquals((await anna.execJson<DocumentLabel[]>('document-types')).map((label) => label.name), ['Invoice', 'Policy']);
    });

    await t.step('a date is a day or a month, and an empty field takes its attr away', async () => {
      await assertRejects(() => anna.execJson(`document-set ${INBOX}/receipt.jpg --date 2025-02-30`));
      await assertRejects(() => anna.execJson(`document-set ${INBOX}/receipt.jpg --date 'last week'`));
      await assertRejects(() => anna.execJson(`document-set ${INBOX}/receipt.jpg`));
      await anna.execJson(`document-set ${INBOX}/receipt.jpg --title 'Bike lock' --note x`);
      const cleared = await anna.execJson<DocumentCard>(`document-set ${INBOX}/receipt.jpg --title '' --note ''`);
      assertEquals([cleared.title, cleared.note], ['receipt', undefined]);
    });

    await t.step('an archive serial number is the next free one, and one taken is refused', async () => {
      assertEquals((await anna.execJson<DocumentCard>(`document-set ${INBOX}/electricity.pdf --asn next`)).asn, 1);
      assertEquals((await anna.execJson<DocumentCard>(`document-set ${INBOX}/insurance.pdf --asn next`)).asn, 2);
      await assertRejects(() => anna.execJson(`document-set ${INBOX}/receipt.jpg --asn 2`));
      await assertRejects(() => anna.execJson(`document-set ${INBOX}/receipt.jpg --asn two`));
      assertEquals((await anna.execJson<DocumentCard>(`document-set ${INBOX}/receipt.jpg --asn 12`)).asn, 12);
      assertEquals((await anna.execJson<DocumentCard>(`document-set ${INBOX}/receipt.jpg --asn ''`)).asn, undefined);
    });

    await t.step('filing moves a document to the folders its date and correspondent make, and again when they change', async () => {
      const [bill] = await anna.execJson<FiledDocument[]>(`document-file ${INBOX}/electricity.pdf`);
      assertEquals(bill.path, '/archive/documents/2025/Kowhai Energy/electricity.pdf');
      // Undated and from nobody yet: filed by the year it was added.
      const [receipt] = await anna.execJson<FiledDocument[]>(`document-file ${INBOX}/receipt.jpg`);
      assertEquals(receipt.path, `/archive/documents/${new Date().getFullYear()}/receipt.jpg`);
      await anna.execString(`echo paper > ${INBOX}/electricity.pdf`);
      await anna.execJson(`document-set ${INBOX}/electricity.pdf --correspondent kowhai-energy --date 2025-10-06`);
      assertEquals((await anna.execJson<FiledDocument[]>(`document-file ${INBOX}/electricity.pdf`))[0].path, '/archive/documents/2025/Kowhai Energy/electricity (2).pdf');
      await anna.execJson("document-set '/archive/documents/2025/Kowhai Energy/electricity (2).pdf' --date 2024-12-01");
      const moved = await anna.execJson<FiledDocument[]>("document-file '/archive/documents/2025/Kowhai Energy/electricity (2).pdf'");
      assertEquals(moved[0].path, '/archive/documents/2024/Kowhai Energy/electricity (2).pdf');
      assertEquals((await anna.execJson<DocumentPage>('documents --inbox')).documents.map((document) => document.name).sort(), ['insurance.pdf', 'payslip.pdf']);
    });

    await t.step('the folders follow Where documents are filed, and one under the labels or the inbox is refused', async () => {
      const filed = await anna.execJson<FiledDocument[]>(`export CFG_DOCUMENTS_PATH='{type}/{year}-{month}' && document-file ${INBOX}/insurance.pdf`);
      assertEquals(filed[0].path, '/archive/documents/Policy/2025-10/insurance.pdf');
      await assertRejects(() => anna.execJson(`export CFG_DOCUMENTS_PATH='inbox' && document-file /archive/documents/Policy/2025-10/insurance.pdf`));
      await assertRejects(() => anna.execJson(`export CFG_DOCUMENTS_PATH='{owner}' && document-file /archive/documents/Policy/2025-10/insurance.pdf`));
    });

    await t.step('the library is listed by date, newest first, narrowed by correspondent, type, tag and dates, a page at a time', async () => {
      const all = await anna.execJson<DocumentPage>('documents --filed');
      assertEquals(all.documents.map((document) => document.documentDate), ['2025-10', '2025-09-05', '2024-12-01', undefined]);
      assert(all.documents.every((document) => !document.inbox));
      assertEquals(titles(await anna.execJson<DocumentPage>("documents --correspondent 'Kowhai Energy AB'")), ['electricity', 'electricity (2)']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents --type policy')), ['insurance']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents --type policy policy')), ['insurance']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents --tag electricity')), ['electricity']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents --from 2025-01 --to 2025-09')), ['electricity']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents --correspondent kowhai')), ['electricity', 'electricity (2)']);
      await assertRejects(() => anna.execJson('documents --correspondent nobody'), Error, 'no correspondent nobody: there are');
      await assertRejects(() => anna.execJson('documents --type Insurance'), Error, 'Policy');
      const first = await anna.execJson<DocumentPage>('documents --filed --limit 3');
      assertEquals(first.documents.length, 3);
      assert(first.next);
      const rest = await anna.execJson<DocumentPage>(`documents --filed --limit 3 --after ${first.next}`);
      assertEquals([rest.documents.length, rest.next], [1, undefined]);
      assertEquals(await anna.execJson<DocumentTag[]>('document-tags'), [{ name: 'electricity', count: 1 }, { name: 'home', count: 1 }]);
    });

    await t.step('words find documents by their title, file name or note, the best first', async () => {
      await anna.execJson("document-set /archive/documents/Policy/2025-10/insurance.pdf --note 'home insurance, renews in October'");
      assertEquals(titles(await anna.execJson<DocumentPage>('documents insurance')), ['insurance']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents autogiro')), ['electricity']);
      const renewing = await anna.execJson<DocumentPage>('documents renews --type Invoice');
      assertEquals([titles(renewing), renewing.otherTypes?.count, renewing.otherTypes?.best.map((each) => each.title)], [[], 1, ['insurance']]);
      assertEquals((await anna.execJson<DocumentPage>('documents renews --type policy')).otherTypes, undefined);
    });

    await t.step('words find a document by what its text holds as written, as words of their own or inside one', async () => {
      // The vector the media pipeline makes of a document's text, with the words it was made from.
      const bill = '/archive/documents/2025/Kowhai Energy/electricity.pdf';
      await admin.execString(
        `mkdir -p '${bill}/metadata' && mknode -t text '${bill}/metadata/content' && ` +
          `mknode -t embedding '${bill}/metadata/content/text_bgem3' --as embeddingType=text_bgem3 --an capacity=3 ` +
          "--as 'text=Faktura. Fakturanummer 7720 4471 03. OCR-nummer 77204471030'",
      );
      assertEquals(titles(await anna.execJson<DocumentPage>("documents '7720 4471 03'")), ['electricity']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents ocr-NUMMER')), ['electricity']);
      assertEquals(titles(await anna.execJson<DocumentPage>("documents '7720 4471 03' --type Policy")), []);
      const found = await anna.execJson<SearchProviderResponse>("search-paperwork '7720 4471 03'");
      assertEquals(found.results.map((hit) => [hit.path, hit.channel, hit.confident]), [[bill, 'content', true]]);
      const inside = await anna.execJson<SearchProviderResponse>('search-paperwork 77204471');
      assertEquals(inside.results.map((hit) => [hit.path, hit.channel, hit.confident]), [[bill, 'content', undefined]]);
      assertEquals((await anna.execJson<SearchProviderResponse>('search-paperwork 77')).results, []);
    });

    await t.step("a new document's correspondent, type and date are suggested by names, rules, the filed documents like it and its text", async () => {
      // The filed bill's text vector, and a new one whose text is near it; the vectors as the media pipeline writes them.
      const bill = '/archive/documents/2025/Kowhai Energy/electricity.pdf';
      const vector = (path: string, values: number[], make = true) =>
        admin.execString(`${make ? `mknode -t embedding '${path}' --as embeddingType=text_bgem3 --an capacity=3 && ` : ''}printf '${JSON.stringify(values)}' > '${path}'`);
      await vector(`${bill}/metadata/content/text_bgem3`, [1, 0, 0], false);
      const alike = `${INBOX}/oktober.pdf`;
      await anna.execString(`echo paper > ${alike} && mkdir -p ${alike}/metadata`);
      await anna.execString(`printf 'Faktura\nFörfallodatum 2025-10-31\nFakturadatum 2025-10-06\n' > ${alike}/metadata/content`);
      await vector(`${alike}/metadata/content/text_bgem3`, [0.99, 0.1, 0]);
      const named = `${INBOX}/brev.pdf`;
      await anna.execString(`echo paper > ${named} && mkdir -p ${named}/metadata`);
      await anna.execString(`printf 'Trygghem Försäkring\nFörsäkringsbrev\nDatum 2025-10-20\n' > ${named}/metadata/content`);
      await anna.execString("printf 'name: Policy\nmatch:\n  any: försäkringsbrev\n' > /archive/documents/types/policy.yaml");

      const [first, second] = await anna.execJson<SuggestedDocument[]>(`document-suggest ${alike} ${named}`);
      const brief = (s?: SuggestedValue) => s && [s.value, s.by, s.sure];
      assertEquals([brief(first.suggested?.correspondent), brief(first.suggested?.documentType), brief(first.suggested?.documentDate)], [
        ['kowhai-energy', 'similar', true],
        ['invoice', 'similar', true],
        ['2025-10-06', 'text', true],
      ]);
      assertEquals([brief(second.suggested?.correspondent), brief(second.suggested?.documentType), brief(second.suggested?.documentDate)], [
        ['trygghem-forsakring', 'name', true],
        ['policy', 'rule', true],
        ['2025-10-20', 'text', true],
      ]);

      // Kept, they ride on the document's card; with the setting at apply, the sure ones are its own.
      await anna.execJson(`document-suggest --keep ${alike}`);
      const kept = await anna.execJson<DocumentCard>(`document-show ${alike}`);
      assertEquals([kept.suggested?.correspondent?.value, kept.correspondent], ['kowhai-energy', undefined]);
      await anna.execJson(`export CFG_DOCUMENTS_SUGGESTIONS=apply && document-suggest --keep ${named}`);
      const applied = await anna.execJson<DocumentCard>(`document-show ${named}`);
      assertEquals([applied.correspondent, applied.documentType, applied.documentDate], ['trygghem-forsakring', 'policy', '2025-10-20']);
      await anna.execString(`rm -r ${alike} ${named}`);
    });

    await t.step('search finds a document in the unlisted root by its name or note', async () => {
      const found = await anna.execJson<SearchProviderResponse>('search-paperwork renews');
      assertEquals(found.results.map((hit) => [hit.path, hit.channel]), [['/archive/documents/Policy/2025-10/insurance.pdf', 'name']]);
      const searched = await anna.execJson<{ results: { path: string }[] }>('search autogiro');
      assertEquals(searched.results.map((hit) => hit.path), ['/archive/documents/2025/Kowhai Energy/electricity.pdf']);
    });

    await t.step('a document another may not change is not described, and one outside the root is described but not filed', async () => {
      await bo.execString(`chmod 600 ${INBOX}/payslip.pdf`);
      await assertRejects(() => anna.execJson(`document-set ${INBOX}/payslip.pdf --type Payslip`));
      assertEquals((await anna.execJson<DocumentPage>('documents --inbox')).documents, []);
      await anna.execString('echo paper > /home/anna/letter.pdf');
      assertEquals((await anna.execJson<DocumentCard>('document-set /home/anna/letter.pdf --type Letter')).documentType, 'letter');
      await assertRejects(() => anna.execJson('document-file /home/anna/letter.pdf'));
    });

    await t.step('what a document says is printed, and one without text says why there is none', async () => {
      const letter = `${INBOX}/notice from school.pdf`;
      await anna.execString(`echo paper > '${letter}' && mkdir -p '${letter}/metadata'`);
      await assertRejects(() => anna.execString(`document-text '${letter}'`), Error, 'its text has not been read yet');
      await anna.execString(`attrs '${letter}' -s textIndexedAt=2025-10-01T00:00:00Z`);
      await assertRejects(() => anna.execString(`document-text '${letter}'`), Error, 'no text was found in it');
      await anna.execString(`printf 'Sports day\\nFriday 12 June' > '${letter}/metadata/content'`);
      assertEquals((await anna.execString(`document-text '${letter}'`)).trimEnd(), 'Sports day\nFriday 12 June');
    });

    await t.step('what is filed and what waits are listed together, with words or without, or either alone', async () => {
      const library = titles(await anna.execJson<DocumentPage>('documents --filed'));
      assert(library.length > 0 && !library.includes('notice from school'));
      assertEquals(titles(await anna.execJson<DocumentPage>('documents')).sort(), [...library, 'notice from school'].sort());
      assertEquals(titles(await anna.execJson<DocumentPage>('documents school')), ['notice from school']);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents --filed school')), []);
      assertEquals(titles(await anna.execJson<DocumentPage>('documents --inbox school')), ['notice from school']);
      await assertRejects(() => anna.execJson('documents --filed --inbox'));
    });

    await t.step('a page may end on a file name with characters outside Latin-1', async () => {
      // Undated documents are listed by name, so the name is what the next page starts after.
      for (const name of ['Œuf – one.pdf', 'Œuf’s two.pdf']) await anna.execString(`echo paper > '${INBOX}/${name}'`);
      const all = titles(await anna.execJson<DocumentPage>('documents --limit 100'));
      const paged: string[] = [];
      let after = '';
      do {
        const page: DocumentPage = await anna.execJson(`documents --limit 1${after}`);
        paged.push(...titles(page));
        after = page.next ? ` --after '${page.next}'` : '';
      } while (after);
      assertEquals(paged, all);
    });
  } finally {
    for (const client of clients) client.close();
  }
};

const testCtx = createTestContext({ modules: ['documents'], boot: true });

Deno.test({ name: 'documents', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await testCtx.setup();
  await steps(t, (login) => testCtx.server.createShellClient(login));
});

pgTest('documents on PostgreSQL', async (t) => {
  const ctx = pgTestContext();
  const harness = new SystemTestHarness({ ssh: false, modules: ['documents'], pg: { pool: ctx.pool, prefix: ctx.prefix } });
  try {
    await harness.start();
    await steps(t, (login) => harness.createShellClient(login));
  } finally {
    await harness.stop();
    await ctx.teardown();
  }
});
