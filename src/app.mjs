import {
  MODALITIES,
  COLOR_PALETTE,
  getModalityInfo,
  getParameterSummaryPairs,
  getDisplayTitle,
  emptyParameters
} from './core/models.mjs';
import { analyzePromptText } from './core/analyzer.mjs';
import {
  buildObsidianBackupZipBytes,
  buildRecipePackBytes,
  parseRecipePackBytes
} from './core/archive.mjs';
import {
  VaultDB,
  generateImageThumbnail,
  generateVideoThumbnail,
  createStarterItems
} from './core/db.mjs';

const db = new VaultDB();
const state = {
  activeTab: 'gallery',
  items: [],
  categories: [],
  curatedPrompts: [],
  siteMeta: null,
  searchText: '',
  selectedModality: null,
  activeCategoryId: null,
  isListLayout: false,
  mediaObjectUrls: new Map(), // mediaId -> { thumbUrl, origUrl }
  toastTimer: null,
  isBusyExporting: false
};

const SEEDED_KEY = 'shici_pwa_seeded_v1';

// ==================== 工具函数 ====================

function escHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(sec) {
  const total = Math.max(0, Math.round(Number(sec || 0)));
  if (!total) return '';
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function hexAlpha(hex, alpha = 0.16) {
  const clean = String(hex || '#2563EB').replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) || 37;
  const g = parseInt(clean.slice(2, 4), 16) || 99;
  const b = parseInt(clean.slice(4, 6), 16) || 235;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function isStandaloneMode() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退至 execCommand
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}

function showToast(message, { style = 'success', undoLabel = null, onUndo = null } = {}) {
  const host = document.getElementById('toast-host');
  clearTimeout(state.toastTimer);

  const iconMap = {
    success: '<span style="color:#22c55e">✓</span>',
    info: '<span style="color:#60a5fa">●</span>',
    warning: '<span style="color:#f59e0b">!</span>',
    error: '<span style="color:#ef4444">✕</span>'
  };

  host.innerHTML = `
    <div class="toast-pill">
      ${iconMap[style] || iconMap.success}
      <span>${escHtml(message)}</span>
      ${onUndo ? `<button id="toast-undo-btn" class="toast-undo" type="button">${escHtml(undoLabel || '撤回')}</button>` : ''}
    </div>
  `;

  if (onUndo) {
    document.getElementById('toast-undo-btn')?.addEventListener('click', async () => {
      clearTimeout(state.toastTimer);
      host.innerHTML = '';
      await onUndo();
    });
  }

  const duration = onUndo ? 4000 : 2200;
  state.toastTimer = setTimeout(() => {
    host.innerHTML = '';
  }, duration);
}

async function ensureMediaUrl(mediaId, preferOriginal = false) {
  const cached = state.mediaObjectUrls.get(mediaId);
  if (cached) {
    if (preferOriginal && cached.origUrl) return cached.origUrl;
    if (!preferOriginal && (cached.thumbUrl || cached.origUrl)) return cached.thumbUrl || cached.origUrl;
  }
  const rec = await db.getMedia(mediaId);
  if (!rec) return null;
  const entry = cached || {};
  if (rec.thumbBlob && !entry.thumbUrl) {
    entry.thumbUrl = URL.createObjectURL(rec.thumbBlob);
  }
  if (rec.blob && !entry.origUrl) {
    entry.origUrl = URL.createObjectURL(rec.blob);
  }
  state.mediaObjectUrls.set(mediaId, entry);
  return preferOriginal ? (entry.origUrl || entry.thumbUrl) : (entry.thumbUrl || entry.origUrl);
}

async function readMediaBytes(mediaId) {
  const rec = await db.getMedia(mediaId);
  if (!rec || !rec.blob) return null;
  return new Uint8Array(await rec.blob.arrayBuffer());
}

async function shareOrDownloadFile(fileName, bytes, mimeType = 'application/zip') {
  const blob = new Blob([bytes], { type: mimeType });
  const file = new File([blob], fileName, { type: mimeType });

  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: fileName });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ==================== 数据加载与初始化 ====================

async function reloadData() {
  state.categories = await db.getAllCategories();
  state.items = await db.getAllItems();
  renderCurrentView();
  updateInboxBadge();
}

async function fetchDailyCuratedData() {
  try {
    const [curRes, metaRes] = await Promise.all([
      fetch('./data/curated-prompts.json'),
      fetch('./data/site-meta.json')
    ]);
    if (curRes.ok) {
      const data = await curRes.json();
      state.curatedPrompts = Array.isArray(data.items) ? data.items : [];
    }
    if (metaRes.ok) {
      state.siteMeta = await metaRes.json();
    }
    if (state.activeTab === 'collections') renderCollections();
  } catch {
    // 离线状态静默忽略
  }
}

function updateInboxBadge() {
  const count = state.items.filter(i => i.isInInbox).length;
  const badge = document.getElementById('inbox-badge');
  badge.textContent = String(count);
  badge.classList.toggle('hidden', count === 0);
}

function switchTab(tab) {
  state.activeTab = tab;
  document.getElementById('view-gallery').classList.toggle('hidden', tab !== 'gallery');
  document.getElementById('view-inbox').classList.toggle('hidden', tab !== 'inbox');
  document.getElementById('view-collections').classList.toggle('hidden', tab !== 'collections');
  document.getElementById('btn-fab-new').classList.toggle('hidden', tab !== 'gallery');

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  renderCurrentView();
}

function renderCurrentView() {
  if (state.activeTab === 'gallery') renderGallery();
  else if (state.activeTab === 'inbox') renderInbox();
  else renderCollections();
}

// ==================== Tab 1: 画廊 ====================

function getCategoryMap() {
  return new Map(state.categories.map(c => [c.id, c]));
}

function renderGallery() {
  const catMap = getCategoryMap();
  const galleryItems = state.items.filter(i => !i.isInInbox);

  // 此刻没用的不出现：只显示当前库里实际有内容的模态，仅 1 种时隐藏整栏
  const existingMods = new Set(galleryItems.map(i => i.modality));
  const availableMods = MODALITIES.filter(m => existingMods.has(m.id));
  if (state.selectedModality && !existingMods.has(state.selectedModality)) {
    state.selectedModality = null;
  }

  const modBar = document.getElementById('gallery-modality-bar');
  if (availableMods.length <= 1) {
    modBar.classList.add('hidden');
  } else {
    modBar.classList.remove('hidden');
    modBar.innerHTML = `
      <button class="chip ${!state.selectedModality ? 'active' : ''}" data-mod="">全部</button>
      ${availableMods.map(m => `
        <button class="chip ${state.selectedModality === m.id ? 'active' : ''}" data-mod="${m.id}">${escHtml(m.displayName)}</button>
      `).join('')}
    `;
    modBar.querySelectorAll('.chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const mod = btn.dataset.mod || null;
        state.selectedModality = state.selectedModality === mod ? null : mod;
        renderGallery();
      });
    });
  }

  // 活动分类筛选提示条
  const activeCatBar = document.getElementById('gallery-active-category-bar');
  const activeCat = state.activeCategoryId ? catMap.get(state.activeCategoryId) : null;
  if (activeCat) {
    activeCatBar.classList.remove('hidden');
    activeCatBar.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;">
        <span class="tag-pill" style="background:${hexAlpha(activeCat.colorHex)};color:${activeCat.colorHex};"># ${escHtml(activeCat.name)}</span>
        <span style="font-size:12px;color:var(--text-secondary);">筛选中</span>
      </div>
      <button id="btn-clear-cat-filter" class="text-btn" style="font-size:13px;" type="button">取消筛选</button>
    `;
    document.getElementById('btn-clear-cat-filter')?.addEventListener('click', () => {
      state.activeCategoryId = null;
      renderGallery();
    });
  } else {
    activeCatBar.classList.add('hidden');
  }

  // 过滤
  const q = state.searchText.trim().toLowerCase();
  const hasFilter = Boolean(q || state.selectedModality || activeCat);
  const filtered = galleryItems.filter(item => {
    if (state.selectedModality && item.modality !== state.selectedModality) return false;
    if (activeCat && !(item.categoryIds || []).includes(activeCat.id)) return false;
    if (!q) return true;
    const catNames = (item.categoryIds || []).map(id => catMap.get(id)?.name || '').join(' ');
    const hay = [
      item.title,
      item.positivePrompt,
      item.negativePrompt,
      item.modelTag,
      item.notes,
      item.sourceAuthor,
      JSON.stringify(item.parameters || {}),
      getModalityInfo(item.modality).displayName,
      catNames
    ].join(' ').toLowerCase();
    return hay.includes(q);
  });

  const toggleBtn = document.getElementById('btn-toggle-layout');
  toggleBtn.classList.toggle('hidden', galleryItems.length === 0);
  toggleBtn.textContent = state.isListLayout ? '画廊' : '列表';

  const container = document.getElementById('gallery-content');
  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div style="font-size:36px;">${hasFilter ? '⌕' : '✦'}</div>
        <div style="font-size:14px;font-weight:600;">${hasFilter ? '当前筛选条件下没有找到配方' : '画廊还是空的，记下你的第一条好提示词吧'}</div>
        <button id="btn-empty-action" class="btn-primary" type="button" style="border-radius:999px;padding:10px 20px;">
          ${hasFilter ? '重置全部筛选' : '+ 记下第一条配方'}
        </button>
      </div>
    `;
    document.getElementById('btn-empty-action')?.addEventListener('click', () => {
      if (hasFilter) {
        state.searchText = '';
        state.selectedModality = null;
        state.activeCategoryId = null;
        document.getElementById('gallery-search').value = '';
        document.getElementById('gallery-search-clear').classList.add('hidden');
        renderGallery();
      } else {
        openEditorModal(null);
      }
    });
    return;
  }

  if (state.isListLayout) {
    container.innerHTML = `<div class="list-stack">${filtered.map(item => renderListRowHtml(item, catMap)).join('')}</div>`;
  } else {
    const left = filtered.filter((_, idx) => idx % 2 === 0);
    const right = filtered.filter((_, idx) => idx % 2 === 1);
    container.innerHTML = `
      <div class="masonry-grid">
        <div class="masonry-col">${left.map(item => renderMasonryCardHtml(item, catMap)).join('')}</div>
        <div class="masonry-col">${right.map(item => renderMasonryCardHtml(item, catMap)).join('')}</div>
      </div>
    `;
  }

  bindCardEvents(container);
  hydrateMediaImages(container);
}

