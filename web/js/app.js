/*
 * Kairos 照片整理器
 * 界面在 WebView 中运行；所有读取/移动/新建相册/删除都通过 window.__kairosNative
 * 调原生 MediaStore。应用不联网、不上传。
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const native = window.__kairosNative;
  const MB = 1024 * 1024;
  const DAY = 24 * 60 * 60 * 1000;
  const CHUNK_SIZE = 300;
  // 相册排序是容易误触的手势：要求按住更久、手指基本不动，并且这段时间内没有滚动。
  const ALBUM_LONG_PRESS_MS = 700;
  const ALBUM_LONG_PRESS_SLOP = 10;
  const PANEL_SCROLL_PAUSE_MS = 160;
  const KEYS = {
    scope: 'kairos.org.scope.v1',
    settings: 'kairos.org.settings.v1',
    session: 'kairos.org.session.v1',
    albumOrder: 'kairos.org.albumOrder.v1',
    albumMeta: 'kairos.org.albumMeta.v1'
  };

  const TIME_PRESETS = [
    { id: 'all', label: '全部时间', desc: '从最新的照片开始' },
    { id: '7', label: '近 7 天', desc: '最近一周拍的照片' },
    { id: '30', label: '近 30 天', desc: '最近一个月拍的照片' },
    { id: 'year', label: '今年', desc: '今年 1 月 1 日之后拍的照片' },
    { id: 'custom', label: '自定义日期', desc: '自己选开始和结束日期' }
  ];
  const SIZE_PRESETS = [
    { id: 'any', label: '不限大小', minSize: 0 },
    { id: '5', label: '大于 5 MB', minSize: 5 * MB },
    { id: '10', label: '大于 10 MB', minSize: 10 * MB },
    { id: '20', label: '大于 20 MB', minSize: 20 * MB },
    { id: '50', label: '大于 50 MB', minSize: 50 * MB }
  ];

  const app = {
    permission: 'none',
    status: {},
    albums: [],
    albumsLoaded: false,
    albumsDirty: false,
    albumTiles: new Map(),
    albumOrder: [],
    albumMeta: {},
    albumSortMode: false,
    albumDrag: null,
    albumClickGuardUntil: 0,
    originalViewerOpen: false,
    tab: 'organize',
    scope: defaultScope(),
    actionLockUntil: 0,
    swipeClickGuardUntil: 0,
    summary: { loading: false, count: 0, totalSize: 0, error: null },
    session: null,
    grantedIds: new Set(),
    settings: { rememberScope: true },
    bootstrapped: false,
    starting: false,
    actionPending: false,
    consentInFlight: false,
    requestingPermission: false,
    sheetType: null,
    sheetOnClose: null,
    sheetLocked: false,
    sheetCloseTimer: null,
    toastTimer: null,
    toastHideTimer: null,
    busyDepth: 0
  };

  const originalViewerState = {
    photo: null,
    scale: 1,
    tx: 0,
    ty: 0,
    openAt: 0,
    fallbackUsed: false
  };

  let seq = 0;
  const pending = new Map();

  window.KairosBridge = {
    _onResult: function (id, result) {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (result && result.ok) {
        entry.resolve(result.data || {});
      } else {
        const data = (result && result.data) || {};
        const error = new Error(data.message || '原生操作失败');
        error.code = data.error || 'native_error';
        entry.reject(error);
      }
    }
  };

  /* ========================================================================
     通用小工具
     ======================================================================== */

  function callAsync(method, ...args) {
    return new Promise((resolve, reject) => {
      if (!native || typeof native[method] !== 'function') {
        reject(new Error('原生桥不可用（请在 Kairos App 中打开）'));
        return;
      }
      const id = 'r' + (++seq);
      pending.set(id, { resolve, reject });
      try {
        native[method](id, ...args);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  function readSync(method, ...args) {
    if (!native || typeof native[method] !== 'function') {
      throw new Error('原生桥不可用（请在 Kairos App 中打开）');
    }
    const raw = native[method](...args);
    const result = JSON.parse(raw);
    if (!result || !result.ok) {
      const error = new Error((result && result.message) || '读取失败');
      error.code = (result && result.error) || 'read_failed';
      throw error;
    }
    return result;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function sameId(a, b) {
    return String(a) === String(b);
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }

  function folderName(relativePath) {
    if (!relativePath) return '';
    let p = String(relativePath).replace(/\/+$/, '');
    const i = p.lastIndexOf('/');
    return i >= 0 ? p.slice(i + 1) : p;
  }

  function isoDate(date) {
    const d = date instanceof Date ? date : new Date(date);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function startOfDate(value) {
    if (!value) return null;
    const parts = String(value).split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0).getTime();
  }

  function endOfDate(value) {
    if (!value) return null;
    const parts = String(value).split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    return new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999).getTime();
  }

  function showToast(text, duration = 1900) {
    const elToast = $('toast');
    if (!elToast) return;
    clearTimeout(app.toastTimer);
    clearTimeout(app.toastHideTimer);
    elToast.textContent = text;
    elToast.hidden = false;
    requestAnimationFrame(() => elToast.classList.add('is-visible'));
    app.toastTimer = setTimeout(() => {
      elToast.classList.remove('is-visible');
      app.toastHideTimer = setTimeout(() => { elToast.hidden = true; }, 220);
    }, duration);
  }

  function showBusy(text) {
    app.busyDepth += 1;
    $('busyText').textContent = text || '请稍候…';
    $('busyOverlay').hidden = false;
  }

  function hideBusy() {
    app.busyDepth = Math.max(0, app.busyDepth - 1);
    if (app.busyDepth === 0) $('busyOverlay').hidden = true;
  }

  function actionsLocked() {
    return Date.now() < (app.actionLockUntil || 0);
  }

  /* ========================================================================
     存储
     ======================================================================== */

  function defaultScope() {
    const now = new Date();
    return {
      mode: 'time',
      timePreset: 'all',
      fromDate: isoDate(new Date(now.getTime() - 29 * DAY)),
      toDate: isoDate(now),
      sizePreset: 'any',
      albums: []
    };
  }

  function normalizeScope(raw) {
    const base = defaultScope();
    if (!raw || typeof raw !== 'object') return base;
    const s = Object.assign({}, base, raw);
    if (!['time', 'size', 'album'].includes(s.mode)) s.mode = 'time';
    if (!TIME_PRESETS.some((p) => p.id === s.timePreset)) s.timePreset = 'all';
    if (!SIZE_PRESETS.some((p) => p.id === s.sizePreset)) s.sizePreset = 'any';
    s.albums = Array.isArray(s.albums) ? s.albums.filter((x) => typeof x === 'string') : [];
    if (!s.fromDate) s.fromDate = base.fromDate;
    if (!s.toDate) s.toDate = base.toDate;
    return s;
  }

  function loadLocalState() {
    try {
      const settings = JSON.parse(localStorage.getItem(KEYS.settings) || 'null');
      if (settings && typeof settings === 'object') {
        app.settings.rememberScope = settings.rememberScope !== false;
      }
    } catch (e) { /* 用默认值 */ }
    try {
      const order = JSON.parse(localStorage.getItem(KEYS.albumOrder) || '[]');
      app.albumOrder = Array.isArray(order) ? order.filter((id) => typeof id === 'string') : [];
    } catch (e) { app.albumOrder = []; }
    try {
      const meta = JSON.parse(localStorage.getItem(KEYS.albumMeta) || '{}');
      app.albumMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
    } catch (e) { app.albumMeta = {}; }
    if (app.settings.rememberScope) {
      try {
        const scope = JSON.parse(localStorage.getItem(KEYS.scope) || 'null');
        app.scope = normalizeScope(scope);
      } catch (e) { app.scope = defaultScope(); }
    } else {
      app.scope = defaultScope();
    }
  }

  function saveSettings() {
    try { localStorage.setItem(KEYS.settings, JSON.stringify(app.settings)); } catch (e) { /* 忽略 */ }
  }

  function saveScope() {
    try { localStorage.setItem(KEYS.scope, JSON.stringify(app.scope)); } catch (e) { /* 忽略 */ }
  }

  function compactPhoto(p) {
    return {
      id: p.id, name: p.name || '', path: p.path || '', album: p.album || '',
      size: p.size || 0, mime: p.mime || '', date: p.date || 0
    };
  }

  function hydratePhoto(p) {
    const id = p.id;
    return Object.assign({}, p, {
      thumb: p.thumb || `/__media/thumb/${id}?size=360`,
      preview: p.preview || `/__media/thumb/${id}?size=1600`
    });
  }

  function saveSession() {
    if (!app.session) {
      try { localStorage.removeItem(KEYS.session); } catch (e) { /* 忽略 */ }
      return;
    }
    try {
      const s = app.session;
      const data = {
        v: 1,
        startedAt: s.startedAt || Date.now(),
        scope: s.scope || null,
        index: s.index || 0,
        counts: s.counts || { moved: 0, deleted: 0 },
        skippedIds: s.skippedIds || [],
        history: s.history || [],
        queue: (s.queue || []).map(compactPhoto)
      };
      localStorage.setItem(KEYS.session, JSON.stringify(data));
    } catch (e) {
      showToast('进度保存失败（本地存储可能已满）');
    }
  }

  function loadSessionFromStorage() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEYS.session) || 'null');
      if (!raw || raw.v !== 1 || !Array.isArray(raw.queue) || !raw.queue.length) {
        app.session = null;
        return;
      }
      app.session = {
        startedAt: Number(raw.startedAt) || Date.now(),
        scope: raw.scope || null,
        queue: raw.queue.map(hydratePhoto),
        index: Math.max(0, Math.min(Number(raw.index) || 0, raw.queue.length)),
        counts: {
          moved: Math.max(0, Number(raw.counts && raw.counts.moved) || 0),
          deleted: Math.max(0, Number(raw.counts && raw.counts.deleted) || 0)
        },
        skippedIds: Array.isArray(raw.skippedIds) ? raw.skippedIds : [],
        history: Array.isArray(raw.history) ? raw.history : []
      };
      app.grantedIds = new Set();
    } catch (e) {
      app.session = null;
    }
  }

  /* ========================================================================
     范围与统计
     ======================================================================== */

  function currentScopeSpec() {
    const s = app.scope;
    if (s.mode === 'size') {
      const preset = SIZE_PRESETS.find((x) => x.id === s.sizePreset) || SIZE_PRESETS[0];
      return { mode: 'size', minSize: preset.minSize };
    }
    if (s.mode === 'album') {
      return { mode: 'album', albums: s.albums.slice() };
    }
    const spec = { mode: 'time' };
    if (s.timePreset === '7') spec.from = Date.now() - 7 * DAY;
    else if (s.timePreset === '30') spec.from = Date.now() - 30 * DAY;
    else if (s.timePreset === 'year') {
      const now = new Date();
      spec.from = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0).getTime();
    } else if (s.timePreset === 'custom') {
      const from = startOfDate(s.fromDate);
      const to = endOfDate(s.toDate);
      if (from !== null) spec.from = from;
      if (to !== null) spec.to = to;
    }
    return spec;
  }

  function scopeHint() {
    const s = app.scope;
    if (s.mode === 'size') return '';
    if (s.mode === 'album') {
      return s.albums.length ? '按来源相册筛选，新 → 旧' : '请先选择来源相册';
    }
    if (s.timePreset === 'custom') return '按拍摄时间，新 → 旧';
    return '按拍摄时间，新 → 旧';
  }

  let summarySeq = 0;

  async function refreshSummary() {
    const seqNow = ++summarySeq;
    if (app.permission !== 'full') {
      app.summary = { loading: false, count: 0, totalSize: 0, error: null };
      renderScopeSummary();
      return;
    }
    const spec = currentScopeSpec();
    if (spec.mode === 'album' && (!spec.albums || spec.albums.length === 0)) {
      app.summary = { loading: false, count: 0, totalSize: 0, error: null };
      renderScopeSummary();
      return;
    }
    app.summary = { loading: true, count: app.summary.count || 0, totalSize: app.summary.totalSize || 0, error: null };
    renderScopeSummary();
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (seqNow !== summarySeq) return;
    try {
      const res = readSync('getScopeSummary', JSON.stringify(spec));
      if (seqNow !== summarySeq) return;
      app.summary = { loading: false, count: res.count || 0, totalSize: res.totalSize || 0, error: null };
    } catch (error) {
      if (seqNow !== summarySeq) return;
      app.summary = { loading: false, count: 0, totalSize: 0, error: error.message };
    }
    renderScopeSummary();
  }

  /* ========================================================================
     权限与启动
     ======================================================================== */

  function readStatus() {
    if (!native || typeof native.getStatus !== 'function') return null;
    try { return JSON.parse(native.getStatus()); } catch (e) { return null; }
  }

  function updatePermissionUI() {
    const state = app.permission;
    if (state === 'full') {
      $('permissionGate').hidden = true;
    } else {
      const gate = $('permissionGate');
      $('permissionGate').hidden = false;
      if (state === 'partial') {
        $('gateTitle').textContent = '只能看到部分照片';
        $('gateText').textContent = '目前只允许 Kairos 访问你选中的那部分照片。要整理手机里的全部相册，请在系统设置里把照片权限改为「允许访问所有照片」。';
        $('gateAllow').textContent = '再次申请全部访问';
      } else {
        $('gateTitle').textContent = '允许访问照片';
        $('gateText').textContent = 'Kairos 需要读取你的相册，才能把照片整理到不同相册。所有处理都在本机完成，不会上传。';
        $('gateAllow').textContent = '允许访问全部照片';
      }
      void gate;
    }
    // 设置页
    if ($('settingsPerm')) {
      const dot = $('settingsDot');
      const map = { full: '允许访问全部照片', partial: '仅允许访问部分照片', none: '尚未授权' };
      $('settingsPerm').textContent = map[state] || state;
      $('settingsPermHint').textContent = state === 'full'
        ? '可以读取手机里的全部照片。'
        : state === 'partial'
          ? '只能读取系统允许的那部分照片。要整理全部相册，请改为「允许访问所有照片」。'
          : '请允许 Kairos 访问照片。';
      if (dot) dot.className = 'dot ' + state;
      const btn = $('settingsPermBtn');
      if (btn) {
        btn.disabled = state === 'full' || app.requestingPermission;
        btn.textContent = state === 'full' ? '已允许全部照片' : (state === 'partial' ? '申请全部照片访问' : '允许访问照片');
      }
    }
  }

  async function requestFullAccess() {
    if (app.requestingPermission || !native) return;
    app.requestingPermission = true;
    if ($('gateAllow')) $('gateAllow').disabled = true;
    if ($('settingsPermBtn')) $('settingsPermBtn').disabled = true;
    try {
      const data = await callAsync('requestPermission');
      const previous = app.permission;
      const status = readStatus();
      if (status) {
        app.permission = status.permission || 'none';
        app.status = status;
        try { void data; } catch (e) { /* 忽略 */ }
      }
      updatePermissionUI();
      if (app.permission === 'full') {
        if (!app.bootstrapped) {
          bootstrap();
        } else if (previous !== 'full') {
          afterPermissionRegained();
        }
      }
    } catch (error) {
      showToast('没有拿到权限：' + error.message);
    } finally {
      app.requestingPermission = false;
      if ($('gateAllow')) $('gateAllow').disabled = false;
      updatePermissionUI();
    }
  }

  async function onGateAllow() {
    await requestFullAccess();
  }

  function afterPermissionRegained() {
    loadAlbums();
    if (app.tab === 'start') {
      renderStart();
      refreshSummary();
    } else if (app.tab === 'organize') {
      app.albumsDirty = true;
      renderOrganize();
      maybeEnsureConsent();
    } else if (app.tab === 'settings') {
      renderSettings();
    }
  }

  function bootstrap() {
    if (app.bootstrapped || app.permission !== 'full') return;
    app.bootstrapped = true;
    loadAlbums();
    loadSessionFromStorage();
    setTab('organize');
    if (app.session && app.session.index < app.session.queue.length) {
      setTimeout(() => { maybeEnsureConsent(); }, 100);
    }
  }

  function applyStatusAndMaybeBootstrap() {
    const status = readStatus();
    if (!status) {
      $('permissionGate').hidden = false;
      $('gateTitle').textContent = '无法打开相册';
      $('gateText').textContent = '原生界面没有响应。请关闭应用后重新打开。';
      $('gateAllow').hidden = true;
      $('gateSettings').hidden = true;
      return;
    }
    app.status = status;
    app.permission = status.permission || 'none';
    updatePermissionUI();
    if (app.permission === 'full' && !app.bootstrapped) bootstrap();
    else if (app.tab === 'settings') renderSettings();
  }

  function onNativeResume() {
    if (!native) return;
    const previous = app.permission;
    const status = readStatus();
    if (!status) return;
    app.status = status;
    if ((status.permission || 'none') === app.permission) return;
    app.permission = status.permission || 'none';
    updatePermissionUI();
    if (app.permission === 'full') {
      if (!app.bootstrapped) bootstrap();
      else if (previous !== 'full') afterPermissionRegained();
    } else if (app.tab === 'settings') {
      renderSettings();
    }
  }

  function handleBack() {
    if (app.originalViewerOpen) {
      closeOriginalViewer();
      return true;
    }
    if (app.albumSortMode) {
      exitAlbumSortMode();
      return true;
    }
    if (!$('sheetLayer').hidden) {
      if (!app.sheetLocked) closeSheet();
      return true;
    }
    if (app.permission !== 'full') return false;
    if (app.tab !== 'organize') {
      setTab('organize');
      return true;
    }
    return false;
  }

  /* ========================================================================
     相册数据
     ======================================================================== */

  function loadAlbums() {
    if (app.permission !== 'full') return false;
    try {
      const res = readSync('listAlbums');
      app.albums = (res.albums || []).map((a) => ({ id: a.id, name: a.name || folderName(a.id), count: Number(a.count) || 0, cover: a.cover || '' }));
      applyAlbumOrder();
      app.albumsLoaded = true;
      const valid = new Set(app.albums.map((a) => a.id));
      app.scope.albums = app.scope.albums.filter((id) => valid.has(id));
      return true;
    } catch (error) {
      showToast('读取相册失败：' + error.message);
      return false;
    }
  }

  function albumById(id) {
    return app.albums.find((a) => a.id === id) || null;
  }

  function albumMetaFor(id) {
    const meta = app.albumMeta && app.albumMeta[id];
    return meta && typeof meta === 'object' ? meta : {};
  }

  function albumDisplayName(album) {
    const meta = albumMetaFor(album.id);
    const alias = typeof meta.alias === 'string' ? meta.alias.trim() : '';
    return alias || album.name;
  }

  function albumCustomCoverId(album) {
    const id = Number(albumMetaFor(album.id).coverId);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  function albumSystemCoverId(album) {
    const match = /\/__media\/thumb\/(\d+)/.exec(album.cover || '');
    return match ? Number(match[1]) : null;
  }

  function albumDisplayCover(album) {
    const id = albumCustomCoverId(album);
    return id ? `/__media/thumb/${id}?size=320` : (album.cover || '');
  }

  function writeAlbumMeta() {
    try { localStorage.setItem(KEYS.albumMeta, JSON.stringify(app.albumMeta)); } catch (e) { /* 忽略 */ }
  }

  function setAlbumMeta(albumId, aliasInput, coverId) {
    const meta = {};
    const alias = String(aliasInput || '').trim();
    if (alias) meta.alias = alias;
    if (coverId) meta.coverId = Number(coverId);
    if (Object.keys(meta).length) app.albumMeta[albumId] = meta;
    else delete app.albumMeta[albumId];
    writeAlbumMeta();
  }

  function applyAlbumOrder() {
    if (!app.albumOrder.length) return;
    const rank = new Map(app.albumOrder.map((id, index) => [id, index]));
    app.albums.sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }

  function saveAlbumOrderFromGrid() {
    const grid = $('albumGrid');
    if (!grid) return;
    const ids = Array.from(grid.querySelectorAll('.album-tile:not(.new)'))
      .map((tile) => tile.dataset.albumId)
      .filter(Boolean);
    app.albumOrder = ids;
    try { localStorage.setItem(KEYS.albumOrder, JSON.stringify(ids)); } catch (e) { /* 忽略 */ }
    const byId = new Map(app.albums.map((album) => [album.id, album]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    const rest = app.albums.filter((album) => !ids.includes(album.id));
    app.albums = ordered.concat(rest);
  }

  function applyAlbumMove(photo, fromPath, fromName, toPath, toName, coverThumb) {
    let changed = false;
    if (fromPath && fromPath !== toPath) {
      const from = albumById(fromPath);
      if (from) {
        from.count = Math.max(0, from.count - 1);
        if (from.count === 0) {
          app.albums = app.albums.filter((a) => a !== from);
          changed = true;
        }
      }
    }
    let to = albumById(toPath);
    if (!to) {
      to = { id: toPath, name: toName || folderName(toPath), count: 0, cover: coverThumb || photo.thumb || '' };
      app.albums.push(to);
      changed = true;
    }
    to.count += 1;
    if (coverThumb) to.cover = coverThumb;
    photo.path = toPath;
    photo.album = to.name;
    return changed;
  }

  function removePhotoFromAlbums(photo) {
    const from = albumById(photo.path);
    if (!from) return false;
    from.count = Math.max(0, from.count - 1);
    if (from.count === 0) {
      app.albums = app.albums.filter((a) => a !== from);
      return true;
    }
    return false;
  }

  /* ========================================================================
     标签页与通用渲染
     ======================================================================== */

  function setTab(tab) {
    if (!['organize', 'start', 'settings'].includes(tab)) tab = 'organize';
    if (app.albumSortMode && tab !== 'organize') exitAlbumSortMode({ silent: true });
    app.tab = tab;
    for (const name of ['organize', 'start', 'settings']) {
      const view = $('view-' + name);
      if (view) view.hidden = name !== tab;
      const btn = document.querySelector(`.tab[data-tab="${name}"]`);
      if (btn) btn.classList.toggle('is-active', name === tab);
    }
    if (tab === 'organize') {
      if (!app.albumsLoaded && app.permission === 'full') loadAlbums();
      renderOrganize();
      requestAnimationFrame(layoutCarousel);
      if (app.session && app.session.index < app.session.queue.length) {
        setTimeout(maybeEnsureConsent, 80);
      }
    } else if (tab === 'start') {
      if (app.permission === 'full' && !app.albumsLoaded) loadAlbums();
      renderStart();
      refreshSummary();
    } else {
      renderSettings();
    }
  }

  function renderSettings() {
    const status = app.status || {};
    updatePermissionUI();
    $('rememberScope').checked = app.settings.rememberScope !== false;
    $('versionText').textContent = status.app ? 'v' + status.app : '—';
    $('deviceText').textContent = status.model || '—';
  }

  /* ========================================================================
     开始页
     ======================================================================== */

  function selectedAlbumNames() {
    const names = app.scope.albums
      .map((id) => albumById(id))
      .filter(Boolean)
      .map((a) => albumDisplayName(a));
    return names;
  }

  function renderStart() {
    document.querySelectorAll('#modeSegment .segment-btn').forEach((btn) => {
      const active = btn.dataset.mode === app.scope.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    renderScopeOptions();
    renderScopeSummary();
    renderSessionBanner();
    updateStartButton();
  }

  function renderSessionBanner() {
    const banner = $('sessionBanner');
    if (!app.session) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    const s = app.session;
    if (s.index >= s.queue.length) {
      $('bannerTitle').textContent = '上一次整理已完成';
      $('bannerSub').textContent = `已移动 ${s.counts.moved} 张 · 跳过 ${s.skippedIds.length} 张`;
      $('resumeBtn').textContent = '查看结果';
    } else {
      $('bannerTitle').textContent = '还有一次整理没做完';
      $('bannerSub').textContent = `还剩 ${s.queue.length - s.index} 张`;
      $('resumeBtn').textContent = '继续整理';
    }
  }

  function optionalButton(preset, selected, onSelect, index) {
    const btn = el('button', 'option-row');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
    const main = el('span', 'option-main');
    main.append(el('span', 'option-label', preset.label));
    if (preset.desc) main.append(el('span', 'option-desc', preset.desc));
    const check = el('span', 'check');
    check.setAttribute('aria-hidden', 'true');
    btn.append(main, check);
    btn.addEventListener('click', onSelect);
    return btn;
  }

  function renderScopeOptions() {
    const box = $('scopeOptions');
    box.replaceChildren();
    const s = app.scope;

    if (s.mode === 'time') {
      const list = el('div', 'option-list');
      for (const preset of TIME_PRESETS) {
        list.append(optionalButton(preset, s.timePreset === preset.id, () => {
          if (app.scope.timePreset === preset.id) return;
          app.scope.timePreset = preset.id;
          if (preset.id === 'custom') {
            if (!app.scope.fromDate) app.scope.fromDate = isoDate(new Date(Date.now() - 29 * DAY));
            if (!app.scope.toDate) app.scope.toDate = isoDate(new Date());
          }
          saveScope();
          renderStart();
          refreshSummary();
        }));
      }
      box.append(list);
      if (s.timePreset === 'custom') {
        const range = el('div', 'date-range');
        const fields = [
          { key: 'fromDate', label: '从' },
          { key: 'toDate', label: '到' }
        ];
        for (const f of fields) {
          const wrap = el('label', 'date-field');
          wrap.append(el('span', '', f.label));
          wrap.firstChild.className = 'date-label';
          const input = document.createElement('input');
          input.type = 'date';
          input.value = app.scope[f.key] || '';
          input.setAttribute('aria-label', f.label);
          input.addEventListener('change', () => {
            app.scope[f.key] = input.value;
            saveScope();
            refreshSummary();
          });
          wrap.append(input);
          range.append(wrap);
        }
        box.append(range);
      }
      return;
    }

    if (s.mode === 'size') {
      const list = el('div', 'option-list');
      for (const preset of SIZE_PRESETS) {
        list.append(optionalButton(preset, s.sizePreset === preset.id, () => {
          if (app.scope.sizePreset === preset.id) return;
          app.scope.sizePreset = preset.id;
          saveScope();
          renderStart();
          refreshSummary();
        }));
      }
      box.append(list);
      return;
    }

    // 按相册
    const row = el('button', 'album-scope-row');
    row.type = 'button';
    row.id = 'pickAlbumsBtn';
    const main = el('span', 'album-scope-main');
    main.append(el('span', 'album-scope-title', '来源相册'));
    const names = selectedAlbumNames();
    const subText = names.length ? names.join('、') : '还没有选择；可多选';
    main.append(el('span', 'album-scope-sub', subText));
    const chev = el('span', 'chevron');
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>';
    row.append(main, chev);
    row.addEventListener('click', openAlbumPickerSheet);
    box.append(row);
  }

  function renderScopeSummary() {
    const summary = app.summary;
    const countEl = $('scopeCount');
    const sizeEl = $('scopeSize');
    const hintEl = $('scopeHint');
    if (!countEl) return;
    if (summary.loading) {
      countEl.textContent = '…';
      sizeEl.textContent = '计算中';
      hintEl.textContent = scopeHint();
    } else if (summary.error) {
      countEl.textContent = '—';
      sizeEl.textContent = '—';
      hintEl.textContent = '读取范围失败';
    } else {
      countEl.textContent = `${summary.count} 张`;
      sizeEl.textContent = formatBytes(summary.totalSize);
      hintEl.textContent = scopeHint();
    }
    updateStartButton();
  }

  function updateStartButton() {
    const btn = $('startBtn');
    if (!btn) return;
    const disabled = app.permission !== 'full' || app.starting || app.summary.loading || app.summary.count === 0;
    btn.disabled = disabled;
    btn.textContent = app.starting ? '正在准备…' : '开始整理';
  }

  function openAlbumPickerSheet() {
    const selected = new Set(app.scope.albums);
    const sheet = $('sheet');
    const html = `
      <div class="sheet-grabber"></div>
      <div class="sheet-pick-head">
        <h2 class="sheet-title" id="sheetTitle" style="margin-bottom:0">选择来源相册</h2>
        <span class="sheet-pick-count" id="pickCountLabel"></span>
      </div>
      <p class="sheet-text" style="margin-top:8px">可以多选。只整理这些相册里的照片，按拍摄时间从新到旧。</p>
      <div class="pick-grid" id="pickGrid"></div>
      <div class="sheet-actions">
        <button class="btn primary" id="pickDone" type="button">完成</button>
      </div>
    `;
    openSheet(html, 'album-picker', () => { renderStart(); });
    const grid = $('pickGrid');
    const countLabel = $('pickCountLabel');
    if (!app.albums.length) {
      grid.append(el('p', 'hint', '还没有读取到系统相册。'));
    }
    const updateCount = () => {
      countLabel.textContent = `已选 ${selected.size} 本`;
      countLabel.style.color = selected.size ? 'var(--blue)' : '';
    };
    updateCount();

    for (const album of app.albums) {
      const tile = el('button', 'pick-tile');
      tile.type = 'button';
      tile.dataset.albumId = album.id;
      const cover = el('span', 'album-cover');
      const coverSrc = albumDisplayCover(album);
      if (coverSrc) {
        const img = document.createElement('img');
        img.src = coverSrc;
        img.alt = '';
        img.loading = 'lazy';
        img.draggable = false;
        cover.append(img);
      }
      const check = el('span', 'pick-check');
      check.setAttribute('aria-hidden', 'true');
      cover.append(check);
      const name = el('span', 'pick-name', albumDisplayName(album));
      const count = el('span', 'pick-count', `${album.count} 张`);
      tile.append(cover, name, count);
      const refreshSelected = () => {
        tile.classList.toggle('is-selected', selected.has(album.id));
        updateCount();
      };
      refreshSelected();
      tile.addEventListener('click', () => {
        if (selected.has(album.id)) selected.delete(album.id);
        else selected.add(album.id);
        app.scope.albums = Array.from(selected);
        saveScope();
        refreshSelected();
        refreshSummary();
      });
      grid.append(tile);
    }

    $('pickDone').addEventListener('click', () => { closeSheet(); });
  }

  /* ========================================================================
     整理页
     ======================================================================== */

  function currentPhoto() {
    if (!app.session) return null;
    return app.session.queue[app.session.index] || null;
  }

  function renderOrganize(options = {}) {
    const s = app.session;
    const main = $('organizeMain');
    const empty = $('organizeEmpty');
    const complete = $('organizeComplete');
    if (!s) {
      main.hidden = true;
      complete.hidden = true;
      empty.hidden = false;
      return;
    }
    if (s.index >= s.queue.length) {
      main.hidden = true;
      empty.hidden = true;
      complete.hidden = false;
      renderComplete();
      return;
    }
    empty.hidden = true;
    complete.hidden = true;
    main.hidden = false;

    if (!app.albumsLoaded && app.permission === 'full') {
      loadAlbums();
      app.albumsDirty = true;
    }

    renderStage(options);
    if (options.albumStructureChanged) {
      refreshAlbumGridKeepScroll();
      app.albumsDirty = false;
    } else if (app.albumsDirty || !app.albumTiles.size) {
      renderAlbumGrid();
      app.albumsDirty = false;
    } else {
      syncAlbumGrid();
    }
  }

  function setCarouselImage(img, statusCard, src) {
    if (src) {
      if (img.getAttribute('src') !== src) img.src = src;
      statusCard.classList.add('has-image');
    } else {
      img.removeAttribute('src');
      statusCard.classList.remove('has-image');
    }
  }

  // 按原图比例把上一张 / 本张 / 下一张缩放到舞台里；圆角跟着图片本身走，
  // 不再用固定比例的黑底或渐变蒙版裁切。
  function fitCarouselImage(img, card, maxWidth, maxHeight) {
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (!nw || !nh) return false;
    const scale = Math.min(maxWidth / nw, maxHeight / nh);
    card.style.width = Math.max(1, Math.round(nw * scale)) + 'px';
    card.style.height = Math.max(1, Math.round(nh * scale)) + 'px';
    return true;
  }

  function layoutCarousel() {
    const carousel = $('carousel');
    if (!carousel) return;
    const width = carousel.clientWidth;
    const height = carousel.clientHeight;
    if (!width || !height) return;

    const usable = Math.max(0, width);
    fitCarouselImage($('currentImg'), $('currentCard'), usable * 0.58, height);

    for (const [imgId, cardId] of [['prevImg', 'prevCard'], ['nextImg', 'nextCard']]) {
      const img = $(imgId);
      const card = $(cardId);
      if (!img || !card) continue;
      if (!fitCarouselImage(img, card, usable * 0.21, height * 0.74)) {
        card.style.width = '';
        card.style.height = '';
      }
    }
  }

  function renderStage(options = {}) {
    const s = app.session;
    if (!s) return;
    const photo = s.queue[s.index];
    if (!photo) return;
    const next = s.queue[s.index + 1] || null;
    const lastEntry = s.history.length ? s.history[s.history.length - 1] : null;
    const prev = lastEntry ? s.queue.find((p) => sameId(p.id, lastEntry.photoId)) : null;
    const hasPrev = !!lastEntry;
    const hasNext = !!next;

    $('progressText').textContent = `第 ${s.index + 1} 张 / 共 ${s.queue.length} 张`;
    $('remainingText').textContent = `还剩 ${s.queue.length - s.index} 张`;

    setCarouselImage($('prevImg'), $('prevCard'), prev ? prev.thumb : null);
    setCarouselImage($('nextImg'), $('nextCard'), next ? next.thumb : null);
    $('prevCard').disabled = !hasPrev;
    $('prevLabel').disabled = !hasPrev;
    // 最后一张没有下一张预览，但「下一张/跳过」仍然要能把最后一张跳过去并结束整理。
    $('nextCard').disabled = false;
    $('nextLabel').disabled = false;
    const prevGhost = $('prevCard').querySelector('.card-ghost');
    const nextGhost = $('nextCard').querySelector('.card-ghost');
    if (prevGhost) prevGhost.textContent = '撤销';
    if (nextGhost) nextGhost.textContent = hasNext ? '跳过' : '完成';
    const nextLabelText = $('nextLabel').querySelector('span');
    if (nextLabelText) nextLabelText.textContent = hasNext ? '下一张' : '完成';

    const prevBadge = $('prevBadge');
    if (prevBadge) {
      const type = lastEntry && prev ? lastEntry.type : '';
      prevBadge.hidden = !type;
      prevBadge.classList.toggle('is-done', type === 'move');
      prevBadge.classList.toggle('is-skip', type === 'skip');
    }

    const currentImg = $('currentImg');
    if (currentImg.getAttribute('src') !== photo.preview) currentImg.src = photo.preview;
    currentImg.alt = photo.name || '本张照片';
    $('stageBackdrop').style.backgroundImage = `url("${photo.preview}")`;

    requestAnimationFrame(layoutCarousel);
    syncAlbumGrid();
    warmPhotos();
    if (options.animate) animateCarousel(options.direction || 'forward');
  }

  function animateCarousel(direction) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!document.querySelector('.carousel')) return;
    const forward = direction !== 'back';
    const dx = forward ? 24 : -24;
    const opts = { duration: 360, easing: 'cubic-bezier(0.22, 0.8, 0.24, 1)' };
    const center = $('currentCard');
    const prev = $('prevCard');
    const next = $('nextCard');
    if (center && center.animate) {
      center.animate([
        { opacity: 0, transform: `translateX(${dx}px) scale(0.93)` },
        { opacity: 1, transform: 'translateX(0) scale(1)' }
      ], opts);
    }
    for (const card of [prev, next]) {
      if (!card || !card.animate) continue;
      const targetOpacity = card.disabled ? 0.28 : 1;
      card.animate([
        { opacity: 0, transform: `translateX(${dx * 0.6}px) scale(0.9)` },
        { opacity: targetOpacity, transform: 'translateX(0) scale(1)' }
      ], opts);
    }
  }

  function warmPhotos() {
    const s = app.session;
    if (!s) return;
    const ids = [s.index + 1, s.index + 2, s.index - 1];
    for (const idx of ids) {
      const p = s.queue[idx];
      if (!p) continue;
      const img = new Image();
      img.src = idx > s.index ? p.thumb : p.preview;
    }
    const next2 = s.queue[s.index + 2];
    if (next2) {
      const img = new Image();
      img.src = next2.preview;
    }
  }

  function renderComplete() {
    const s = app.session;
    if (!s) return;
    const moved = s.counts.moved || 0;
    const skipped = s.skippedIds.length;
    const deleted = s.counts.deleted || 0;
    $('completeSub').textContent = `共处理 ${moved + skipped + deleted} 张照片`;
    $('statMoved').textContent = String(moved);
    $('statSkipped').textContent = String(skipped);
    $('statDeleted').textContent = String(deleted);
    const redo = $('redoBtn');
    redo.hidden = skipped === 0;
    if (skipped) redo.textContent = `再整理跳过的 ${skipped} 张`;
    $('undoFinishBtn').hidden = s.history.length === 0;
  }

  function refreshAlbumGridKeepScroll() {
    const panel = document.querySelector('.album-panel');
    const top = panel ? panel.scrollTop : 0;
    renderAlbumGrid();
    if (panel) panel.scrollTop = top;
  }

  function renderAlbumGrid() {
    const grid = $('albumGrid');
    if (!grid) return;
    applyAlbumOrder();
    grid.replaceChildren();
    app.albumTiles = new Map();
    const current = currentPhoto();
    const currentPath = current ? current.path : null;

    // 第一格：新建相册
    const newTile = el('button', 'album-tile new');
    newTile.type = 'button';
    newTile.setAttribute('aria-label', '新建相册并把本张移进去');
    const newCover = el('span', 'album-cover');
    const plus = el('span', 'album-new-plus');
    plus.setAttribute('aria-hidden', 'true');
    plus.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
    const newBody = el('span', 'album-new-body');
    newBody.append(plus, el('span', 'album-new-label', '新建相册'));
    newCover.append(newBody);
    newTile.append(newCover);
    newTile.addEventListener('click', openNewAlbumSheet);
    grid.append(newTile);

    for (const album of app.albums) {
      const displayName = albumDisplayName(album);
      const customCoverId = albumCustomCoverId(album);
      const coverSrc = albumDisplayCover(album);
      const tile = el('button', 'album-tile');
      tile.type = 'button';
      tile.dataset.albumId = album.id;
      tile.setAttribute('aria-label', `移到${displayName}，${album.count} 张照片`);
      const cover = el('span', 'album-cover ' + (customCoverId ? 'has-custom-cover' : 'is-system-cover'));
      if (coverSrc) {
        const img = document.createElement('img');
        img.src = coverSrc;
        img.alt = '';
        img.loading = 'lazy';
        img.draggable = false;
        if (customCoverId) {
          img.addEventListener('error', () => {
            cover.classList.remove('has-custom-cover');
            cover.classList.add('is-system-cover');
            if (album.cover) img.src = album.cover;
            else img.remove();
          }, { once: true });
        }
        cover.append(img);
      }
      const badge = el('span', 'album-badge', '当前');
      badge.hidden = true;
      const name = el('span', 'album-name', displayName);
      cover.append(badge, name);
      tile.append(cover);
      tile.addEventListener('click', () => { moveCurrentTo(album); });
      grid.append(tile);
      app.albumTiles.set(album.id, { tile, badge, name });
    }
    syncAlbumGrid();
    void currentPath;
  }

  function syncAlbumGrid() {
    const current = currentPhoto();
    const currentPath = current ? current.path : null;
    for (const [id, refs] of app.albumTiles.entries()) {
      const album = albumById(id);
      if (!album) continue;
      refs.tile.classList.toggle('is-current', currentPath === id);
      refs.badge.hidden = currentPath !== id;
      refs.name.textContent = albumDisplayName(album);
    }
  }

  /* ========================================================================
     开始一次整理 / 授权
     ======================================================================== */

  function makeSession(photos, scope) {
    return {
      startedAt: Date.now(),
      scope: scope || null,
      queue: photos.map(hydratePhoto),
      index: 0,
      counts: { moved: 0, deleted: 0 },
      skippedIds: [],
      history: []
    };
  }

  async function ensureWriteAccessForQueue(options = {}) {
    const initial = !!options.initial;
    const s = app.session;
    if (!s || s.index >= s.queue.length) return true;
    const current = s.queue[s.index];
    if (!current || app.grantedIds.has(current.id)) return true;
    if (app.consentInFlight) return false;
    const ids = [];
    for (let i = s.index; i < s.queue.length && ids.length < CHUNK_SIZE; i++) {
      const p = s.queue[i];
      if (!app.grantedIds.has(p.id)) ids.push(p.id);
    }
    if (!ids.length) return true;
    app.consentInFlight = true;
    showBusy('等待系统确认…');
    try {
      await callAsync('requestWriteAccess', JSON.stringify(ids));
      ids.forEach((id) => app.grantedIds.add(id));
      // 系统授权弹窗关闭后，输入事件可能会晚到；短暂忽略点击。
      app.actionLockUntil = Date.now() + 600;
      return true;
    } catch (error) {
      if (initial) throw error;
      showToast('没有批量授权，接下来移动时会逐张询问');
      return false;
    } finally {
      app.consentInFlight = false;
      hideBusy();
    }
  }

  function maybeEnsureConsent() {
    if (!app.session || app.session.index >= app.session.queue.length) return;
    if (app.permission !== 'full' || app.consentInFlight) return;
    if (!$('sheetLayer').hidden) return;
    if (app.tab !== 'organize') return;
    const cur = app.session.queue[app.session.index];
    if (!cur || app.grantedIds.has(cur.id)) return;
    ensureWriteAccessForQueue({ initial: false }).catch(() => {});
  }

  async function startSessionFromPhotos(photos, scope, options = {}) {
    const oldSession = app.session;
    const oldGranted = app.grantedIds;
    const s = makeSession(photos, scope);
    app.session = s;
    app.grantedIds = new Set();
    app.albumsDirty = true;
    try {
      await ensureWriteAccessForQueue({ initial: true });
      saveSession();
      if (options.saveScope) saveScope();
      // 系统授权弹窗关闭后，输入事件可能会晚到；短暂忽略点击，避免第一张被误跳过。
      app.actionLockUntil = Date.now() + 700;
      setTab('organize');
      renderOrganize({ animate: true, direction: 'forward' });
    } catch (error) {
      app.session = oldSession;
      app.grantedIds = oldGranted;
      renderStart();
      throw error;
    }
  }

  async function startSessionFromScope() {
    if (app.starting || app.actionPending) return;
    if (app.permission !== 'full') return;
    if (!app.summary || app.summary.count === 0) return;
    const spec = currentScopeSpec();
    app.starting = true;
    updateStartButton();
    showBusy('正在读取照片…');
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const res = readSync('listPhotos', JSON.stringify(spec));
      const photos = res.photos || [];
      if (!photos.length) {
        showToast('这个范围里没有照片');
        return;
      }
      await startSessionFromPhotos(photos, spec, { saveScope: true });
    } catch (error) {
      if (error && error.code === 'consent_cancelled') showToast('没有允许修改照片，无法开始整理');
      else showToast('开始失败：' + (error.message || '未知错误'));
    } finally {
      app.starting = false;
      updateStartButton();
      hideBusy();
    }
  }

  function handleStartClick() {
    if (app.starting || app.actionPending) return;
    if (app.permission !== 'full') { updatePermissionUI(); return; }
    if (app.summary.loading || app.summary.count === 0) return;
    if (app.session && app.session.index < app.session.queue.length) {
      openConfirmNewSessionSheet();
      return;
    }
    startSessionFromScope();
  }

  function openConfirmNewSessionSheet() {
    const s = app.session;
    if (!s) return;
    const remaining = s.queue.length - s.index;
    openSheet(`
      <div class="sheet-grabber"></div>
      <h2 class="sheet-title" id="sheetTitle">开始新的整理？</h2>
      <p class="sheet-text">当前还有 ${remaining} 张没有整理。开始新的整理会结束当前进度，当前已经移进相册的照片不会退回。</p>
      <div class="sheet-actions">
        <button class="btn" id="continueSessionBtn" type="button">继续当前</button>
        <button class="btn primary" id="startNewBtn" type="button">开始新的</button>
      </div>
    `, 'confirm-new');
    $('continueSessionBtn').addEventListener('click', () => {
      closeSheet();
      setTab('organize');
    });
    $('startNewBtn').addEventListener('click', () => {
      closeSheet();
      startSessionFromScope();
    });
  }

  /* ========================================================================
     移动 / 跳过 / 撤销 / 删除
     ======================================================================== */

  function moveSuccess(photo, target, data) {
    const s = app.session;
    if (!s) return;
    const fromPath = photo.path;
    const fromAlbum = photo.album;
    s.history.push({
      type: 'move', photoId: photo.id, index: s.index,
      fromPath, fromAlbum, toPath: target.id, toAlbum: target.name
    });
    const changed = applyAlbumMove(photo, fromPath, fromAlbum, target.id, target.name, photo.thumb);
    s.counts.moved = (s.counts.moved || 0) + 1;
    s.index += 1;
    saveSession();
    renderAfterAdvance('forward', changed);
    showToast(`已移到「${target.name}」`);
    void data;
  }

  async function moveCurrentTo(album) {
    if (!app.session || app.actionPending || app.starting || actionsLocked()) return;
    if (!album) return;
    const s = app.session;
    if (s.index >= s.queue.length) return;
    const photo = s.queue[s.index];
    if (!photo) return;
    if (photo.path === album.id) {
      showToast('已经在这个相册里了');
      return;
    }
    app.actionPending = true;
    try {
      const data = await callAsync('movePhoto', String(photo.id), album.id);
      moveSuccess(photo, { id: album.id, name: albumDisplayName(album) }, data);
    } catch (error) {
      if (error.code === 'consent_cancelled') showToast('没有允许修改这张照片');
      else showToast('移动失败：' + error.message);
    } finally {
      app.actionPending = false;
    }
  }

  function skipCurrent() {
    if (!app.session || app.actionPending || app.starting || actionsLocked()) return;
    const s = app.session;
    if (s.index >= s.queue.length) return;
    const photo = s.queue[s.index];
    if (!photo) return;
    s.history.push({ type: 'skip', photoId: photo.id, index: s.index });
    if (!s.skippedIds.some((id) => sameId(id, photo.id))) s.skippedIds.push(photo.id);
    s.index += 1;
    saveSession();
    renderAfterAdvance('forward', false);
  }

  function openJumpSheet() {
    if (!app.session || app.actionPending || app.starting || actionsLocked()) return;
    const s = app.session;
    if (s.index >= s.queue.length) return;
    const current = s.index + 1;
    const total = s.queue.length;
    if (current >= total) {
      showToast('已经是最后一张了');
      return;
    }
    openSheet(`
      <div class="sheet-grabber"></div>
      <h2 class="sheet-title" id="sheetTitle">跳到指定张数</h2>
      <p class="sheet-text">当前第 ${current} 张，共 ${total} 张。输入后面的张数；中间的照片会记为跳过。</p>
      <input class="field" id="jumpInput" type="number" inputmode="numeric" min="${current + 1}" max="${total}" placeholder="${current + 1} - ${total}" autocomplete="off">
      <p class="field-error" id="jumpError"></p>
      <div class="sheet-actions">
        <button class="btn" id="jumpCancel" type="button">取消</button>
        <button class="btn primary" id="jumpSubmit" type="button">跳转</button>
      </div>
    `, 'jump');
    const input = $('jumpInput');
    const errorEl = $('jumpError');
    const submit = () => {
      const n = Number(input.value);
      if (!Number.isInteger(n) || n < current || n >= total + 1) {
        errorEl.textContent = `请输入 ${current + 1} 到 ${total} 之间的整数。`;
        input.focus();
        return;
      }
      if (n <= current) {
        errorEl.textContent = `只能跳到当前第 ${current} 张之后的照片。`;
        input.focus();
        return;
      }
      const target = n - 1;
      for (let i = s.index; i < target; i++) {
        const photo = s.queue[i];
        if (!photo) continue;
        s.history.push({ type: 'skip', photoId: photo.id, index: i });
        if (!s.skippedIds.some((id) => sameId(id, photo.id))) s.skippedIds.push(photo.id);
      }
      s.index = target;
      saveSession();
      closeSheet();
      renderAfterAdvance('forward', false);
      showToast(`已跳到第 ${n} 张`);
    };
    $('jumpSubmit').addEventListener('click', submit);
    $('jumpCancel').addEventListener('click', () => { closeSheet(); });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    setTimeout(() => {
      if ($('jumpInput')) {
        $('jumpInput').focus();
        $('jumpInput').select();
      }
    }, 260);
  }

  function renderAfterAdvance(direction, albumStructureChanged) {
    const s = app.session;
    if (!s) return;
    if (s.index >= s.queue.length) {
      renderOrganize();
      return;
    }
    renderOrganize({ animate: true, direction, albumStructureChanged: !!albumStructureChanged });
    maybeEnsureConsent();
  }

  async function undoLast() {
    if (!app.session || app.actionPending || app.starting || actionsLocked()) return;
    const s = app.session;
    const entry = s.history[s.history.length - 1];
    if (!entry) return;
    if (entry.type === 'skip') {
      s.history.pop();
      s.skippedIds = s.skippedIds.filter((id) => !sameId(id, entry.photoId));
      s.index = entry.index;
      saveSession();
      renderOrganize({ animate: true, direction: 'back', albumStructureChanged: false });
      showToast('已撤回「跳过」');
      return;
    }
    if (entry.type === 'move') {
      app.actionPending = true;
      try {
        await callAsync('movePhoto', String(entry.photoId), entry.fromPath);
        s.history.pop();
        const photo = s.queue.find((p) => sameId(p.id, entry.photoId));
        let changed = false;
        if (photo) {
          changed = applyAlbumMove(photo, photo.path, photo.album, entry.fromPath, entry.fromAlbum, photo.thumb);
        }
        s.index = entry.index;
        s.counts.moved = Math.max(0, (s.counts.moved || 0) - 1);
        saveSession();
        renderOrganize({ animate: true, direction: 'back', albumStructureChanged: changed });
        showToast(`已移回「${entry.fromAlbum}」`);
      } catch (error) {
        if (error.code === 'consent_cancelled') showToast('没有允许撤销这次移动');
        else showToast('撤销失败：' + error.message);
      } finally {
        app.actionPending = false;
      }
    }
  }

  async function deleteCurrentPhoto() {
    if (!app.session || app.actionPending || app.starting || actionsLocked()) return;
    const s = app.session;
    const photo = s.queue[s.index];
    if (!photo) return;
    app.actionPending = true;
    try {
      await callAsync('deletePhoto', String(photo.id));
      const idx = s.queue.findIndex((p) => sameId(p.id, photo.id));
      if (idx >= 0) s.queue.splice(idx, 1);
      s.counts.deleted = (s.counts.deleted || 0) + 1;
      s.skippedIds = s.skippedIds.filter((id) => !sameId(id, photo.id));
      // 删除不可撤销：清空撤销栈，避免「上一张」去撤销一个更早的移动而让人误以为能恢复照片。
      s.history = [];
      const changed = removePhotoFromAlbums(photo);
      saveSession();
      if (s.index >= s.queue.length) {
        renderOrganize();
      } else {
        renderOrganize({ animate: true, direction: 'forward', albumStructureChanged: changed });
        maybeEnsureConsent();
      }
      showToast('已删除 · 删除无法撤销');
    } catch (error) {
      if (error.code === 'delete_cancelled') showToast('已取消删除');
      else showToast('删除失败：' + error.message);
    } finally {
      app.actionPending = false;
    }
  }

  /* ========================================================================
     新建相册
     ======================================================================== */

  function validAlbumName(name) {
    if (!name) return false;
    const n = name.trim();
    if (!n || n.length > 60) return false;
    if (n === '.' || n === '..') return false;
    if (n.startsWith('.') || n.endsWith('.')) return false;
    return !/[\/\\:*?"<>|\u0000-\u001f]/.test(n);
  }

  function openNewAlbumSheet() {
    if (!app.session || app.actionPending || actionsLocked()) return;
    const photo = currentPhoto();
    if (!photo) return;
    openSheet(`
      <div class="sheet-grabber"></div>
      <h2 class="sheet-title" id="sheetTitle">新建相册</h2>
      <p class="sheet-text">照片会移进这个新相册，放在手机 Pictures 文件夹里。相册创建后，以后也可以继续往里面整理。</p>
      <input class="field" id="newAlbumInput" type="text" maxlength="60" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="例如：旅行">
      <p class="field-error" id="newAlbumError"></p>
      <div class="sheet-actions">
        <button class="btn" id="newAlbumCancel" type="button">取消</button>
        <button class="btn primary" id="newAlbumSubmit" type="button">创建并移入</button>
      </div>
    `, 'new-album');
    app.sheetLocked = false;
    const input = $('newAlbumInput');
    const errorEl = $('newAlbumError');
    const submitBtn = $('newAlbumSubmit');
    const cancelBtn = $('newAlbumCancel');
    const submit = async () => {
      if (app.sheetLocked) return;
      const name = input.value.trim();
      if (!validAlbumName(name)) {
        errorEl.textContent = '相册名称不能为空，也不能包含 / \\ : * ? " < > | 或开头结尾的点。';
        input.focus();
        return;
      }
      errorEl.textContent = '';
      app.sheetLocked = true;
      app.actionPending = true;
      submitBtn.disabled = true;
      cancelBtn.disabled = true;
      submitBtn.textContent = '正在创建…';
      try {
        const data = await callAsync('createAlbumAndMove', name, String(photo.id));
        app.sheetLocked = false;
        closeSheet();
        const target = { id: data.to, name: data.albumName || name };
        moveSuccess(photo, target, data);
        setTimeout(maybeEnsureConsent, 380);
      } catch (error) {
        app.sheetLocked = false;
        app.actionPending = false;
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
        submitBtn.textContent = '创建并移入';
        if (error.code === 'album_exists') errorEl.textContent = '已经有同名相册了，换一个名字，或者直接点相册列表里的它。';
        else if (error.code === 'consent_cancelled') errorEl.textContent = '没有允许修改照片，无法移入。';
        else if (error.code === 'bad_album_name') errorEl.textContent = '这个相册名不能用，请换一个。';
        else errorEl.textContent = '创建失败：' + error.message;
        input.focus();
      } finally {
        app.actionPending = false;
      }
    };
    submitBtn.addEventListener('click', submit);
    cancelBtn.addEventListener('click', () => { closeSheet(); });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); submit(); }
    });
    setTimeout(() => { if ($('newAlbumInput')) $('newAlbumInput').focus(); }, 260);
  }

  /* ========================================================================
     相册设置：个性名称 / 封面（只保存在本 App）
     ======================================================================== */

  function openAlbumSettingsList() {
    if (!app.albums.length) {
      showToast('还没有可设置的相册');
      return;
    }
    const rows = app.albums.map((album) => {
      const meta = albumMetaFor(album.id);
      const custom = !!(meta.alias || meta.coverId);
      const cover = albumDisplayCover(album);
      return `
        <button class="album-setting-row" type="button" data-album-setting="${escapeHtml(album.id)}">
          <span class="album-setting-cover">${cover ? `<img src="${escapeHtml(cover)}" alt="">` : ''}</span>
          <span class="album-setting-copy">
            <span class="album-setting-name">${escapeHtml(albumDisplayName(album))}</span>
            <span class="album-setting-sub">${custom ? '已自定义 · 系统名：' : ''}${escapeHtml(album.name)}</span>
          </span>
          <span class="chevron" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>
          </span>
        </button>`;
    }).join('');
    openSheet(`
      <div class="sheet-grabber"></div>
      <div class="sheet-nav">
        <h2 class="sheet-title" id="sheetTitle">相册设置</h2>
        <button class="sheet-done" id="albumSettingsDone" type="button">完成</button>
      </div>
      <p class="sheet-text">个性名称和封面只在这个 App 里显示，系统相册的名字和封面不会改变。</p>
      <div class="album-setting-list" id="albumSettingList">${rows}</div>
    `, 'album-settings');
    $('albumSettingsDone').addEventListener('click', () => { closeSheet(); });
    $('albumSettingList').addEventListener('click', (event) => {
      const row = event.target.closest('[data-album-setting]');
      if (row) openAlbumEditor(row.dataset.albumSetting);
    });
  }

  function openAlbumEditor(albumId) {
    const album = albumById(albumId);
    if (!album) {
      openAlbumSettingsList();
      return;
    }
    const systemName = album.name;
    const meta = albumMetaFor(album.id);
    const systemCoverId = albumSystemCoverId(album);
    let selectedCoverId = albumCustomCoverId(album) || systemCoverId;

    let photos = [];
    try {
      const res = readSync('listPhotos', JSON.stringify({ mode: 'album', albums: [album.id] }));
      photos = (res.photos || []).slice(0, 80);
    } catch (e) { /* 只编辑名称也可以 */ }

    const coverFor = (id) => (id ? `/__media/thumb/${id}?size=320` : (album.cover || ''));
    const previewCover = selectedCoverId && !sameId(selectedCoverId, systemCoverId)
      ? coverFor(selectedCoverId)
      : (album.cover || '');
    const pictureGrid = photos.length
      ? photos.map((photo) => `
          <button class="cover-pick ${sameId(photo.id, selectedCoverId) ? 'is-selected' : ''}" type="button" data-cover-id="${escapeHtml(photo.id)}" aria-label="设为封面">
            <img src="${escapeHtml(photo.thumb)}" alt="" loading="lazy">
            <span class="cover-check" aria-hidden="true">✓</span>
          </button>`).join('')
      : '<p class="album-cover-pick-empty">这个相册里暂时没有可选照片。</p>';

    openSheet(`
      <div class="sheet-grabber"></div>
      <div class="sheet-nav">
        <button class="sheet-back" id="albumEditBack" type="button" aria-label="返回相册列表">‹</button>
        <h2 class="sheet-title" id="sheetTitle">编辑相册</h2>
      </div>
      <div class="album-edit-preview">
        <span class="album-edit-cover"><img id="albumEditCoverImg" src="${escapeHtml(previewCover)}" alt=""></span>
        <div class="album-edit-copy">
          <p class="album-edit-name" id="albumEditName">${escapeHtml(albumDisplayName(album))}</p>
          <p class="album-edit-system">系统相册：${escapeHtml(systemName)}</p>
        </div>
      </div>
      <label class="album-edit-label" for="albumAliasInput">个性名称（留空即使用系统名称）</label>
      <input class="field" id="albumAliasInput" type="text" maxlength="30" value="${escapeHtml(meta.alias || '')}" placeholder="${escapeHtml(systemName)}" autocomplete="off" autocapitalize="off" spellcheck="false">
      <p class="field-error" id="albumAliasError"></p>
      <div class="cover-pick-head">
        <span>封面照片</span>
        <button class="cover-reset" id="coverResetBtn" type="button">使用系统封面</button>
      </div>
      <div class="cover-pick-grid" id="coverPickGrid">${pictureGrid}</div>
      <button class="album-reset-btn" id="albumResetBtn" type="button">恢复系统名称和封面</button>
      <div class="sheet-actions">
        <button class="btn primary" id="albumSaveBtn" type="button">保存</button>
      </div>
    `, 'album-settings');

    const aliasInput = $('albumAliasInput');
    const aliasError = $('albumAliasError');
    const previewName = $('albumEditName');
    const previewImg = $('albumEditCoverImg');
    const coverGrid = $('coverPickGrid');

    const refreshPreview = () => {
      previewName.textContent = aliasInput.value.trim() || systemName;
      const src = selectedCoverId && !sameId(selectedCoverId, systemCoverId)
        ? coverFor(selectedCoverId)
        : (album.cover || '');
      if (src) previewImg.src = src;
    };
    const markCover = () => {
      coverGrid.querySelectorAll('.cover-pick').forEach((btn) => {
        btn.classList.toggle('is-selected', sameId(btn.dataset.coverId, selectedCoverId));
      });
    };

    coverGrid.addEventListener('click', (event) => {
      const btn = event.target.closest('.cover-pick');
      if (!btn) return;
      selectedCoverId = Number(btn.dataset.coverId);
      markCover();
      refreshPreview();
    });
    $('coverResetBtn').addEventListener('click', () => {
      selectedCoverId = systemCoverId;
      markCover();
      refreshPreview();
    });
    $('albumResetBtn').addEventListener('click', () => {
      aliasInput.value = '';
      selectedCoverId = systemCoverId;
      aliasError.textContent = '';
      markCover();
      refreshPreview();
    });
    $('albumEditBack').addEventListener('click', () => { openAlbumSettingsList(); });
    aliasInput.addEventListener('input', () => {
      aliasError.textContent = '';
      refreshPreview();
    });

    const save = () => {
      const alias = aliasInput.value.trim();
      if (alias.length > 30) {
        aliasError.textContent = '个性名称最多 30 个字。';
        aliasInput.focus();
        return;
      }
      const customCover = selectedCoverId && !sameId(selectedCoverId, systemCoverId) ? selectedCoverId : null;
      setAlbumMeta(album.id, alias, customCover);
      closeSheet();
      refreshAlbumGridKeepScroll();
      showToast('已保存相册设置');
    };
    $('albumSaveBtn').addEventListener('click', save);
    aliasInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        save();
      }
    });
  }

  /* ========================================================================
     更多操作（删除）
     ======================================================================== */

  function openMoreSheet() {
    if (actionsLocked()) return;
    const photo = currentPhoto();
    if (!photo) return;
    const name = photo.name || '这张照片';
    openSheet(`
      <div class="sheet-grabber"></div>
      <h2 class="sheet-title" id="sheetTitle">本张照片</h2>
      <p class="sheet-text" id="morePhotoName"></p>
      <p class="sheet-danger-note">删除后系统会再确认一次。删除通常会被放进手机相册的回收站，Kairos 无法撤销删除。</p>
      <div class="sheet-actions">
        <button class="btn" id="deleteCancel" type="button">取消</button>
        <button class="btn danger" id="deleteCurrentBtn" type="button">删除这张</button>
      </div>
    `, 'more');
    $('morePhotoName').textContent = name;
    $('deleteCancel').addEventListener('click', () => { closeSheet(); });
    $('deleteCurrentBtn').addEventListener('click', () => {
      closeSheet();
      deleteCurrentPhoto();
    });
  }

  /* ========================================================================
     完成页
     ======================================================================== */

  function finishSession() {
    app.session = null;
    app.grantedIds = new Set();
    try { localStorage.removeItem(KEYS.session); } catch (e) { /* 忽略 */ }
    app.albumTiles = new Map();
    app.albumsDirty = true;
    renderOrganize();
  }

  async function redoSkipped() {
    if (!app.session || app.starting || app.actionPending) return;
    const old = app.session;
    const skipped = old.queue.filter((p) => old.skippedIds.some((id) => sameId(id, p.id)));
    if (!skipped.length) return;
    app.starting = true;
    showBusy('正在准备跳过的照片…');
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await startSessionFromPhotos(skipped.map(compactPhoto), old.scope || null, { saveScope: false });
    } catch (error) {
      if (error && error.code === 'consent_cancelled') showToast('没有允许修改照片，无法继续');
      else showToast('无法开始：' + (error.message || '未知错误'));
    } finally {
      app.starting = false;
      hideBusy();
      updateStartButton();
    }
  }

  /* ========================================================================
     弹层
     ======================================================================== */

  function openSheet(html, type, onClose) {
    clearTimeout(app.sheetCloseTimer);
    const layer = $('sheetLayer');
    if (layer.hidden) {
      layer.classList.remove('is-open');
      layer.hidden = false;
    }
    $('sheet').innerHTML = html;
    $('sheet').scrollTop = 0;
    app.sheetType = type || null;
    app.sheetOnClose = onClose || null;
    app.sheetLocked = false;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => { layer.classList.add('is-open'); });
    });
  }

  function closeSheet() {
    const layer = $('sheetLayer');
    if (layer.hidden) return;
    layer.classList.remove('is-open');
    const cb = app.sheetOnClose;
    app.sheetOnClose = null;
    app.sheetType = null;
    app.sheetLocked = false;
    clearTimeout(app.sheetCloseTimer);
    app.sheetCloseTimer = setTimeout(() => {
      if (!layer.classList.contains('is-open')) {
        layer.hidden = true;
        $('sheet').innerHTML = '';
      }
    }, 320);
    if (cb) cb();
  }

  /* ========================================================================
     事件绑定与启动
     ======================================================================== */

  function captureAlbumRects() {
    const map = new Map();
    document.querySelectorAll('#albumGrid .album-tile').forEach((tile) => {
      map.set(tile, tile.getBoundingClientRect());
    });
    return map;
  }

  function animateAlbumReflow(before) {
    const tiles = Array.from(document.querySelectorAll('#albumGrid .album-tile'));
    for (const tile of tiles) {
      if (tile.getAnimations) tile.getAnimations().forEach((animation) => animation.cancel());
    }
    for (const tile of tiles) {
      const oldRect = before.get(tile);
      if (!oldRect || !tile.animate) continue;
      const newRect = tile.getBoundingClientRect();
      const dx = oldRect.left - newRect.left;
      const dy = oldRect.top - newRect.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      tile.animate([
        { transform: `translate(${dx}px, ${dy}px)` },
        { transform: 'translate(0px, 0px)' }
      ], { duration: 220, easing: 'cubic-bezier(0.22, 0.8, 0.24, 1)' });
    }
  }

  function reorderAlbumDragAtPoint() {
    const drag = app.albumDrag;
    if (!drag) return;
    const element = document.elementFromPoint(drag.x, drag.y);
    const target = element && element.closest ? element.closest('.album-tile') : null;
    if (!target || target === drag.tile || target.classList.contains('new')) return;
    const rect = target.getBoundingClientRect();
    const after = drag.x > rect.left + rect.width / 2;
    if (after) {
      if (target.nextSibling === drag.tile) return;
    } else if (target.previousSibling === drag.tile) {
      return;
    }
    const before = captureAlbumRects();
    if (after) drag.grid.insertBefore(drag.tile, target.nextSibling);
    else drag.grid.insertBefore(drag.tile, target);
    animateAlbumReflow(before);
  }

  function albumDragTick() {
    const drag = app.albumDrag;
    if (!drag) return;
    const panel = document.querySelector('.album-panel');
    if (panel) {
      const rect = panel.getBoundingClientRect();
      const topEdge = rect.top + 54;
      const bottomEdge = rect.bottom - 86;
      let dy = 0;
      if (drag.y < topEdge) dy = -Math.min(18, Math.ceil((topEdge - drag.y) / 4) + 3);
      else if (drag.y > bottomEdge) dy = Math.min(18, Math.ceil((drag.y - bottomEdge) / 4) + 3);
      if (dy) panel.scrollTop += dy;
    }
    reorderAlbumDragAtPoint();
    drag.raf = requestAnimationFrame(albumDragTick);
  }

  function positionAlbumClone(drag) {
    if (!drag || !drag.clone) return;
    drag.clone.style.transform = `translate3d(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px, 0)`;
  }

  function beginAlbumDrag(tile, pointerId, clientX, clientY) {
    if (app.albumDrag || app.actionPending || app.starting) return;
    const grid = $('albumGrid');
    const rect = tile.getBoundingClientRect();
    const drag = {
      tile, grid, pointerId,
      offsetX: clientX - rect.left,
      offsetY: clientY - rect.top,
      x: clientX, y: clientY,
      clone: null,
      raf: 0
    };
    const clone = tile.cloneNode(true);
    clone.classList.remove('is-placeholder');
    clone.classList.add('is-drag-ghost');
    clone.setAttribute('aria-hidden', 'true');
    clone.tabIndex = -1;
    clone.style.width = rect.width + 'px';
    clone.style.height = rect.height + 'px';
    clone.style.left = '0';
    clone.style.top = '0';
    clone.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    document.body.append(clone);
    tile.classList.add('is-placeholder');
    drag.clone = clone;
    app.albumDrag = drag;
    try { grid.setPointerCapture(pointerId); } catch (e) { /* 忽略 */ }
    app.albumClickGuardUntil = Date.now() + 800;
    positionAlbumClone(drag);
    drag.raf = requestAnimationFrame(albumDragTick);
  }

  function finishAlbumDrag() {
    const drag = app.albumDrag;
    if (!drag) return;
    app.albumDrag = null;
    if (drag.raf) cancelAnimationFrame(drag.raf);
    drag.raf = 0;
    try { drag.grid.releasePointerCapture(drag.pointerId); } catch (e) { /* 忽略 */ }
    const tile = drag.tile;
    const rect = tile.getBoundingClientRect();
    const clone = drag.clone;
    tile.classList.remove('is-placeholder');
    if (clone) {
      clone.style.transition = 'transform 0.22s cubic-bezier(0.22, 0.8, 0.24, 1), opacity 0.2s ease';
      clone.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
      clone.style.opacity = '0';
      setTimeout(() => { clone.remove(); }, 260);
    }
    saveAlbumOrderFromGrid();
    app.albumClickGuardUntil = Date.now() + 450;
  }

  function enterAlbumSortMode() {
    if (app.albumSortMode) return;
    app.albumSortMode = true;
    app.albumClickGuardUntil = Date.now() + 1000;
    const grid = $('albumGrid');
    if (grid) grid.classList.add('is-sorting');
    const panel = document.querySelector('.album-panel');
    if (panel) panel.classList.add('is-sorting');
    const button = $('albumSettingsBtn');
    if (button) {
      button.textContent = '完成';
      button.classList.add('is-sort-done');
    }
    const hint = $('panelHint');
    if (hint) hint.textContent = '拖动相册调整顺序 · 点「完成」保存并退出';
    if (navigator.vibrate) {
      try { navigator.vibrate(12); } catch (e) { /* 忽略 */ }
    }
  }

  function exitAlbumSortMode(options = {}) {
    if (!app.albumSortMode) return;
    if (app.albumDrag) finishAlbumDrag();
    app.albumSortMode = false;
    const grid = $('albumGrid');
    if (grid) grid.classList.remove('is-sorting');
    const panel = document.querySelector('.album-panel');
    if (panel) panel.classList.remove('is-sorting');
    const button = $('albumSettingsBtn');
    if (button) {
      button.textContent = '相册设置';
      button.classList.remove('is-sort-done');
    }
    const hint = $('panelHint');
    if (hint) hint.textContent = '点一下，照片就移进这个相册并继续';
    app.albumClickGuardUntil = Date.now() + 350;
    saveAlbumOrderFromGrid();
    if (!options.silent) showToast('已记住相册顺序');
  }

  function bindAlbumSorting() {
    const grid = $('albumGrid');
    if (!grid) return;
    const panel = grid.closest('.album-panel');
    let pending = null;
    let lastScrollAt = 0;

    const cancelPending = () => {
      if (!pending) return;
      clearTimeout(pending.timer);
      pending = null;
    };

    if (panel) {
      panel.addEventListener('scroll', () => {
        lastScrollAt = Date.now();
        cancelPending();
      }, { passive: true });
    }

    grid.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (app.originalViewerOpen || app.actionPending || app.starting) return;
      const tile = event.target.closest('.album-tile');
      if (!tile || tile.classList.contains('new')) return;
      if (app.albumSortMode) {
        event.preventDefault();
        beginAlbumDrag(tile, event.pointerId, event.clientX, event.clientY);
        return;
      }
      if (app.albumDrag || pending) return;
      // 刚滚动完不要立刻开始长按计时，避免减速滚动的末尾被当成排序。
      if (panel && Date.now() - lastScrollAt < PANEL_SCROLL_PAUSE_MS) return;
      pending = {
        id: event.pointerId,
        tile,
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        y: event.clientY,
        startScrollTop: panel ? panel.scrollTop : 0,
        timer: 0
      };
      pending.timer = setTimeout(() => {
        if (!pending) return;
        const current = pending;
        pending = null;
        const moved = Math.hypot(current.x - current.startX, current.y - current.startY);
        const scrolled = !!panel && Math.abs(panel.scrollTop - current.startScrollTop) > 1;
        if (!current.tile.isConnected || moved > ALBUM_LONG_PRESS_SLOP || scrolled) return;
        enterAlbumSortMode();
        beginAlbumDrag(current.tile, current.id, current.x, current.y);
      }, ALBUM_LONG_PRESS_MS);
    });

    window.addEventListener('pointermove', (event) => {
      if (pending && event.pointerId === pending.id) {
        pending.x = event.clientX;
        pending.y = event.clientY;
        if (Math.hypot(pending.x - pending.startX, pending.y - pending.startY) > ALBUM_LONG_PRESS_SLOP) {
          cancelPending();
        }
        return;
      }
      const drag = app.albumDrag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag.x = event.clientX;
      drag.y = event.clientY;
      positionAlbumClone(drag);
      reorderAlbumDragAtPoint();
    });

    const endPointer = (event) => {
      if (pending && event.pointerId === pending.id) {
        cancelPending();
        return;
      }
      const drag = app.albumDrag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      finishAlbumDrag();
    };
    window.addEventListener('pointerup', endPointer);
    window.addEventListener('pointercancel', endPointer);

    grid.addEventListener('touchmove', (event) => {
      if (app.albumDrag) event.preventDefault();
    }, { passive: false });

    grid.addEventListener('contextmenu', (event) => {
      event.preventDefault();
    });

    grid.addEventListener('click', (event) => {
      if (app.albumSortMode || Date.now() < (app.albumClickGuardUntil || 0)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
  }

  function bindStageSwipe() {
    const stage = $('stage');
    const carousel = $('carousel');
    if (!stage || !carousel) return;
    let gesture = null;

    const resetCarousel = () => {
      carousel.style.transition = '';
      carousel.style.transform = '';
    };

    stage.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const s = app.session;
      if (!s || s.index >= s.queue.length || app.actionPending || app.starting) return;
      if (gesture) return;
      gesture = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        lastX: event.clientX,
        moved: false,
        cancelled: false
      };
    });

    window.addEventListener('pointermove', (event) => {
      if (!gesture || event.pointerId !== gesture.id) return;
      if (app.originalViewerOpen) return;
      const dx = event.clientX - gesture.x;
      const dy = event.clientY - gesture.y;
      if (!gesture.moved) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dy) > Math.abs(dx) * 1.2) {
          gesture.cancelled = true;
          resetCarousel();
          return;
        }
        gesture.moved = true;
      }
      if (gesture.cancelled) return;
      gesture.lastX = event.clientX;
      const offset = Math.max(-46, Math.min(46, dx * 0.45));
      carousel.style.transition = 'none';
      carousel.style.transform = `translateX(${offset}px)`;
    });

    const finishGesture = (event, cancelled) => {
      if (!gesture || event.pointerId !== gesture.id) return;
      const current = gesture;
      gesture = null;
      const endX = Number.isFinite(event.clientX) ? event.clientX : current.lastX;
      const dx = endX - current.x;
      resetCarousel();
      if (app.originalViewerOpen || cancelled || current.cancelled || !current.moved) return;
      app.swipeClickGuardUntil = Date.now() + 350;
      if (Math.abs(dx) < 42) return;
      if (dx < 0) skipCurrent();
      else undoLast();
    };

    window.addEventListener('pointerup', (event) => finishGesture(event, false));
    window.addEventListener('pointercancel', (event) => finishGesture(event, true));

    // 滑动结束后浏览器仍可能补发一次 click；别让它触发卡片/标签或相册按钮。
    document.addEventListener('click', (event) => {
      if (app.originalViewerOpen) return;
      if (Date.now() < (app.swipeClickGuardUntil || 0)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
  }

  const originalViewerGestures = {
    pointers: new Map(),
    gesture: null
  };

  function applyOriginalTransform() {
    const img = $('originalImage');
    if (!img) return;
    img.style.transform = `translate3d(${originalViewerState.tx}px, ${originalViewerState.ty}px, 0) scale(${originalViewerState.scale})`;
  }

  function clampOriginalTransform() {
    const stage = $('originalStage');
    const img = $('originalImage');
    if (!stage || !img) return;
    const baseW = img.clientWidth || 0;
    const baseH = img.clientHeight || 0;
    const maxX = Math.max(0, (baseW * originalViewerState.scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (baseH * originalViewerState.scale - stage.clientHeight) / 2);
    originalViewerState.tx = Math.max(-maxX, Math.min(maxX, originalViewerState.tx));
    originalViewerState.ty = Math.max(-maxY, Math.min(maxY, originalViewerState.ty));
    applyOriginalTransform();
  }

  function resetOriginalTransform() {
    originalViewerState.scale = 1;
    originalViewerState.tx = 0;
    originalViewerState.ty = 0;
    originalViewerGestures.pointers.clear();
    originalViewerGestures.gesture = null;
    applyOriginalTransform();
  }

  function openOriginalViewer(photo) {
    if (!photo) return;
    const overlay = $('originalViewer');
    const img = $('originalImage');
    const loading = $('originalLoading');
    if (!overlay || !img) return;
    originalViewerState.photo = photo;
    originalViewerState.fallbackUsed = false;
    originalViewerState.openAt = Date.now();
    resetOriginalTransform();
    img.classList.remove('is-ready');
    if (loading) loading.hidden = false;
    img.src = `/__media/original/${photo.id}`;
    overlay.hidden = false;
    app.originalViewerOpen = true;
    requestAnimationFrame(() => overlay.classList.add('is-open'));
  }

  function closeOriginalViewer() {
    if (!app.originalViewerOpen) return;
    const overlay = $('originalViewer');
    const img = $('originalImage');
    const stage = $('originalStage');
    if (stage) {
      for (const id of originalViewerGestures.pointers.keys()) {
        try { stage.releasePointerCapture(id); } catch (e) { /* 忽略 */ }
      }
    }
    app.originalViewerOpen = false;
    if (overlay) overlay.classList.remove('is-open');
    resetOriginalTransform();
    window.setTimeout(() => {
      if (app.originalViewerOpen) return;
      if (overlay) overlay.hidden = true;
      if (img) {
        img.removeAttribute('src');
        img.classList.remove('is-ready');
      }
    }, 190);
  }

  function bindOriginalViewer() {
    const overlay = $('originalViewer');
    const stage = $('originalStage');
    const img = $('originalImage');
    if (!overlay || !stage || !img) return;
    const pointers = originalViewerGestures.pointers;
    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    const setGestureFromPointers = () => {
      const values = Array.from(pointers.values());
      if (values.length === 1) {
        originalViewerGestures.gesture = {
          type: 'pan', x: values[0].x, y: values[0].y,
          tx: originalViewerState.tx, ty: originalViewerState.ty
        };
      } else if (values.length >= 2) {
        originalViewerGestures.gesture = {
          type: 'pinch',
          dist: Math.max(1, distance(values[0], values[1])),
          scale: originalViewerState.scale,
          mid: midpoint(values[0], values[1]),
          tx: originalViewerState.tx, ty: originalViewerState.ty
        };
      } else {
        originalViewerGestures.gesture = null;
      }
    };

    overlay.addEventListener('pointerdown', (event) => {
      if (!app.originalViewerOpen) return;
      if (event.target.closest && event.target.closest('#originalClose')) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      try { stage.setPointerCapture(event.pointerId); } catch (e) { /* 忽略 */ }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      setGestureFromPointers();
    });

    overlay.addEventListener('pointermove', (event) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const gesture = originalViewerGestures.gesture;
      if (!gesture) return;
      const values = Array.from(pointers.values());
      if (gesture.type === 'pan' && values.length === 1) {
        originalViewerState.tx = gesture.tx + (values[0].x - gesture.x);
        originalViewerState.ty = gesture.ty + (values[0].y - gesture.y);
        clampOriginalTransform();
      } else if (gesture.type === 'pinch' && values.length >= 2) {
        const currentDistance = Math.max(1, distance(values[0], values[1]));
        const currentMid = midpoint(values[0], values[1]);
        originalViewerState.scale = Math.min(5, Math.max(1, gesture.scale * currentDistance / gesture.dist));
        originalViewerState.tx = gesture.tx + (currentMid.x - gesture.mid.x);
        originalViewerState.ty = gesture.ty + (currentMid.y - gesture.mid.y);
        clampOriginalTransform();
        setGestureFromPointers();
      }
    });

    const endPointer = (event) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      setGestureFromPointers();
    };
    overlay.addEventListener('pointerup', endPointer);
    overlay.addEventListener('pointercancel', endPointer);
    overlay.addEventListener('contextmenu', (event) => event.preventDefault());

    img.addEventListener('load', () => {
      if (!app.originalViewerOpen) return;
      const loading = $('originalLoading');
      if (loading) loading.hidden = true;
      img.classList.add('is-ready');
      clampOriginalTransform();
    });
    img.addEventListener('error', () => {
      if (!app.originalViewerOpen) return;
      const photo = originalViewerState.photo;
      if (!originalViewerState.fallbackUsed && photo && photo.preview) {
        originalViewerState.fallbackUsed = true;
        img.src = photo.preview;
        return;
      }
      const loading = $('originalLoading');
      if (loading) loading.hidden = true;
      showToast('原图加载失败');
    });

    $('originalClose').addEventListener('click', () => { closeOriginalViewer(); });
    document.addEventListener('click', (event) => {
      if (!app.originalViewerOpen) return;
      if (event.target.closest && event.target.closest('#originalClose')) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }

  function carouselPhotoForCard(card) {
    const s = app.session;
    if (!s || !card || s.index >= s.queue.length) return null;
    if (card.id === 'currentCard') return s.queue[s.index] || null;
    if (card.id === 'prevCard') {
      const entry = s.history[s.history.length - 1];
      return entry ? s.queue.find((photo) => sameId(photo.id, entry.photoId)) || null : null;
    }
    if (card.id === 'nextCard') return s.queue[s.index + 1] || null;
    return null;
  }

  function bindStageOriginalLongPress() {
    const carousel = $('carousel');
    if (!carousel) return;
    carousel.addEventListener('contextmenu', (event) => event.preventDefault());
    let pending = null;
    carousel.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (app.originalViewerOpen) return;
      const card = event.target.closest('.carousel-card');
      if (!card) return;
      if (card.classList.contains('side') && !card.classList.contains('has-image')) return;
      const photo = carouselPhotoForCard(card);
      if (!photo) return;
      if (pending) {
        clearTimeout(pending.timer);
        pending = null;
      }
      pending = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        photo,
        timer: 0
      };
      pending.timer = setTimeout(() => {
        if (!pending) return;
        const current = pending;
        pending = null;
        app.swipeClickGuardUntil = Date.now() + 700;
        if (navigator.vibrate) {
          try { navigator.vibrate(10); } catch (e) { /* 忽略 */ }
        }
        openOriginalViewer(current.photo);
      }, 460);
    });
    window.addEventListener('pointermove', (event) => {
      if (!pending || event.pointerId !== pending.id) return;
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > 12) {
        clearTimeout(pending.timer);
        pending = null;
      }
    });
    const cancel = (event) => {
      if (pending && event.pointerId === pending.id) {
        clearTimeout(pending.timer);
        pending = null;
      }
    };
    window.addEventListener('pointerup', cancel);
    window.addEventListener('pointercancel', cancel);
  }

  function bindEvents() {
    const isEditable = (target) => {
      const el = target && target.nodeType === 1 ? target : target && target.parentElement;
      return !!(el && el.closest && el.closest('input, textarea, [contenteditable="true"]'));
    };
    // 不让长按弹出系统的选字菜单；输入框里的文字仍可正常选择。
    document.addEventListener('selectstart', (event) => {
      if (!isEditable(event.target)) event.preventDefault();
    });
    document.addEventListener('contextmenu', (event) => {
      if (!isEditable(event.target)) event.preventDefault();
    }, true);

    $('gateAllow').addEventListener('click', onGateAllow);
    $('gateSettings').addEventListener('click', () => { if (native) native.openAppSettings(); });

    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => { setTab(btn.dataset.tab); });
    });

    $('emptyStartBtn').addEventListener('click', () => { setTab('start'); });
    $('resumeBtn').addEventListener('click', () => { setTab('organize'); });

    document.querySelectorAll('#modeSegment .segment-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (app.scope.mode === btn.dataset.mode) return;
        app.scope.mode = btn.dataset.mode;
        saveScope();
        renderStart();
        refreshSummary();
      });
    });

    $('startBtn').addEventListener('click', handleStartClick);

    $('prevCard').addEventListener('click', () => { undoLast(); });
    $('prevLabel').addEventListener('click', () => { undoLast(); });
    $('nextCard').addEventListener('click', () => { skipCurrent(); });
    $('nextLabel').addEventListener('click', () => { skipCurrent(); });
    $('moreBtn').addEventListener('click', openMoreSheet);
    $('jumpBtn').addEventListener('click', openJumpSheet);
    $('albumSettingsBtn').addEventListener('click', () => {
      if (app.albumSortMode) exitAlbumSortMode();
      else openAlbumSettingsList();
    });
    for (const id of ['currentImg', 'prevImg', 'nextImg']) {
      const img = $(id);
      if (!img) continue;
      img.addEventListener('load', () => requestAnimationFrame(layoutCarousel));
      img.addEventListener('error', () => requestAnimationFrame(layoutCarousel));
    }
    window.addEventListener('resize', () => requestAnimationFrame(layoutCarousel));

    $('finishBtn').addEventListener('click', finishSession);
    $('redoBtn').addEventListener('click', redoSkipped);
    $('undoFinishBtn').addEventListener('click', () => { undoLast(); });

    $('settingsPermBtn').addEventListener('click', requestFullAccess);
    $('settingsOpenBtn').addEventListener('click', () => { if (native) native.openAppSettings(); });
    $('rememberScope').addEventListener('change', (event) => {
      app.settings.rememberScope = !!event.target.checked;
      saveSettings();
    });

    $('sheetBackdrop').addEventListener('click', () => {
      if (!app.sheetLocked) closeSheet();
    });

    bindStageSwipe();
    bindAlbumSorting();
    bindStageOriginalLongPress();
    bindOriginalViewer();
  }

  function init() {
    loadLocalState();
    bindEvents();
    if (!native) {
      $('permissionGate').hidden = false;
      $('gateTitle').textContent = '请在 Kairos App 中打开';
      $('gateText').textContent = '这个页面需要手机里的原生相册能力。请从手机桌面打开 Kairos（蓝色图标）。';
      $('gateAllow').hidden = true;
      $('gateSettings').hidden = true;
      return;
    }
    applyStatusAndMaybeBootstrap();
    $('app').hidden = false;
    if (!app.bootstrapped) {
      // 让权限页后面的界面也处于一个确定的状态。
      setTab('organize');
    }
  }

  window.KairosApp = {
    onResume: onNativeResume,
    handleBack: handleBack
  };

  init();
})();
