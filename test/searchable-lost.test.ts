/**
 * A searchable copy whose bytes were lost, in a booted EiN: marking it, as core's `volatile-check`
 * does, has the pipelines take the document's stamp off and make the copy again.
 */
import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS, createTestContext, PATIENCE_MS } from '@ein/testing';
import { startStubEms } from '@ems/testing';

const DOCUMENT = '/archive/documents/inbox/the scan.pdf';
const COPY = `${DOCUMENT}/searchable.pdf`;

Deno.test({ name: 'a lost searchable copy is made again by the pipelines', sanitizeResources: false, sanitizeOps: false }, async () => {
  const stub = startStubEms({
    ops: {
      'document.searchable': async (body) => {
        const handle = await vfs.open(ADMIN_ACCESS, (body.output as { path: string }).path, { mode: 'w' });
        await handle.write(new TextEncoder().encode('%PDF-1.7 searchable'));
        await handle.close();
        return { result: { pages: 1, read: 1, lines: 9, turned: 0, pdf: { path: 'x', bytes: 19 } }, producer: 'test' };
      },
    },
  });
  const testCtx = createTestContext({ modules: ['documents'], boot: true, env: { CFG_EMS_URL: stub.url } });
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const made = async (after?: string) => {
    const deadline = Date.now() + PATIENCE_MS;
    while (Date.now() < deadline) {
      const copy = await vfs.get(ADMIN_ACCESS, COPY).catch(() => undefined);
      if (Number(copy?.attrs.size ?? 0) > 0 && copy!.id !== after) return copy!;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('timed out waiting for the copy');
  };
  try {
    await client.exec(`documents --inbox > /dev/null; echo scan > '${DOCUMENT}'`);
    await vfs.update(ADMIN_ACCESS, DOCUMENT, { attrs: { textIndexedAt: '2026-12-01T10:00:00Z' } });
    const first = await made();
    // The engine takes a fact this soon after a run for the run's own.
    await new Promise((resolve) => setTimeout(resolve, 5100));
    await vfs.update(ADMIN_ACCESS, COPY, { attrs: { size: 0, lostAt: new Date().toISOString(), lostSize: 19 } });
    const again = await made(first.id);
    assertEquals([again.attrs.size, again.attrs.lostAt], [19, undefined]);
  } finally {
    client.close();
    await testCtx.teardown();
    await stub.close();
  }
});
