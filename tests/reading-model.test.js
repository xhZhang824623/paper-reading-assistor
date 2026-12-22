import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryResults, noteResults, placeTools, isRawIdentifierTitle, compactPaperTitle, paperJumpHref, knowledgeStream } from '../src/ui/reading-model.js';

const papers = [
  { id:'a', title:'Study 10', authors:'Li', year:'2024', category:'图像', status:'reading', tags:['MRI'], lastOpenedAt:'2026-06', createdAt:'2026-02' },
  { id:'b', title:'Study 2', authors:'Wu', year:'2026', status:'read', category:'图像', lastOpenedAt:'2026-05', createdAt:'2026-03' },
  { id:'c', title:'Study 3', status:'reading', createdAt:'2026-04' },
];
const notes = [
  { paperId:'a', text:'分组', type:'comment', anchor:{page:2, rects:[{y:.6}]}, at:'2026-03' },
  { paperId:'a', text:'已解决', type:'question', resolved:true, anchor:{page:2, rects:[{y:.4}]}, at:'2026-02' },
  { paperId:'b', text:'数据', quote:'Held out', type:'question', anchor:{page:3}, at:'2026-05' },
  { paperId:'b', quote:'Three trials', type:'highlight', anchor:{page:1,endPage:3}, at:'2026-04' },
  { paperId:'b', text:'No anchor', type:'comment', at:'2026-01' },
];
const find = options => libraryResults(papers, notes, options);
const ids = options => find(options).list.map(r => r.paper.id).join('');

test('one resume entry at most, never promotes a different match', () => {
  assert.deepEqual(find({sort:'recent'}).list.map(r => r.resume), [true,false,false]);
  assert.equal(find({group:'questions'}).list[0].resume,false);
  assert.equal(libraryResults([papers[2]], [], {}).list[0].resume,false);
});
test('search words combine across authors, normalized tags, titles and category', () => {
  assert.equal(ids({q:'ｍｒｉ   li 图像 10'}),'a');
  assert.equal(ids({q:'Wu', status:'reading'}),'');
  assert.equal(ids({q:' ', category:'图像', status:'read'}),'b');
});
test('progress tabs count papers, exclude resolved questions', () => {
  assert.deepEqual(find({}).total, {all:3,reading:2,marked:2,questions:1});
  assert.equal(ids({group:'questions'}),'b');
  assert.deepEqual(find({q:'Li'}).total, {all:1,reading:1,marked:1,questions:0});
});
test('sort does not mutate the library', () => {
  assert.deepEqual(['recent','added','title','year','marked'].map(sort=>ids({sort})), ['abc','cba','bca','bac','bac']);
  assert.equal(papers[0].id,'a');
});
test('notes match quote and body together', () => {
  assert.deepEqual(noteResults(notes,{q:'HELD 数据',kind:'question'}).list,[notes[2]]);
});
test('page filter includes cross-page highlights and excludes unlocated notes', () => {
  const {list,total}=noteResults(notes,{page:2});
  assert.deepEqual(list,[notes[3],notes[1],notes[0]]);
  assert.deepEqual(total,{all:3,question:1,comment:1,highlight:1});
  assert.deepEqual(noteResults(notes,{page:2,kind:'comment'}).list,[notes[0]]);
});
test('newest first retains notes without anchors', () => {
  assert.deepEqual(noteResults(notes,{newest:true}).list,[notes[2],notes[3],notes[0],notes[1],notes[4]]);
});
test('toolbar stays in the viewport above or below typical selections', () => {
  for (const top of [12,80,430,689]) {
    for (const left of [2,120,350]) {
      const pos=placeTools({left,top,width:36,bottom:top+15},{width:340,height:70},{width:390,height:740});
      assert.ok(pos.left>=8 && pos.left+340<=382);
      assert.ok(pos.top>=8 && pos.top+70<=732);
      assert.ok(pos.top+70<=top || pos.top>=top+15);
    }
  }
});

test('raw identifier titles and compact sidebar truncation format unenriched filenames cleanly', () => {
  assert.equal(isRawIdentifierTitle('s41586-026-11441-3', 's41586-026-11441-3.pdf'), true);
  assert.equal(isRawIdentifierTitle('2412.01234v2'), true);
  assert.equal(isRawIdentifierTitle('Domain Adaptation for Surgical Vision', 's41586-026-11441-3.pdf'), false);
  assert.equal(isRawIdentifierTitle('手术机器人力反馈综述'), false);
  const compact = compactPaperTitle('1-s2.0-S0092867424001234-main-supplement', 22);
  assert.ok(compact.includes('…') && compact.length <= 22);
  assert.equal(paperJumpHref('p-1', { noteId: 'n-2' }), '#/read/p-1/note/n-2');
  assert.equal(paperJumpHref('p-1', { eventId: 'e-3' }), '#/read/p-1/event/e-3');
  assert.equal(paperJumpHref('p-1', { knowledgeId: 'k-5' }), '#/read/p-1/knowledge/k-5');
  assert.equal(paperJumpHref('p-1', { page: 4 }), '#/read/p-1/page/4');
});

