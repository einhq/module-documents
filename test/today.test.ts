/** `today` in a document's field, a filter, a view and a suggestion is the day it is in EiN's time zone. */
import { assertEquals } from '@std/assert';
import { atClock, createTestContext, testInZone } from '@ein/testing';
import type { DocumentCard, DocumentPage, SuggestedDocument } from '@documents/api';

const testCtx = createTestContext({ modules: ['documents'], boot: true });

testInZone(import.meta.url, 'Europe/Stockholm', 'just past midnight the new day is today', async () => {
  await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const lib = '/archive/documents/2026';
  const bill = '/archive/documents/inbox/bill.pdf';
  const titles = async (command: string) => (await client.execJson<DocumentPage>(command)).documents.map((document) => document.title);
  try {
    await client.execString(`mkdir -p ${lib}; echo old > ${lib}/old.pdf; echo new > ${lib}/new.pdf`);
    await client.execString(`document-set ${lib}/old.pdf --field due=2026-07-14`);
    await client.execString("document-view 'Due today' --field 'due=today'");
    await client.execString(`echo bill > ${bill}; mkdir -p ${bill}/metadata; printf 'Fakturadatum 2026-07-15\\n' > ${bill}/metadata/content`);
    await atClock('2026-07-14T22:30:00Z', async () => {
      await client.execString(`document-set ${lib}/new.pdf --field due=today`);
      assertEquals((await client.execJson<DocumentCard>(`document-show ${lib}/new.pdf`)).fields?.due, '2026-07-15');
      assertEquals(await titles("documents --field 'due>=today'"), ['new']);
      assertEquals(await titles("documents --view 'Due today'"), ['new']);
      const [suggested] = await client.execJson<SuggestedDocument[]>(`document-suggest ${bill}`);
      assertEquals(suggested.suggested?.documentDate?.value, '2026-07-15');
    });
  } finally {
    client.close();
    await testCtx.teardown();
  }
});
