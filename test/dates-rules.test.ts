/**
 * A document's own date read from its text, and the rules that say whose a text is, without the
 * VFS: the forms dates are written in, which date of several is the document's, and each kind of rule.
 */
import { assertEquals } from '@std/assert';
import { readDate } from '@documents/dates';
import { matchesRule, nameAt, ruleOf } from '@documents/rules';

const dateOf = (text: string, today = '2026-11-29') => readDate(text, today)?.date;

Deno.test('a date is read in the forms Swedish and English paperwork writes it', () => {
  assertEquals(dateOf('Fakturadatum 2025-09-05'), '2025-09-05');
  assertEquals(dateOf('Bill date 4 September 2025'), '2025-09-04');
  assertEquals(dateOf('Stockholm den 15 mars 2024'), '2024-03-15');
  assertEquals(dateOf('Dated September 5, 2025'), '2025-09-05');
  assertEquals(dateOf('Date of purchase 23/11/2024'), '2024-11-23');
  assertEquals(dateOf('Köpdatum 14.06.2025'), '2025-06-14');
  assertEquals(dateOf('Stockholm 12/10 2025'), '2025-10-12');
  assertEquals(dateOf('User manual\nEdition June 2024'), '2024-06');
});

Deno.test("the document's own date wins over a due date, a period, a validity and a date of birth", () => {
  const invoice = 'Faktura\nPeriod 2025-08-01 – 2025-08-31\nFörfallodatum 2025-09-30\nFakturadatum 2025-09-05';
  assertEquals(dateOf(invoice), '2025-09-05');
  assertEquals(dateOf('Guarantee\nValid until 22/11/2026\nDate of purchase 23/11/2024'), '2024-11-23');
  assertEquals(dateOf('Erik Wrenfield 920405-5317\nDatum 2025-09-12'), '2025-09-12');
  assertEquals(dateOf('Billing period 1 August 2025 to 31 August 2025\nWe collect it on or after 25 September 2025'), undefined);
  // A date after today is when something falls due or renews, not when the document was written.
  assertEquals(dateOf('Your policy renews\n12 April 2026', '2026-01-01'), undefined);
});

Deno.test('a receipt is dated by its timestamp, a letter by a date alone on its line', () => {
  const receipt = readDate('KVARNBACKENS LIVS\n2025-11-08 17:46 Kassa 3\nTotalt 412,85', '2026-11-29');
  assertEquals([receipt?.date, receipt?.sure], ['2025-11-08', true]);
  const letter = readDate('Brf Sjöbris\n2025-11-28\nTill alla medlemmar', '2026-11-29');
  assertEquals([letter?.date, letter?.sure], ['2025-11-28', true]);
  // A date somewhere in a sentence is a guess.
  assertEquals(readDate('We met on 3 May 2025 and talked.', '2026-11-29')?.sure, false);
  assertEquals(dateOf('OCR-nummer 77204471030 and 1234-56-78'), undefined);
});

Deno.test('a rule is read from a label file, and a broken one is said', () => {
  assertEquals(ruleOf({ any: 'thamesway tw-88' }), { kind: 'any', value: 'thamesway tw-88' });
  assertEquals(ruleOf(undefined), undefined);
  assertEquals(typeof ruleOf({ some: 'x' }), 'string');
  assertEquals(typeof ruleOf({ any: 'x', all: 'y' }), 'string');
  assertEquals(typeof ruleOf({ regex: '(' }), 'string');
});

Deno.test('each kind of rule matches as Paperless has it, ignoring case', () => {
  const text = 'THAMESWAY ENERGY\nYour energy bill\nBill number TW-88213409';
  assertEquals(matchesRule(text, { kind: 'any', value: 'gas thamesway' }), true);
  assertEquals(matchesRule(text, { kind: 'any', value: 'gas water' }), false);
  assertEquals(matchesRule(text, { kind: 'all', value: 'energy bill' }), true);
  assertEquals(matchesRule(text, { kind: 'all', value: 'energy water' }), false);
  assertEquals(matchesRule(text, { kind: 'exact', value: 'energy bill' }), true);
  assertEquals(matchesRule(text, { kind: 'exact', value: 'bill energy' }), false);
  assertEquals(matchesRule(text, { kind: 'regex', value: 'TW-\\d{8}' }), true);
  assertEquals(matchesRule('Lindgreus Snickeri', { kind: 'fuzzy', value: 'Lindgrens Snickeri' }), true);
  assertEquals(matchesRule('Lindgren Bygg', { kind: 'fuzzy', value: 'Lindgrens Snickeri' }), false);
});

Deno.test('a name is found as words of its own, the first in the text, and a short one not at all', () => {
  assertEquals(nameAt('Kestrel Mutual Insurance\nDear Mrs Okafor', ['Kestrel Mutual Insurance']), 0);
  assertEquals(nameAt('Kestrels nest', ['Kestrel']), -1);
  assertEquals(nameAt('ICA kvitto', ['ICA']), -1);
  assertEquals(nameAt('From Mälardalens Energi AB', ['Mälardalens Energi', 'Mälardalens Energi AB']), 5);
});
