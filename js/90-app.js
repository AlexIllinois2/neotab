/* NeoTab — bootstrap and render coordination. */
(function (global) {
  'use strict';
  const NT = global.NT;
  const U = NT.util;
  function applyChrome() {
    const cfg = NT.state.data.config;
    U.$('#btnNotes').hidden = !cfg.notesShow;
    U.$('#stage').classList.toggle('has-hero', !U.$('#hero').hidden);
  }

  function renderAll() {
    NT.desks.render();
    NT.grid.render();
    NT.search.applyConfig();
    NT.wallpaper.apply();
    NT.settings.sync();
    applyChrome();
  }

  /* Pulled backups / WebDAV snapshots carry config.lang; apply it here so a
     language chosen on another device takes effect on this one too. */
  function applyConfigLang() {
    if (NT.i18n.hasUrlOverride()) return;
    const want = NT.state.data.config.lang || '';
    if (want !== NT.i18n.selected()) NT.i18n.setLocale(want || null);
  }

  function onI18nChange() {
    renderAll();
    NT.settings.rebuild();
    const syncPanel = U.$('#settingsContent .panel[data-panel="sync"]');
    if (NT.webdav && NT.settings.isOpen() && syncPanel && syncPanel.classList.contains('is-active')) {
      NT.webdav.closeInline();
      NT.webdav.openInline(U.$('.webdav-inline-host'));
    }
  }

  function onStateChange(flags) {
    flags = flags || {};
    if (flags.all || flags.desks || flags.config) NT.desks.render();
    if (flags.all || flags.grid || flags.desks) NT.grid.render();
    else if (flags.config) NT.grid.layout();
    if (flags.all || flags.config) NT.search.applyConfig();
    if (flags.all || flags.wallpaper) NT.wallpaper.apply();
    if (flags.all || flags.config) applyConfigLang();
    NT.settings.sync();
    applyChrome();
  }

  function bindApp() {
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (!U.$('#contextMenu').hidden) { NT.dialogs.closeMenu(); return; }
      if (!U.$('#dialogLayer').hidden) { NT.dialogs.closeDialog(); return; }
      if (!U.$('#folderLayer').hidden) { NT.dialogs.closeFolder(); return; }
      if (NT.builtin && NT.builtin.isOpen()) { NT.builtin.close(); return; }
      if (!U.$('#globalSearchLayer').hidden) { NT.search.closeFinder(); return; }
      if (NT.settings.isOpen()) { NT.settings.close(); return; }
      U.$('#notesPanel').hidden = true;
    });
  }

  function start() {
    NT.dialogs.init();
    NT.builtin.init();
    NT.grid.init();
    NT.desks.init();
    NT.wallpaper.init();
    NT.search.init();
    NT.settings.init();
    NT.bus.on('state:change', onStateChange);
    NT.bus.on('i18n:change', onI18nChange);

    NT.state.load()
      .then(function () { return applyConfigLang(); })
      .then(function () { return NT.builtin.migrate(); })
      .then(function () { return NT.wallpaper.loadUploaded(); })
      .then(function () {
        renderAll();
        bindApp();
        document.body.dataset.ready = '1';
        // 初始化解析：为没有字节缓存的站点开一次解析窗口（不弹权限申请），
        // 这是允许联网的三类时机之一。之后渲染不再自动联网。
        if (NT.icons && NT.icons.resolvePass) NT.icons.resolvePass();
        NT.bus.emit('ready');
      })
      .catch(function (err) {
        renderAll();
        bindApp();
        U.toast(NT.i18n.t('errInitFailed', [err && err.message ? err.message : NT.i18n.t('errUnknown')]), true);
      });
  }

  function boot() { NT.i18n.ready().then(start); }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window);
