import test from 'node:test';
import assert from 'node:assert/strict';
import { reflowPage, composePages, reflowLines, linesFromItems, orderLinesForReading, extractSmartOutline } from '../src/domain/reflow.js';
import { textKey, translatable, chunkParagraphs, parseChunkAnswer, chunkPrompt } from '../src/domain/translate.js';

test('reflowPage joins wrapped lines, keeps headings and breaks on short final lines', () => {
  const page = ['2 Related Work', 'We seek to automate the design of molecules based on', 'specific chemical properties. In computational terms, this', 'task involves continuous embedding and generation of molec-', 'ular graphs. Our contribution is novel.', '3', 'Prior work on drug design formulated the graph genera-', 'tion task as a string generation problem.'].join('\n');
  const paras = reflowPage(page);
  assert.deepEqual(paras, ['2 Related Work', 'We seek to automate the design of molecules based on specific chemical properties. In computational terms, this task involves continuous embedding and generation of molecular graphs. Our contribution is novel.', 'Prior work on drug design formulated the graph generation task as a string generation problem.']);
  assert.equal(composePages(['Abstract\nOne line.', '']), '[第 1 页]\n\nAbstract\n\nOne line.');
});

test('translation helpers: keys, filtering, chunking and parsing', () => {
  assert.equal(textKey('a  b'), textKey('a b'));
  assert.notEqual(textKey('ab'), textKey('abc'));
  assert.ok(translatable('We seek to automate the design of molecules.'));
  assert.ok(!translatable('[第 3 页]'));
  assert.ok(!translatable('12 34'));
  assert.ok(!translatable('这是中文'));
  const paras = [{ key: 'a', text: 'x'.repeat(1500) }, { key: 'b', text: 'y'.repeat(1000) }, { key: 'c', text: 'z' }];
  assert.deepEqual(chunkParagraphs(paras, 2200).map(c => c.length), [1, 2]);
  assert.match(chunkPrompt(paras.slice(0, 2)), /\[1\] x+\n\n\[2\] y+/);
  assert.deepEqual(parseChunkAnswer('[1] 第一段\n\n[2] 第二段\n继续\n\n【3】第三段', 3), ['第一段', '第二段\n继续', '第三段']);
  assert.deepEqual(parseChunkAnswer('[1] 只有一段\n\n[3] 多余', 2), ['只有一段', null]);
  assert.deepEqual(parseChunkAnswer('没有编号的译文', 1), ['没有编号的译文']);
});

test('reflowLines uses indents, gaps and font size when geometry is present', () => {
  const L = (text, x, y, h = 10) => ({ text, x, y, w: 200, h });
  const lines = [
    L('Junction Tree Variational Autoencoder', 100, 40, 16), L('for Molecular Graph Generation', 110, 58, 16),
    L('1. Introduction', 50, 100, 12),
    L('We seek to automate the design of molecules based on specific', 62, 120), L('chemical properties and this line keeps going on and on.', 50, 132), L('It ends here.', 50, 144),
    L('Prior work on drug design formulated the graph generation', 62, 156), L('task as a string generation problem and continued here', 50, 168),
    L('and in the right column the paragraph goes on and on and', 330, 100), L('finally ends.', 330, 112),
    L('A new paragraph after a blank gap starts without indent.', 330, 140),
  ];
  const paras = reflowLines(lines);
  assert.deepEqual(paras.map(p => p.text), [
    'Junction Tree Variational Autoencoder for Molecular Graph Generation',
    '1. Introduction',
    'We seek to automate the design of molecules based on specific chemical properties and this line keeps going on and on. It ends here.',
    'Prior work on drug design formulated the graph generation task as a string generation problem and continued here and in the right column the paragraph goes on and on and finally ends.',
    'A new paragraph after a blank gap starts without indent.',
  ]);
  assert.equal(paras[0].heading, true);
  assert.equal(paras[2].lines.length, 3);
});

test('PDF items split on gutters, wide PDF.js spaces, table gaps and backward jumps', () => {
  const item = (str, x, width, y = 600) => ({ str, width, height: 10, transform: [10, 0, 0, 10, x, y] });
  const lines = linesFromItems([
    item('Left', 40, 30), item(' ', 70, 4), item('column', 74, 170),
    item(' ', 244, 76), item('Right column', 320, 135),
    item('Table cell', 482, 58), item('Next row', 40, 60, 598),
  ], (x, y) => [x, 800 - y]);
  assert.deepEqual(lines.map(l => l.text), ['Left column', 'Right column', 'Table cell', 'Next row']);
  assert.equal(lines[0].w, 204);
  assert.equal(lines[0].y, 191.5);
});

const line = (text, x, y, w = 225, h = 10) => ({ text, x, y, w, h });
const layout = { pageWidth: 600 };

test('spanning abstract, caption and footer separate independent column bands', () => {
  const lines = [
    line('Spanning title for the study', 60, 15, 480, 16),
    line('Abstract', 275, 45, 50, 12),
    line('We describe a new framework for alignment between modalities', 70, 64, 460),
    line('and evaluate it.', 70, 76, 90),
    line('Upper right', 320, 105), line('Upper left', 50, 105),
    line('comes first.', 50, 117), line('comes second.', 320, 117),
    line('Figure 1. The whole model.', 50, 150, 500),
    line('Lower left', 50, 192), line('Lower right', 320, 192),
    line('comes third.', 50, 204), line('comes last.', 320, 204),
    line('This footer spans two columns.', 50, 255, 500),
  ];
  const paras = reflowLines(lines, layout);
  assert.deepEqual(paras.map(p => p.column), ['full', 'full', 'full', 'left', 'right', 'full', 'left', 'right', 'full']);
  assert.deepEqual(paras.map(p => p.text), [
    lines[0].text, 'Abstract', lines[2].text + ' and evaluate it.',
    'Upper left comes first.', 'Upper right comes second.', lines[8].text,
    'Lower left comes third.', 'Lower right comes last.', lines.at(-1).text,
  ]);
  assert.ok(paras[1].heading);
  assert.equal(paras[5].heading, false);
});

test('a hyphenated word continues from bottom left to top right, even on dense pages', () => {
  const lines = [];
  for (let i = 0; i < 12; i++) {
    lines.push(line(i === 11 ? 'segmen-' : 'left', 50, 100 + i * 12));
    lines.push(line(i === 0 ? 'tation' : 'right', 320, 100 + i * 12));
  }
  const paras = reflowLines(lines, layout);
  assert.equal(paras.length, 1);
  assert.ok(paras[0].text.includes('left segmentation right'));
  assert.equal(paras[0].column, 'left');
  assert.equal(paras[0].lines.length, 24);
});

test('single-column pages stay single, and smart outline ignores repeated headers', () => {
  const lines = [line('Running title', 50, 5, 500, 14), line('2.1 Evaluation', 50, 110, 180, 12),
    line('This method uses a single wide column for the entire article.', 50, 136, 500),
    line('It continues as normal.', 50, 148, 180)];
  assert.equal(orderLinesForReading(lines, layout).twoColumn, false);
  const pages = [1, 2, 3].map(page => ({
    page, height: 800, paras: reflowLines(lines.map((l, i) => i === 1 ? { ...l, text: page + '.1 Evaluation' } : l), layout),
  }));
  assert.deepEqual(extractSmartOutline(pages).map(e => [e.title, e.page, e.level]), [
    ['1.1 Evaluation', 1, 1], ['2.1 Evaluation', 2, 1], ['3.1 Evaluation', 3, 1],
  ]);
});
