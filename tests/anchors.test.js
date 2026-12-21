import test from 'node:test';
import assert from 'node:assert/strict';
import { paragraphize, locateQuote, segmentText, marksForParagraph, makeTextAnchor, resolveTextAnchor, makePdfAnchor, anchorLabel, dehyphenate,
  detectReferenceAt, findBibEntries, findCitingContexts, findTargetCaption, searchPage, highlightColorMeta } from '../src/domain/anchors.js';

const text = 'Alpha beta gamma.\n\nBeta again here. Beta twice.\n\n  Third para.  ';

test('paragraphize keeps exact offsets', () => {
  const { paragraphs } = paragraphize(text);
  assert.equal(paragraphs.length, 3);
  assert.equal(text.slice(paragraphs[1].start, paragraphs[1].end), 'Beta again here. Beta twice.');
  assert.equal(paragraphs[2].text, 'Third para.');
});

test('locateQuote disambiguates repeated words with context', () => {
  const second = text.indexOf('Beta twice');
  const loc = locateQuote(text, 'Beta', 'here. ', ' twice');
  assert.equal(loc.start, second);
  assert.equal(loc.confidence, 0.9);
  const single = locateQuote(text, 'gamma');
  assert.equal(single.confidence, 1);
  assert.equal(locateQuote(text, 'missing'), null);
});

test('locateQuote falls back to whitespace-insensitive matching', () => {
  const loc = locateQuote('one   two\nthree', 'two three');
  assert.ok(loc);
  assert.equal('one   two\nthree'.slice(loc.start, loc.end), 'two\nthree');
});

test('segmentText splits overlapping marks', () => {
  const segs = segmentText('abcdefgh', [{ id: 'm1', kind: 'highlight', start: 1, end: 5 }, { id: 'm2', kind: 'comment', start: 3, end: 7 }]);
  assert.deepEqual(segs.map(s => s.text), ['a', 'bc', 'de', 'fg', 'h']);
  assert.deepEqual(segs[2].marks.map(m => m.id), ['m1', 'm2']);
  assert.deepEqual(segs[0].marks, []);
});

test('marks project onto paragraphs and anchors relocate after edits', () => {
  const { paragraphs } = paragraphize(text);
  const a = makeTextAnchor(text, text.indexOf('again'), text.indexOf('again') + 5);
  assert.equal(a.quote, 'again');
  const projected = marksForParagraph(paragraphs[1], [{ ...a, id: 'x', kind: 'highlight' }]);
  assert.equal(projected.length, 1);
  assert.equal(paragraphs[1].text.slice(projected[0].start, projected[0].end), 'again');
  const edited = 'New intro.\n\n' + text;
  const r = resolveTextAnchor(edited, a);
  assert.equal(edited.slice(r.start, r.end), 'again');
  assert.equal(resolveTextAnchor(text, a).confidence, 1);
});

test('pdf anchors round rects and capture context', () => {
  const a = makePdfAnchor({ page: 3, quote: 'gamma', pageText: text, rects: [{ x: 0.123456, y: 0.5, w: 0.2, h: 0.01 }] });
  assert.equal(a.page, 3);
  assert.equal(a.rects[0].x, 0.1235);
  assert.ok(a.prefix.endsWith('beta '));
});

test('multi-page highlights keep a joined quote and normalized rectangles for both pages', () => {
  const quote = dehyphenate('A segmen-\ntation experiment.');
  const rect = { x: 0.123456, y: 0.92, w: 0.25, h: 0.019 };
  const a = makePdfAnchor({ page: 1, endPage: 2, quote, rects: [rect],
    pageText: 'Before ' + quote + ' After', extraPages: [{ page: 2, rects: [{ ...rect, y: 0.08004 }] }] });
  assert.equal(a.quote, 'A segmentation experiment.');
  assert.equal(a.prefix, 'Before ');
  assert.equal(a.suffix, ' After');
  assert.equal(a.extraPages[0].rects[0].y, 0.08);
  assert.equal(anchorLabel(a), '第 1–2 页');
  assert.equal(highlightColorMeta('red').label, '存疑/局限');
  assert.equal(highlightColorMeta('unknown').id, 'yellow');
});

const page = (n, ...texts) => ({ page: n, width: 600, height: 800,
  lines: texts.map((text, i) => ({ text, x: 60, y: 80 + i * 12, w: 240, h: 10 })) });

test('numeric citations resolve the clicked number, expand ranges and collect complete entries', () => {
  const body = page(1, '[12] was compared with previous work.', 'See [4, 12] and [5–7].');
  const ref = detectReferenceAt(body.lines[1].text, 9);
  assert.deepEqual(ref.nums, [4, 12]);
  assert.equal(ref.primary, 12);
  assert.deepEqual(detectReferenceAt('[5–7]', 2).nums, [5, 6, 7]);
  assert.equal(detectReferenceAt('See [12] and legend', 17), null);
  const pages = [body, page(8, 'References', '[4] A first publication.', '[12]', 'A multi-'),
    page(9, 'page entry.', '[13] Another publication.', 'Appendix')];
  assert.deepEqual(findBibEntries(pages, ref.nums).map(e => [e.page, e.text]), [
    [8, '[4] A first publication.'], [8, '[12] A multipage entry.'],
  ]);
  assert.deepEqual(findBibEntries(pages, [5]), []);
  assert.ok(findCitingContexts(pages, 6)[0].includes('See [4, 12]'));
});

test('figure, table and equation links prefer definitions over prose mentions', () => {
  const pages = [page(1, 'Figure 3 shows the results.', 'Table 1 lists the errors.', 'See Eq. (4)'),
    page(3, 'Figure 3. The pipeline.', 'Two stages.', 'Table I: Accuracy.'),
    page(6, 'f(x) = x + 2', '(4)')];
  const fig = findTargetCaption(pages, detectReferenceAt('Fig. 3', 5));
  assert.equal(fig.page, 3);
  assert.equal(fig.snippet, 'Figure 3. The pipeline. Two stages.');
  assert.equal(findTargetCaption(pages, detectReferenceAt('Table 1', 3)).page, 3);
  assert.equal(findTargetCaption(pages, detectReferenceAt('Eq. (4)', 4)).page, 6);
  assert.equal(findTargetCaption(pages, detectReferenceAt('Figure 7', 1)), null);
});

test('PDF search counts repeated occurrences and joins words across line breaks', () => {
  const pg = page(4, 'A segmen-', 'tation model. Model selection.');
  assert.equal(searchPage(pg, 'Segmentation Model')[0].page, 4);
  const hits = searchPage(pg, 'MODEL');
  assert.equal(hits.length, 2);
  assert.ok(hits[0].rect.x < hits[1].rect.x);
  assert.equal(hits[1].rect.y, 92 / 800);
  assert.deepEqual(searchPage(pg, ' '), []);
});

test('LNCS wrapped page numbers do not start or replace references', async () => {
  const {findBibEntries} = await import('../src/domain/anchors.js');
  const lines = ['References','1. Alpha, A.: One. pp. 233–','241. Springer, Cham','2. Beta, B.: Two. pp. 1–','2. Springer, Cham (2016)','3. Gamma, C.: Three.']
    .map((text,i)=>({text, x:[2,4].includes(i)?60:40,y:i*12,h:10,w:200}));
  const entries=findBibEntries([{page:1,width:500,height:600,lines}],[1,2,3,241]);
  assert.deepEqual(entries.map(x=>x.num),[1,2,3]);
  assert.match(entries[0].text,/241\. Springer/);
  assert.match(entries[1].text,/Beta.*2\. Springer/);
});