function renderMasonryCardHtml(item, catMap) {
  const mod = getModalityInfo(item.modality);
  const cover = (item.attachments || []).find(a => a.kind === 'image' || a.kind === 'video');
  const firstCat = (item.categoryIds || []).map(id => catMap.get(id)?.name).find(Boolean);
  const subLabel = item.modelTag || (firstCat ? `# ${firstCat}` : '本机配方');
  const hasPrompt = Boolean((item.positivePrompt || '').trim());

  let coverHtml = '';
  if (cover) {
    const mediaCount = (item.attachments || []).length;
    const badgeText = cover.kind === 'video'
      ? `▶ ${formatDuration(cover.durationSeconds) || '视频'}`
      : (mediaCount > 1 ? `1/${mediaCount}` : '');
    coverHtml = `
      <div class="card-cover">
        <img data-media-thumb="${escHtml(cover.id)}" alt="${escHtml(getDisplayTitle(item))}" style="min-height:110px;" />
        ${badgeText ? `<span class="video-badge">${escHtml(badgeText)}</span>` : ''}
      </div>
    `;
  } else if (item.modality === 'ai_audio') {
    coverHtml = `
      <div class="card-audio-cover">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;font-weight:700;margin-bottom:6px;">
          <span>♫ AI 音乐</span>
          ${item.parameters?.bpm ? `<span>${escHtml(item.parameters.bpm)} BPM</span>` : ''}
        </div>
        <div style="font-size:12px;color:var(--text-secondary);font-family:ui-monospace,monospace;">
          ${escHtml((item.parameters?.musicStyleBox || item.positivePrompt || '').slice(0, 72))}
        </div>
      </div>
    `;
  } else {
    coverHtml = `<div class="card-excerpt">${escHtml(item.positivePrompt || '')}</div>`;
  }

  return `
    <article class="card" data-open-id="${escHtml(item.id)}">
      ${coverHtml}
      <div class="card-meta">
        <div class="card-mod-line">${escHtml(mod.displayName)}</div>
        <div class="card-title">${escHtml(getDisplayTitle(item))}</div>
        <div class="card-foot">
          <span class="card-sub">${escHtml(subLabel)}</span>
          ${hasPrompt ? `<button class="copy-btn" data-copy-id="${escHtml(item.id)}" type="button">复制</button>` : ''}
        </div>
      </div>
    </article>
  `;
}

function renderListRowHtml(item, catMap) {
  const mod = getModalityInfo(item.modality);
  const cover = (item.attachments || []).find(a => a.kind === 'image' || a.kind === 'video');
  const hasPrompt = Boolean((item.positivePrompt || '').trim());
  const firstCat = (item.categoryIds || []).map(id => catMap.get(id)?.name).find(Boolean);

  return `
    <article class="card list-card" data-open-id="${escHtml(item.id)}">
      ${cover
        ? `<img class="list-thumb" data-media-thumb="${escHtml(cover.id)}" alt="" />`
        : `<div class="list-thumb">${item.modality === 'ai_video' ? '▶' : (item.modality === 'ai_audio' ? '♫' : '✦')}</div>`
      }
      <div class="list-info">
        <div class="card-mod-line">${escHtml(mod.displayName)}${item.modelTag ? ` · ${escHtml(item.modelTag)}` : (firstCat ? ` · # ${escHtml(firstCat)}` : '')}</div>
        <div class="card-title" style="-webkit-line-clamp:1;">${escHtml(getDisplayTitle(item))}</div>
        ${hasPrompt ? `<div class="card-sub">${escHtml(item.positivePrompt)}</div>` : ''}
      </div>
      ${hasPrompt ? `<button class="copy-btn" data-copy-id="${escHtml(item.id)}" type="button">复制</button>` : ''}
    </article>
  `;
}

function bindCardEvents(container) {
  container.querySelectorAll('[data-copy-id]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const item = state.items.find(x => x.id === btn.dataset.copyId);
      if (!item) return;
      await copyText(item.positivePrompt || '');
      btn.classList.add('copied');
      btn.textContent = '已复制 ✓';
      showToast(`已复制「${getDisplayTitle(item)}」`);
      setTimeout(() => {
        btn.classList.remove('copied');
        btn.textContent = '复制';
      }, 1400);
    });
  });

  container.querySelectorAll('[data-open-id]').forEach(card => {
    card.addEventListener('click', () => {
      const item = state.items.find(x => x.id === card.dataset.openId);
      if (item) openDetailModal(item);
    });
  });
}

function hydrateMediaImages(root) {
  root.querySelectorAll('img[data-media-thumb]').forEach(async img => {
    const url = await ensureMediaUrl(img.dataset.mediaThumb, false);
    if (url) img.src = url;
  });
  root.querySelectorAll('img[data-media-orig]').forEach(async img => {
    const url = await ensureMediaUrl(img.dataset.mediaOrig, true);
    if (url) img.src = url;
  });
}

// ==================== Tab 2: 收件箱 ====================

function renderInbox() {
  const inboxItems = state.items.filter(i => i.isInInbox);
  const archiveAllBtn = document.getElementById('btn-archive-all');
  archiveAllBtn.classList.toggle('hidden', inboxItems.length < 2);

  const container = document.getElementById('inbox-content');
  if (inboxItems.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div style="font-size:38px;">📥</div>
        <div style="font-size:15px;font-weight:700;color:var(--text);">收件箱已整理完毕</div>
        <div style="font-size:13px;max-width:300px;">赶时间没选分类的灵感都会先收在这里，空闲时点一下标签就能 1 秒归档入画廊。</div>
      </div>
    `;
    return;
  }

  const recentCats = [...state.categories].sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')));

  container.innerHTML = inboxItems.map(item => {
    const mod = getModalityInfo(item.modality);
    const cover = (item.attachments || []).find(a => a.kind === 'image' || a.kind === 'video');
    const suggestedNames = analyzePromptText(item.positivePrompt, {
      hasVideo: (item.attachments || []).some(a => a.kind === 'video'),
      hasAudio: (item.attachments || []).some(a => a.kind === 'audio'),
      hasImage: (item.attachments || []).some(a => a.kind === 'image'),
      availableCategoryNames: recentCats.map(c => c.name)
    }).suggestedCategoryNames;

    const topCats = suggestedNames.map(n => recentCats.find(c => c.name === n)).filter(Boolean);
    const topIds = new Set(topCats.map(c => c.id));
    const orderedCats = [...topCats, ...recentCats.filter(c => !topIds.has(c.id))].slice(0, 8);

    return `
      <div class="inbox-card">
        <div style="display:flex;gap:12px;cursor:pointer;" data-open-id="${escHtml(item.id)}">
          ${cover ? `<img class="list-thumb" data-media-thumb="${escHtml(cover.id)}" alt="" />` : ''}
          <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
            <div class="card-mod-line">${escHtml(mod.displayName)}</div>
            <div class="card-title" style="-webkit-line-clamp:1;">${escHtml(getDisplayTitle(item))}</div>
            ${item.positivePrompt ? `<div class="card-sub" style="font-family:ui-monospace,monospace;">${escHtml(item.positivePrompt)}</div>` : ''}
          </div>
        </div>
        <div style="border-top:1px solid var(--border);padding-top:10px;display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:12px;color:var(--text-secondary);">点一下归档到画廊：</span>
            <button class="text-btn danger" style="font-size:12px;min-height:28px;" data-inbox-delete="${escHtml(item.id)}" type="button">删除</button>
          </div>
          <div class="chip-scroll" style="padding:0;">
            <button class="chip active" style="padding:6px 12px;font-size:12px;" data-inbox-archive="${escHtml(item.id)}" data-cat-id="" type="button">直接进画廊</button>
            ${orderedCats.map(cat => `
              <button class="tag-pill" style="background:${hexAlpha(cat.colorHex)};color:${cat.colorHex};" data-inbox-archive="${escHtml(item.id)}" data-cat-id="${escHtml(cat.id)}" type="button"># ${escHtml(cat.name)}</button>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-open-id]').forEach(el => {
    el.addEventListener('click', () => {
      const item = state.items.find(x => x.id === el.dataset.openId);
      if (item) openDetailModal(item);
    });
  });

  container.querySelectorAll('[data-inbox-archive]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const item = state.items.find(x => x.id === btn.dataset.inboxArchive);
      if (!item) return;
      const catId = btn.dataset.catId || null;
      const prevCats = [...(item.categoryIds || [])];

      if (catId && !prevCats.includes(catId)) {
        item.categoryIds = [...prevCats, catId];
        const cat = state.categories.find(c => c.id === catId);
        if (cat) {
          cat.lastUsedAt = new Date().toISOString();
          await db.putCategory(cat);
        }
      }
      item.isInInbox = false;
      item.updatedAt = new Date().toISOString();
      await db.putItem(item);
      await reloadData();

      const catName = catId ? state.categories.find(c => c.id === catId)?.name : null;
      showToast(catName ? `已归入「# ${catName}」` : '已移入画廊', {
        onUndo: async () => {
          item.isInInbox = true;
          item.categoryIds = prevCats;
          item.updatedAt = new Date().toISOString();
          await db.putItem(item);
          await reloadData();
        }
      });
    });
  });

  container.querySelectorAll('[data-inbox-delete]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const item = state.items.find(x => x.id === btn.dataset.inboxDelete);
      if (!item) return;
      if (!window.confirm(`确定删除「${getDisplayTitle(item)}」吗？（含本机原图/视频）`)) return;
      await deleteItemCompletely(item);
      showToast('已删除该条待整理灵感', { style: 'info' });
    });
  });

  hydrateMediaImages(container);
}

