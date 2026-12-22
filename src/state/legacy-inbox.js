import { sha256Hex } from '../domain/sha256.js';
// A v3 page can only replace one localStorage value. Compare that value with
// the last *imported v3* graph, not with the changing v4 library. Persist the
// cursor and the merged library together. Neither timestamps nor events prove
// that an old page has seen (or deleted) a new page's records.
const tables = ['papers', 'notes', 'events', 'sessions', 'knowledge', 'reviews'];
const rows = (s, key) => key === 'reviews' ? new Map(Object.entries(s?.reviews || {}))
  : new Map((s?.[key] || []).map(row => [row.id, row]));
// v3 exports and the typed staging area can order fields differently.
const canonical = value => JSON.stringify(value, (_key, v) =>
  v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
const same = (a,b) => canonical(a) === canonical(b);

// Empty or truncated fields in an old snapshot are not delete commands.
function cleared(a,b) {
  if (typeof a === 'string') return !!a.trim() && !String(b ?? '').trim();
  if (Array.isArray(a)) return a.length && (!Array.isArray(b) || b.length < a.length);
  return a && typeof a === 'object' && Object.keys(a).some(k => cleared(a[k],b?.[k]));
}

function content(key, row) {
  if (!row) return null;
  if (key === 'papers') {
    const { readerPos, lastOpenedAt, ...rest } = row;
    return rest;
  }
  if (key === 'sessions') {
    const { lastActiveAt, ...rest } = row;
    return rest;
  }
  return row;
}

export function consumeLegacy(current, incoming, previous, partial = false) {
  if (!incoming) return { state: current, cursor: previous || { removed: [] } };
  const state = structuredClone(current);
  const cursor = { ...previous, removed: previous?.removed || [] };
  const removed = new Set(cursor.removed);
  const accepted = new Map(previous?.accepted || []);
  const conflicts = [...(state.syncConflicts || [])];
  for (const key of partial ? ['notes'] : tables) {
    // Never journal settings, inline provider keys or the v3 cache as a whole.
    const editable = ['notes','knowledge','reviews'].includes(key);
    if (!editable) cursor[key] = structuredClone(incoming[key]);
    const before = rows(previous, key), legacy = rows(incoming, key), live = rows(state, key);
    const papers = new Set(state.papers.map(p => p.id));
    // Retain one original baseline per editable ID. A stale writer can return
    // to that original value without thereby undoing an accepted edit.
    if (editable) {
      const original = new Map(before);
      for (const [id,row] of legacy) if (!original.has(id)) original.set(id,row);
      // Preserve the initial library whatever its size, but don't let
      // stale or hostile exports grow an unlimited history of legacy IDs.
      const limit = key === 'notes' ? 'noteLimit' : key + 'Limit';
      cursor[limit] = previous?.[limit] ?? original.size + 4096;
      if (original.size > cursor[limit]) throw Error('旧页条目数量超出交接范围，请保留各页备份');
      cursor[key] = structuredClone(key === 'reviews' ? Object.fromEntries(original) : [...original.values()]);
    }
    const ids = partial ? legacy.keys() : new Set([...legacy.keys(), ...before.keys()]);
    for (const id of ids) {
      const path = key + '.' + id;
      const a = before.get(id), b = legacy.get(id), c = live.get(id);
      if (!b && editable) {
        // No delete instruction exists in the old format. Absence alone is
        // never permission to remove a row. Report a competing edit only.
        if (!c || (key === 'notes' && same(a,c))) continue;
      } else if (!b) removed.add(path);
      const manual = partial === 'backup';
      if (same(content(key, b), content(key, c))) continue;
      if (!manual && same(content(key, a), content(key, b))) continue;
      const signature = key === 'notes' && a && b
        ? sha256Hex(new TextEncoder().encode(canonical(b))) : null;
      if (!manual && signature && accepted.get(id) === signature) continue;
      const parent = key === 'reviews' ? id : b?.paperId;
      const orphan = parent && !papers.has(parent);
      // A previously acknowledged deletion wins over a stale full snapshot.
      // A new independent row has no predecessor, no tombstone and no collision.
      if (b && !a && !c && !removed.has(path) && !orphan && previous) {
        live.set(id,structuredClone(b));
        continue;
      }
      if (!manual && editable && a && b && c && !orphan && same(a,c) &&
          (key === 'notes' || !cleared(a,b))) {
        live.set(id,structuredClone(b));
        if (signature) accepted.set(id,signature);
        continue;
      }
      if (!b && !c) continue;
      const record = { source: 'legacy-v3', path, before:a ?? null, oldPage:b ?? null, current:c ?? null };
      if (!conflicts.some(x => x.source === record.source && x.path === path &&
          ((key === 'notes' && same(x.oldPage || x.before,record.oldPage || record.before)) ||
           (same(x.oldPage,record.oldPage) && same(x.current,record.current))))) {
        if (editable && conflicts.filter(x=>x.source==='legacy-v3' && x.path.startsWith(key+'.')).length >= 256)
          throw Error('需先导出并核对旧版记录冲突');
        conflicts.push({...record, at:new Date().toISOString()});
      }
    }
    state[key] = key === 'reviews' ? Object.fromEntries(live) : [...live.values()];
  }
  cursor.removed = [...removed];
  cursor.accepted = [...accepted];
  if (conflicts.length) state.syncConflicts = conflicts;
  return { state, cursor };
}

export function recoverySummary(before, after, rows) {
  const pending = restorableNotes(after);
  const added = after.notes.length - before.notes.length;
  const variants = rows.filter(n => pending.some(x => same(n,x.oldPage || x.before))).length;
  return {added, variants, unchanged:rows.length-added-variants};
}

function sameVariant(x,y) {
  return x.source === 'legacy-v3' && x.path === y.path && same(x.oldPage || x.before,y.oldPage || y.before);
}

// Run inside the same read-write transaction as the new note. Another tab
// can have restored this variant since the user opened Settings.
export function restoreVariant(state, selection, id) {
  const existing = state.syncConflicts?.find(x => sameVariant(x,selection) && x.restoredId);
  if (existing) return false;
  const conflict = restorableNotes(state).find(x => sameVariant(x,selection));
  if (!conflict) throw Error('待恢复的记录已变化，请重新核对');
  for (const x of state.syncConflicts) if (sameVariant(x,conflict)) x.restoredId = id;
  state.notes.push({...structuredClone(conflict.oldPage || conflict.before), id});
  return true;
}

export function restorableNotes(state) {
  const papers = new Set(state.papers.map(p=>p.id));
  return (state.syncConflicts || []).filter(x => {
    if (x.source !== 'legacy-v3' || !x.path?.startsWith('notes.') || x.restoredId) return false;
    const row = x.oldPage || x.before;
    return row && papers.has(row.paperId) && !state.notes.some(n => same(n,row)) &&
      !state.syncConflicts.some(other => other.restoredId && sameVariant(other,x));
  });
}


// Process multiple values of one ID separately, without cloning the whole library per unique note.
// No observed batch authorizes deleting any row missing from that batch.
export function observeNotes(current, cursor, rows, mode='observed') {
  let result = { state:current, cursor };
  const distinct = new Map(), duplicates = [];
  for (const row of rows) {
    if (distinct.has(row.id)) duplicates.push(row);
    else distinct.set(row.id,row);
  }
  if (distinct.size) result = consumeLegacy(current,{notes:[...distinct.values()]},cursor,mode);
  for (const row of duplicates) result = consumeLegacy(result.state,{notes:[row]},result.cursor,mode);
  return result;
}
