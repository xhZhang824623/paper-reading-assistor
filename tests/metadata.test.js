import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseIdentifier, parseArxivAtom, parseCrossrefWork, sameArxivId,
  suggestCategory, extractLocalPdfMeta, paperToBibtex, papersToBibtex,
} from '../src/domain/metadata.js';
import { reviewMarkdown, exportJSON, mergeImport } from '../src/domain/export.js';
import { emptyState, newPaper } from '../src/state/schema.js';
import { findExistingPaperByMeta, fetchMetadata } from '../src/ui/import.js';

test('arXiv IDs retain their requested version and normalize URLs', () => {
  for (const [input, id] of [
    [' 2412.01234 ', '2412.01234'],
    ['arXiv:2412.01234V2 [cs.RO]', '2412.01234v2'],
    ['https://arxiv.org/abs/0704.0001?ref=x', '0704.0001'],
    ['https://arxiv.org/pdf/2412.01234v2.pdf#page=2', '2412.01234v2'],
    ['https://arxiv.org/html/2412.01234v1/', '2412.01234v1'],
    ['cs/0501001', 'cs/0501001'],
    ['arXiv:cs.CV/0501001v2', 'cs/0501001v2'],
    ['http://export.arxiv.org/pdf/hep-th%2F9901001.pdf', 'hep-th/9901001'],
    ['https://doi.org/10.48550/arXiv.2412.01234', '2412.01234'],
  ]) {
    const result = parseIdentifier(input);
    assert.equal(result?.type, 'arxiv', input);
    assert.equal(result.id, id);
    assert.equal(result.url, 'https://arxiv.org/abs/' + id);
    assert.equal(result.pdfUrl, 'https://arxiv.org/pdf/' + id + '.pdf');
  }
  assert.ok(sameArxivId('2412.01234v2', 'arXiv:2412.01234'));
  assert.ok(!sameArxivId('2412.01234v2', '2412.01235v2'));
});

test('DOI canonicalization handles URL encoding, case and balanced punctuation', () => {
  const id = '10.12345/abc(12).xyz';
  for (const input of [
    '10.12345/ABC(12).xyz', 'doi: 10.12345/abc(12).xyz.',
    'https://doi.org/10.12345%2FABC(12).xyz?from=a#ref',
    'http://dx.doi.org/10.12345/ABC(12).xyz',
  ]) assert.deepEqual(parseIdentifier(input), { type: 'doi', id, url: 'https://doi.org/' + id });
  assert.equal(parseIdentifier('(10.1234/s123(45)).').id, '10.1234/s123(45)');
});

test('rejects malformed numbers, unrelated URLs and empty input', () => {
  for (const input of [null, '', '2400.12345', '2412.012345', '2412.01234v0', 'xx/0501001',
    'https://example.org/abs/2412.01234', '10.111/a', 'doi:10.1234/', '10.1234/a b']) {
    assert.equal(parseIdentifier(input), null, input);
  }
});

const feed = `<feed><title>Search results</title>
  <entry>
    <id>http://arxiv.org/abs/2412.01234v2</id>
    <updated>2025-02-01</updated><published>2024-12-01T00:00:00Z</published>
    <title type="text"> Surgical
         Robots &amp; Vision </title>
    <author><name>Jane Zhang</name><arxiv:affiliation>University A</arxiv:affiliation></author>
    <author><name>Ren&#xE9;   Li</name></author>
    <summary>Visual guidance
        for robot-assisted surgery &lt; 1 mm.</summary>
    <arxiv:doi>10.1234/EXAMPLE</arxiv:doi><arxiv:journal_ref>  ICRA  2025 </arxiv:journal_ref>
    <category term="cs.CV"/><arxiv:primary_category term='cs.RO'/>
    <link type="application/pdf" href="http://arxiv.org/pdf/2412.01234v2" rel="related"/>
  </entry><entry><title>Another result</title></entry></feed>`;

test('arXiv Atom reads only the first entry, multiple authors and namespaced metadata', () => {
  const p = parseArxivAtom(feed);
  assert.equal(p.title, 'Surgical Robots & Vision');
  assert.equal(p.authors, 'Jane Zhang, René Li');
  assert.equal(p.year, '2024');
  assert.equal(p.abstract, 'Visual guidance for robot-assisted surgery < 1 mm.');
  assert.equal(p.venue, 'ICRA 2025');
  assert.equal(p.doi, '10.1234/example');
  assert.equal(p.arxivId, '2412.01234v2');
  assert.equal(p.primaryCategory, 'cs.RO');
  assert.equal(p.category, '手术机器人');
  assert.equal(p.url, 'https://arxiv.org/abs/2412.01234v2');
  assert.equal(p.pdfUrl, 'https://arxiv.org/pdf/2412.01234v2');
});