// ==================== Tab 3: 分类库 + 每日精选 + 备份 ====================

async function renderCollections() {
  const container = document.getElementById('collections-content');
  const mediaMeta = await db.getAllMediaMeta();
  const totalBytes = mediaMeta.reduce((s, m) => s + (m.fileSizeBytes || 0), 0);

  const countByCat = new Map();
  for (const item of state.items) {
    if (item.isInInbox) continue;
    for (const cid of item.categoryIds || []) {
      countByCat.set(cid, (countByCat.get(cid) || 0) + 1);
    }
  }

  const updateDateText = state.siteMeta?.updatedAtBeijing || '每日自动更新';
  const showInstallHint = !isStandaloneMode();

  container.innerHTML = `
    <!-- 1. 高频核心置顶：我的分类 -->
    <div>
      <div class="group-header">
        <span>我的分类</span>
        <button id="btn-add-category" class="text-btn" style="font-size:13px;min-height:28px;" type="button">+ 新增分类</button>
      </div>
      <div class="group-card">
        ${state.categories.map(cat => `
          <div class="list-item-row" data-filter-cat="${escHtml(cat.id)}">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;">
              <span style="width:12px;height:12px;border-radius:50%;background:${cat.colorHex};flex-shrink:0;"></span>
              <span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"># ${escHtml(cat.name)}</span>
            </div>
            <div style="display:flex;align-items:center;gap:12px;flex-shrink:0;">
              <span style="font-size:13px;color:var(--text-secondary);">${countByCat.get(cat.id) || 0}</span>
              <button class="text-btn danger" style="font-size:12px;min-height:28px;padding:0 4px;" data-del-cat="${escHtml(cat.id)}" type="button">删除</button>
            </div>
          </div>
        `).join('')}
      </div>
    </div>

    <!-- 2. GitHub Actions 每日定时更新的精选模板库 -->
    ${state.curatedPrompts.length > 0 ? `
      <div>
        <div class="group-header">
          <span>每日精选灵感库（云端定时更新）</span>
          <span style="font-weight:500;font-size:12px;">${escHtml(updateDateText)}</span>
        </div>
        <div class="group-card">
          ${state.curatedPrompts.map((cur, idx) => `
            <div class="list-item-row" style="cursor:default;">
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;">
                <div class="card-mod-line">${escHtml(getModalityInfo(cur.modality).displayName)} · ${escHtml(cur.modelTag || '')}</div>
                <div style="font-weight:700;font-size:14px;">${escHtml(cur.title)}</div>
                <div class="card-sub">${escHtml(cur.positivePrompt)}</div>
              </div>
              <button class="btn-subtle" style="padding:7px 12px;font-size:12px;border-radius:999px;flex-shrink:0;" data-adopt-curated="${idx}" type="button">收进画廊</button>
            </div>
          `).join('')}
        </div>
      </div>
    ` : ''}

    <!-- 3. 分享与备份（全大白话，与原生 iOS .pvault 互通） -->
    <div>
      <div class="group-header"><span>分享与备份</span></div>
      <div class="group-card">
        <button id="btn-import-pack" class="list-item-row" type="button">
          <div>
            <div style="font-weight:700;">导入朋友分享的配方</div>
            <div style="font-size:12px;color:var(--text-secondary);">支持导入好友发来的配方包（与 iOS 原生版通用）</div>
          </div>
          <span style="color:var(--primary);font-weight:700;">选择文件</span>
        </button>
        <button id="btn-export-friend" class="list-item-row" type="button" ${state.items.length === 0 ? 'disabled' : ''}>
          <div>
            <div style="font-weight:700;">打包全部配方发给朋友</div>
            <div style="font-size:12px;color:var(--text-secondary);">连同原图与视频一键打包，发微信即可直接导入</div>
          </div>
          <span style="color:var(--success);font-weight:700;">${state.isBusyExporting ? '打包中…' : '打包分享'}</span>
        </button>
        <button id="btn-export-obsidian" class="list-item-row" type="button" ${state.items.length === 0 ? 'disabled' : ''}>
          <div>
            <div style="font-weight:700;">导出通用备份包</div>
            <div style="font-size:12px;color:var(--text-secondary);">生成通用文档与原图文件夹，电脑和 Obsidian 都能直接打开</div>
          </div>
          <span style="color:var(--warning);font-weight:700;">${state.isBusyExporting ? '导出中…' : '导出备份'}</span>
        </button>
      </div>
    </div>

    <!-- 4. 本机存储与 iPhone 添加到桌面提示（装进桌面后自动隐藏） -->
    <div>
      <div class="group-header"><span>本机存储与离线状态</span></div>
      <div class="group-card">
        <div class="list-item-row" style="cursor:default;">
          <span>已收藏配方</span>
          <strong style="color:var(--text-secondary);">${state.items.length} 条</strong>
        </div>
        <div class="list-item-row" style="cursor:default;">
          <span>原图与视频占用</span>
          <strong style="color:var(--text-secondary);">${formatBytes(totalBytes)}</strong>
        </div>
        <div class="list-item-row" style="cursor:default;">
          <span>隐私保护</span>
          <strong style="color:var(--success);">全部保存在本机 · 断网可用</strong>
        </div>
      </div>
    </div>

    ${showInstallHint ? `
      <div class="form-box" style="background:var(--primary-soft);border-color:transparent;">
        <div style="font-weight:700;font-size:14px;color:var(--primary);">把「拾词」装到 iPhone 桌面像原生 App 一样用</div>
        <div style="font-size:13px;color:var(--text-secondary);line-height:1.6;">
          在 iPhone <strong>Safari 浏览器</strong> 打开本页 → 点击底部中间的 <strong>分享图标（方框向上箭头）</strong> → 向下滑点击 <strong>「添加到主屏幕」</strong>。之后无网也能秒开，免苹果开发者费用、永不过期！
        </div>
      </div>
    ` : ''}
  `;

  // 绑定事件
  container.querySelectorAll('[data-filter-cat]').forEach(row => {
    row.addEventListener('click', () => {
      state.activeCategoryId = row.dataset.filterCat;
      switchTab('gallery');
    });
  });

  container.querySelectorAll('[data-del-cat]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const cat = state.categories.find(c => c.id === btn.dataset.delCat);
      if (!cat) return;
      if (!window.confirm(`确定删除分类「# ${cat.name}」吗？\n里面的配方不会被删除，仍完整保留在画廊中。`)) return;
      await db.deleteCategory(cat.id);
      if (state.activeCategoryId === cat.id) state.activeCategoryId = null;
      await reloadData();
      showToast(`已删除分类「# ${cat.name}」，配方仍保留在画廊`, { style: 'info' });
    });
  });

  document.getElementById('btn-add-category')?.addEventListener('click', openNewCategoryModal);

  container.querySelectorAll('[data-adopt-curated]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cur = state.curatedPrompts[Number(btn.dataset.adoptCurated)];
      if (!cur) return;
      const now = new Date().toISOString();
      const matchedCatIds = (cur.categoryNames || [])
        .map(name => state.categories.find(c => c.name === name)?.id)
        .filter(Boolean);
      const newItem = {
        id: crypto.randomUUID(),
        title: cur.title || '',
        modality: cur.modality || 'ai_image',
        positivePrompt: cur.positivePrompt || '',
        negativePrompt: cur.negativePrompt || '',
        notes: cur.notes || '',
        sourceURL: cur.sourceURL || '',
        sourceAuthor: cur.sourceAuthor || '拾词每日精选',
        modelTag: cur.modelTag || '',
        parameters: { ...emptyParameters(), ...(cur.parameters || {}) },
        categoryIds: matchedCatIds,
        attachments: [],
        isInInbox: false,
        createdAt: now,
        updatedAt: now
      };
      await db.putItem(newItem);
      await reloadData();
      showToast(`已将「${getDisplayTitle(newItem)}」收入你的画廊`);
    });
  });

  document.getElementById('btn-import-pack')?.addEventListener('click', () => {
    document.getElementById('input-import-pack').click();
  });

  document.getElementById('btn-export-friend')?.addEventListener('click', async () => {
    if (state.isBusyExporting || state.items.length === 0) return;
    state.isBusyExporting = true;
    renderCollections();
    try {
      const { fileName, bytes } = await buildRecipePackBytes(state.items, getCategoryMap(), readMediaBytes);
      await shareOrDownloadFile(fileName, bytes, 'application/zip');
      showToast('配方包已打包完成');
    } catch (err) {
      showToast(`打包失败：${err.message}`, { style: 'error' });
    } finally {
      state.isBusyExporting = false;
      renderCollections();
    }
  });

  document.getElementById('btn-export-obsidian')?.addEventListener('click', async () => {
    if (state.isBusyExporting || state.items.length === 0) return;
    state.isBusyExporting = true;
    renderCollections();
    try {
      const { fileName, bytes } = await buildObsidianBackupZipBytes(state.items, getCategoryMap(), readMediaBytes);
      await shareOrDownloadFile(fileName, bytes, 'application/zip');
      showToast('通用备份包已导出');
    } catch (err) {
      showToast(`导出失败：${err.message}`, { style: 'error' });
    } finally {
      state.isBusyExporting = false;
      renderCollections();
    }
  });
}

