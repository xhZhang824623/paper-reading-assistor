// Three-way reconciliation. Only changes relative to this writer's starting
// snapshot may affect the directory. Never union a previously synced cache.
import { emptyState, uid } from './schema.js';

const collections = ['papers', 'sessions', 'events', 'notes', 'knowledge'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const byId = rows => new Map(rows.map(row => [row.id, row]));

// Two independent pre-sync libraries may use the very same primary keys.
// Rename the incoming graph before uploading any objects, including thumbs.
export function prepareMigration(state, directory, previous = {}) {
  const renames = {};
  for (const name of collections) {
    const ids = new Map(previous[name]);
    const existing = byId(directory?.[name] || []);
    for (const row of state[name]) {
      if (!row.demo && !ids.has(row.id) && existing.has(row.id)) ids.set(row.id, uid());
    }
    renames[name] = [...ids];
  }
  return renames;
}

// The same assignments apply to the baseline, later edits and file keys.
// Applying an existing assignment never allocates another ID.
export function remapMigration(state, renames) {
  const copy = structuredClone(state);
  const files = { papers: {}, events: {} };
  const ids = {};
  for (const name of collections) {
    ids[name] = new Map(renames[name]);
    for (const row of copy[name]) {
      const old = row.id;
      row.id = ids[name].get(old) || old;
      if (files[name]) files[name][row.id] = old;
    }
  }
  const rename = (table, id) => ids[table].get(id) || id;
  for (const row of [...copy.events, ...copy.notes, ...copy.sessions, ...copy.knowledge, copy.current, ...Object.values(copy.reviews)]) {
    for (const [key, table] of Object.entries({ paperId:'papers', sessionId:'sessions', parentId:'events', sourceEventId:'events', noteId:'notes' })) {
      if (row[key]) row[key] = rename(table, row[key]);
    }
    if (row.anchor?.paperId) row.anchor.paperId = rename('papers', row.anchor.paperId);
    if (row.eventIds) row.eventIds = row.eventIds.map(id => rename('events', id));
  }
  copy.reviews = Object.fromEntries(Object.entries(copy.reviews).map(([id, r]) => [rename('papers', id), r]));
  return { state: copy, files };
}

// A form can outlive a transaction that refreshed its tab's baseline.
// Preserve the original comparison point for the fields it actually changed.
function formBase(base, edit) {
  if (!edit) return base;
  if (edit.setting) return { ...base, settings: { ...base.settings, [edit.setting]: edit.before } };
  const id = edit.paperId;
  const row = base.reviews[id];
  if (!row) return base;
  const human = { ...row.human, ...edit.before };
  return { ...base, reviews: { ...base.reviews, [id]: { ...row, human } } };
}

export function reconcile(base, local, remote, edit) {
  if (!remote) return structuredClone(local);
  base = formBase(base || emptyState(), edit);
  const result = structuredClone(remote);
  const conflicts = [...(remote.syncConflicts || [])];
  function merge(a, b, c, path) {
    // Two first drafts share the same blank form even before a row exists.
    if (!a && object(b) && object(c) && /^reviews\.[^.]+\.human$/.test(path)) {
      a = { summary: '', takeaways: '', gaps: '' };
    }
    if (same(a, b) || same(b, c)) return c;
    if (same(a, c)) return b;
    if (object(b) && object(c) && (object(a) || !a)) {
      return Object.fromEntries([...new Set([...Object.keys(c), ...Object.keys(b)])].map(k =>
        [k, merge(a?.[k], b[k], c[k], path + '.' + k)]));
    }
    // Routine position changes are transient. Preserve competing edits to
    // actual user content in a downloadable record, including deleted items.
    if (!/^(current|layout)\.|\.(lastOpenedAt|readerPos|lastActiveAt|savedAt|draftAt|humanSavedAt)(\.|$)/.test(path)) {
      conflicts.push({ path, local: b, directory: c, at: new Date().toISOString() });
    }
    return b === undefined ? c : b;
  }
  for (const key of ['settings','layout','current','reviews']) {
    result[key] = merge(base[key], local[key], remote[key], key);
  }
  for (const key of collections) {
    const before = byId(base[key]), mine = byId(local[key]), theirs = byId(remote[key]);
    const rows = [];
    for (const id of new Set([...theirs.keys(), ...mine.keys()])) {
      const a = before.get(id), b = mine.get(id), c = theirs.get(id);
      if (key === 'papers' && a && !c && b) {
        // A stale tab's last-opened time must not undo a confirmed deletion.
        if (!same(a, b)) conflicts.push({ path: 'papers.' + id, local: b, deleted: true });
        continue;
      }
      let duplicate;
      if (key === 'notes' && b && c && b.text !== c.text && a?.text !== b.text && a?.text !== c.text) {
        duplicate = { ...c, id: uid() };
      }
      const row = merge(a, b, c, key + '.' + id);
      if (row) rows.push(row);
      if (duplicate) rows.push(duplicate);
    }
    result[key] = rows;
  }
  const ids = new Set(result.papers.map(p => p.id));
  for (const key of collections.slice(1)) {
    result[key] = result[key].filter(row => {
      if (ids.has(row.paperId)) return true;
      conflicts.push({ path: key + '.' + row.id, local: row });
      return false;
    });
  }
  for (const id of Object.keys(result.reviews)) {
    if (ids.has(id)) continue;
    conflicts.push({ path: 'reviews.' + id, local: result.reviews[id] });
    delete result.reviews[id];
  }
  if (conflicts.length) result.syncConflicts = conflicts;
  return structuredClone(result);
}

// The reader and settings panels keep references to active rows during saves.
export function applySnapshot(state, next) {
  for (const key of collections) {
    const old = byId(state[key]);
    next[key] = next[key].map(row => old.has(row.id) ? Object.assign(old.get(row.id), row) : row);
  }
  for (const [id, review] of Object.entries(next.reviews)) {
    const open = state.reviews[id];
    if (open) next.reviews[id] = Object.assign(open, review);
  }
  next.settings.ai = Object.assign(state.settings.ai, next.settings.ai);
  Object.assign(state, next);
}