test('minimal Atom entries and error feeds do not yield fabricated data', () => {
  const p = parseArxivAtom(`<atom:entry><atom:id>cs/0501001</atom:id>
    <atom:title><![CDATA[Test & Data]]></atom:title><atom:category term="cs.CV"/></atom:entry>`);
  assert.equal(p.venue, 'arXiv');
  assert.equal(p.authors, '');
  assert.equal(p.title, 'Test & Data');
  assert.equal(p.category, '计算机视觉');
  assert.equal(p.pdfUrl, 'https://arxiv.org/pdf/cs/0501001.pdf');
  assert.equal(parseArxivAtom('<feed/>'), null);
  assert.equal(parseArxivAtom('<entry><id>http://arxiv.org/api/errors#123</id><title>Error</title></entry>'), null);
});

const work = {
  DOI: '10.1234/Work', URL: 'https://doi.org/10.1234/Work', type: 'journal-article',
  title: ['Learning with <i>MRI</i>'], subtitle: ['A study'],
  author: [{ given: 'Jane', family: 'Zhang' }, { name: 'Study Group' }],
  'published-print': { 'date-parts': [[2026, 1]] }, issued: { 'date-parts': [[2025]] },
  'container-title': ['Medical Image Analysis'],
  abstract: '<jats:title>Abstract</jats:title><jats:p>One &amp; two.</jats:p><jats:p>Three.</jats:p>',
};

test('Crossref work converts JATS markup to plain text and extracts fields', () => {
  const p = parseCrossrefWork({ message: work });
  assert.equal(p.title, 'Learning with MRI: A study');
  assert.equal(p.authors, 'Jane Zhang, Study Group');
  assert.equal(p.year, '2026');
  assert.equal(p.venue, 'Medical Image Analysis');
  assert.equal(p.doi, '10.1234/work');
  assert.equal(p.url, 'https://doi.org/10.1234/work');
  assert.equal(p.abstract, 'One & two. Three.');
  assert.equal(p.category, '医学影像');
});

test('Crossref handles missing information and rejects untrusted URL schemes', () => {
  const p = parseCrossrefWork({ title: 'Study', URL: 'javascript:void(0)', issued: work.issued, event: { name: 'CVPR' } });
  assert.equal(p.url, '');
  assert.equal(p.authors, '');
  assert.equal(p.year, '2025');
  assert.equal(p.venue, 'CVPR');
  assert.equal(parseCrossrefWork({ message: {} }), null);
});

test('category suggestions cover domain keywords, conferences, category codes and unknown topics', () => {
  for (const [expected, titles] of Object.entries({
    手术机器人: ['teleoperation', 'laparoscopic tools', 'Endoscopy', 'da Vinci', 'kinematics', 'haptics', 'robot', '手术机器人'],
    医学影像: ['medical image', 'segmentation', 'CT', 'MRI', 'ultrasound', 'radiology', 'pathology', 'anatomy', '医学影像'],
    计算机视觉: ['vision', 'detection', '3DGS', 'NeRF', 'diffusion', '计算机视觉'],
  })) {
    for (const title of titles) assert.equal(suggestCategory({ title }), expected, title);
  }
  for (const venue of ['CVPR', 'ICCV', 'ECCV']) assert.equal(suggestCategory({ venue }), '计算机视觉');
  assert.equal(suggestCategory({ venue: 'MICCAI' }), '医学影像');
  assert.equal(suggestCategory({ primaryCategory: 'cs.CV' }), '计算机视觉');
  assert.equal(suggestCategory({ primaryCategory: 'cs.CV', abstract: 'Surgical robot control' }), '手术机器人');
  assert.equal(suggestCategory({ title: 'A theoretical approach to acoustic waves' }), '未分类');
  assert.equal(suggestCategory(), '未分类');
});

const line = (str, y, height = 10, x = 60) => ({ str, height, transform: [height, 0, 0, height, x, y] });

test('PDF layout recovers multiline title, footnoted authors and rotated arXiv stamp', () => {
  const p = extractLocalPdfMeta({
    fileName: 'main.pdf', info: { Title: 'Microsoft Word - Main', Author: 'unknown' },
    firstPageItems: [
      line('IEEE Transactions on Robotics', 775, 9),
      line('Adaptive Surgical', 727, 22), line('Robot Control', 702, 22),
      line('Jane Zhang1,2*, José Li² and Ana Brown†', 665, 13),
      line('1 University of Somewhere', 640), line('Abstract—We study teleoperation.', 600),
      line('1. Introduction', 540, 18), line('doi:10.1234/TEST(1).', 42),
      { str: 'arXiv:2412.01234v2 [cs.RO] 2 Dec 2024', height: 22, transform: [0, 22, -22, 0, 5, 230] },
    ],
  });
  assert.equal(p.title, 'Adaptive Surgical Robot Control');
  assert.equal(p.authors, 'Jane Zhang, José Li, Ana Brown');
  assert.equal(p.abstract, 'We study teleoperation.');
  assert.equal(p.year, '2024');
  assert.equal(p.doi, '10.1234/test(1)');
  assert.equal(p.arxivId, '2412.01234v2');
  assert.equal(p.category, '手术机器人');
  assert.equal(p.venue, 'IEEE Transactions on Robotics');
});

