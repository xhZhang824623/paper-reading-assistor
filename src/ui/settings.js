import { INBOX } from '../state/legacy-observer.js';
import { restorableNotes, restoreVariant } from '../state/legacy-inbox.js';
import { store, KEY_STATIC, KEY_V2, KEY_KEYS_V2, KEY_META_V2, PENDING } from '../state/store.js';
import { $, html, raw, render, toast, confirmDialog, download } from './dom.js';
import { listeners, mobileNavButton, sidebarExpandButton } from './controls.js';
import { PROVIDERS, EFFORTS, aiReady, testConnection, providerConfig } from '../ai/adapter.js';
import { AI_PROVIDERS, newPaper, uid } from '../state/schema.js';
import { exportJSON, mergeImport, rememberRecords, knowledgeMarkdown } from '../domain/export.js';
import { demoPaper } from '../data/demo-paper.js';
import { dbRecovery } from '../state/db.js';
import { applySettings } from '../main.js';
import { clearAllReviewDrafts } from './review-draft.js';
import { clearAllV4UiState } from './v4-state.js';

let unsub = null;
let events = null;

export function destroy() {
  events?.dispose();
  events = null;
  if (unsub) {
    unsub();
    unsub = null;
  }
}

function formatSyncStatus() {
  const isDropbox = store.storageMode === 'dropbox-local';
  if (store.syncStatus === 'error' && store.lastSaveError) {
    return `同步失败：${store.lastSaveError.message || '请检查本地服务是否运行'}`;
  }
  if (store.syncStatus === 'syncing') {
    return isDropbox ? '正在写入本地目录…' : '正在写入浏览器 IndexedDB…';
  }
  if (store.lastSyncedAt) {
    const t = new Date(store.lastSyncedAt).toLocaleString('zh-CN', { hour12: false });
    return `${isDropbox ? '本地目录已同步' : '仅在浏览器中保存'}（${t}）`;
  }
  return isDropbox ? '已连接本地目录（尚无新变更写入）· API Key 仅存本机浏览器' : '本机就绪 · API Key 仅存本机浏览器';
}

// A real dropdown of known models plus a "自定义" entry that reveals a text box.
function modelSelect(meta, attr, id, value, optional = false) {
  const known = meta.models.includes(value) || (optional && value === '');
  return html`<div class="stack" style="gap:4px"><select ${raw(attr)}="${id}" data-select-model>
    ${optional ? html`<option value="" ${value === '' ? 'selected' : ''}>（不单独设置，同上）</option>` : ''}
    ${meta.models.map(m => html`<option value="${m}" ${m === value ? 'selected' : ''}>${m}</option>`)}
    <option value="__custom__" ${!known ? 'selected' : ''}>自定义…</option>
  </select><input data-custom-model="${id}" value="${known ? '' : value}" placeholder="输入模型 id" ${known ? 'hidden' : ''}></div>`;
}

function providerPanel(s, id) {
  const meta = PROVIDERS[id];
  const cfg = s.settings.ai.providers[id];
  const isCurrent = s.settings.ai.provider === id;
  return html`<details class="block provider-panel" data-provider="${id}" ${isCurrent || cfg.apiKey ? 'open' : ''}>
    <summary>${meta.label} ${cfg.apiKey ? html`<span class="badge badge-ok">已填 Key</span>` : html`<span class="badge">未配置</span>`}${isCurrent ? html` <span class="badge badge-accent">当前使用</span>` : ''}</summary>
    <div class="form-grid" style="margin-top:8px">
      <div class="field full"><label>API Key</label><div class="row"><input type="password" data-key="${id}" value="${cfg.apiKey}" placeholder="${meta.keyPlaceholder}" style="flex:1" autocomplete="off"><button class="btn" type="button" data-toggle-key="${id}">显示</button></div></div>
      <div class="field"><label>模型（解释、提问、总结）</label>${modelSelect(meta, 'data-model', id, cfg.model)}</div>
      <div class="field"><label>翻译用的快速模型（可选）</label>${modelSelect(meta, 'data-fastmodel', id, cfg.fastModel || '', true)}</div>
      <div class="field full"><label>API 地址${id === 'anthropic' ? '（留空用官方）' : ''}</label><input data-baseurl="${id}" value="${cfg.baseUrl}" placeholder="${id === 'anthropic' ? 'https://api.anthropic.com' : cfg.baseUrl}"></div>
    </div>
    <div class="row"><button class="btn btn-sm" type="button" data-test="${id}">测试连接</button><span class="small muted" data-test-result="${id}"></span><span style="flex:1"></span><a class="small" href="${meta.docs}" target="_blank" rel="noopener">平台文档 ↗</a></div>
    <p class="hint" style="margin-top:6px">${meta.note}</p>
  </details>`;
}

