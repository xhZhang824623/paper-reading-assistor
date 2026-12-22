import { $, $$, render, html, toast } from './dom.js';
import { HIGHLIGHT_COLORS } from '../domain/anchors.js';
import { listeners } from './controls.js';

// One modal per edit. Editing state, including the color, is staged until Save.
// A draft survives an in-app back/forward navigation in the same tab.
const drafts = new Map();
export function composeNote({ paperId, note, selection, rect, initialType = 'comment', save, close }) {
  const host = $('#popover');
  const quote = note?.quote || selection?.quoteClean || selection?.quote || '';
  const key = JSON.stringify([paperId, note?.id || selection.anchor]);
  const original = { text: note?.text || '', type: note?.type || initialType || 'comment', color: note?.color || 'yellow' };
  const draft = { ...original, ...drafts.get(key) };
  const events = listeners();
  host.hidden = false;
  host.classList.add('editing');
  render(host, html`<dialog id="composer" aria-labelledby="draftTitle">
    <header><strong id="draftTitle">${note ? '编辑批注' : draft.type === 'question' ? '提疑问' : '写笔记'}</strong><span>${drafts.has(key) ? '已恢复本页草稿' : 'Ctrl / ⌘ + Enter 保存'}</span></header>
    <blockquote class="hl-bar-${draft.color}">${quote.slice(0, 500)}</blockquote>
    <textarea id="noteText" aria-label="批注内容" placeholder="${draft.type === 'question' ? '记下这里没看懂的地方、推导疑问或待查假设…' : '记下想法、方法亮点，或留一个待解问题…'}" autofocus>${draft.text}</textarea>
    <div class="color-picker">${HIGHLIGHT_COLORS.map(c => html`<button type="button" data-color="${c.id}" class="color-choice" aria-pressed="${String(c.id === draft.color)}" title="${c.label}"><i class="hl-swatch ${c.id}"></i>${c.short}</button>`)}</div>
    <div class="draft-actions">
      <label class="checkbox"><input type="checkbox" data-question ${draft.type === 'question' ? 'checked' : ''}> 标为待解疑问</label>
      <button type="button" class="btn btn-ghost btn-sm" data-cancel>取消</button>
      <button type="button" class="btn btn-primary btn-sm" data-save>保存</button>
    </div>
    <div class="discard" hidden>放弃未保存的修改？<button type="button" class="btn btn-sm" data-keep>继续写</button><button type="button" class="btn btn-sm btn-danger" data-drop>放弃</button></div>
    <div role="status" class="draft-status"></div>
  </dialog>`);
  const dialog = $('#composer');
  const input = $('#noteText');
  const quoteEl = $('blockquote', dialog);
  const prompt = $('.discard', dialog);
  const button = $('[data-save]', dialog);
  const status = $('.draft-status', dialog);
  let saving = false;

  function track() {
    draft.text = input.value;
    draft.type = $('[data-question]', dialog).checked ? 'question' :
      note?.type === 'highlight' && !draft.text.trim() ? 'highlight' : 'comment';
    if (!note) $('#draftTitle', dialog).textContent = draft.type === 'question' ? '提疑问' : '写笔记';
    const modified = note
      ? Object.keys(original).some(k => draft[k] !== original[k])
      : (draft.text.trim().length > 0 || draft.color !== original.color || draft.type !== original.type);
    if (modified) drafts.set(key, draft);
    else drafts.delete(key);
  }
  function dispose() {
    events.dispose();
    dialog.close();
    host.classList.remove('editing');
    host.hidden = true;
    host.replaceChildren();
  }
  function finish() {
    drafts.delete(key);
    dispose();
    close();
  }
  function cancel() {
    if (saving) return;
    if (!drafts.has(key)) return finish();
    prompt.hidden = false;
    $('[data-keep]', dialog).focus();
  }
  async function commit() {
    if (saving) return;
    track();
    if (draft.type !== 'highlight' && !draft.text.trim()) {
      status.textContent = '请输入批注内容';
      input.focus();
      return;
    }
    saving = true;
    prompt.hidden = true;
    for (const el of $$('input, button, textarea', dialog)) el.disabled = true;
    button.textContent = '保存中…';
    try {
      const saved = save({ ...draft, text: draft.text.trim() });
      if (!saved?.ok) throw Error('save');
      await saved.durable;
      drafts.delete(key);
      if (!dialog.isConnected) return;
      finish();
      toast(note ? '笔记修改已存本机' : '笔记已存本机', { type: 'ok' });
    } catch {
      saving = false;
      button.textContent = '重试保存';
      status.textContent = '未确认保存，请保留内容并检查存储状态。';
      for (const el of $$('input, button, textarea', dialog)) el.disabled = false;
    }
  }
  events.on(dialog, 'cancel', e => { e.preventDefault(); cancel(); });
  events.on(dialog, 'input', track);
  events.on(dialog, 'keydown', e => {
    if (!e.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
  });
  events.on(dialog, 'click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.color) {
      draft.color = b.dataset.color;
      if (quoteEl) quoteEl.className = 'hl-bar-' + draft.color;
      for (const choice of $$('[data-color]', dialog)) choice.setAttribute('aria-pressed', String(choice === b));
      track();
    }
    if (b === button) commit();
    if (b.hasAttribute('data-cancel')) cancel();
    if (b.hasAttribute('data-keep')) { prompt.hidden = true; input.focus(); }
    if (b.hasAttribute('data-drop')) finish();
  });
  events.on(window, 'beforeunload', e => {
    if (drafts.has(key)) { e.preventDefault(); e.returnValue = ''; }
  });
  dialog.showModal();
  if (rect && innerWidth > 560) {
    const h = dialog.offsetHeight, w = dialog.offsetWidth;
    const y = rect.bottom + 12 + h < innerHeight ? rect.bottom + 12 : rect.top - h - 12;
    dialog.style.left = Math.max(10, Math.min(innerWidth - w - 10, rect.left)) + 'px';
    dialog.style.top = Math.max(10, y) + 'px';
    dialog.style.margin = '0';
  }
  return dispose;
}