test('knowledgeStream unifies cross-paper questions, notes, highlights, reviews and terms', () => {
  const state = {
    papers: [
      { id: 'p1', title: 'Surgical Diffusion Policy', authors: 'Chen et al.', status: 'reviewed' },
      { id: 'p2', title: 's41586-026-11441-3', status: 'reading' },
    ],
    notes: [
      { id: 'n1', paperId: 'p1', type: 'question', resolved: false, color: 'red', quote: 'Action chunking horizon', text: 'Why H=16 instead of 8?', anchor: { page: 3 }, at: '2026-12-20T10:00:00Z' },
      { id: 'n2', paperId: 'p1', type: 'comment', color: 'blue', quote: 'Kinematic calibration', text: 'Matches our dVRK setup', anchor: { page: 4 }, at: '2026-12-21T10:00:00Z' },
      { id: 'n3', paperId: 'p2', type: 'highlight', color: 'yellow', quote: 'Zero-shot generalization', text: '', anchor: { page: 2 }, at: '2026-12-19T10:00:00Z' },
    ],
    events: [
      { id: 'e1', paperId: 'p2', feedback: 'unclear', question: 'How is drift compensated?', quote: 'Thermal drift', anchor: { page: 5 }, at: '2026-12-22T08:00:00Z' },
    ],
    reviews: {
      p1: { savedAt: '2026-12-22T09:00:00Z', human: { summary: 'Diffusion policy for bimanual suturing.', takeaways: 'Use visuomotor chunking.', gaps: 'Latency on edge GPU.' } },
    },
    knowledge: [
      { id: 'k1', paperId: 'p1', kind: 'concept', term: 'Action Chunking', meaning: 'Predicting sequence of future actions', status: 'learning', createdAt: '2026-12-18T10:00:00Z' },
    ],
  };
  const all = knowledgeStream(state, { segment: 'all', dueIds: new Set(['k1']) });
  assert.deepEqual(all.total, { all: 6, question: 2, comment: 1, highlight: 1, review: 1, term: 1 });
  assert.equal(knowledgeStream(state, { segment: 'question' }).list.length, 2);
  assert.equal(knowledgeStream(state, { segment: 'review', q: 'suturing' }).list[0].paperId, 'p1');
  assert.equal(knowledgeStream(state, { segment: 'all', q: 'dVRK' }).list[0].id, 'note:n2');
});

test('knowledgeStream distinguishes exact-anchor saved phrases from page-only terms', () => {
  const state = {
    papers: [{ id: 'p1', title: 'Domain Shift Study', status: 'reading' }],
    notes: [],
    events: [],
    reviews: {},
    knowledge: [
      {
        id: 'k-anchored',
        paperId: 'p1',
        kind: 'phrase',
        term: 'fails gracefully under domain shift',
        status: 'learning',
        createdAt: '2026-12-22T11:00:00Z',
        contexts: [{ paperId: 'p1', sentence: 'Our policy fails gracefully under domain shift.', page: 3, anchor: { kind: 'pdf', page: 3, rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.03 }] } }],
      },
      {
        id: 'k-page-only',
        paperId: 'p1',
        kind: 'word',
        term: 'homeomorphic',
        status: 'learning',
        createdAt: '2026-12-22T10:00:00Z',
        contexts: [{ paperId: 'p1', sentence: 'A homeomorphic mapping.', page: 5 }],
      },
    ],
  };
  const { list } = knowledgeStream(state, { segment: 'term' });
  const anchored = list.find(x => x.id === 'term:k-anchored');
  const pageOnly = list.find(x => x.id === 'term:k-page-only');
  assert.equal(anchored.exactAnchor, true);
  assert.equal(anchored.page, 3);
  assert.equal(anchored.href, '#/read/p1/knowledge/k-anchored');
  assert.equal(pageOnly.exactAnchor, false);
  assert.equal(pageOnly.page, 5);
  assert.equal(pageOnly.href, '#/read/p1/page/5');
});
