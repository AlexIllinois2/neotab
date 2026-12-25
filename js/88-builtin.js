/* NeoTab — built-in icons picker (built-in HTML pages + widgets).
   The HTML files live in builtin/ with their scripts externalised so they run
   under MV3's extension_pages CSP (no inline script / inline event handler).
   Built-in HTML tiles take their icon from the page's own <link rel="icon">. */
(function (global) {
  'use strict';
  const NT = global.NT;
  const U = NT.util;
  let layer;
  const logoCache = Object.create(null);

  /* 内置条目清单：新增内置 HTML 页面时在此登记即可，页面本体放 builtin/，
     图标由页面自身 <link rel="icon"> 声明（支持 emoji / data: SVG 等）。 */
  const CATALOG = [
    {
      id: 'emotions', kind: 'html', titleKey: 'builtinEmotions', descKey: 'builtinEmotionsDesc',
      file: 'builtin/emotions.html'
    },
    {
      id: 'video_crop', kind: 'html', titleKey: 'builtinVideoCrop', descKey: 'builtinVideoCropDesc',
      file: 'builtin/video_crop.html'
    },
    {
      id: 'calendar', kind: 'widget', widget: 'calendar', titleKey: 'builtinCalendarWidget',
      descKey: 'builtinCalendarWidgetDesc', icon: 'builtin/icons/calendar.svg',
      letterKey: 'builtinLetterCalendar', color: '#8b5cf6'
    },
    {
      id: 'todo', kind: 'widget', widget: 'todo', titleKey: 'builtinTodoWidget',
      descKey: 'builtinTodoWidgetDesc', icon: 'builtin/icons/todo.svg',
      letterKey: 'builtinLetterTodo', color: '#10b981'
    }
  ];

  /* Resolve localized labels on demand (dictionary loads asynchronously in web mode). */
  function catalog() {
    return CATALOG.map(function (e) {
      return Object.assign({}, e, {
        title: NT.i18n.t(e.titleKey),
        desc: NT.i18n.t(e.descKey),
        letter: e.letterKey ? NT.i18n.t(e.letterKey) : ''
      });
    });
  }

  function url(path) {
    return NT.isExtension && chrome.runtime && chrome.runtime.getURL
      ? chrome.runtime.getURL(path) : path;
  }

  /* 读取内置 HTML 自己声明的 logo（favicon），作为磁贴图标。 */
  function htmlLogo(entry) {
    if (entry.id in logoCache) return Promise.resolve(logoCache[entry.id]);
    return fetch(url(entry.file)).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    }).then(function (text) {
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const link = doc.querySelector('link[rel="icon"], link[rel="shortcut icon"]');
      const href = link && link.getAttribute('href');
      const base = new URL(url(entry.file), global.location.href).href;
      const logo = href ? new URL(href, base).href : '';
      logoCache[entry.id] = logo;
      return logo;
    }).catch(function () { return ''; });
  }

  function addEntry(entry) {
    if (entry.kind === 'widget') {
      NT.state.addItem({
        id: U.uid(), type: 'widget', widget: entry.widget,
        title: entry.title, size: '2x2'
      });
      U.toast(NT.i18n.t('toastBuiltinAdded', [entry.title]));
      return;
    }
    htmlLogo(entry).then(function (logo) {
      NT.state.addItem({
        id: U.uid(), type: 'link', title: entry.title,
        url: url(entry.file), icon: logo,
        letter: '', color: '', size: '1x1'
      });
      U.toast(NT.i18n.t('toastBuiltinAdded', [entry.title]));
    });
  }

  function card(entry) {
    const node = U.el('button', { type: 'button', class: 'builtin-card', title: NT.i18n.t('builtinCardTitle') });
    const letter = U.el('span', { class: 'tile-letter', text: entry.letter || '' });
    if (entry.color) letter.style.background = entry.color;
    const img = U.el('img', { alt: '', draggable: 'false' });
    if (entry.icon) img.src = url(entry.icon);
    const icon = U.el('span', { class: 'builtin-card-icon' }, [letter, img]);
    node.appendChild(icon);
    if (entry.kind === 'html') {
      htmlLogo(entry).then(function (logo) {
        if (!logo || !img.isConnected) return;
        img.src = logo;
        letter.hidden = true;
      });
    }
    const text = U.el('span', { class: 'builtin-card-text' }, [
      U.el('strong', { text: entry.title }),
      U.el('small', { text: entry.desc })
    ]);
    node.appendChild(text);
    if (entry.kind === 'html') {
      const open = U.el('span', {
        class: 'builtin-card-open', text: NT.i18n.t('builtinOpenDirect'),
        title: NT.i18n.t('builtinOpenDirectTitle')
      });
      open.addEventListener('click', function (e) {
        e.stopPropagation();
        U.openUrl(url(entry.file), true);
      });
      node.appendChild(open);
    }
    node.addEventListener('click', function () {
      addEntry(entry);
      close();
    });
    return node;
  }

  function section(title, hint, entries) {
    const box = U.el('section', { class: 'builtin-section' });
    box.appendChild(U.el('div', { class: 'builtin-section-head' }, [
      U.el('h3', { text: title }), U.el('span', { text: hint })
    ]));
    const grid = U.el('div', { class: 'builtin-grid' });
    entries.forEach(function (entry) { grid.appendChild(card(entry)); });
    box.appendChild(grid);
    return box;
  }

  function open() {
    if (NT.dialogs) NT.dialogs.closeDialog();
    layer.textContent = '';
    const page = U.el('div', { class: 'builtin-page', role: 'dialog', 'aria-modal': 'true', 'aria-label': NT.i18n.t('builtinPageTitle') });
    page.appendChild(U.el('header', { class: 'builtin-head' }, [
      U.el('div', {}, [
        U.el('h2', { text: NT.i18n.t('builtinPageTitle') }),
        U.el('p', { text: NT.i18n.t('builtinPageDesc') })
      ]),
      U.el('button', {
        type: 'button', class: 'icon-btn', title: NT.i18n.t('builtinBackTitle'),
        onclick: close
      }, [U.el('svg', { class: 'ico', html: '<use href="#i-close"/>' })])
    ]));
    const body = U.el('div', { class: 'builtin-body' });
    body.appendChild(section(NT.i18n.t('builtinSectionHtml'), NT.i18n.t('builtinSectionHtmlHint'), catalog().filter(function (e) { return e.kind === 'html'; })));
    body.appendChild(section(NT.i18n.t('builtinSectionWidgets'), NT.i18n.t('builtinSectionWidgetsHint'), catalog().filter(function (e) { return e.kind === 'widget'; })));
    page.appendChild(body);
    layer.appendChild(page);
    layer.hidden = false;
  }

  function close() { layer.hidden = true; layer.textContent = ''; }
  function isOpen() { return !layer.hidden; }

  /* 把旧版内置 HTML 磁贴（硬编码 SVG / 文字字母图标）迁移为页面自身声明的
     logo：按 url 匹配 builtin/<file>，统一刷新 icon 并清掉 letter/color。 */
  function migrate() {
    const byFile = Object.create(null);
    catalog().forEach(function (e) { if (e.kind === 'html') byFile[e.file] = e; });
    const targets = [];
    (NT.state.data.desks || []).forEach(function (desk) {
      (desk.items || []).forEach(function (item) {
        const list = item.type === 'folder' ? (item.children || []) : [item];
        list.forEach(function (child) {
          if (child.type !== 'link') return;
          const m = /^(?:chrome-extension:\/\/[^/]+\/)?(builtin\/[\w.-]+\.html)$/.exec(String(child.url || ''));
          if (m && byFile[m[1]]) targets.push({ item: child, entry: byFile[m[1]] });
        });
      });
    });
    if (!targets.length) return Promise.resolve(false);
    return Promise.all(targets.map(function (t) {
      return htmlLogo(t.entry).then(function (logo) {
        if (!logo) return false;
        let dirty = false;
        if (t.item.icon !== logo) { t.item.icon = logo; dirty = true; }
        if (t.item.letter) { t.item.letter = ''; dirty = true; }
        if (t.item.color) { t.item.color = ''; dirty = true; }
        return dirty;
      });
    })).then(function (flags) {
      const changed = flags.some(Boolean);
      if (changed) NT.state.changed({ grid: true });
      return changed;
    });
  }

  function init() { layer = U.$('#builtinLayer'); }

  NT.builtin = {
    init: init, open: open, close: close, isOpen: isOpen,
    catalog: catalog, url: url, htmlLogo: htmlLogo, migrate: migrate
  };
})(window);