export async function show(container) {
  destroy();
  const mountEvents = events = listeners();
  const s = store.state;
  const ai = s.settings.ai;
  const isDropbox = store.storageMode === 'dropbox-local';
  const rawDir = store.storageDataDir || 'data';
  const dirDisplay = rawDir.endsWith('/') ? rawDir : rawDir + '/';

  let storageLine = '';
  try { if (navigator.storage && navigator.storage.estimate) { const est = await navigator.storage.estimate(); storageLine = `浏览器已用约 ${(est.usage / 1048576).toFixed(1)} MB，配额约 ${(est.quota / 1073741824).toFixed(1)} GB`; } } catch {}
  if (events !== mountEvents) return;
  const jsonSize = (JSON.stringify(s).length / 1024).toFixed(0);

  render(container, html`<div class="page">
    <div class="page-head"><div class="page-title-group">${mobileNavButton()}${sidebarExpandButton()}<div><h1>设置</h1><p>${isDropbox ? `论文与阅读记录保存在本地目录。API Key 只保存在当前浏览器。` : '数据保存在当前浏览器的 IndexedDB 中。清除浏览器数据前，请先导出备份。'}</p></div></div></div>
    <div class="settings-grid">
      <section class="card"><h2>阅读</h2>
        <div class="form-grid">
          <div class="field"><label>正文字号</label><select id="setFont"><option value="small" ${s.settings.fontSize === 'small' ? 'selected' : ''}>小（15px）</option><option value="medium" ${s.settings.fontSize === 'medium' ? 'selected' : ''}>中（17px）</option><option value="large" ${s.settings.fontSize === 'large' ? 'selected' : ''}>大（19px）</option></select></div>
          <div class="field"><label>配色</label><select id="setTheme"><option value="light" ${s.settings.theme === 'light' ? 'selected' : ''}>清爽</option><option value="warm" ${s.settings.theme === 'warm' ? 'selected' : ''}>暖色</option><option value="dark" ${s.settings.theme === 'dark' ? 'selected' : ''}>深色（夜间护眼）</option></select></div>
          <div class="field full"><label>我的研究方向（会放进提示词，让解释更贴近）</label><input id="setResearch" value="${s.settings.research}" placeholder="例如：手术机器人、医学影像分割"></div>
          <div class="field full"><label class="checkbox"><input type="checkbox" id="setAutoVocab" ${s.settings.autoVocab ? 'checked' : ''}> 查过的单词自动进生词本（不自动排入复习；默认关闭，建议手动点「加入生词本」只收真正想记的词）</label></div>
          <div class="field full"><label>解释风格</label><select id="setLevel"><option value="novice" ${s.settings.readerLevel !== 'peer' ? 'selected' : ''}>面向非本领域读者：先类比和直观解释，再引入术语和公式</option><option value="peer" ${s.settings.readerLevel === 'peer' ? 'selected' : ''}>面向同领域研究者：直接用术语和公式，少类比</option></select></div>
        </div>
        <div class="hint">快捷键（阅读区有选区时）：<span class="kbd">T</span> 翻译 <span class="kbd">E</span> 解释 <span class="kbd">Q</span> 提问 <span class="kbd">H</span> 高亮 <span class="kbd">B</span> 笔记 · <span class="kbd">/</span> 聚焦提问框 · <span class="kbd">F</span> 专注模式 · <span class="kbd">Esc</span> 关闭</div>
      </section>

      <section class="card"><h2>AI（个人模式）</h2>
        <div class="note-banner" style="margin-bottom:12px">个人模式直接从浏览器调用各平台接口，API Key 只保存在这台电脑的浏览器里，绝不写入本地同步目录或服务器。只在自己的电脑上使用；不要在共用电脑上填写。每次调用按各平台计费。</div>
        <div class="form-grid">
          <div class="field"><label class="checkbox" style="margin-top:22px"><input type="checkbox" id="setAiEnabled" ${ai.enabled ? 'checked' : ''}> 启用 AI（翻译、解释、提问、复盘草稿）</label></div>
          <div class="field"><label>当前使用的平台</label><select id="setProvider">${AI_PROVIDERS.map(id => html`<option value="${id}" ${ai.provider === id ? 'selected' : ''}>${PROVIDERS[id].label}${ai.providers[id].apiKey ? '' : '（未填 Key）'}</option>`)}</select></div>
          <div class="field"><label>默认思考深度（仅 Anthropic 生效）</label><select id="setEffort">${EFFORTS.map(m => html`<option value="${m.id}" ${ai.effort === m.id ? 'selected' : ''}>${m.label}</option>`)}</select></div>
        </div>
        <label class="checkbox" style="margin:4px 0 10px"><input type="checkbox" id="setAttachPages" ${s.settings.attachPageImages ? 'checked' : ''}> 全文提问时附带每页截图（模型能看到图、表和公式；更慢更贵，17 页约三万 token；最多 30 页）</label>
        <div class="stack" id="providerPanels">${AI_PROVIDERS.map(id => providerPanel(s, id))}</div>
        <div class="row" style="margin-top:12px"><button class="btn btn-primary" id="saveAi">保存 AI 设置</button><span class="small muted" id="aiStatus">${aiReady(s.settings) ? `当前：${PROVIDERS[ai.provider].label} · ${providerConfig(s.settings).model}` : '当前未启用或当前平台没有 Key'}</span></div>
        <p class="hint" style="margin-top:10px">每个平台的 Key、模型、地址分别保存，切换「当前使用的平台」即可换用。每条回答都会记录用的是哪个平台和模型。按论文可以在论文信息里勾选「不发送给 AI」。</p>
      </section>

      <section class="card"><h2>数据</h2>
        <dl class="kv">
          <dt>存储模式</dt>
          <dd style="overflow-wrap:anywhere">${isDropbox ? `Dropbox 本地目录同步（${dirDisplay}）` : '浏览器 IndexedDB'}</dd>
          <dt>最近同步状态</dt>
          <dd id="syncStatusText" aria-live="polite">${formatSyncStatus()}</dd>
          <dt>记录大小</dt>
          <dd>${jsonSize} KB（不含 PDF）</dd>
          ${storageLine ? html`<dt>浏览器存储</dt><dd>${storageLine}</dd>` : ''}
          <dt>论文 / 笔记 / 记录</dt>
          <dd>${s.papers.length} / ${s.notes.length} / ${s.events.length}</dd>
        </dl>
        <div class="row" style="margin-top:12px;flex-wrap:wrap">
          ${isDropbox ? html`<button class="btn btn-primary" type="button" id="reloadLocalDir">立即从本地目录重新加载</button>` : ''}
          <button class="btn" id="exportRecovery">导出上次未确认的操作</button>
          <button class="btn" id="exportConflicts" ${s.syncConflicts?.length ? '' : 'hidden'}>导出冲突记录</button>
          <button class="btn" id="exportJson">导出全部记录（JSON）</button>
          <button class="btn" id="importJson">从备份恢复…</button>
          <button class="btn" id="exportKnowledge">导出知识（Markdown）</button>
        </div>
        ${store._staticBase && !isDropbox ? html`<div class="row" style="margin:12px 0">
          <button id="oldBackup" class="btn">找回旧页批注</button>
          <input type="file" id="oldBackupFile" accept="application/json,.json" hidden>
          <span class="hint">请先从每个旧页分别导出 JSON，再逐份选择。仅补入已匹配论文的批注，同条差异保留供核对。</span>
        </div>` : ''}
        <div id="legacyPanel"></div>
        <input type="file" id="importFile" accept="application/json,.json" hidden>
        ${isDropbox ? html`<p class="hint">此处显示本地目录的读写状态。请在 Dropbox 客户端确认两台电脑同步完成后再重新加载，避免同时编辑。</p>` : ''}
        <p class="hint">${store.staticLibrary ? 'JSON 仅包含已保存的记录，不含未保存的编辑。保存失败时请先复制未保存的内容。' : 'JSON 备份包含阅读记录。'}备份不含 API Key 和 PDF。恢复时只添加缺少的记录，已有内容保持不变。可重新导入同一份 PDF 关联论文。</p>
        <div class="row" style="margin-top:12px">${s.papers.some(p => p.demo) ? html`<button class="btn" id="removeDemo">删除教学示例</button>` : html`<button class="btn" id="restoreDemo">恢复教学示例</button>`}<button class="btn btn-danger" id="wipeAll">${isDropbox ? '清除浏览器缓存和密钥…' : '清空本机全部数据…'}</button></div>
      </section>

      <section class="card"><h2>Notion 归档</h2>
        <p class="muted small">当前版本不自动写入 Notion。复盘页的「复制并打开 Notion」可以直接粘贴到现有页面：</p>
        <div class="row" style="margin-top:8px"><a class="btn btn-sm" href="https://app.notion.com/p/3f709d6e364e812a9181c4dcd9fb4da0" target="_blank" rel="noopener">Paper Reading ↗</a><a class="btn btn-sm" href="https://app.notion.com/p/9a416214ae5249f4aa039f8843951733" target="_blank" rel="noopener">Concept Library ↗</a><a class="btn btn-sm" href="https://app.notion.com/p/83d6e57c331244e483ddc871402518a6" target="_blank" rel="noopener">Academic English Bank ↗</a></div>
      </section>

      <section class="card"><h2>关于这个版本</h2>
        <dl class="kv"><dt>版本</dt><dd>0.2 个人版</dd><dt>真实的</dt><dd>PDF 导入与去重、PDF.js 划词与高亮、文本片段标注、阅读会话、笔记、知识条目（概念 / 生词 / 表达）与间隔复习、全文翻译（本地缓存）、截图提问、复盘与导出、从旧版迁移、Dropbox 本地目录同步（data/）与 IndexedDB 大容量存储、多平台 AI 调用（Anthropic / DeepSeek / OpenAI 兼容）</dd><dt>没有的</dt><dd>登录、外部云服务器同步、Notion 自动写入、OCR</dd></dl>
      </section>
    </div>
  </div>`);

  // Replace just the conflict list. Keep unsubmitted settings and focus.
  const panel = $('#legacyPanel',container);
  let serial = 0;
  async function refreshConflicts() {
    const token = ++serial;
    let snapshot;
    try { snapshot = await store.latestSnapshot(); }
    catch { if (panel.isConnected) panel.textContent = '未读到最新记录，请核对保存状态'; return; }
    if (token !== serial || !panel.isConnected) return;
    const conflicts = snapshot.syncConflicts || [];
    $('#exportConflicts',container).hidden = !conflicts.length;
    const count = conflicts.length;
    const texts = new Map(snapshot.notes.map(n => [n.id,n.text || '高亮']));
    render(panel, html`<p class="hint">冲突记录 ${count} 条 · 笔记 ${snapshot.notes.length} 条</p>
      ${restorableNotes(snapshot).map(x => html`<details class="legacy-conflict">
          <summary>旧版笔记冲突 · ${(x.oldPage || x.before).quote || '无摘录'}</summary>
          <p>当前内容 · ${texts.get((x.oldPage || x.before).id) || '已删除'}</p>
          <p>${x.oldPage ? '旧页内容' : '旧页删除前'} · ${(x.oldPage || x.before).text || '高亮'}</p>
          <button class="btn" data-recover-legacy="${conflicts.indexOf(x)}">恢复为独立笔记</button>
        </details>`)}`);
    for (const button of panel.querySelectorAll('[data-recover-legacy]')) {
      const selection = conflicts[Number(button.dataset.recoverLegacy)];
      button.onclick = async () => {
        button.disabled = true;
        let added;
        try {
          await store.commit(draft => { added = restoreVariant(draft, selection, uid()); }, undefined, {});
          toast(added ? '已恢复为独立笔记，原记录保留' : '此版本已恢复，未重复添加');
        } catch {
          toast('未能确认恢复结果，请导出冲突记录后核对', {type:'error'});
        }
        await refreshConflicts();
      };
    }
  }
  refreshConflicts();
  unsub = store.subscribe(type => {
    if (type === 'legacy-updated' || type === 'sync') refreshConflicts();
    if (type === 'save' || type === 'sync' || type === 'save-failed') {
      const el = $('#syncStatusText', container);
      if (el) el.textContent = formatSyncStatus();
    }
  });

  const page = $('.page', container);

  // Recovery can refresh state while the controls still show older values.
  for (const [selector, setting] of Object.entries({
    setFont: 'fontSize', setTheme: 'theme', setResearch: 'research',
    setLevel: 'readerLevel', setAutoVocab: 'autoVocab',
  })) {
    const input = $('#' + selector);
    const value = () => input.type === 'checkbox' ? input.checked : input.value.trim();
    let shown = value();
    input.onchange = () => {
      const next = value();
      if (next === shown) return;
      const before = shown;
      s.settings[setting] = shown = next;
      store.save({ setting, before });
      applySettings();
    };
  }

  const readModel = sel => { const el = $(sel); if (!el) return ''; if (el.value !== '__custom__') return el.value.trim(); const custom = el.parentElement.querySelector('[data-custom-model]'); return custom ? custom.value.trim() : ''; };
  mountEvents.on(page, 'change', e => {
    const sel = e.target.closest('[data-select-model]');
    if (!sel) return;
    const custom = sel.parentElement.querySelector('[data-custom-model]');
    if (custom) { custom.hidden = sel.value !== '__custom__'; if (sel.value === '__custom__') custom.focus(); }
  });
  const readAiForm = () => {
    ai.enabled = $('#setAiEnabled').checked;
    s.settings.attachPageImages = $('#setAttachPages').checked;
    ai.provider = $('#setProvider').value;
    ai.effort = $('#setEffort').value;
    for (const id of AI_PROVIDERS) {
      const input = $(`[data-key="${id}"]`);
      if (input.value !== input.defaultValue) ai.providers[id].apiKey = input.value.trim();
      ai.providers[id].model = readModel(`[data-model="${id}"]`);
      ai.providers[id].fastModel = readModel(`[data-fastmodel="${id}"]`);
      ai.providers[id].baseUrl = $(`[data-baseurl="${id}"]`).value.trim();
    }
  };
  $('#saveAi').onclick = async () => {
    readAiForm();
    const r = store.save();
    if (!r.ok) return;
    try { await r.durable; } catch { return; }
    if (events !== mountEvents) return;
    toast(aiReady(s.settings) ? `AI 已启用：${PROVIDERS[ai.provider].label} · ${providerConfig(s.settings).model}` : 'AI 设置已存本机（当前未启用或没有 Key）', { type: 'ok' });
    const top = container.scrollTop;
    show(container).then(() => { if (container.isConnected) container.scrollTop = top; });
  };
  mountEvents.on(page, 'click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.toggleKey) { const i = $(`[data-key="${b.dataset.toggleKey}"]`); i.type = i.type === 'password' ? 'text' : 'password'; b.textContent = i.type === 'password' ? '显示' : '隐藏'; }
    if (b.dataset.test) {
      const id = b.dataset.test;
      readAiForm(); store.save();
      const out = $(`[data-test-result="${id}"]`);
      out.textContent = '正在连接…'; b.disabled = true;
      const r = await testConnection(s.settings, id);
      b.disabled = false;
      out.textContent = r.ok ? `连接正常 · ${r.model} · ${r.latencyMs} ms · 回复：${(r.text || '').slice(0, 30)}` : `失败：${r.error}`;
      out.className = 'small ' + (r.ok ? 'strong' : 'muted');
    }
  });

  const reloadBtn = $('#reloadLocalDir');
  if (reloadBtn) {
    reloadBtn.onclick = async () => {
      reloadBtn.disabled = true;
      reloadBtn.textContent = '正在重新加载…';
      const r = await store.reloadFromLocalDir();
      if (!r.ok) {
        reloadBtn.disabled = false;
        reloadBtn.textContent = '立即从本地目录重新加载';
        toast('从本地目录重新加载失败：' + (r.error && r.error.message ? r.error.message : '请检查 serve.py 是否运行'), { type: 'error' });
        const el = $('#syncStatusText', container);
        if (el) el.textContent = formatSyncStatus();
        return;
      }
      if (r.empty) {
        reloadBtn.disabled = false;
        reloadBtn.textContent = '立即从本地目录重新加载';
        toast('本地目录中尚无已保存的 state.json');
        return;
      }
      toast(`已从本地目录重新加载：论文 ${store.state.papers.length} 篇，笔记 ${store.state.notes.length} 条，记录 ${store.state.events.length} 条`, { type: 'ok' });
    };
  }

  $('#exportRecovery').onclick = async () => {
    const recovery = await dbRecovery();
    if (recovery) download(JSON.stringify(recovery, null, 2), 'recovery.json', 'application/json');
    else toast('暂无未确认操作副本');
  };
  const oldFile = $('#oldBackupFile',container);
  if (oldFile) {
    $('#oldBackup',container).onclick = () => oldFile.click();
    oldFile.onchange = async () => {
      const file = oldFile.files[0];
      oldFile.value = '';
      if (!file) return;
      try {
        const {added,variants,unchanged} = await store.recoverOldNotes(JSON.parse(await file.text()));
        await refreshConflicts();
        toast(`旧页批注已核对。新增 ${added} 条，待核对 ${variants} 条，相同或已恢复跳过 ${unchanged} 条。`, {type:'ok'});
      } catch (err) {
        toast('未确认恢复结果。请保留每份原件。' + err.message, {type:'error'});
      }
    };
  }
  const seen = rememberRecords(s);
  async function exportLatest(conflictsOnly) {
    try {
      const latest = await store.latestSnapshot();
      rememberRecords(latest, seen);
      if (store.staticLibrary && store.lastSaveError) {
        toast('保存失败。本次导出仅含已保存的记录，不含未保存的编辑。请另行复制未保存的内容。', {type:'error', sticky:true});
      }
      if (conflictsOnly) download(JSON.stringify(latest.syncConflicts || [], null, 2), 'conflicts.json', 'application/json');
      else download(exportJSON(latest), 'paper-reading-backup-' + new Date().toISOString().slice(0, 10) + '.json', 'application/json');
    } catch {
      toast('无法确认最新记录，请检查保存状态后再导出', {type:'error'});
    }
  }
  $('#exportConflicts').onclick = () => exportLatest(true);
  $('#exportJson').onclick = () => exportLatest(false);
  $('#exportKnowledge').onclick = () => download(knowledgeMarkdown(s), 'knowledge.md', 'text/markdown');
  $('#importJson').onclick = () => $('#importFile').click();
  $('#importFile').onchange = async e => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      let added;
      if (store.staticLibrary) {
        // The tab's settings form may predate a different tab's PDF import.
        // Add only missing rows to the live graph in the file transaction.
        await store.commit(draft => {
          const result = mergeImport(draft, parsed, seen);
          Object.assign(draft, result.state);
          added = result.added;
        }, undefined, { files: { checkLinks: true } });
      } else {
        const result = mergeImport(s, parsed);
        const r = store.replace(result.state);
        if (!r.ok) return;
        await r.durable;
        added = result.added;
      }
      toast(`已恢复：论文 ${added.papers}，笔记 ${added.notes}，记录 ${added.events}，知识 ${added.knowledge}`, { type: 'ok', sticky: true });
      if (events === mountEvents) show(container);
    } catch (err) { toast('恢复失败：' + (err.message || '文件无法读取'), { type: 'error' }); }
  };
  const removeDemo = $('#removeDemo');
  if (removeDemo) removeDemo.onclick = async () => {
    const { deletePaperFlow } = await import('./paper-edit.js');
    const demo = s.papers.find(p => p.demo);
    if (demo && await deletePaperFlow(demo.id) && events === mountEvents) show(container);
  };
  const restoreDemo = $('#restoreDemo');
  if (restoreDemo) restoreDemo.onclick = () => { s.papers.push(newPaper(demoPaper())); s.settings.demoDismissed = false; store.save(); if (events === mountEvents) show(container); };
  $('#wipeAll').onclick = async () => {
    const message = isDropbox
      ? `会清除这台浏览器中的本地缓存与 API Key（不会删除项目 ${dirDisplay} 目录中已同步的数据；如需彻底清空同步数据请手动清理 ${dirDisplay} 目录）。`
      : '会删除这个浏览器里保存的所有论文记录、笔记和设置。PDF 文件也会被移除。建议先导出备份。';
    if (!await confirmDialog({ title: '清空本机全部数据？', message, confirmText: '全部清空', danger: true })) return;
    await store.flush();
    try {
      localStorage.removeItem(KEY_STATIC);
      localStorage.removeItem(KEY_V2);
      localStorage.removeItem(KEY_KEYS_V2);
      localStorage.removeItem(KEY_META_V2);
      clearAllReviewDrafts();
      clearAllV4UiState();
      for (const key of Object.keys(localStorage)) if (key.startsWith(PENDING) || key.startsWith(INBOX)) localStorage.removeItem(key);
    } catch {}
    try { indexedDB.deleteDatabase('paper-reading-files'); } catch {}
    location.hash = '#/home';
    location.reload();
  };
}