// ==================== 详情抽屉 & 全屏原图缩放 ====================

function openDetailModal(item) {
  const mod = getModalityInfo(item.modality);
  const catMap = getCategoryMap();
  const cats = (item.categoryIds || []).map(id => catMap.get(id)).filter(Boolean);
  const atts = item.attachments || [];
  let activeAttIdx = 0;

  const modalRoot = document.getElementById('modal-root');

  const render = async () => {
    // 预加载所有附件 URL，保证左右滑瞬间出图零白屏
    const resolvedUrls = await Promise.all(
      atts.map(a => ensureMediaUrl(a.id, true))
    );

    let mediaHtml = '';
    if (atts.length > 0) {
      const firstAtt = atts[activeAttIdx] || atts[0];
      const slidesHtml = atts.map((att, idx) => {
        const url = resolvedUrls[idx];
        if (att.kind === 'video' && url) {
          return `<div class="media-slide" data-slide-idx="${idx}"><video src="${url}" controls playsinline></video></div>`;
        }
        if (att.kind === 'audio' && url) {
          return `
            <div class="media-slide" data-slide-idx="${idx}" style="padding:18px;">
              <div style="width:100%;display:flex;flex-direction:column;gap:10px;">
                <div style="font-weight:700;font-size:14px;">♫ ${escHtml(att.originalFileName || '音频成品')}</div>
                <audio src="${url}" controls style="width:100%;"></audio>
              </div>
            </div>
          `;
        }
        if (att.kind === 'image' && url) {
          return `<div class="media-slide" data-slide-idx="${idx}"><img src="${url}" data-zoom-idx="${idx}" alt="${escHtml(getDisplayTitle(item))} (${idx + 1}/${atts.length})" /></div>`;
        }
        return `<div class="media-slide" data-slide-idx="${idx}" style="color:var(--text-secondary);font-size:13px;">附件：${escHtml(att.originalFileName || '')}</div>`;
      }).join('');

      mediaHtml = `
        <div class="media-carousel-shell">
          <div class="media-carousel-track" id="detail-carousel-track">
            ${slidesHtml}
          </div>
          ${atts.length > 1 ? `<span class="carousel-counter" id="detail-carousel-counter">1 / ${atts.length}</span>` : ''}
          ${firstAtt.kind === 'image' ? `<span class="carousel-zoom-hint" id="detail-zoom-hint">点图看原画</span>` : `<span class="carousel-zoom-hint hidden" id="detail-zoom-hint">点图看原画</span>`}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--text-secondary);">
          <span id="detail-meta-left">${escHtml((firstAtt.fileExtension || '').toUpperCase())} · ${formatBytes(firstAtt.fileSizeBytes)}</span>
          <span id="detail-meta-right">${firstAtt.pixelWidth ? `${firstAtt.pixelWidth} × ${firstAtt.pixelHeight}` : ''}</span>
        </div>
      `;

      if (atts.length > 1) {
        mediaHtml += `
          <div class="carousel-dots" id="detail-carousel-dots">
            ${atts.map((_, i) => `<button type="button" class="carousel-dot ${i === activeAttIdx ? 'active' : ''}" data-pick-att="${i}" aria-label="第 ${i + 1} 张"></button>`).join('')}
          </div>
          <div class="thumb-strip" id="detail-thumb-strip">
            ${atts.map((a, i) => `
              <div class="thumb-tile ${i === activeAttIdx ? 'active' : 'dimmed'}" data-pick-att="${i}" style="cursor:pointer;">
                ${a.kind === 'image' ? `<img data-media-thumb="${escHtml(a.id)}" alt="第 ${i + 1} 张缩略图" />` : `<span style="font-size:20px;">${a.kind === 'video' ? '▶' : '♫'}</span>`}
              </div>
            `).join('')}
          </div>
        `;
      }
    }

    const hasPrompt = Boolean((item.positivePrompt || '').trim());
    const hasNeg = Boolean((item.negativePrompt || '').trim());
    const hasStyleBox = item.modality === 'ai_audio' && Boolean((item.parameters?.musicStyleBox || '').trim());
    const paramPairs = getParameterSummaryPairs(item.modality, item.parameters || {});

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="detail-backdrop">
        <div class="modal-sheet">
          <div class="modal-bar">
            <button class="text-btn muted" id="detail-close" type="button">关闭</button>
            <span class="modal-bar-title">${escHtml(mod.displayName)}</span>
            <div style="display:flex;gap:4px;">
              <button class="text-btn" id="detail-share" type="button">发给朋友</button>
              <button class="text-btn" id="detail-edit" type="button">编辑</button>
            </div>
          </div>

          <div class="modal-body">
            ${mediaHtml}

            <div>
              <h2 style="margin:0 0 8px;font-size:20px;font-weight:800;">${escHtml(getDisplayTitle(item))}</h2>
              <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
                ${item.modelTag ? `<span class="tag-pill" style="background:var(--subtle);color:var(--text-secondary);">${escHtml(item.modelTag)}</span>` : ''}
                ${cats.map(c => `<span class="tag-pill" style="background:${hexAlpha(c.colorHex)};color:${c.colorHex};"># ${escHtml(c.name)}</span>`).join('')}
              </div>
            </div>

            ${hasStyleBox ? `
              <div class="form-box">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <strong style="font-size:14px;">曲风与乐器标签</strong>
                  <button class="copy-btn" id="copy-style-box" type="button">复制曲风</button>
                </div>
                <pre class="prompt-pre">${escHtml(item.parameters.musicStyleBox)}</pre>
              </div>
            ` : ''}

            ${hasPrompt ? `
              <div class="form-box">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <strong style="font-size:14px;">${item.modality === 'ai_audio' ? '歌词内容' : '提示词内容'}</strong>
                  <button class="copy-btn prominent" id="copy-pos-btn" type="button">${item.modality === 'ai_audio' ? '复制歌词' : '复制提示词'}</button>
                </div>
                <pre class="prompt-pre">${escHtml(item.positivePrompt)}</pre>
              </div>
            ` : ''}

            ${hasNeg ? `
              <div class="form-box">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <strong style="font-size:14px;">排除内容</strong>
                  <button class="copy-btn" id="copy-neg-btn" type="button">复制</button>
                </div>
                <pre class="prompt-pre">${escHtml(item.negativePrompt)}</pre>
              </div>
            ` : ''}

            ${paramPairs.length > 0 ? `
              <div class="form-box">
                <strong style="font-size:14px;">${escHtml(mod.parameterSectionTitle)}</strong>
                ${paramPairs.map(([k, v]) => `
                  <div style="display:flex;justify-content:space-between;gap:12px;font-size:13px;border-top:1px solid var(--border);padding-top:8px;">
                    <span style="color:var(--text-secondary);flex-shrink:0;">${escHtml(k)}</span>
                    <span style="font-family:ui-monospace,monospace;text-align:right;word-break:break-all;">${escHtml(v)}</span>
                  </div>
                `).join('')}
              </div>
            ` : ''}

            ${(item.notes || '').trim() ? `
              <div class="form-box" style="background:var(--warning-soft);border-color:transparent;">
                <strong style="font-size:14px;color:var(--warning);">实测备注</strong>
                <div style="font-size:14px;white-space:pre-wrap;">${escHtml(item.notes)}</div>
              </div>
            ` : ''}

            ${item.sourceURL || item.sourceAuthor ? `
              <div class="form-box">
                <span class="form-label">来源出处</span>
                ${item.sourceAuthor ? `<div style="font-size:13px;color:var(--text-secondary);">作者：${escHtml(item.sourceAuthor)}</div>` : ''}
                ${item.sourceURL ? `<a href="${escHtml(item.sourceURL)}" target="_blank" rel="noopener" style="font-size:13px;color:var(--primary);word-break:break-all;">${escHtml(item.sourceURL)}</a>` : ''}
              </div>
            ` : ''}

            <div style="display:flex;gap:10px;padding-top:6px;">
              <button class="btn-subtle" id="detail-toggle-inbox" style="flex:1;" type="button">${item.isInInbox ? '移入画廊' : '移回收件箱'}</button>
              <button class="btn-subtle" id="detail-delete" style="color:var(--danger);border-color:var(--danger-soft);" type="button">删除配方</button>
            </div>
          </div>
        </div>
      </div>
    `;

    hydrateMediaImages(modalRoot);

    // 轻量同步当前页码 UI（绝不重绘整个弹窗，丝滑零闪烁）
    const track = document.getElementById('detail-carousel-track');
    const syncSlideUI = (newIdx, { scrollThumb = true } = {}) => {
      if (newIdx < 0 || newIdx >= atts.length) return;
      if (newIdx !== activeAttIdx && track) {
        track.querySelectorAll('video, audio').forEach(el => {
          try { el.pause(); } catch {}
        });
      }
      activeAttIdx = newIdx;
      const att = atts[newIdx];
      const counterEl = document.getElementById('detail-carousel-counter');
      if (counterEl) counterEl.textContent = `${newIdx + 1} / ${atts.length}`;
      const hintEl = document.getElementById('detail-zoom-hint');
      if (hintEl) hintEl.classList.toggle('hidden', att.kind !== 'image');
      const leftEl = document.getElementById('detail-meta-left');
      if (leftEl) leftEl.textContent = `${(att.fileExtension || '').toUpperCase()} · ${formatBytes(att.fileSizeBytes)}`;
      const rightEl = document.getElementById('detail-meta-right');
      if (rightEl) rightEl.textContent = att.pixelWidth ? `${att.pixelWidth} × ${att.pixelHeight}` : '';

      modalRoot.querySelectorAll('#detail-carousel-dots .carousel-dot').forEach((dot, i) => {
        dot.classList.toggle('active', i === newIdx);
      });
      modalRoot.querySelectorAll('#detail-thumb-strip .thumb-tile').forEach((tile, i) => {
        const isAct = i === newIdx;
        tile.classList.toggle('active', isAct);
        tile.classList.toggle('dimmed', !isAct);
        if (isAct && scrollThumb) {
          tile.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        }
      });
    };

    const scrollToSlide = (idx, smooth = true) => {
      if (!track || idx < 0 || idx >= atts.length) return;
      const width = track.clientWidth || 1;
      track.scrollTo({ left: idx * width, behavior: smooth ? 'smooth' : 'instant' });
      syncSlideUI(idx);
    };

    if (track && atts.length > 1) {
      let scrollRaf = null;
      track.addEventListener('scroll', () => {
        if (scrollRaf) cancelAnimationFrame(scrollRaf);
        scrollRaf = requestAnimationFrame(() => {
          const width = track.clientWidth || 1;
          const idx = Math.round(track.scrollLeft / width);
          if (idx !== activeAttIdx && idx >= 0 && idx < atts.length) {
            syncSlideUI(idx);
          }
        });
      }, { passive: true });
    }

    // 点选缩略图或圆点平滑切到对应大图
    modalRoot.querySelectorAll('[data-pick-att]').forEach(el => {
      el.addEventListener('click', () => {
        scrollToSlide(Number(el.dataset.pickAtt), true);
      });
    });

    // 点大图进入全屏多图左右滑动查看器，关闭时自动同步你滑到的那一页
    modalRoot.querySelectorAll('[data-zoom-idx]').forEach(imgEl => {
      imgEl.addEventListener('click', () => {
        const clickedAttIdx = Number(imgEl.dataset.zoomIdx);
        const imageSlides = atts
          .map((a, origIdx) => ({ att: a, url: resolvedUrls[origIdx], origIdx }))
          .filter(x => x.att.kind === 'image' && x.url);
        const startLightIdx = Math.max(0, imageSlides.findIndex(x => x.origIdx === clickedAttIdx));
        openFullScreenZoom(imageSlides, startLightIdx, finalOrigIdx => {
          scrollToSlide(finalOrigIdx, false);
        });
      });
    });

    document.getElementById('detail-close')?.addEventListener('click', closeModal);
    document.getElementById('detail-backdrop')?.addEventListener('click', e => {
      if (e.target.id === 'detail-backdrop') closeModal();
    });

    document.getElementById('detail-edit')?.addEventListener('click', () => {
      openEditorModal(item);
    });

    document.getElementById('detail-share')?.addEventListener('click', async () => {
      try {
        const { fileName, bytes } = await buildRecipePackBytes([item], getCategoryMap(), readMediaBytes);
        await shareOrDownloadFile(fileName, bytes, 'application/zip');
        showToast('已生成好友配方包');
      } catch (err) {
        showToast(`分享失败：${err.message}`, { style: 'error' });
      }
    });

    const wireCopy = (btnId, content) => {
      const btn = document.getElementById(btnId);
      btn?.addEventListener('click', async () => {
        await copyText(content);
        const origLabel = btn.textContent;
        btn.classList.add('copied');
        btn.textContent = '已复制 ✓';
        showToast('已复制到剪贴板');
        setTimeout(() => {
          btn.classList.remove('copied');
          btn.textContent = origLabel;
        }, 1400);
      });
    };
    if (hasPrompt) wireCopy('copy-pos-btn', item.positivePrompt);
    if (hasNeg) wireCopy('copy-neg-btn', item.negativePrompt);
    if (hasStyleBox) wireCopy('copy-style-box', item.parameters.musicStyleBox);

    document.getElementById('detail-toggle-inbox')?.addEventListener('click', async () => {
      const prev = item.isInInbox;
      item.isInInbox = !prev;
      item.updatedAt = new Date().toISOString();
      await db.putItem(item);
      closeModal();
      await reloadData();
      showToast(item.isInInbox ? '已移回收件箱' : '已移入画廊', {
        onUndo: async () => {
          item.isInInbox = prev;
          item.updatedAt = new Date().toISOString();
          await db.putItem(item);
          await reloadData();
        }
      });
    });

    document.getElementById('detail-delete')?.addEventListener('click', async () => {
      if (!window.confirm(`确定永久删除「${getDisplayTitle(item)}」吗？（含本机原图/视频）`)) return;
      await deleteItemCompletely(item);
      closeModal();
      showToast('配方已删除', { style: 'info' });
    });
  };

  render();
}

/**
 * 全屏多图原画查看器：支持左右滑动翻页 + 双击/按钮缩放 + 关闭自动同步详情页当前张
 */
function openFullScreenZoom(imageSlides, startIdx = 0, onCloseSync = null) {
  if (!imageSlides || imageSlides.length === 0) return;
  let currentIdx = Math.min(Math.max(0, startIdx), imageSlides.length - 1);
  let zoom = 1;
  const root = document.getElementById('zoom-root');

  const captionFor = idx => {
    const a = imageSlides[idx]?.att;
    if (!a) return '';
    return a.pixelWidth ? `${a.pixelWidth} × ${a.pixelHeight} · ${formatBytes(a.fileSizeBytes)}` : formatBytes(a.fileSizeBytes);
  };

  root.innerHTML = `
    <div class="zoom-overlay" id="zoom-overlay">
      <div class="zoom-topbar">
        <span id="zoom-counter" style="font-size:14px;font-weight:700;">
          ${imageSlides.length > 1 ? `${currentIdx + 1} / ${imageSlides.length}` : '原画预览'}
        </span>
        <span id="zoom-caption" style="font-size:12px;color:rgba(255,255,255,0.72);">${escHtml(captionFor(currentIdx))}</span>
        <button id="zoom-close" class="text-btn" style="color:#fff;" type="button">关闭</button>
      </div>

      <div class="zoom-carousel" id="zoom-carousel">
        ${imageSlides.map((s, i) => `
          <div class="zoom-slide" data-zoom-slide="${i}">
            <img src="${s.url}" data-zoom-img="${i}" alt="原画 ${i + 1}" />
          </div>
        `).join('')}
      </div>

      <div class="zoom-controls">
        ${imageSlides.length > 1 ? `<button id="zoom-prev" class="btn-subtle" style="background:rgba(255,255,255,0.16);color:#fff;border:none;" type="button">上一张</button>` : ''}
        <button id="zoom-out" class="btn-subtle" style="background:rgba(255,255,255,0.16);color:#fff;border:none;" type="button">缩小</button>
        <button id="zoom-in" class="btn-subtle" style="background:rgba(255,255,255,0.16);color:#fff;border:none;" type="button">放大</button>
        ${imageSlides.length > 1 ? `<button id="zoom-next" class="btn-subtle" style="background:rgba(255,255,255,0.16);color:#fff;border:none;" type="button">下一张</button>` : ''}
      </div>
    </div>
  `;

  const overlay = document.getElementById('zoom-overlay');
  const carousel = document.getElementById('zoom-carousel');
  const getActiveImg = () => carousel.querySelector(`[data-zoom-img="${currentIdx}"]`);
  const resetZoomAll = () => {
    zoom = 1;
    carousel.querySelectorAll('img').forEach(im => { im.style.transform = 'scale(1)'; });
    carousel.style.overflowX = 'auto';
    overlay?.classList.remove('is-zoomed');
  };
  const applyZoom = () => {
    const im = getActiveImg();
    if (im) im.style.transform = `scale(${zoom})`;
    // 放大看细节时锁住翻页防误触，缩回 1x 立刻恢复丝滑左右翻页
    const zoomed = zoom > 1.05;
    carousel.style.overflowX = zoomed ? 'hidden' : 'auto';
    overlay?.classList.toggle('is-zoomed', zoomed);
  };

  const updateTopMeta = idx => {
    currentIdx = idx;
    const counter = document.getElementById('zoom-counter');
    if (counter && imageSlides.length > 1) counter.textContent = `${idx + 1} / ${imageSlides.length}`;
    const cap = document.getElementById('zoom-caption');
    if (cap) cap.textContent = captionFor(idx);
  };

  // 初始定位到点开的那一张
  requestAnimationFrame(() => {
    const w = carousel.clientWidth || window.innerWidth;
    carousel.scrollTo({ left: currentIdx * w, behavior: 'instant' });
  });

  if (imageSlides.length > 1) {
    let raf = null;
    carousel.addEventListener('scroll', () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const w = carousel.clientWidth || 1;
        const idx = Math.round(carousel.scrollLeft / w);
        if (idx !== currentIdx && idx >= 0 && idx < imageSlides.length) {
          resetZoomAll();
          updateTopMeta(idx);
        }
      });
    }, { passive: true });
  }

  carousel.querySelectorAll('img').forEach(im => {
    let lastTapAt = 0;
    const toggleDoubleZoom = () => {
      zoom = zoom > 1.2 ? 1 : 2.2;
      applyZoom();
    };
    im.addEventListener('dblclick', toggleDoubleZoom);
    im.addEventListener('touchend', e => {
      if (e.changedTouches.length !== 1) return;
      const now = Date.now();
      if (now - lastTapAt < 280) {
        e.preventDefault();
        toggleDoubleZoom();
        lastTapAt = 0;
      } else {
        lastTapAt = now;
      }
    });
  });

  document.getElementById('zoom-in')?.addEventListener('click', () => { zoom = Math.min(4, zoom + 0.6); applyZoom(); });
  document.getElementById('zoom-out')?.addEventListener('click', () => { zoom = Math.max(1, zoom - 0.6); applyZoom(); });
  document.getElementById('zoom-prev')?.addEventListener('click', () => {
    const next = Math.max(0, currentIdx - 1);
    resetZoomAll();
    carousel.scrollTo({ left: next * (carousel.clientWidth || 1), behavior: 'smooth' });
    updateTopMeta(next);
  });
  document.getElementById('zoom-next')?.addEventListener('click', () => {
    const next = Math.min(imageSlides.length - 1, currentIdx + 1);
    resetZoomAll();
    carousel.scrollTo({ left: next * (carousel.clientWidth || 1), behavior: 'smooth' });
    updateTopMeta(next);
  });

  document.getElementById('zoom-close')?.addEventListener('click', () => {
    const finalOrigIdx = imageSlides[currentIdx]?.origIdx ?? 0;
    root.innerHTML = '';
    if (onCloseSync) onCloseSync(finalOrigIdx);
  });
}

// ==================== 新建 / 编辑抽屉（智能拆解 + 防误丢 + 统一收件箱规则） ====================

function openEditorModal(editingItem) {
  const isEdit = Boolean(editingItem);
  const draft = {
    title: editingItem?.title || '',
    modality: editingItem?.modality || 'ai_image',
    userManuallyPickedModality: isEdit,
    positivePrompt: editingItem?.positivePrompt || '',
    negativePrompt: editingItem?.negativePrompt || '',
    modelTag: editingItem?.modelTag || '',
    notes: editingItem?.notes || '',
    sourceURL: editingItem?.sourceURL || '',
    sourceAuthor: editingItem?.sourceAuthor || '',
    parameters: { ...emptyParameters(), ...(editingItem?.parameters || {}) },
    selectedCatIds: new Set(editingItem?.categoryIds || []),
    forceGallery: isEdit ? (!editingItem.isInInbox && (editingItem.categoryIds || []).length === 0) : false,
    existingAttachments: [...(editingItem?.attachments || [])],
    removedExistingIds: new Set(),
    newAttachments: [], // { meta, blob, thumbBlob }
    smartFeedback: ''
  };

  const modalRoot = document.getElementById('modal-root');

  const willSaveToInbox = () => {
    if (draft.selectedCatIds.size > 0) return false;
    if (isEdit) return Boolean(editingItem.isInInbox) && !draft.forceGallery;
    return !draft.forceGallery;
  };

  const hasUnsavedChanges = () => {
    if (isEdit) {
      return draft.title !== (editingItem.title || '')
        || draft.positivePrompt !== (editingItem.positivePrompt || '')
        || draft.negativePrompt !== (editingItem.negativePrompt || '')
        || draft.modelTag !== (editingItem.modelTag || '')
        || draft.notes !== (editingItem.notes || '')
        || draft.newAttachments.length > 0
        || draft.removedExistingIds.size > 0;
    }
    return Boolean(draft.title || draft.positivePrompt || draft.modelTag || draft.newAttachments.length);
  };

  const requestClose = () => {
    if (hasUnsavedChanges() && !window.confirm('放弃尚未保存的内容吗？')) return;
    closeModal();
  };

  const render = () => {
    const mod = getModalityInfo(draft.modality);
    const visibleExisting = draft.existingAttachments.filter(a => !draft.removedExistingIds.has(a.id));
    const canSave = Boolean(draft.positivePrompt.trim() || visibleExisting.length || draft.newAttachments.length);
    const toInbox = willSaveToInbox();

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="editor-backdrop">
        <div class="modal-sheet">
          <div class="modal-bar">
            <button class="text-btn muted" id="ed-cancel" type="button">取消</button>
            <span class="modal-bar-title">${isEdit ? '编辑配方' : '记一条新配方'}</span>
            <button class="text-btn" id="ed-save" type="button" ${canSave ? '' : 'disabled'}>
              ${isEdit ? '保存' : (toInbox ? '存收件箱' : '存入画廊')}
            </button>
          </div>

          <div class="modal-body">
            ${!isEdit ? `
              <div class="form-box" style="flex-direction:row;align-items:center;justify-content:space-between;gap:12px;">
                <div>
                  <div style="font-weight:700;font-size:14px;">一键粘贴剪贴板</div>
                  <div style="font-size:12px;color:var(--text-secondary);">自动识别类型、模型、画幅与风格码</div>
                </div>
                <button id="ed-paste-btn" class="btn-primary" style="border-radius:999px;padding:9px 14px;flex-shrink:0;" type="button">粘贴</button>
              </div>
              ${draft.smartFeedback ? `<div style="font-size:12px;color:var(--primary);padding:0 4px;">✦ ${escHtml(draft.smartFeedback)}</div>` : ''}
            ` : ''}

            <div class="form-box">
              <span class="form-label">成品图片 / 视频 / 音频（本机原画质无损保存）</span>
              <div style="display:flex;gap:8px;">
                <button id="ed-pick-media" class="btn-subtle" style="flex:1;background:var(--primary-soft);color:var(--primary);border:none;" type="button">+ 选择图片 / 视频 / 音频</button>
                <input id="ed-file-input" type="file" accept="image/*,video/*,audio/*" multiple class="hidden" />
              </div>
              <div id="ed-import-spinner" class="hidden" style="font-size:12px;color:var(--text-secondary);">正在原画质导入，请稍候…</div>
              ${(visibleExisting.length + draft.newAttachments.length) > 0 ? `
                <div class="thumb-strip">
                  ${visibleExisting.map(a => `
                    <div class="thumb-tile">
                      ${a.kind === 'image' ? `<img data-media-thumb="${escHtml(a.id)}" alt="" />` : `<span>${a.kind === 'video' ? '▶' : '♫'}</span>`}
                      <button class="thumb-remove" data-rm-exist="${escHtml(a.id)}" type="button">✕</button>
                    </div>
                  `).join('')}
                  ${draft.newAttachments.map((d, idx) => `
                    <div class="thumb-tile">
                      ${d.previewUrl ? `<img src="${d.previewUrl}" alt="" />` : `<span>${d.meta.kind === 'video' ? '▶' : '♫'}</span>`}
                      <button class="thumb-remove" data-rm-new="${idx}" type="button">✕</button>
                    </div>
                  `).join('')}
                </div>
              ` : ''}
            </div>

            <div class="form-box">
              <span class="form-label">提示词内容</span>
              <div class="chip-scroll" style="padding:0;">
                ${MODALITIES.map(m => `
                  <button class="chip ${draft.modality === m.id ? 'active' : ''}" data-ed-mod="${m.id}" type="button">${escHtml(m.displayName)}</button>
                `).join('')}
              </div>
              <input id="ed-title" class="input" value="${escHtml(draft.title)}" placeholder="标题（可不填，自动取第一句）" />
              <input id="ed-model" class="input" value="${escHtml(draft.modelTag)}" placeholder="${escHtml(mod.modelPlaceholder)}" />
              <textarea id="ed-prompt" class="textarea" placeholder="粘贴或写下提示词，或只选一张成品图也能直接保存…">${escHtml(draft.positivePrompt)}</textarea>
            </div>

            <div class="form-box">
              <span class="form-label">分类标签</span>
              <div style="display:flex;flex-wrap:wrap;gap:8px;">
                ${state.categories.map(cat => {
                  const sel = draft.selectedCatIds.has(cat.id);
                  return `<button class="tag-pill" data-ed-cat="${escHtml(cat.id)}" style="background:${sel ? hexAlpha(cat.colorHex, 0.2) : 'var(--subtle)'};color:${sel ? cat.colorHex : 'var(--text)'};" type="button"># ${escHtml(cat.name)}</button>`;
                }).join('')}
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--text-secondary);padding-top:4px;">
                <span>${toInbox ? '未选分类，将先存入「收件箱」方便稍后整理' : '将直接存入「画廊」'}</span>
                ${draft.selectedCatIds.size === 0 ? `<button id="ed-toggle-dest" class="text-btn" style="font-size:12px;min-height:28px;" type="button">${toInbox ? '直接存画廊' : '改存收件箱'}</button>` : ''}
              </div>
            </div>

            <details class="form-box">
              <summary style="cursor:pointer;font-weight:700;font-size:14px;">更多${escHtml(mod.parameterSectionTitle)}与来源（选填）</summary>
              <div style="display:flex;flex-direction:column;gap:8px;padding-top:10px;">
                ${renderModalityFieldsHtml(draft.modality, draft.parameters)}
                <input id="ed-neg" class="input" value="${escHtml(draft.negativePrompt)}" placeholder="排除内容（如 --no watermark, blurry）" />
                <input id="ed-url" class="input" value="${escHtml(draft.sourceURL)}" placeholder="来源链接（小红书 / X / 网页）" />
                <input id="ed-author" class="input" value="${escHtml(draft.sourceAuthor)}" placeholder="原作者 / 出处" />
                <textarea id="ed-notes" class="textarea" style="min-height:70px;font-family:inherit;" placeholder="实测备注与避坑经验">${escHtml(draft.notes)}</textarea>
              </div>
            </details>
          </div>
        </div>
      </div>
    `;

    hydrateMediaImages(modalRoot);

    document.getElementById('ed-cancel')?.addEventListener('click', requestClose);
    document.getElementById('editor-backdrop')?.addEventListener('click', e => {
      if (e.target.id === 'editor-backdrop') requestClose();
    });

    // 绑定输入同步
    const bindInput = (id, setter) => {
      document.getElementById(id)?.addEventListener('input', e => {
        setter(e.target.value);
        const saveBtn = document.getElementById('ed-save');
        if (saveBtn) {
          const vis = draft.existingAttachments.filter(a => !draft.removedExistingIds.has(a.id));
          saveBtn.disabled = !(draft.positivePrompt.trim() || vis.length || draft.newAttachments.length);
        }
      });
    };
    bindInput('ed-title', v => { draft.title = v; });
    bindInput('ed-model', v => { draft.modelTag = v; });
    bindInput('ed-prompt', v => { draft.positivePrompt = v; });
    bindInput('ed-neg', v => { draft.negativePrompt = v; });
    bindInput('ed-url', v => { draft.sourceURL = v; });
    bindInput('ed-author', v => { draft.sourceAuthor = v; });
    bindInput('ed-notes', v => { draft.notes = v; });

    modalRoot.querySelectorAll('[data-param-key]').forEach(el => {
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', e => {
        draft.parameters[el.dataset.paramKey] = el.type === 'checkbox' ? e.target.checked : e.target.value;
      });
    });

    // 一键粘贴并自动拆解
    document.getElementById('ed-paste-btn')?.addEventListener('click', async () => {
      try {
        let text = '';
        if (navigator.clipboard?.readText) {
          text = await navigator.clipboard.readText();
        }
        if (!text.trim()) {
          showToast('剪贴板里暂时没有文字', { style: 'info' });
          return;
        }
        draft.positivePrompt = draft.positivePrompt ? `${draft.positivePrompt}\n${text.trim()}` : text.trim();
        const analyzed = analyzePromptText(draft.positivePrompt, {
          hasImage: draft.newAttachments.some(a => a.meta.kind === 'image'),
          hasVideo: draft.newAttachments.some(a => a.meta.kind === 'video'),
          hasAudio: draft.newAttachments.some(a => a.meta.kind === 'audio'),
          availableCategoryNames: state.categories.map(c => c.name)
        });
        if (!draft.userManuallyPickedModality) draft.modality = analyzed.modality;
        if (!draft.modelTag && analyzed.modelTag) draft.modelTag = analyzed.modelTag;
        if (!draft.negativePrompt && analyzed.negativePrompt) draft.negativePrompt = analyzed.negativePrompt;
        if (!draft.sourceURL && analyzed.sourceURL) draft.sourceURL = analyzed.sourceURL;
        for (const [k, v] of Object.entries(analyzed.parameters)) {
          if (v && !draft.parameters[k]) draft.parameters[k] = v;
        }
        if (draft.selectedCatIds.size === 0 && analyzed.suggestedCategoryNames[0]) {
          const matchCat = state.categories.find(c => c.name === analyzed.suggestedCategoryNames[0]);
          if (matchCat) draft.selectedCatIds.add(matchCat.id);
        }
        draft.smartFeedback = `已粘贴文字，识别为${getModalityInfo(draft.modality).displayName}`
          + (analyzed.highlights.length ? ` · 自动填入 ${analyzed.highlights.slice(0, 3).join('、')}` : '');
        render();
      } catch {
        showToast('请长按下方输入框直接粘贴（浏览器需手动授权剪贴板）', { style: 'info' });
      }
    });

    // 选择图片/视频/音频原文件
    const fileInput = document.getElementById('ed-file-input');
    document.getElementById('ed-pick-media')?.addEventListener('click', () => fileInput?.click());
    fileInput?.addEventListener('change', async () => {
      const files = Array.from(fileInput.files || []);
      if (!files.length) return;
      document.getElementById('ed-import-spinner')?.classList.remove('hidden');

      for (const file of files) {
        const mime = (file.type || '').toLowerCase();
        const ext = (file.name.split('.').pop() || 'bin').toLowerCase();
        let kind = 'file';
        if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'heic', 'gif'].includes(ext)) kind = 'image';
        else if (mime.startsWith('video/') || ['mp4', 'mov', 'm4v', 'webm'].includes(ext)) kind = 'video';
        else if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'aac', 'ogg'].includes(ext)) kind = 'audio';

        let thumbBlob = null;
        let pixelWidth = 0;
        let pixelHeight = 0;
        let durationSeconds = 0;

        if (kind === 'image') {
          ({ thumbBlob, pixelWidth, pixelHeight } = await generateImageThumbnail(file));
          if (!draft.userManuallyPickedModality && draft.modality === 'ai_text') draft.modality = 'ai_image';
        } else if (kind === 'video') {
          ({ thumbBlob, pixelWidth, pixelHeight, durationSeconds } = await generateVideoThumbnail(file));
          if (!draft.userManuallyPickedModality) draft.modality = 'ai_video';
        } else if (kind === 'audio') {
          if (!draft.userManuallyPickedModality) draft.modality = 'ai_audio';
        }

        const attId = crypto.randomUUID();
        draft.newAttachments.push({
          meta: {
            id: attId,
            kind,
            role: 'result',
            originalFileName: file.name,
            fileExtension: ext,
            fileSizeBytes: file.size,
            pixelWidth,
            pixelHeight,
            durationSeconds
          },
          blob: file,
          thumbBlob,
          previewUrl: thumbBlob ? URL.createObjectURL(thumbBlob) : (kind === 'image' ? URL.createObjectURL(file) : '')
        });
      }
      render();
    });

    modalRoot.querySelectorAll('[data-rm-exist]').forEach(btn => {
      btn.addEventListener('click', () => {
        draft.removedExistingIds.add(btn.dataset.rmExist);
        render();
      });
    });

    modalRoot.querySelectorAll('[data-rm-new]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.rmNew);
        const removed = draft.newAttachments.splice(idx, 1)[0];
        if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        render();
      });
    });

    modalRoot.querySelectorAll('[data-ed-mod]').forEach(btn => {
      btn.addEventListener('click', () => {
        draft.modality = btn.dataset.edMod;
        draft.userManuallyPickedModality = true;
        render();
      });
    });

    modalRoot.querySelectorAll('[data-ed-cat]').forEach(btn => {
      btn.addEventListener('click', () => {
        const cid = btn.dataset.edCat;
        if (draft.selectedCatIds.has(cid)) draft.selectedCatIds.delete(cid);
        else {
          draft.selectedCatIds.add(cid);
          draft.forceGallery = false;
        }
        render();
      });
    });

    document.getElementById('ed-toggle-dest')?.addEventListener('click', () => {
      draft.forceGallery = !draft.forceGallery;
      render();
    });

    // 保存
    document.getElementById('ed-save')?.addEventListener('click', async () => {
      const now = new Date().toISOString();
      // 删除标记移除的旧附件
      for (const rmId of draft.removedExistingIds) {
        await db.deleteMedia(rmId);
      }
      // 无损写入新附件 Blob + 缩略图
      const keptExisting = draft.existingAttachments.filter(a => !draft.removedExistingIds.has(a.id));
      const addedMetas = [];
      for (const n of draft.newAttachments) {
        await db.putMedia({
          id: n.meta.id,
          blob: n.blob,
          thumbBlob: n.thumbBlob,
          fileSizeBytes: n.meta.fileSizeBytes
        });
        addedMetas.push(n.meta);
      }

      // 更新所选分类最近使用时间
      for (const cid of draft.selectedCatIds) {
        const cat = state.categories.find(c => c.id === cid);
        if (cat) {
          cat.lastUsedAt = now;
          await db.putCategory(cat);
        }
      }

      const finalInbox = willSaveToInbox();
      const record = {
        id: editingItem?.id || crypto.randomUUID(),
        title: draft.title.trim(),
        modality: draft.modality,
        positivePrompt: draft.positivePrompt,
        negativePrompt: draft.negativePrompt,
        notes: draft.notes,
        sourceURL: draft.sourceURL.trim(),
        sourceAuthor: draft.sourceAuthor.trim(),
        modelTag: draft.modelTag.trim(),
        parameters: draft.parameters,
        categoryIds: Array.from(draft.selectedCatIds),
        attachments: [...keptExisting, ...addedMetas],
        isInInbox: finalInbox,
        createdAt: editingItem?.createdAt || now,
        updatedAt: now
      };

      await db.putItem(record);
      closeModal();
      await reloadData();
      showToast(isEdit ? '修改已保存' : (finalInbox ? '已存入收件箱' : '新配方已存入画廊'));
    });
  };

  render();
}

function renderModalityFieldsHtml(modality, p) {
  switch (modality) {
    case 'ai_image':
      return `
        <input class="input" data-param-key="aspectRatio" value="${escHtml(p.aspectRatio)}" placeholder="画幅比例（如 9:16）" />
        <input class="input" data-param-key="srefCode" value="${escHtml(p.srefCode)}" placeholder="风格码（如 --sref 28491032）" />
        <input class="input" data-param-key="seed" value="${escHtml(p.seed)}" placeholder="随机种子 Seed" />
        <input class="input" data-param-key="steps" value="${escHtml(p.steps)}" placeholder="采样步数 Steps（如 28）" />
      `;
    case 'ai_video':
      return `
        <input class="input" data-param-key="cameraMotion" value="${escHtml(p.cameraMotion)}" placeholder="运镜方式（如 推镜 / 360° 环绕）" />
        <label style="display:flex;align-items:center;gap:8px;font-size:14px;">
          <input type="checkbox" data-param-key="hasStartEndFrames" ${p.hasStartEndFrames ? 'checked' : ''} />
          <span>使用首尾帧控制</span>
        </label>
        <input class="input" data-param-key="timelineBeats" value="${escHtml(p.timelineBeats)}" placeholder="分镜节奏（如 0-2s 点火 → 2-5s 环绕）" />
        <input class="input" data-param-key="audioPrompt" value="${escHtml(p.audioPrompt)}" placeholder="配音 / 环境音效词" />
      `;
    case 'ai_audio':
      return `
        <input class="input" data-param-key="musicStyleBox" value="${escHtml(p.musicStyleBox)}" placeholder="曲风与乐器标签（Style Box）" />
        <input class="input" data-param-key="bpm" value="${escHtml(p.bpm)}" placeholder="节奏速度 BPM（如 124）" />
        <input class="input" data-param-key="vocalStyle" value="${escHtml(p.vocalStyle)}" placeholder="人声特点（如 空灵女声 / 纯音乐）" />
      `;
    case 'ai_text':
      return `
        <textarea class="textarea" style="min-height:70px;" data-param-key="systemPrompt" placeholder="系统角色设定（System Prompt）">${escHtml(p.systemPrompt)}</textarea>
        <input class="input" data-param-key="applicableModels" value="${escHtml(p.applicableModels)}" placeholder="实测好用的模型（如 DeepSeek / Claude）" />
      `;
    case 'ai_skill':
      return `
        <input class="input" data-param-key="skillName" value="${escHtml(p.skillName)}" placeholder="技能代号（小写字母与连字符）" />
        <input class="input" data-param-key="skillDescription" value="${escHtml(p.skillDescription)}" placeholder="适用场景说明" />
        <input class="input" data-param-key="targetDirectory" value="${escHtml(p.targetDirectory)}" placeholder="存放路径（如 .claude/skills/）" />
      `;
    default:
      return `
        <textarea class="textarea" style="min-height:70px;font-family:inherit;" data-param-key="workflowStepsNote" placeholder="多工具接力步骤（第1步 → 第2步 → 第3步）">${escHtml(p.workflowStepsNote)}</textarea>
      `;
  }
}

// ==================== 新增分类弹窗（防重名 + 自动挑不撞色配色） ====================

function openNewCategoryModal() {
  const usage = new Map(COLOR_PALETTE.map(c => [c, 0]));
  for (const cat of state.categories) {
    usage.set(cat.colorHex, (usage.get(cat.colorHex) || 0) + 1);
  }
  let chosenHex = [...usage.entries()].sort((a, b) => a[1] - b[1])[0]?.[0] || '#2563EB';
  const modalRoot = document.getElementById('modal-root');

  const render = (warning = '') => {
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="cat-backdrop">
        <div class="modal-sheet">
          <div class="modal-bar">
            <button class="text-btn muted" id="cat-cancel" type="button">取消</button>
            <span class="modal-bar-title">新增分类</span>
            <button class="text-btn" id="cat-save" type="button">添加</button>
          </div>
          <div class="modal-body">
            <div class="form-box">
              <span class="form-label">分类名称</span>
              <input id="cat-name-input" class="input" placeholder="例如：人像写真、商业分镜、小红书文案" />
              ${warning ? `<div style="font-size:12px;color:var(--danger);">${escHtml(warning)}</div>` : ''}
            </div>
            <div class="form-box">
              <span class="form-label">标签颜色（已自动选一个不撞色的）</span>
              <div style="display:flex;flex-wrap:wrap;gap:12px;padding:4px 0;">
                ${COLOR_PALETTE.map(hex => `
                  <button type="button" data-pick-hex="${hex}" style="width:36px;height:36px;border-radius:50%;border:none;background:${hex};color:#fff;font-weight:800;cursor:pointer;">
                    ${hex === chosenHex ? '✓' : ''}
                  </button>
                `).join('')}
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    document.getElementById('cat-cancel')?.addEventListener('click', closeModal);
    document.getElementById('cat-backdrop')?.addEventListener('click', e => {
      if (e.target.id === 'cat-backdrop') closeModal();
    });

    modalRoot.querySelectorAll('[data-pick-hex]').forEach(btn => {
      btn.addEventListener('click', () => {
        const currentVal = document.getElementById('cat-name-input')?.value || '';
        chosenHex = btn.dataset.pickHex;
        render('');
        const inp = document.getElementById('cat-name-input');
        if (inp) inp.value = currentVal;
      });
    });

    document.getElementById('cat-save')?.addEventListener('click', async () => {
      const name = (document.getElementById('cat-name-input')?.value || '').trim();
      if (!name) return;
      if (state.categories.some(c => c.name.toLowerCase() === name.toLowerCase())) {
        render(`已经有「# ${name}」这个分类了，换个名字吧`);
        return;
      }
      await db.putCategory({
        id: crypto.randomUUID(),
        name,
        colorHex: chosenHex,
        sortOrder: state.categories.length,
        lastUsedAt: new Date().toISOString()
      });
      closeModal();
      await reloadData();
      showToast(`已新增分类「# ${name}」`);
    });
  };

  render();
}

