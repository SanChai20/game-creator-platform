// Documents attached in the Workbench chat (web/src/workbench/attach.ts): how they travel to the agent and come back.
// The readers that need a browser (PDF, Word, Excel, PowerPoint) are checked in one there; this covers the plain parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docBlock, docOf, splitDocs, decodeText, rtf, extOf, readDoc } from '../web/src/workbench/attach.ts';

const d = { name: 'Spec "v2".md', text: '# Title\n\n第一条', size: 1234, mimeType: 'text/markdown' };

test('an agent with embedded context gets an embedded text resource, read back to the same document', () => {
  const b = docBlock(d, true);
  assert.equal(b.type, 'resource');
  assert.equal(b.resource.text, d.text);
  assert.equal(b.resource.mimeType, 'text/markdown');
  assert.deepEqual(docOf(b), d);
});

test('any other agent gets a wrapped text block, read back and split out of a joined message', () => {
  const b = docBlock(d, false);
  assert.equal(b.type, 'text');
  const back = docOf(b);
  assert.equal(back.text, d.text); assert.equal(back.size, 1234); assert.equal(back.name, "Spec _v2_.md");
  const parts = splitDocs('Please read this. ' + b.text + ' Thanks');
  assert.equal(parts.length, 3);
  assert.equal(parts[1].doc.text, d.text);
  assert.equal(docOf({ type: 'text', text: 'plain words' }), null);
});

test('text files decode as UTF-8, UTF-16 with a mark, or GB18030', () => {
  assert.equal(decodeText(new TextEncoder().encode('héllo 你好')), 'héllo 你好');
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x60, 0x4f, 0x7d, 0x59])), '你好');
  assert.equal(decodeText(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3])), '你好');   // 你好 in GBK
});

test('RTF keeps its text and drops its tables of fonts and colours', () => {
  const src = '{\\rtf1\\ansi\\ansicpg936{\\fonttbl{\\f0 SimSun;}}{\\colortbl;\\red0\\green0\\blue0;}\\f0 Hello\\par \\\'c4\\\'e3\\\'ba\\\'c3\\tab x\\par\\u20320?\\u22909?}';
  assert.equal(rtf(src), 'Hello\n你好\tx\n你好');
});

test('kinds and refusals', async () => {
  assert.equal(extOf('Report.PDF'), 'pdf'); assert.equal(extOf('Makefile'), 'makefile');
  const ok = await readDoc(new File([new TextEncoder().encode('a,b\n1,2\n')], 'data.csv'));
  assert.equal(ok.mimeType, 'text/csv'); assert.equal(ok.text, 'a,b\n1,2');
  await assert.rejects(readDoc(new File([new Uint8Array([0x89, 0x50, 0x00, 0x01])], 'blob.bin')), (e) => e.why === 'not_text');
  const long = await readDoc(new File(['x'.repeat(250_000)], 'long.txt'));
  assert.ok(long.text.length < 201_000 && /only its first/.test(long.text));
});
