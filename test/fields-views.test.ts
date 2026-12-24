/**
 * Documents' own fields and saved views. Without the VFS: a value read as its field's kind, a
 * filter on a field, and a value suggested beside its label. Through the commands: the fields made
 * for a household, one defined, values set and taken away, the library filtered and sorted by
 * them, a document's suggested fields, and views saved, shown, shadowed, pinned and removed.
 */
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { createTestContext, type ShellClient } from '@ein/testing';
import type { DocumentCard, DocumentFieldDef, DocumentPage, DocumentView, SuggestedDocument } from '@documents/api';
import { DEFAULT_FIELDS, fieldOf, parseFilter, parseValue, relativeDate, suggestField } from '@documents/fields';

const testCtx = createTestContext({ modules: ['documents'], boot: true });
const def = (slug: string, spec: Record<string, unknown>) => fieldOf(slug, `/archive/documents/fields/${slug}.yaml`, spec);
const amount = def('amount', DEFAULT_FIELDS.amount);
const due = def('due', DEFAULT_FIELDS.due);
const expires = def('expires', DEFAULT_FIELDS.expires);
const TODAY = '2026-11-29';

Deno.test("a value is read as its field's kind", () => {
  assertEquals(parseValue(amount, '1 250,00 kr', TODAY), { value: { amount: 1250, currency: 'SEK' } });
  assertEquals(parseValue(amount, '96.40 GBP', TODAY), { value: { amount: 96.4, currency: 'GBP' } });
  assertEquals(parseValue(amount, '96.4 GBP', TODAY), { value: { amount: 96.4, currency: 'GBP' } });
  assertEquals(parseValue(amount, '1.250', TODAY), { value: { amount: 1250 } });
  assertEquals(parseValue(def('price', { kind: 'money', currency: 'sek' }), '713', TODAY), { value: { amount: 713, currency: 'SEK' } });
  assertEquals(parseValue(due, '2026-12-31', TODAY), { value: '2026-12-31' });
  assertEquals(parseValue(due, 'today+30', TODAY), { value: '2026-12-29' });
  assert('problem' in parseValue(due, '31/12', TODAY));
  assertEquals(parseValue(def('paid', { kind: 'yesno' }), 'nej', TODAY), { value: false });
  assertEquals(parseValue(def('cover', { kind: 'choice', options: ['Home', 'Car'] }), 'car', TODAY), { value: 'Car' });
  assert('problem' in parseValue(def('cover', { kind: 'choice', options: ['Home', 'Car'] }), 'boat', TODAY));
  assertEquals(def('cover', { kind: 'choice' }).problem, 'a choice has its options');
  assertEquals(relativeDate('today-1', '2026-03-01'), '2026-02-28');
});

Deno.test('a filter on a field compares its value, or asks whether a document has it', () => {
  assertEquals(parseFilter('due<=today+30'), { field: 'due', op: 'lte', value: 'today+30' });
  assertEquals(parseFilter('amount>1000'), { field: 'amount', op: 'gt', value: '1000' });
  assertEquals(parseFilter('paid!=yes'), { field: 'paid', op: 'ne', value: 'yes' });
  assertEquals(parseFilter('expires'), { field: 'expires', op: 'exists' });
  assertEquals(parseFilter('!paid'), { field: 'paid', op: 'missing' });
  assert('problem' in parseFilter('due < '));
});

Deno.test('a value is suggested beside its label, as bills and policies write them', () => {
  const bill = 'Fakturadatum 2025-09-05\nFörfallodatum 2025-09-30\nFörbrukning 412 kWh\nAtt betala  713,00 kr';
  assertEquals(suggestField(amount, bill)?.value, { amount: 713, currency: 'SEK' });
  assertEquals(suggestField(due, bill)?.value, '2025-09-30');
  // The amount stands last on its line; a line about last year's is passed by.
  assertEquals(suggestField(amount, "Last year's premium  £412.80\nThis year's premium  £448.20")?.value, { amount: 448.2, currency: 'GBP' });
  // Under a heading, the first amount on the next line.
  assertEquals(suggestField(amount, '## 1. Köpeskilling\nKöpeskillingen är 3 275 000 kronor. Handpenning om 327 500 kronor.')?.value, { amount: 3275000, currency: 'SEK' });
  // A receipt that writes no currency takes the one its text writes elsewhere.
  assertEquals(suggestField(amount, 'Pris 20,00 kr\nTotalt  412,85')?.value, { amount: 412.85, currency: 'SEK' });
  // A cover's period ends when the policy does.
  assertEquals(suggestField(expires, 'Försäkringsperiod  2025-11-01 – 2026-10-31')?.value, '2026-10-31');
  assertEquals(suggestField(due, 'Thank you for your letter of 3 May 2025.'), undefined);
});