test('PDF title and authors are reconstructed from positioned runs before the abstract', () => {
  const p = extractLocalPdfMeta({ firstPageItems: [
    { ...line('MRI', 740, 21), width: 40 }, line('Segmentation', 741, 21, 106),
    { ...line('Jane Zhang', 690, 11), width: 67 }, line('Ana Li', 690, 11, 310),
    line('Abstract', 650), line('We study CT.', 630), line('© 2022 IEEE', 32),
  ] });
  assert.equal(p.title, 'MRI Segmentation');
  assert.equal(p.authors, 'Jane Zhang, Ana Li');
  assert.equal(p.year, '2022');
  assert.equal(p.category, '医学影像');
});

test('PDF Info fills metadata when page content is unavailable', () => {
  const p = extractLocalPdfMeta({ info: {
    Title: 'One  Valid   Title', Author: 'A. Li; B. Wu', CreationDate: 'D:20240303001234Z', Subject: 'doi:10.1234/WORK',
  } });
  assert.equal(p.title, 'One Valid Title');
  assert.equal(p.authors, 'A. Li, B. Wu');
  assert.equal(p.year, '2024');
  assert.equal(p.doi, '10.1234/work');
  assert.equal(p.url, 'https://doi.org/10.1234/work');
});

test('bogus PDF titles fall back to the filename, which may contain an ID', () => {
  for (const Title of ['untitled', 'Microsoft Word', 'LaTeX', 'main.tex']) {
    assert.equal(extractLocalPdfMeta({ info: { Title }, fileName: 'Some__Title.pdf' }).title, 'Some Title');
  }
  const p = extractLocalPdfMeta({ fileName: '2412.01234v2.pdf' });
  assert.equal(p.arxivId, '2412.01234v2');
  assert.equal(p.year, '2024');
  assert.equal(p.url, 'https://arxiv.org/abs/2412.01234v2');
});

test('duplicate check works across versions, DOI casing, URL-only records and editing', () => {
  const papers = [
    { id: 'demo', demo: true, doi: '10.1234/work' },
    { id: 'a', url: 'https://arxiv.org/abs/2412.01234v2', hasPdf: false },
    { id: 'b', doi: '10.1234/WORK' },
  ];
  assert.equal(findExistingPaperByMeta(papers, { arxivId: '2412.01234' }).id, 'a');
  assert.equal(findExistingPaperByMeta(papers, { doi: 'https://doi.org/10.1234/work' }).id, 'b');
  assert.equal(findExistingPaperByMeta(papers, { doi: '10.1234/work' }, 'b'), undefined);
  assert.equal(findExistingPaperByMeta(papers, {}), undefined);
});

test('metadata requests encode identifiers and handle HTTP errors without live services', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url.includes('missing')) return new Response(null, { status: 404 });
    return url.includes('arxiv.org') ? new Response(feed) : Response.json({ message: work });
  });
  assert.equal((await fetchMetadata(parseIdentifier('2412.01234'))).arxivId, '2412.01234v2');
  assert.equal((await fetchMetadata(parseIdentifier(work.DOI))).year, '2026');
  assert.deepEqual(calls, [
    'https://export.arxiv.org/api/query?id_list=2412.01234',
    'https://api.crossref.org/works/10.1234%2Fwork',
  ]);
  await assert.rejects(fetchMetadata(parseIdentifier('10.1234/missing')), /404/);
});

