import { newNote } from './schema.js';
// A legacy tab replaces one shared slot. Briefly stage just the changed
// annotations, so a second replacement or an interrupted transaction cannot
// make the observed edit disappear. Never stage a user's complete export.
import { sha256Hex } from '../domain/sha256.js';

export const INBOX = 'paper-reading-old-note:';
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,160}$/.test(id);

function pick(raw, fields) {
  const safe = {};
  for (const key of fields) {
    const v = raw?.[key];
    if (['string','boolean','number'].includes(typeof v) || v === null) safe[key] = v;
  }
  return safe;
}

function note(raw) {
  if (!validId(raw?.id) || !validId(raw.paperId)) throw Error('批注编号不完整，请保留原备份');
  const row = pick(raw,['id','paperId','type','quote','text','color','at','resolved']);
  const a = raw.anchor;
  row.anchor = a ? pick(a,['kind','paperId','page','start','end','quote','prefix','suffix']) : null;
  if (Array.isArray(a?.rects)) row.anchor.rects = a.rects.map(r => pick(r,['x','y','w','h']));
  // Keep the same property order as schema normalization for static three-way saves.
  return newNote(row);
}

export function backupNotes(raw, state) {
  if (raw?.schemaVersion !== 2 || raw.pdfFilesIncluded !== false ||
      !Array.isArray(raw.papers) || !Array.isArray(raw.notes)) throw Error('请选择旧版导出的 JSON');
  const verified = new Set(raw.papers.filter(p => state.papers.some(q => q.id === p.id &&
    (q.hash ? q.hash === p.hash : !p.hash && p.title === q.title))).map(p => p.id));
  const notes = raw.notes.map(note);
  if (notes.some(n=>!verified.has(n.paperId))) throw Error('部分论文尚未匹配，请先保留备份并核对原文');
  if (new Set(notes.map(n=>n.id)).size !== notes.length) throw Error('备份中有重复编号，请先核对原件');
  return notes;
}

export function stagedNotes(ls) {
  if (!ls) return [];
  const pending = [];
  for (let i=0; i<ls.length; i++) {
    const key = ls.key(i);
    if (!key?.startsWith(INBOX)) continue;
    const value = ls.getItem(key);
    if (value) pending.push({key, value, row:note(JSON.parse(value))});
  }
  return pending;
}

export function stageChanges(ls, before, after) {
  const read = text => new Map((JSON.parse(text || 'null')?.notes || []).map(n=>[n.id,note(n)]));
  const a = read(before), b = read(after);
  // The preceding value can carry a note that the second writer never saw.
  const batch = [];
  for (const [source,other] of [[a,b],[b,a]]) {
    for (const [id,row] of source) if (!same(row,other.get(id))) batch.push(row);
  }
  if (!batch.length) return false;
  const entries = stagedNotes(ls);
  let count = entries.length, size = entries.reduce((n,e) => n+e.value.length,0);
  for (const row of batch) {
    const value = JSON.stringify(row);
    const key = INBOX + sha256Hex(new TextEncoder().encode(value));
    if (ls.getItem(key)) continue;
    if (++count > 256 || (size += value.length) > 524288) throw Error('旧页批注暂存已满');
    ls.setItem(key,value);
  }
  return true;
}

export function acknowledgeNotes(ls, batch) {
  for (const {key,value} of batch) if (ls.getItem(key)===value) ls.removeItem(key);
}