Deno.test({ name: 'fields and views', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  try {
    await admin.execString('user-create anna && user-passwd anna --new-password hunter2');
    const anna = await testCtx.server.createShellClient({ username: 'anna', password: 'hunter2' });
    const titles = (page: DocumentPage) => page.documents.map((document) => document.title);
    const lib = '/archive/documents/2025';
    try {
      await t.step('a household starts with an amount, a due date and an expiry, and defines what more it needs', async () => {
        assertEquals((await anna.execJson<DocumentFieldDef[]>('document-fields')).map((field) => [field.slug, field.kind]), [['amount', 'money'], ['due', 'date'], [
          'expires',
          'date',
        ]]);
        const paid = await anna.execJson<DocumentFieldDef>('document-field Paid --kind yesno --type Invoice');
        assertEquals([paid.slug, paid.kind, paid.types], ['paid', 'yesno', ['invoice']]);
        // What is not given is kept.
        assertEquals((await anna.execJson<DocumentFieldDef>('document-field Paid --find Betald')).types, ['invoice']);

        // So is what others change of the field at the same moment.
        const others: ShellClient[] = [];
        while (others.length < 3) others.push(await testCtx.server.createShellClient({ username: 'anna', password: 'hunter2' }));
        try {
          await anna.execJson('document-field Cover --kind choice --option Home');
          const changes = ['--find Skydd', '--type Policy', '--option Home --option Car'];
          await Promise.all(changes.map((change, at) => others[at].execJson(`document-field Cover ${change}`)));
          const cover = (await anna.execJson<DocumentFieldDef[]>('document-fields')).find((field) => field.slug === 'cover')!;
          assertEquals([cover.find, cover.types, cover.options], [['Skydd'], ['policy'], ['Home', 'Car']]);
          await admin.execString('rm /archive/documents/fields/cover.yaml');
        } finally {
          for (const other of others) other.close();
        }
      });

      await t.step("a document's fields are set, read and taken away", async () => {
        await anna.execString(`mkdir -p ${lib}`);
        for (const name of ['september', 'october', 'policy']) await anna.execString(`echo ${name} > ${lib}/${name}.pdf`);
        await anna.execString(`document-set ${lib}/september.pdf --type Invoice --field 'amount=713,00 kr' --field due=2025-09-30 --field paid=yes`);
        await anna.execString(`document-set ${lib}/october.pdf --type Invoice --field 'Amount=828,00 kr' --field due=2025-10-31 --field paid=no`);
        await anna.execString(`document-set ${lib}/policy.pdf --type Policy --field 'amount=2148 SEK' --field expires=2026-10-31`);
        const card = await anna.execJson<DocumentCard>(`document-show ${lib}/october.pdf`);
        assertEquals(card.fields, { amount: { amount: 828, currency: 'SEK' }, due: '2025-10-31', paid: false });
        const less = await anna.execJson<DocumentCard>(`document-set ${lib}/october.pdf --field paid=`);
        assertEquals(less.fields?.paid, undefined);
        await anna.execString(`document-set ${lib}/october.pdf --field paid=no`);
        const wrong = await anna.exec(`document-set ${lib}/october.pdf --field due=soon`);
        assert(!wrong.success && String(wrong.error).includes('Due is a date'), String(wrong.error));
      });

      await t.step("the library is narrowed and sorted by fields' values", async () => {
        assertEquals(titles(await anna.execJson<DocumentPage>("documents --field 'amount>800'")), ['october', 'policy']);
        assertEquals(titles(await anna.execJson<DocumentPage>("documents --field 'due<=2025-10-01'")), ['september']);
        assertEquals(titles(await anna.execJson<DocumentPage>('documents --field paid=no')), ['october']);
        assertEquals(titles(await anna.execJson<DocumentPage>('documents --field expires')), ['policy']);
        assertEquals(titles(await anna.execJson<DocumentPage>("documents --field '!expires' --sort due:asc")), ['september', 'october']);
        // Those without the sorted field come after, by name.
        assertEquals(titles(await anna.execJson<DocumentPage>('documents --sort amount:asc')), ['september', 'october', 'policy']);
        assertEquals(titles(await anna.execJson<DocumentPage>('documents --sort due')), ['october', 'september', 'policy']);
        // What waits in the inbox is sorted so too.
        await anna.execString('mv /archive/documents/2025/october.pdf /archive/documents/2025/september.pdf /archive/documents/inbox/');
        assertEquals(titles(await anna.execJson<DocumentPage>('documents --inbox --field due --sort due:asc')), ['september', 'october']);
        await anna.execString('mv /archive/documents/inbox/october.pdf /archive/documents/inbox/september.pdf /archive/documents/2025/');
      });

      await t.step('a new document is suggested the values its text gives beside their labels', async () => {
        const bill = '/archive/documents/inbox/bill.pdf';
        await anna.execString(`documents --inbox > /dev/null; echo bill > ${bill}`);
        await anna.execString(`mkdir -p ${bill}/metadata`);
        await anna.execString(`printf 'Faktura\\nFakturadatum 2025-11-05\\nFörfallodatum 2025-11-30\\nAtt betala  888,00 kr\\nBetald nej\\n' > ${bill}/metadata/content`);
        const [made] = await anna.execJson<SuggestedDocument[]>(`document-suggest ${bill}`);
        // The type is not known, so only the fields every document is offered are read.
        assertEquals(Object.fromEntries(Object.entries(made.suggested?.fields ?? {}).map(([slug, found]) => [slug, found.value])), {
          amount: { amount: 888, currency: 'SEK' },
          due: '2025-11-30',
        });
        // Said as a person reads it, and by `document-show` once the pipeline has kept it.
        const lines = await anna.execString(`unset JSON_OUTPUT; document-suggest --keep ${bill}`);
        assertStringIncludes(lines, 'amount: 888.00 SEK  (text: ');
        assertStringIncludes(lines, 'due: 2025-11-30  (text: ');
        await anna.execString(`document-set ${bill} --field 'amount=888,00 kr'`);
        const shown = await anna.execString(`unset JSON_OUTPUT; document-show ${bill}`);
        assertStringIncludes(shown, '\n  amount: 888.00 SEK\n');
        assertStringIncludes(shown, '\n    due: 2025-11-30  (text: ');
        assertEquals(shown.includes('[object Object]'), false);
      });

      await t.step("views are saved, the household's and one's own, and list the library as they say", async () => {
        const saved = await anna.execJson<DocumentView>(
          "document-view 'Unpaid bills' --type Invoice --field paid=no --sort due:asc --columns amount,due",
        );
        assertEquals([saved.slug, saved.mine, saved.path], ['unpaid-bills', false, '/archive/documents/views/unpaid-bills.yaml']);
        assertEquals(titles(await anna.execJson<DocumentPage>("documents --view 'Unpaid bills'")), ['october']);
        assertEquals(saved.columns, ['amount', 'due']);
        // One's own of the same name shadows the household's.
        const mine = await anna.execJson<DocumentView>("document-view 'Unpaid bills' --mine --field 'amount<800'");
        assertEquals([mine.mine, mine.path], [true, '/home/anna/.documents/views/unpaid-bills.yaml']);
        assertEquals((await anna.execJson<DocumentView[]>('document-views')).map((view) => [view.slug, view.mine]), [['unpaid-bills', true]]);
        assertEquals(titles(await anna.execJson<DocumentPage>('documents --view unpaid-bills')), ['september']);
      });

      await t.step("a view is pinned to one's own sidebar, and taken away", async () => {
        const pinned = await anna.execJson<DocumentView>("document-view 'Unpaid bills' --pin");
        assert(pinned.pinned);
        const nav = JSON.parse(await anna.execString('cat ~/.ui/nav.json'));
        assertEquals(nav.sidebar.map((entry: { id: string; to: string }) => [entry.id, entry.to]), [['documents.view.unpaid-bills', '/documents?saved=unpaid-bills']]);
        await anna.execString("document-view 'Unpaid bills' --remove");
        // Nothing else was in it, so it is gone, as the shell's own arranging leaves it.
        assertEquals((await anna.execString('ls -a ~/.ui')).includes('nav.json'), false);
        // The household's shows again.
        assertEquals((await anna.execJson<DocumentView[]>('document-views')).map((view) => [view.slug, view.mine]), [['unpaid-bills', false]]);
      });
    } finally {
      anna.close();
    }
  } finally {
    admin.close();
  }
});
