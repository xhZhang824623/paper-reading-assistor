import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryResults, noteResults, placeTools } from '../src/ui/reading-model.js';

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