const paper = { title: 'A Surgical Robot', authors: 'Jane Zhang, René Li', year: '2026' };
test('BibTeX handles articles, conference papers and versioned preprints', () => {
  const journal = paperToBibtex({ ...paper, venue: 'Robotics & Automation', doi: '10.1234/Test' });
  assert.match(journal, /^@article\{zhang2026surgical,/);
  assert.ok(journal.includes('author = {Jane Zhang and René Li}'));
  assert.ok(journal.includes('journal = {Robotics \\& Automation}'));
  assert.ok(journal.includes('doi = {10.1234/test}'));
  const conf = paperToBibtex({ ...paper, venue: 'MICCAI' });
  assert.match(conf, /^@inproceedings/);
  assert.ok(conf.includes('booktitle = {MICCAI}'));
  const preprint = paperToBibtex({ ...paper, venue: 'arXiv', arxivId: '2412.01234v2', primaryCategory: 'cs.RO' });
  assert.match(preprint, /^@misc/);
  assert.ok(preprint.includes('archivePrefix = {arXiv}'));
  assert.ok(preprint.includes('eprint = {2412.01234v2}'));
  assert.ok(preprint.includes('primaryClass = {cs.RO}'));
  assert.ok(preprint.includes('url = {https://arxiv.org/abs/2412.01234v2}'));
});

test('BibTeX escapes LaTeX metacharacters once and preserves common author formats', () => {
  const entry = paperToBibtex({ title: 'A_B & 50% {x} #1 $5 \\ ~ ^', authors: 'García, Ada and Li, B.' });
  assert.match(entry, /^@misc\{garcia/);
  assert.ok(entry.includes('author = {García, Ada and Li, B.}'));
  assert.ok(entry.includes(String.raw`A\_B \& 50\% \{x\} \#1 \$5 \textbackslash{} \textasciitilde{} \textasciicircum{}`));
});

test('bulk BibTeX keys stay unique beyond 26 collisions and non-Latin names', () => {
  const list = Array(40).fill(paper).concat({ title: '医学影像', authors: '张三' });
  const keys = [...papersToBibtex(list).matchAll(/^@\w+\{([a-z0-9]+),/gm)].map(m => m[1]);
  assert.deepEqual(keys.slice(0, 3), ['zhang2026surgical', 'zhang2026surgicala', 'zhang2026surgicalb']);
  assert.equal(new Set(keys).size, list.length);
  assert.equal(papersToBibtex([]), '');
});

test('review header distinguishes the paper abstract from personal notes and survives backup', () => {
  const state = emptyState();
  state.papers.push(newPaper({ ...paper, id: 'p', arxivId: '2412.01234v2', abstract: 'Paper text.\nSecond line.' }));
  const restored = mergeImport(emptyState(), JSON.parse(exportJSON(state))).state;
  const md = reviewMarkdown(restored, 'p');
  assert.ok(md.includes('[arXiv:2412.01234v2](https://arxiv.org/abs/2412.01234v2)'));
  assert.ok(md.includes('> Paper text.\n> Second line.'));
  assert.ok(md.indexOf('论文摘要') < md.indexOf('论文总结（我写的）'));
  state.papers.push(newPaper({ ...paper, id: 'old' }));
  assert.doesNotMatch(reviewMarkdown(state, 'old'), /arXiv|Abstract/);
});

test('sparse pages can identify a large heading and a legacy arXiv number', () => {
  const onlyTitle = extractLocalPdfMeta({ firstPageItems: [line('A Large Heading', 730, 20)] });
  assert.equal(onlyTitle.title, 'A Large Heading');
  const p = extractLocalPdfMeta({ firstPageItems: [
    { str: 'Vision Algorithms', height: 18 }, { str: 'Jane Li', height: 12 },
    { str: 'arXiv:cs/0501001v1', height: 10 },
  ] });
  assert.equal(p.title, 'Vision Algorithms');
  assert.equal(p.authors, 'Jane Li');
  assert.equal(p.arxivId, 'cs/0501001v1');
  assert.equal(p.year, '2005');
  assert.equal(p.venue, 'arXiv');
});

test('DOI registrant numbers are not publication years', () => {
  const p = extractLocalPdfMeta({ firstPageItems: [line('doi:10.1999/work', 30)] });
  assert.equal(p.doi, '10.1999/work');
  assert.equal(p.year, '');
});

test('Crossref work type takes priority over ambiguous journal names', () => {
  const p = paperToBibtex({ ...paper, venue: 'Proceedings of the National Academy of Sciences', workType: 'journal-article' });
  assert.match(p, /^@article/);
  const conf = paperToBibtex({ ...paper, venue: 'Lecture Notes', workType: 'proceedings-article' });
  assert.match(conf, /^@inproceedings/);
});

test('citations and supplemental filenames are not paper identifiers', () => {
  const r = extractLocalPdfMeta({fileName:'2301.12345_supplement.pdf', firstPageItems:[
    line('Our Own Draft', 750, 24), line('Abstract', 620),
    line('Unlike arXiv:1706.03762 we measure DOI:10.1234/CITED.', 580),
  ]});
  assert.equal(r.arxivId, '');
  assert.equal(r.doi, '');
  assert.equal(extractLocalPdfMeta({ fileName:'2301.12345_supplement.pdf' }).arxivId, '');
});
