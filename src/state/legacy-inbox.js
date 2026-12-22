// A v3 page can only replace one localStorage value. Compare that value with
// the last *imported v3* graph, not with the changing v4 library. Persist the
// cursor and the merged library together. Neither timestamps nor events prove
// that an old page has seen (or deleted) a new page's records.
const tables = ['papers', 'notes', 'events', 'sessions', 'knowledge', 'reviews'];
const rows = (s, key) => key === 'reviews' ? new Map(Object.entries(s?.reviews || {}))
  : new Map((s?.[key] || []).map(row => [row.id, row]));
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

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

export function consumeLegacy(current, incoming, previous) {
  if (!incoming) return { state: current, cursor: previous || { removed: [] } };
  const state = structuredClone(current);
  const cursor = { removed: previous?.removed || [] };
  const removed = new Set(cursor.removed);
  const conflicts = [...(state.syncConflicts || [])];
  for (const key of tables) {
    // Never journal settings, inline provider keys or the v3 cache as a whole.
    cursor[key] = structuredClone(incoming[key]);
    const before = rows(previous, key), legacy = rows(incoming, key), live = rows(state, key);
    const papers = new Set(state.papers.map(p => p.id));
    for (const id of new Set([...legacy.keys(), ...before.keys()])) {
      const path = key + '.' + id;
      const a = before.get(id), b = legacy.get(id), c = live.get(id);
      if (!b) removed.add(path);
      if (same(content(key, a), content(key, b)) || same(content(key, b), content(key, c))) continue;
      const parent = key === 'reviews' ? id : b?.paperId;
      const orphan = parent && !papers.has(parent);
      // A previously acknowledged deletion wins over a stale full snapshot.
      // A new independent row has no predecessor, no tombstone and no collision.
      if (b && !a && !c && !removed.has(path) && !orphan && previous) {
        live.set(id,structuredClone(b));
        continue;
      }
      if (a && b && c && !orphan && same(a,c) && ['notes','knowledge','reviews'].includes(key)) {
        live.set(id,structuredClone(b));
        continue;
      }
      // Only hide a note absent on v3 if the current version is unchanged.
      // Treat absence as ambiguous: keep a recoverable copy in all cases.
      if (key === 'notes' && !b && c && same(a,c)) live.delete(id);
      if (!b && !c) continue;
      const record = { source: 'legacy-v3', path, before:a ?? null, oldPage:b ?? null, current:c ?? null };
      if (!conflicts.some(x => x.source === record.source && x.path === path &&
          same(x.oldPage,record.oldPage) && same(x.current,record.current))) {
        conflicts.push({...record, at:new Date().toISOString()});
      }
    }
    state[key] = key === 'reviews' ? Object.fromEntries(live) : [...live.values()];
  }
  cursor.removed = [...removed];
  if (conflicts.length) state.syncConflicts = conflicts;
  return { state, cursor };
}

export function restorableNotes(state) {
  const papers = new Set(state.papers.map(p=>p.id));
  return (state.syncConflicts || []).filter(x => {
    if (x.source !== 'legacy-v3' || !x.path.startsWith('notes.') || x.restoredId) return false;
    const row = x.oldPage || x.before;
    return row && papers.has(row.paperId) && !state.notes.some(n => same(n,row));
  });
}