function closeModal() {
  document.getElementById('modal-root').innerHTML = '';
}

async function deleteItemCompletely(item) {
  for (const att of item.attachments || []) {
    await db.deleteMedia(att.id);
    const urls = state.mediaObjectUrls.get(att.id);
    if (urls?.thumbUrl) URL.revokeObjectURL(urls.thumbUrl);
    if (urls?.origUrl) URL.revokeObjectURL(urls.origUrl);
    state.mediaObjectUrls.delete(att.id);
  }
  await db.deleteItem(item.id);
  await reloadData();
}

// ==================== 全局启动与事件绑定 ====================

async function bootstrap() {
  await db.init();
  const existing = await db.getAllItems();
  if (existing.length === 0 && !localStorage.getItem(SEEDED_KEY)) {
    for (const starter of createStarterItems()) {
      await db.putItem(starter);
    }
    localStorage.setItem(SEEDED_KEY, '1');
  }

  // 注册离线 Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // 底部三标签切换
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // 搜索框
  const searchInput = document.getElementById('gallery-search');
  const clearBtn = document.getElementById('gallery-search-clear');
  searchInput.addEventListener('input', () => {
    state.searchText = searchInput.value;
    clearBtn.classList.toggle('hidden', !state.searchText);
    renderGallery();
  });
  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    state.searchText = '';
    clearBtn.classList.add('hidden');
    renderGallery();
  });

  // 画廊/列表切换与悬浮新建
  document.getElementById('btn-toggle-layout').addEventListener('click', () => {
    state.isListLayout = !state.isListLayout;
    renderGallery();
  });
  document.getElementById('btn-fab-new').addEventListener('click', () => openEditorModal(null));

  // 收件箱批量归档（支持一键撤回）
  document.getElementById('btn-archive-all').addEventListener('click', async () => {
    const affected = state.items.filter(i => i.isInInbox);
    if (!affected.length) return;
    const now = new Date().toISOString();
    for (const item of affected) {
      item.isInInbox = false;
      item.updatedAt = now;
      await db.putItem(item);
    }
    await reloadData();
    showToast(`已将 ${affected.length} 条全部移入画廊`, {
      onUndo: async () => {
        for (const item of affected) {
          item.isInInbox = true;
          item.updatedAt = new Date().toISOString();
          await db.putItem(item);
        }
        await reloadData();
      }
    });
  });

  // 导入好友 .pvault / .zip 配方包
  const packInput = document.getElementById('input-import-pack');
  packInput.addEventListener('change', async () => {
    const file = packInput.files?.[0];
    packInput.value = '';
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsedItems = await parseRecipePackBytes(bytes);
      let importedCount = 0;

      for (const parsed of parsedItems) {
        const resolvedCatIds = [];
        for (const catName of parsed.categoryNames) {
          let existingCat = state.categories.find(c => c.name === catName);
          if (!existingCat) {
            existingCat = {
              id: crypto.randomUUID(),
              name: catName,
              colorHex: COLOR_PALETTE[state.categories.length % COLOR_PALETTE.length],
              sortOrder: state.categories.length,
              lastUsedAt: new Date().toISOString()
            };
            await db.putCategory(existingCat);
            state.categories.push(existingCat);
          }
          resolvedCatIds.push(existingCat.id);
        }

        const savedAtts = [];
        for (const att of parsed.attachments) {
          const attId = crypto.randomUUID();
          const mimeGuess = att.kind === 'image' ? `image/${att.fileExtension === 'jpg' ? 'jpeg' : att.fileExtension}`
            : (att.kind === 'video' ? `video/${att.fileExtension}` : 'application/octet-stream');
          const blob = new Blob([att.bytes], { type: mimeGuess });
          let thumbBlob = null;
          let pixelWidth = 0;
          let pixelHeight = 0;
          let durationSeconds = 0;
          if (att.kind === 'image') {
            ({ thumbBlob, pixelWidth, pixelHeight } = await generateImageThumbnail(blob));
          } else if (att.kind === 'video') {
            ({ thumbBlob, pixelWidth, pixelHeight, durationSeconds } = await generateVideoThumbnail(blob));
          }
          await db.putMedia({ id: attId, blob, thumbBlob, fileSizeBytes: att.bytes.length });
          savedAtts.push({
            id: attId,
            kind: att.kind,
            role: att.role,
            originalFileName: att.originalFileName,
            fileExtension: att.fileExtension,
            fileSizeBytes: att.bytes.length,
            pixelWidth,
            pixelHeight,
            durationSeconds
          });
        }

        const now = new Date().toISOString();
        await db.putItem({
          id: crypto.randomUUID(),
          title: parsed.title,
          modality: parsed.modality,
          positivePrompt: parsed.positivePrompt,
          negativePrompt: parsed.negativePrompt,
          notes: parsed.notes,
          sourceURL: parsed.sourceURL,
          sourceAuthor: parsed.sourceAuthor,
          modelTag: parsed.modelTag,
          parameters: parsed.parameters,
          categoryIds: resolvedCatIds,
          attachments: savedAtts,
          isInInbox: false,
          createdAt: now,
          updatedAt: now
        });
        importedCount += 1;
      }

      await reloadData();
      switchTab('gallery');
      showToast(`已成功导入 ${importedCount} 条好友配方`);
    } catch (err) {
      showToast(`导入失败：${err.message}`, { style: 'error' });
    }
  });

  await reloadData();
  fetchDailyCuratedData();
}

bootstrap();
