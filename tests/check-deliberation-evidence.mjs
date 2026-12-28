import assert from 'node:assert/strict';
import { quarantineReadUntrustedItems } from '../laws/shared/quarantine-reader.ts';

function decode(block) {
  const match = block.match(/<UNTRUSTED_[^>]+>\n([\s\S]*?)\n<\/UNTRUSTED_[^>]+>/);
  assert.ok(match, 'quarantined output has a complete untrusted-data envelope');
  return JSON.parse(match[1]);
}

async function collect(items) {
  let offset = 0;
  const seen = new Map();
  let pageCalls = 0;
  while (offset < items.length) {
    let page = decode(await quarantineReadUntrustedItems({
      ctx: null,
      guildId: 'test-guild',
      label: 'PAGINATION_TEST',
      items,
      offset,
      limit: 10,
      textOffset: 0,
      textLimit: 450,
      maxOutputChars: 6000,
    }));
    assert.equal(page.totalItems, items.length);
    assert.equal(page.offset, offset);
    assert.equal(page.returned, page.entries.length);
    assert.ok(page.returned > 0 || page.nextOffset !== null, 'pagination advances');
    pageCalls += 1;

    let textOffset = 0;
    let remaining;
    do {
      for (const entry of page.entries) {
        const current = seen.get(entry.itemIndex) ?? '';
        assert.equal(entry.textOffset, textOffset);
        seen.set(entry.itemIndex, current + entry.text);
      }
      remaining = page.entries.some((entry) => entry.textRemaining > 0);
      if (remaining) {
        const nextOffsets = page.entries.filter((entry) => entry.textRemaining > 0).map((entry) => entry.nextTextOffset);
        assert.ok(nextOffsets.every((n) => n === textOffset + 450));
        textOffset += 450;
        page = decode(await quarantineReadUntrustedItems({
          ctx: null,
          guildId: 'test-guild',
          label: 'PAGINATION_TEST',
          items,
          offset,
          limit: page.returned,
          textOffset,
          textLimit: 450,
          maxOutputChars: 6000,
        }));
      }
    } while (remaining);

    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.ok(pageCalls > 1);
  assert.equal(seen.size, items.length);
  return seen;
}

const items = Array.from({ length: 55 }, (_, i) => ({
  sourceId: `citizen-${i}`,
  text: `citizen-${i}: ${String.fromCharCode(65 + (i % 26)).repeat(442)}`,
}));
items[27] = { sourceId: 'citizen-27', text: `citizen-27: ${'長'.repeat(2000)}` };

const seen = await collect(items);
for (const [index, item] of items.entries()) assert.equal(seen.get(index), item.text, `item ${index} reconstructs without loss`);
console.log('PASS deliberation evidence pagination: 55 entries and 2,000-character continuation');
