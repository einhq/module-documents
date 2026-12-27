/**
 * `events-documents`: the documents that fall due or run out around a day, for Home's events, of
 * those the reader can read.
 */
import { assertEquals } from '@std/assert';
import { createTestContext } from '@ein/testing';
import type { EventEntry } from '@ein/api';

const testCtx = createTestContext({ modules: ['documents'], boot: true });

Deno.test({ name: 'documents due and running out are events', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  try {
    await admin.execString('user-create anna && user-passwd anna --new-password hunter2');
    await admin.execString('user-create bo && user-passwd bo --new-password hunter2');
    const anna = await testCtx.server.createShellClient({ username: 'anna', password: 'hunter2' });
    const bo = await testCtx.server.createShellClient({ username: 'bo', password: 'hunter2' });
    const lib = '/archive/documents/2026';
    const events = async (client: typeof anna, flags = '') =>
      (await client.execJson<EventEntry[]>(`events-documents --today 2026-09-10${flags}`)).map((entry) => [entry.date, entry.title]);
    try {
      await anna.execString('document-fields');
      await anna.execString(`mkdir -p ${lib}`);
      const make = async (name: string, ...fields: string[]) => {
        await anna.execString(`echo x > '${lib}/${name}.txt'`);
        if (fields.length) await anna.execString(`document-set '${lib}/${name}.txt' ${fields.map((field) => `--field '${field}'`).join(' ')}`);
      };
      await make('Power bill', 'due=2026-09-12', 'amount=713,00 kr');
      await make('Old bill', 'due=2026-09-01');
      await make('Insurance', 'expires=2026-10');
      await make('Washer', 'expires=2026-09');
      await make('Far away', 'due=2027-01-01');
      await make('Plain');

      await t.step('those around the day, a month on its last day', async () => {
        assertEquals(await events(anna), [['2026-09-12', 'Power bill (due 713.00 SEK)'], ['2026-09-30', 'Washer (expires)']]);
        assertEquals(await events(anna, ' --days-ahead 60 --days-past 10'), [
          ['2026-09-01', 'Old bill (due)'],
          ['2026-09-12', 'Power bill (due 713.00 SEK)'],
          ['2026-09-30', 'Washer (expires)'],
          ['2026-10-31', 'Insurance (expires)'],
        ]);
        assertEquals(await events(anna, ' --limit 1'), [['2026-09-12', 'Power bill (due 713.00 SEK)']]);
      });

      await t.step('events gathers them, each with a route of its own', async () => {
        const [first] = await anna.execJson<EventEntry[]>('events --today 2026-09-10 --source documents');
        assertEquals([first.source, first.path], ['documents', `${lib}/Power bill.txt`]);
        const route = new URL(first.route, 'http://ein');
        assertEquals([route.pathname, route.searchParams.get('document'), route.searchParams.get('what')], ['/events/document', `${lib}/Power bill.txt`, 'due']);
      });

      await t.step('only to whoever may read the document', async () => {
        assertEquals((await events(bo)).length, 2);
        await anna.execString(`chmod 600 '${lib}/Power bill.txt'`);
        assertEquals(await events(bo), [['2026-09-30', 'Washer (expires)']]);
      });

      await t.step('a day that is none is refused', async () => {
        for (const today of ['soon', '2026-02-31']) assertEquals((await anna.exec(`events-documents --today ${today}`)).success, false);
      });
    } finally {
      anna.close();
      bo.close();
    }
  } finally {
    admin.close();
    await testCtx.teardown();
  }
});
