/* NeoTab — settings panel.
   Deliberately small: the icon tab exposes ONE control (column count), and the
   wallpaper tab replaces the old standalone wallpaper page. */
(function (global) {
  'use strict';
  const NT = global.NT;
  const U = NT.util;
  const TAB_META = {
    icon: { titleKey: 'tabIcon' },
    wallpaper: { titleKey: 'tabWallpaper' },
    general: { titleKey: 'tabGeneral' },
    sync: { titleKey: 'tabSync' }
  };
  const COLS = [0, 4, 5, 6, 7, 8, 9, 10, 12];
  let currentTab = 'icon';

  function config() { return NT.state.data.config; }

  function open(tab) {
    U.$('#settings').hidden = false;
    switchTab(tab || currentTab);
    syncAll();
  }
  function close() {
    U.$('#settings').hidden = true;
    if (NT.webdav) NT.webdav.closeInline();
  }
  function isOpen() { return !U.$('#settings').hidden; }

  function refreshTitle() {
    U.$('#settingsTitle').textContent = NT.i18n.t(TAB_META[currentTab].titleKey);
  }

  function switchTab(id) {
    if (!TAB_META[id]) id = 'icon';
    currentTab = id;
    U.$$('#settingsNav .nav-item').forEach(function (n) { n.classList.toggle('is-active', n.dataset.tab === id); });
    U.$$('#settingsContent .panel').forEach(function (n) { n.classList.toggle('is-active', n.dataset.panel === id); });
    refreshTitle();
    U.$('#settingsContent').scrollTop = 0;
    if (id === 'icon') renderPreview();
    // 同步面板由 WebDAV 模块内嵌进宿主，离开该 tab 时收起。
    if (NT.webdav) {
      if (id === 'sync') NT.webdav.openInline(U.$('.webdav-inline-host'));
      else NT.webdav.closeInline();
    }
  }

  /* ---- icon tab: column count only ---------------------------------------- */
  function renderChips() {
    const row = U.$('#colsChips');
    row.textContent = '';
    COLS.forEach(function (value) {
      row.appendChild(U.el('button', {
        type: 'button', class: 'chip', text: value === 0 ? NT.i18n.t('colsAuto') : String(value),
        'data-cols': String(value),
        onclick: function () {
          NT.state.setCols(value);   // 横竖屏各自记忆，写入当前方向对应的槽位
          syncAll();
        }
      }));
    });
  }

  /* Keep the "auto" option (first, __MSG_optLangAuto__) and append one entry
     per locale registered in the i18n layer. */
  function renderLangOptions() {
    const select = U.$('#optLang');
    if (!select) return;
    U.$$('option[data-lang]', select).forEach(function (o) { o.remove(); });
    NT.i18n.languages().forEach(function (lang) {
      select.appendChild(U.el('option', { value: lang.code, text: lang.name, 'data-lang': lang.code }));
    });
  }

  function renderPreview() {
    const box = U.$('#colsPreview');
    if (!box) return;
    const cols = NT.grid.layout().cols;
    box.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    box.textContent = '';
    for (let i = 0; i < cols * 2; i++) box.appendChild(U.el('i'));
  }

  /* ---- wallpaper tab ------------------------------------------------------- */
  function updateRange(node) {
    const min = Number(node.min) || 0, max = Number(node.max) || 100;
    const pct = ((Number(node.value) - min) / (max - min)) * 100;
    node.style.setProperty('--fill', pct.toFixed(1) + '%');
  }

  function syncWallpaper() {
    const wall = config().wallpaper;
    const blur = U.$('#blurRange'), mask = U.$('#maskRange');
    blur.value = wall.blur;
    mask.value = wall.mask;
    U.$('#blurOut').textContent = wall.blur + ' px';
    U.$('#maskOut').textContent = wall.mask + ' %';
    updateRange(blur); updateRange(mask);
  }

  /* ---- general tab --------------------------------------------------------- */
  const SWITCHES = {
    optIconBlank: 'iconBlank', optSearchBlank: 'searchBlank',
    optSearchShow: 'searchShow', optClockShow: 'clockShow',
    optClock24: 'clock24', optNotesShow: 'notesShow',
    optAutoIcon: 'autoIcon', optIconService: 'iconService'
  };

  function syncAll() {
    const cfg = config();
    Object.keys(SWITCHES).forEach(function (id) { U.$('#' + id).checked = !!cfg[SWITCHES[id]]; });
    U.$('#optHtmlIcon').checked = !!cfg.htmlIcon;
    U.$('#optHtmlIcon').closest('.switch-row').hidden = !NT.isExtension;   // 网页版没有 chrome.permissions
    // 图标离线缓存状态：仅扩展版有 IndexedDB 字节缓存与权限体系。
    U.$('#btnGrantIcons').hidden = !NT.isExtension;
    if (NT.isExtension && NT.icons.byteCacheCount) {
      NT.icons.byteCacheCount().then(function (n) {
        U.$('#iconCacheStatus').textContent = NT.i18n.t('iconCacheStatus', [n]);
      });
    } else U.$('#iconCacheStatus').textContent = '';
    U.$('#optEngine').value = NT.ENGINES[cfg.engine] ? cfg.engine : 'bing';
    U.$('#optLang').value = cfg.lang || '';
    U.$$('#colsChips .chip').forEach(function (chip) {
      chip.classList.toggle('is-active', Number(chip.dataset.cols) === Number(NT.state.currentCols(cfg) || 0));
    });
    syncWallpaper();
    renderPreview();
  }

  /* ---- backup / reset (buttons live in the sync panel) --------------------- */
  function exportBackup() {
    const data = NT.state.data;
    NT.util.download('neotab-backup-' + new Date().toISOString().slice(0, 10) + '.json',
      JSON.stringify({
        format: 'neotab', version: 1, exportedAt: new Date().toISOString(),
        config: data.config, desks: data.desks, activeDeskId: data.activeDeskId,
        notes: data.notes, todos: data.todos
      }, null, 2));
    U.toast(NT.i18n.t('toastBackupExported'));
  }

  function importBackup(file) {
    if (!file) return;
    U.readText(file).then(function (text) {
      const result = NT.backup.read(text);
      NT.dialogs.confirm(NT.i18n.t('dlgImportBackup'),
        NT.i18n.t('dlgImportBackupDesc', [result.stats.desks, result.stats.items]),
        function () {
          NT.state.replace(result.data);
          close();
          U.toast(NT.i18n.t('toastImportDone', [result.stats.desks]));
        });
    }).catch(function (err) {
      U.toast(NT.i18n.t('toastImportFailed', [err && err.message ? err.message : NT.i18n.t('errInvalidBackup')]), true);
    });
  }

  function bind() {
    U.$$('[data-close-settings]').forEach(function (node) { node.addEventListener('click', close); });
    U.$$('#settingsNav .nav-item').forEach(function (node) {
      node.addEventListener('click', function () { switchTab(node.dataset.tab); });
    });
    U.$('#btnBrand').addEventListener('click', function () { open(); });

    Object.keys(SWITCHES).forEach(function (id) {
      U.$('#' + id).addEventListener('change', function (e) {
        config()[SWITCHES[id]] = e.target.checked;
        // Icon switches change which hosts may be contacted: drop cached
        // hits/misses so the next render resolves from the new policy.
        if (id === 'optAutoIcon' || id === 'optIconService') NT.icons.clear();
        NT.state.changed({ config: true, grid: true });
      });
    });
    U.$('#btnRefreshIcons').addEventListener('click', function () { NT.icons.refreshAll(); });
    // 图标离线缓存：一次弹窗授权桌面上出现过的站点，授权后图标本体落盘、
    // 之后渲染零请求。request 必须由用户手势同步触发，所以这里不做任何 await。
    U.$('#btnGrantIcons').addEventListener('click', function () {
      NT.icons.requestOfflineCache(function (granted, sites) {
        U.toast(granted
          ? NT.i18n.t('toastIconCacheGranted', [sites])
          : NT.i18n.t('toastIconCacheDenied'));
        syncAll();
      });
    });
    // 高清解析需要站点访问权限（可选授权）：request 必须由用户手势直接触发，
    // 所以单独绑定而不是走上面的 SWITCHES 通用循环。
    U.$('#optHtmlIcon').addEventListener('change', function (e) {
      const input = e.target;
      if (!input.checked) {
        config().htmlIcon = false;
        if (NT.isExtension && global.chrome && chrome.permissions) {
          chrome.permissions.remove({ origins: ['http://*/*', 'https://*/*'] }, function () { });
        }
        NT.icons.clear();
        NT.state.changed({ config: true, grid: true });
        return;
      }
      if (!NT.isExtension || !global.chrome || !chrome.permissions || !chrome.permissions.request) {
        input.checked = false;
        U.toast(NT.i18n.t('toastHtmlIconExtOnly'), true);
        return;
      }
      chrome.permissions.request({ origins: ['http://*/*', 'https://*/*'] }, function (granted) {
        if (!granted) {
          input.checked = false;
          U.toast(NT.i18n.t('toastSiteAccessNeeded'), true);
          return;
        }
        config().htmlIcon = true;
        NT.icons.clear();
        NT.state.changed({ config: true, grid: true });
        U.toast(NT.i18n.t('toastHtmlIconEnabled'));
      });
    });
    U.$('#optEngine').addEventListener('change', function (e) {
      config().engine = e.target.value;
      NT.state.changed({ config: true });
    });
    U.$('#optLang').addEventListener('change', function (e) {
      const code = e.target.value || '';
      config().lang = code;
      NT.i18n.setLocale(code || null);
      NT.state.changed({ config: true });
    });

    U.$('#blurRange').addEventListener('input', function (e) { NT.wallpaper.setBlur(e.target.value); syncWallpaper(); });
    U.$('#maskRange').addEventListener('input', function (e) { NT.wallpaper.setMask(e.target.value); syncWallpaper(); });

    U.$('#btnExport').addEventListener('click', exportBackup);
    U.$('#btnImport').addEventListener('click', function () {
      const input = U.$('#backupFile'); input.value = ''; input.click();
    });
    U.$('#backupFile').addEventListener('change', function (e) { importBackup(e.target.files && e.target.files[0]); });
    U.$('#btnResetAll').addEventListener('click', function () {
      NT.dialogs.confirm(NT.i18n.t('dlgResetAll'), NT.i18n.t('dlgResetAllDesc'), function () {
        NT.state.reset();
        close();
        U.toast(NT.i18n.t('toastResetDone'));
      });
    });
  }

  NT.settings = {
    init: function () { renderChips(); renderLangOptions(); bind(); syncAll(); },
    rebuild: function () { renderChips(); renderLangOptions(); refreshTitle(); syncAll(); },
    open: open, close: close, isOpen: isOpen, switchTab: switchTab,
    sync: syncAll, renderPreview: renderPreview, exportBackup: exportBackup
  };
})(window);
