/*
 * NeoTab — WebDAV cloud backup and multi-device sync
 *
 * Self-contained module. It owns credential handling, collection creation,
 * backup upload / rotation, restore, content-deduped push after local changes,
 * and the settings panel together with its styles.
 *
 * The page contract is deliberately small:
 *   NT.state.data / NT.state.replace   read and replace the single state object
 *   NT.backup.read                     decode a NeoTab backup into state
 *   NT.util.toast                      transient feedback
 *   NT.bus ('state:change', 'ready')   change notification and startup signal
 *
 * Backup decoding lives in the state layer. This module only moves bytes and
 * therefore never needs to know the fields inside a backup.
 */
(() => {
  'use strict';

  const NT = window.NT;
  const U = NT.util;
  /* ---- constants ---------------------------------------------------------- */
  const SETTINGS_KEY = 'webdavConfig';
  const BACKUP_DIR = 'neotab-backup';
  const DEFAULT_URL = 'https://dav.jianguoyun.com/dav/';
  const AUTO_KEEP_LIMIT = 10;
  const PUSH_DELAY = 3000;
  const STATUS_LIFETIME = 6000;
  const PROPFIND_BODY = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:getlastmodified/><d:getcontentlength/></d:prop></d:propfind>';
  const BODY_METHODS = ['PUT', 'PROPFIND', 'MKCOL'];

  /* ---- persisted settings -------------------------------------------------- */
  function getConfig() {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
    } catch (e) {
      return {};
    }
  }

  function saveConfig(cfg) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(cfg));
  }

  /* ---- credentials and diagnostics ----------------------------------------- */
  function encodeCredential(raw) {
    // Latin-1 credentials are sent byte-for-byte, matching the common server
    // decoding; wider characters use the UTF-8 variant of RFC 7617.
    let latin = true;
    for (let i = 0; i < raw.length; i++) {
      if (raw.charCodeAt(i) > 0xFF) { latin = false; break; }
    }
    return latin
      ? btoa(raw)
      : btoa(String.fromCharCode.apply(null, new TextEncoder().encode(raw)));
  }

  function explainFailure(res, url) {
    if (res.status === 401) {
      return NT.i18n.t('webdavErr401');
    }
    if (res.status === 403) return NT.i18n.t('webdavErr403');
    if (res.redirected && url) {
      try {
        if (new URL(res.url).origin !== new URL(url).origin) {
          return NT.i18n.t('webdavErrRedirect', [res.url]);
        }
      } catch (e) { /* unparsable location: keep the status below */ }
    }
    return 'HTTP ' + res.status;
  }

  function requestHostPermission(url) {
    return new Promise((resolve) => {
      try {
        if (!window.chrome || !chrome.permissions) return resolve(true);
        const origin = new URL(url).origin + '/*';
        chrome.permissions.contains({ origins: [origin] }, (has) => {
          if (has) return resolve(true);
          chrome.permissions.request({ origins: [origin] }, (ok) => resolve(!!ok));
        });
      } catch (e) {
        // Outside an extension, let fetch surface any CORS problem itself.
        resolve(true);
      }
    });
  }

  /* ---- DAV transport ------------------------------------------------------- */
  function joinUrl(base, path) {
    return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
  }

  function sendDav(url, method, body, extraHeaders) {
    const cfg = getConfig();
    const headers = Object.assign({}, extraHeaders || {});
    if (cfg.username || cfg.password) {
      headers.Authorization = 'Basic ' + encodeCredential((cfg.username || '') + ':' + (cfg.password || ''));
    }
    return fetch(url, {
      method: method,
      headers: headers,
      body: BODY_METHODS.indexOf(method) >= 0 ? body : undefined
    });
  }

  async function putFile(path, content) {
    return sendDav(joinUrl(getConfig().url, path), 'PUT', content, { 'Content-Type': 'application/json' });
  }

  async function getFile(path) {
    const url = joinUrl(getConfig().url, path);
    const res = await sendDav(url, 'GET');
    if (!res.ok) throw new Error(NT.i18n.t('errDownloadFailed', [explainFailure(res, url)]));
    return res.text();
  }

  async function deleteFile(path) {
    return sendDav(joinUrl(getConfig().url, path), 'DELETE');
  }

  async function makeCollection(path) {
    // Collections must end with a slash: some servers redirect an unslashed
    // MKCOL and the followed redirect would silently downgrade it to GET.
    let url = joinUrl(getConfig().url, path);
    if (!/\/$/.test(url)) url += '/';
    const res = await sendDav(url, 'MKCOL');
    if (res.ok || res.status === 405) return res; // 405 means it already exists
    throw new Error(NT.i18n.t('errMkdirFailed', [explainFailure(res, url)]));
  }

  async function ensureDirectory() {
    let current = '';
    for (const segment of BACKUP_DIR.split('/').filter(Boolean)) {
      current += '/' + segment;
      await makeCollection(current);
    }
  }

  async function davList(path) {
    const url = joinUrl(getConfig().url, path);
    const res = await sendDav(url + '/', 'PROPFIND', PROPFIND_BODY, {
      Depth: '1', 'Content-Type': 'application/xml'
    });
    if (res.status === 404) return [];
    if (!res.ok && res.status !== 207) throw new Error(NT.i18n.t('errListFailed', [explainFailure(res, url)]));

    const doc = new DOMParser().parseFromString(await res.text(), 'application/xml');
    const nodes = Array.prototype.slice.call(doc.getElementsByTagName('*'));
    const files = [];
    let current = null;
    for (const node of nodes) {
      const tag = node.localName;
      if (tag === 'response') {
        current = { name: '', time: 0, size: 0 };
        files.push(current);
      } else if (current && tag === 'href') {
        const href = decodeURIComponent(node.textContent || '');
        current.name = href.replace(/\/+$/, '').split('/').pop();
      } else if (current && tag === 'getlastmodified') {
        current.time = Date.parse(node.textContent) || 0;
      } else if (current && tag === 'getcontentlength') {
        current.size = parseInt(node.textContent, 10) || 0;
      }
    }
    return files.filter((f) => f.name && /\.json$/i.test(f.name));
  }

  async function putWithRetry(path, content) {
    const url = joinUrl(getConfig().url, path);
    let res = await putFile(path, content);
    if (res.status === 409 || res.status === 404) {
      // Missing parent collection: create it and try once more.
      await ensureDirectory();
      res = await putFile(path, content);
      if (res.ok) return res;
      throw new Error(NT.i18n.t('errUploadFailedMkdir', [explainFailure(res, url)]));
    }
    if (!res.ok) throw new Error(NT.i18n.t('errUploadFailed', [explainFailure(res, url)]));
    return res;
  }

  /* ---- state bridge -------------------------------------------------------- */
  function collectData() {
    const d = NT.state.data;
    return {
      format: 'neotab', version: 1,
      config: d.config, desks: d.desks, activeDeskId: d.activeDeskId,
      notes: d.notes, todos: d.todos
    };
  }

  /* ---- content fingerprint ---------------------------------------------------
     自动备份只看内容：同一份数据不重复建文件。对象键先排序再序列化，避免
     仅属性顺序不同（例如刚从云端拉回的数据）被误判为新内容。 */
  function stableStringify(value) {
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map(function (key) {
        return JSON.stringify(key) + ':' + stableStringify(value[key]);
      }).join(',') + '}';
    }
    return JSON.stringify(value === undefined ? null : value);
  }

  function fingerprintOf(data) {
    return String(NT.util.hash(stableStringify(data)));
  }

  /* 去重指纹只看"内容"。activeDeskId 是本机的导航状态：滚轮/Shift+滚轮、
     右键切换桌面都会改它，但磁贴没有任何变化——算进指纹的话，用户每切几次
     桌面就白传一个自动备份、占掉轮换名额。备份文件里仍然保留 activeDeskId，
     只在比对时排除。 */
  function contentOf(data) {
    const rest = Object.assign({}, data);
    delete rest.activeDeskId;
    return rest;
  }

  function currentFingerprint() {
    return fingerprintOf(contentOf(collectData()));
  }

  function sameAsLastPush(cfg, fp) {
    // 指纹绑定服务器地址：换服务器后不沿用旧指纹，否则新云端永远不会收到首份自动备份。
    return !!(cfg.lastPush && cfg.lastPush.url === cfg.url && cfg.lastPush.fp === fp);
  }

  function applyData(data) {
    const result = NT.backup.read(data);
    // 列数按横竖屏分槽位记忆；远端没设置过的槽位（null）保留本机值，
    // 避免整包同步把另一台设备已单独调好的列数冲掉。
    NT.backup.mergeCols(result.data.config, NT.state.data.config);
    NT.state.replace(result.data);
    // 云端内容已落地：记指纹，防止 replace 触发的推送把拉来的数据原样推回去。
    markSynced();
    // 恢复 / 拉取可能带来本机没有字节缓存的新站点：开一轮初始化解析
    //（不弹权限申请；自动同步没有用户手势，弹了也弹不出来）。
    if (NT.icons && NT.icons.resolvePass) NT.icons.resolvePass();
    return result;
  }

  /* ---- backup -------------------------------------------------------------- */
  function stamp() {
    const d = new Date();
    const p = (n) => (n < 10 ? '0' : '') + n;
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  async function pruneAutoBackups() {
    // Only auto snapshots rotate; manual ones are kept forever. Old versions
    // also left a fixed latest.json pointer here — delete it once seen.
    try {
      const files = (await davList(BACKUP_DIR)).sort((a, b) => b.time - a.time);
      const legacy = files.find((f) => f.name === 'latest.json');
      if (legacy) await deleteFile(BACKUP_DIR + '/' + legacy.name);
      const autos = files.filter((f) => /^neotab-auto-/.test(f.name));
      for (let i = AUTO_KEEP_LIMIT; i < autos.length; i++) {
        await deleteFile(BACKUP_DIR + '/' + autos[i].name);
      }
    } catch (e) {
      console.warn('[webdav] 清理过期备份失败', e);
    }
  }

  async function backup(silent, kind) {
    const isAuto = kind === 'auto';
    const cfg = getConfig();
    if (!cfg.url) {
      if (!silent) setStatus(NT.i18n.t('webdavSetServerFirst'), 'error');
      return false;
    }
    if (!(await requestHostPermission(cfg.url))) {
      if (!silent) setStatus(NT.i18n.t('webdavNoPermission'), 'error');
      return false;
    }

    const data = collectData();
    const fp = fingerprintOf(contentOf(data));
    // 自动备份内容与最近一次已上传的一致 → 没有实际变化，不建新文件。
    if (isAuto && sameAsLastPush(cfg, fp)) {
      delete cfg.dirty;
      saveConfig(cfg);
      return true;
    }
    if (!silent) setStatus(NT.i18n.t('webdavBackingUp'));

    const payload = {
      _neotabWebdav: 1,
      _time: Date.now(),
      _version: 2,
      _kind: isAuto ? 'auto' : 'manual',
      data: data
    };
    const body = JSON.stringify(payload);
    try {
      const name = (isAuto ? 'neotab-auto-' : 'neotab-') + stamp() + '.json';
      await putWithRetry(BACKUP_DIR + '/' + name, body);
      await pruneAutoBackups();
      // Advance the watermark so our own upload is not pulled back as newer.
      cfg.lastSync = payload._time;
      cfg.lastPush = { url: cfg.url, fp: fp };
      delete cfg.dirty;
      saveConfig(cfg);
      if (!silent) {
        setStatus(NT.i18n.t('webdavBackupSuccess', [name]), 'success');
        await refreshList();
      }
      return true;
    } catch (e) {
      console.error('[webdav] 备份失败', e);
      if (!silent) setStatus(NT.i18n.t('webdavBackupFailed', [e.message]), 'error');
      // dirty 保持不变：下次改动或下次启动时会重试。
      return false;
    }
  }

  /* ---- restore ------------------------------------------------------------- */
  async function restore(name) {
    const cfg = getConfig();
    if (!cfg.url) return;
    if (!(await requestHostPermission(cfg.url))) {
      return setStatus(NT.i18n.t('webdavNoPermission'), 'error');
    }
    if (!confirm(NT.i18n.t('dlgOverwriteConfirm'))) return;
    setStatus(NT.i18n.t('webdavRestoring'));
    try {
      const obj = JSON.parse(await getFile(BACKUP_DIR + '/' + name));
      const data = obj && obj._neotabWebdav ? obj.data : obj;
      // A cheap sanity check only; the state layer does the full decode.
      const looksLikeBackup = !!data && typeof data === 'object' &&
        data.format === 'neotab' && Array.isArray(data.desks);
      if (!looksLikeBackup) throw new Error(NT.i18n.t('errBadFormatLoose'));

      applyData(data);
      // Move the watermark to this snapshot so startup does not apply it again.
      const next = getConfig();
      next.lastSync = obj._neotabWebdav ? (obj._time || Date.now()) : Date.now();
      saveConfig(next);
      setStatus(NT.i18n.t('webdavRestoreSuccess'), 'success');
      setTimeout(() => location.reload(), 800);
    } catch (e) {
      console.error('[webdav] 恢复失败', e);
      setStatus(NT.i18n.t('webdavRestoreFailed', [e.message]), 'error');
    }
  }

  /* ---- pull from the cloud -------------------------------------------------- */
  function showToast(msg, type) {
    NT.util.toast(msg, type === 'close' || type === 'error');
  }

  async function fetchLatest() {
    // 不再有固定的 latest.json 指针：列出目录，取服务端时间最新的备份。
    // 旧版本留下的 latest.json 一并忽略。
    const files = (await davList(BACKUP_DIR))
      .filter((f) => f.name !== 'latest.json' && /^neotab-/.test(f.name))
      .sort((a, b) => b.time - a.time);
    if (!files.length) return null;
    const obj = JSON.parse(await getFile(BACKUP_DIR + '/' + files[0].name));
    if (!obj || !obj._neotabWebdav || !obj.data) throw new Error(NT.i18n.t('errBadFormat'));
    return { time: obj._time || 0, data: obj.data };
  }

  async function syncCheck(manual) {
    const cfg = getConfig();
    if (!cfg.url) return false;
    if (!(await requestHostPermission(cfg.url))) {
      if (manual) showToast(NT.i18n.t('webdavNoPermission'), 'close');
      return false;
    }
    try {
      const latest = await fetchLatest();
      if (!latest) {
        if (manual) showToast(NT.i18n.t('webdavNoCloudBackup'), 'close');
        return false;
      }
      if (latest.time <= (cfg.lastSync || 0)) {
        if (manual) showToast(NT.i18n.t('webdavNoNewBackup'), 'close');
        return false;
      }
      // Cloud copy is newer (possibly from another device): apply it locally.
      // applyData 内部会重写 lastPush/dirty，所以这里必须重新读取配置再回写水位，
      // 不能沿用开头的旧对象，否则指纹记录会被旧值覆盖。
      applyData(latest.data);
      const next = getConfig();
      next.lastSync = latest.time;
      saveConfig(next);
      showToast(NT.i18n.t('webdavSyncSuccess'), 'check');
      return true;
    } catch (e) {
      console.warn('[webdav] 同步检查失败', e);
      if (manual) showToast(NT.i18n.t('webdavSyncFailed', [e.message || NT.i18n.t('errUnknown')]), 'close');
      return false;
    }
  }

  /* ---- change-driven push ----------------------------------------------------
     每次变更先持久化 dirty 标记（页面在防抖窗口内被关掉，下次启动也能补传），
     再防抖上传；上传前按指纹去重，无实际变化不建文件；失败保留 dirty 待重试。 */
  let pushTimer = null;
  let pushBusy = false;
  let pushQueued = false;

  // 云端内容已落地（拉取/恢复）或已成功上传：记指纹并清掉待传标记。
  function markSynced() {
    const cfg = getConfig();
    if (!cfg.url) return;
    cfg.lastPush = { url: cfg.url, fp: currentFingerprint() };
    delete cfg.dirty;
    saveConfig(cfg);
  }

  function schedulePush() {
    const cfg = getConfig();
    if (!cfg.url) return;
    cfg.dirty = 1;
    saveConfig(cfg);
    clearTimeout(pushTimer);
    pushTimer = setTimeout(runPush, PUSH_DELAY);
  }

  function runPush() {
    const cfg = getConfig();
    if (!cfg.url) return;
    if (sameAsLastPush(cfg, currentFingerprint())) {
      delete cfg.dirty;
      saveConfig(cfg);
      return;
    }
    // 上一份还在上传中：排一次队，等它结束后按最新内容再跑。
    if (pushBusy) { pushQueued = true; return; }
    pushBusy = true;
    backup(true, 'auto').then(function (ok) {
      pushBusy = false;
      if (pushQueued) {
        pushQueued = false;
        runPush();
        return;
      }
      if (!ok) console.warn('[webdav] 实时同步失败，已记为待上传，下次改动或下次启动时重试');
    });
  }

  function watchState() {
    NT.bus.on('state:change', schedulePush);
  }

  /* ---- settings panel ------------------------------------------------------- */
  let dialogNode = null;
  let statusTimer = null;

  function setStatus(msg, type) {
    const el = dialogNode && dialogNode.style.display !== 'none'
      ? dialogNode.querySelector('.wd-status')
      : null;
    if (!el) {
      // Panel not open (e.g. backup triggered from elsewhere): fall back to a toast.
      if (msg && (type === 'success' || type === 'error')) {
        showToast(msg, type === 'success' ? 'check' : 'close');
      } else {
        console.log('[webdav]', msg);
      }
      return;
    }
    el.textContent = msg || '';
    el.className = 'wd-status' + (type ? ' ' + type : '');
    clearTimeout(statusTimer);
    if (msg) {
      statusTimer = setTimeout(() => {
        el.textContent = '';
        el.className = 'wd-status';
      }, STATUS_LIFETIME);
    }
  }

  function ensureDialog() {
    if (dialogNode) return;
    const wrap = U.el('div', { class: 'neotab-webdav-mask' });
    wrap.appendChild(U.el('div', { class: 'neotab-webdav-dialog' }, [
      U.el('div', { class: 'wd-title' }, [
        '__MSG_webdavTitle__',
        U.el('span', { class: 'wd-close', title: '__MSG_close__', text: '×' })
      ]),
      U.el('div', { class: 'wd-section' }, [
        U.el('label', { text: '__MSG_webdavServerLabel__' }),
        U.el('input', { class: 'wd-url', type: 'text', placeholder: '__MSG_webdavServerPlaceholder__' }),
        U.el('div', { class: 'wd-row' }, [
          U.el('div', { class: 'wd-col' }, [
            U.el('label', { text: '__MSG_webdavUserLabel__' }),
            U.el('input', { class: 'wd-user', type: 'text', autocomplete: 'off' })
          ]),
          U.el('div', { class: 'wd-col' }, [
            U.el('label', { text: '__MSG_webdavPwdLabel__' }),
            U.el('input', { class: 'wd-pass', type: 'password', autocomplete: 'new-password' })
          ])
        ]),
        U.el('div', { class: 'wd-row' }, [
          U.el('button', { class: 'wd-btn wd-save', text: '__MSG_webdavSaveConfig__' }),
          U.el('button', { class: 'wd-btn wd-test', text: '__MSG_webdavTestConn__' })
        ])
      ]),
      U.el('div', { class: 'wd-section wd-actions' }, [
        U.el('button', { class: 'wd-btn wd-primary wd-backup', text: '__MSG_webdavBackupCloud__' })
      ]),
      U.el('div', { class: 'wd-section' }, [
        U.el('div', { class: 'wd-list-head' }, [
          NT.i18n.t('webdavListHead', [AUTO_KEEP_LIMIT]),
          U.el('button', { class: 'wd-btn wd-sm wd-refresh', text: NT.i18n.t('webdavRefresh') })
        ]),
        U.el('div', { class: 'wd-list' }, [
          U.el('div', { class: 'wd-empty', text: NT.i18n.t('webdavNotLoaded') })
        ])
      ]),
      U.el('div', { class: 'wd-status' })
    ]));
    NT.i18n.applyDom(wrap);
    document.body.appendChild(wrap);
    dialogNode = wrap;

    wrap.addEventListener('click', (e) => {
      if (e.target === wrap || e.target.classList.contains('wd-close')) close();
    });

    const q = (sel) => dialogNode.querySelector(sel);
    const readForm = () => {
      const url = q('.wd-url').value.trim() || DEFAULT_URL;
      if (!/^https?:\/\//.test(url)) {
        setStatus(NT.i18n.t('webdavUrlScheme'), 'error');
        return null;
      }
      const cfg = getConfig();
      cfg.url = url;
      cfg.username = q('.wd-user').value.trim();
      cfg.password = q('.wd-pass').value;
      saveConfig(cfg);
      return cfg;
    };

    q('.wd-save').addEventListener('click', async () => {
      const cfg = readForm();
      if (!cfg) return;
      setStatus(NT.i18n.t('webdavConfigSaved'), 'success');
      if (!(await requestHostPermission(cfg.url))) {
        setStatus(NT.i18n.t('webdavSavedNoAccess'), 'error');
      }
      await refreshList();
    });

    q('.wd-test').addEventListener('click', async () => {
      const cfg = readForm();
      if (!cfg) return;
      if (!(await requestHostPermission(cfg.url))) return setStatus(NT.i18n.t('webdavNoAccess'), 'error');
      setStatus(NT.i18n.t('webdavConnecting'));
      try {
        await ensureDirectory();
        setStatus(NT.i18n.t('webdavConnected'), 'success');
        await refreshList();
      } catch (e) {
        setStatus(NT.i18n.t('webdavConnectFailed', [e.message]), 'error');
      }
    });

    q('.wd-backup').addEventListener('click', () => backup(false, 'manual'));
    q('.wd-refresh').addEventListener('click', () => refreshList());

    q('.wd-list').addEventListener('click', (e) => {
      const name = e.target.getAttribute('data-name');
      if (!name) return;
      if (e.target.classList.contains('wd-restore')) {
        restore(name);
      } else if (e.target.classList.contains('wd-del')) {
        if (!confirm(NT.i18n.t('webdavDeleteConfirm', [name]))) return;
        deleteFile(BACKUP_DIR + '/' + name).then(() => {
          setStatus(NT.i18n.t('webdavDeleted'), 'success');
          refreshList();
        }).catch((err) => setStatus(NT.i18n.t('webdavDeleteFailed', [err.message]), 'error'));
      }
    });
  }

  function emptyRow(text) {
    return U.el('div', { class: 'wd-empty', text: text });
  }

  async function refreshList() {
    if (!dialogNode) return;
    const listEl = dialogNode.querySelector('.wd-list');
    if (!getConfig().url) {
      listEl.replaceChildren(emptyRow(NT.i18n.t('webdavConfigFirstList')));
      return;
    }
    listEl.replaceChildren(emptyRow(NT.i18n.t('webdavLoading')));
    try {
      const files = (await davList(BACKUP_DIR))
        .filter((f) => f.name !== 'latest.json')
        .sort((a, b) => b.time - a.time);
      if (!files.length) {
        listEl.replaceChildren(emptyRow(NT.i18n.t('webdavEmptyList')));
        return;
      }
      listEl.replaceChildren(...files.map((f) => {
        const time = f.time ? new Date(f.time).toLocaleString(NT.i18n.bcp47(), { hour12: false }) : '-';
        return U.el('div', { class: 'wd-item' }, [
          U.el('span', { class: 'wd-item-name', title: f.name, text: f.name }),
          U.el('span', { class: 'wd-item-time', text: time }),
          U.el('span', { class: 'wd-restore', 'data-name': f.name, text: NT.i18n.t('webdavRestoreAction') }),
          U.el('span', { class: 'wd-del', 'data-name': f.name, text: NT.i18n.t('webdavDeleteAction') })
        ]);
      }));
    } catch (e) {
      listEl.replaceChildren(emptyRow(NT.i18n.t('webdavListReadFailed', [e.message])));
    }
  }

  function fillForm() {
    const cfg = getConfig();
    dialogNode.querySelector('.wd-url').value = cfg.url || '';
    dialogNode.querySelector('.wd-user').value = cfg.username || '';
    dialogNode.querySelector('.wd-pass').value = cfg.password || '';
  }

  function open() {
    ensureDialog();
    dialogNode.classList.remove('neotab-webdav-inline');
    if (dialogNode.parentNode !== document.body) document.body.appendChild(dialogNode);
    fillForm();
    dialogNode.style.display = 'flex';
    setStatus('');
    refreshList();
  }

  function close() {
    if (dialogNode) dialogNode.style.display = 'none';
  }

  // Embedded mode: move the same dialog into the settings page host, without
  // the backdrop so it follows the page layout.
  function openInline(host) {
    if (!host) return open();
    ensureDialog();
    fillForm();
    dialogNode.classList.add('neotab-webdav-inline');
    dialogNode.style.display = 'block';
    host.appendChild(dialogNode);
    setStatus('');
    refreshList();
  }

  function closeInline() {
    if (!dialogNode) return;
    dialogNode.classList.remove('neotab-webdav-inline');
    dialogNode.style.display = 'none';
    if (dialogNode.parentNode !== document.body) document.body.appendChild(dialogNode);
  }

  /* ---- panel styles --------------------------------------------------------- */
  const STYLE_RULES = [
    // Backdrop and dialog shell: transparent + blur, like the rest of the UI.
    '.neotab-webdav-mask{display:none;position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.5);align-items:center;justify-content:center}',
    '.neotab-webdav-dialog{width:520px;max-width:92vw;max-height:86vh;overflow:auto;background:transparent;color:var(--text);border:1px solid var(--stroke);border-radius:var(--radius-lg);padding:20px 22px;font-size:13px;box-shadow:var(--shadow),var(--inset);-webkit-backdrop-filter:var(--blur-panel);backdrop-filter:var(--blur-panel);font-family:inherit}',
    '.wd-title{font-size:16px;font-weight:600;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center}',
    '.wd-close{cursor:pointer;font-size:20px;line-height:1;opacity:.6}.wd-close:hover{opacity:1}',
    '.wd-section{margin-bottom:16px}',
    '.neotab-webdav-dialog label{display:block;margin:8px 0 4px;opacity:.85}',
    '.neotab-webdav-dialog input[type=text],.neotab-webdav-dialog input[type=password],.wd-auto-hours{width:100%;box-sizing:border-box;height:32px;padding:0 10px;border:1px solid var(--stroke);border-radius:6px;background:transparent;color:inherit;font-size:13px;outline:none}',
    '.neotab-webdav-dialog input:focus,.wd-auto-hours:focus{border-color:#fff}',
    '.wd-row{display:flex;gap:10px}.wd-col{flex:1}',
    '.wd-btn{height:30px;padding:0 14px;border:1px solid var(--stroke);border-radius:6px;background:transparent;color:inherit;cursor:pointer;font-size:13px;white-space:nowrap;flex-shrink:0}',
    '.wd-btn:hover{border-color:rgba(255,255,255,.6);color:#fff}',
    // Primary action stays a ghost button so it does not dominate the panel.
    '.wd-primary{background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.35);color:#fff}.wd-primary:hover{background:rgba(255,255,255,.24);color:#fff}',
    '.wd-actions{display:flex;align-items:center;gap:12px}',
    '.wd-auto{display:flex;align-items:center;gap:5px;margin:0 !important}',
    '.wd-auto input{width:auto}',
    '.wd-auto-hours{width:auto !important}',
    '.wd-list-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;opacity:.85}',
    '.wd-sm{height:24px;padding:0 10px;font-size:12px}',
    '.wd-list{border:1px solid var(--stroke-soft);border-radius:8px;min-height:40px;max-height:220px;overflow:auto}',
    '.wd-item{display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid var(--stroke-soft)}',
    '.wd-item:last-child{border-bottom:none}',
    '.wd-item-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wd-item-time{opacity:.55;font-size:12px}',
    '.wd-restore,.wd-del{cursor:pointer;color:#fff;font-size:12px;flex-shrink:0}',
    '.wd-del{color:var(--danger)}',
    '.wd-empty{padding:12px;text-align:center;opacity:.55}',
    '.wd-status{min-height:20px;margin-top:4px;font-size:12px}',
    '.wd-status.success{color:#9be08a}.wd-status.error{color:var(--danger)}',
    // Embedded mode drops the backdrop and the close affordance.
    '.neotab-webdav-mask.neotab-webdav-inline{position:static;inset:auto;display:block;background:none;z-index:auto}',
    '.neotab-webdav-inline .neotab-webdav-dialog{width:100%;max-width:none;max-height:none;box-shadow:none;padding:16px 18px}',
    '.neotab-webdav-inline .wd-close{display:none}',
    // Settings-page host: align the panel with the other settings rows. Only
    // rules scoped to .webdav-sync-panel apply here; the popup keeps its own.
    '.webdav-sync-panel{display:flex;flex-direction:column;gap:12px}',
    '.webdav-sync-panel .neotab-webdav-dialog{display:flex;flex-direction:column;gap:12px;padding:0;background:transparent;color:inherit;border:none;box-shadow:none;max-height:none;overflow:visible}',
    '.webdav-sync-panel .wd-title{display:block;margin:2px 0 0;font-size:14px;font-weight:600;line-height:24px;color:var(--text)}',
    '.webdav-sync-panel .wd-section{margin:0;padding:12px 16px;background:transparent;border:1px solid var(--stroke-soft);-webkit-backdrop-filter:blur(32px) saturate(170%);backdrop-filter:blur(32px) saturate(170%);border-radius:12px}',
    '.webdav-sync-panel .wd-section.wd-actions{padding:0;background:transparent;border:none}',
    '.webdav-sync-panel .wd-section.wd-actions .wd-btn{flex:1;height:34px}',
    // Labels sit on the wallpaper, so they need solid light text rather than
    // a translucent one that disappears on pale backgrounds.
    '.webdav-sync-panel .wd-section label{margin:8px 0 6px;opacity:1;color:rgba(255,255,255,.85)}',
    '.webdav-sync-panel .wd-section>label:first-child{margin-top:4px}',
    '.webdav-sync-panel .wd-row{gap:12px}',
    '.webdav-sync-panel .wd-row+.wd-row{margin-top:12px}',
    '.webdav-sync-panel .wd-list-head{gap:10px;opacity:1}',
    '.webdav-sync-panel a.link{color:#fff !important}',
    '.webdav-sync-panel .wd-list{border-color:var(--stroke-soft)}',
    '.webdav-sync-panel .wd-btn{border-color:var(--stroke)}',
    '.webdav-sync-panel .wd-btn:hover{border-color:rgba(255,255,255,.6);color:var(--text)}',
    '.webdav-sync-panel .wd-primary{background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.35);color:#fff}',
    '.webdav-sync-panel .wd-primary:hover{background:rgba(255,255,255,.24);border-color:rgba(255,255,255,.45);color:#fff;filter:none}',
    '.webdav-sync-panel input[type=text],.webdav-sync-panel input[type=password]{border-color:var(--stroke)}',
    '.webdav-sync-panel input:focus{border-color:#fff}',
    '.webdav-sync-panel .wd-item{padding:8px 12px}',
    '.webdav-sync-panel .wd-item-time{opacity:.8}',
    '.webdav-sync-panel .wd-empty{opacity:.8}',
    '.webdav-sync-panel .wd-restore{color:#fff}',
    '.webdav-sync-panel .wd-status{margin:8px 0 0}',
    // Narrow viewports: stack the credential columns, keep buttons on one line.
    '@media (max-width:560px){.webdav-sync-panel .wd-row{flex-wrap:wrap}.webdav-sync-panel .wd-col{flex:1 1 100%}',
    '.neotab-webdav-inline .neotab-webdav-dialog{padding:0}.webdav-sync-panel .wd-list{max-height:180px}}'
  ];
  const style = document.createElement('style');
  style.textContent = STYLE_RULES.join('');
  document.documentElement.appendChild(style);

  /* ---- public surface ------------------------------------------------------- */
  const api = {
    open: open, close: close, openInline: openInline, closeInline: closeInline,
    backup: backup, restore: restore,
    syncCheck: syncCheck, fetchLatest: fetchLatest, refreshList: refreshList,
    getConfig: getConfig, saveConfig: saveConfig, collectData: collectData,
    schedulePush: schedulePush, davList: davList, DIR: BACKUP_DIR, KEEP: AUTO_KEEP_LIMIT
  };
  window.__neotabWebdav = api;
  NT.webdav = api;

  /* ---- startup -------------------------------------------------------------- */
  // Push on every state change; pull once at startup, but only after the state
  // has loaded so cloud data cannot be overwritten by initial defaults. After
  // the pull check, flush anything left pending by a previous session (dirty
  // survives a tab closed inside the debounce window).
  watchState();
  const boot = () => {
    syncCheck(true).then(function () {
      const cfg = getConfig();
      if (cfg.url && cfg.dirty) runPush();
    });
  };
  if (document.body && document.body.dataset.ready === '1') boot();
  else NT.bus.on('ready', boot);
})();
