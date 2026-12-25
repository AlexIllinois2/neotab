/* NeoTab — built-in icons picker (built-in HTML pages + widgets).
   The HTML files live in builtin/ with their scripts externalised so they run
   under MV3's extension_pages CSP (no inline script / inline event handler). */
(function (global) {
  'use strict';
  const NT = global.NT;
  const U = NT.util;
  let layer;

  /* 内置条目清单：新增内置 HTML 页面时在此登记即可，页面本体放 builtin/。 */
  const CATALOG = [
    {
      id: 'emotions', kind: 'html', title: '情绪', desc: '情绪圆环与表情拖放整理',
      file: 'builtin/emotions.html', icon: 'builtin/icons/emotions.svg',
      letter: '情', color: '#f59e0b'
    },
    {
      id: 'video_crop', kind: 'html', title: '视频抽帧', desc: '裁剪视频并生成 FFmpeg 命令',
      file: 'builtin/video_crop.html', icon: 'builtin/icons/video_crop.svg',
      letter: '抽', color: '#3b82f6'
    },
    {
      id: 'calendar', kind: 'widget', widget: 'calendar', title: '日历小组件',
      desc: '当月日历，高亮今天', icon: 'builtin/icons/calendar.svg',
      letter: '日', color: '#8b5cf6'
    },
    {
      id: 'todo', kind: 'widget', widget: 'todo', title: '待办小组件',
      desc: '快速勾选与添加待办', icon: 'builtin/icons/todo.svg',
      letter: '办', color: '#10b981'
    }
  ];

  function url(path) {
    return NT.isExtension && chrome.runtime && chrome.runtime.getURL
      ? chrome.runtime.getURL(path) : path;
  }

  function addEntry(entry) {
    if (entry.kind === 'widget') {
      NT.state.addItem({
        id: U.uid(), type: 'widget', widget: entry.widget,
        title: entry.title, size: '2x2'
      });
    } else {
      NT.state.addItem({
        id: U.uid(), type: 'link', title: entry.title,
        url: url(entry.file), icon: url(entry.icon),
        letter: entry.letter, color: entry.color, size: '1x1'
      });
    }
    U.toast('已添加「' + entry.title + '」到当前桌面');
  }

  function card(entry) {
    const node = U.el('button', { type: 'button', class: 'builtin-card', title: '点击添加到当前桌面' });
    const icon = U.el('span', { class: 'builtin-card-icon' }, [
      U.el('span', { class: 'tile-letter', text: entry.letter }),
      U.el('img', { alt: '', draggable: 'false', src: url(entry.icon) })
    ]);
    icon.querySelector('.tile-letter').style.background = entry.color;
    node.appendChild(icon);
    const text = U.el('span', { class: 'builtin-card-text' }, [
      U.el('strong', { text: entry.title }),
      U.el('small', { text: entry.desc })
    ]);
    node.appendChild(text);
    if (entry.kind === 'html') {
      const open = U.el('span', {
        class: 'builtin-card-open', text: '直接打开',
        title: '打开页面但不添加到桌面'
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
    const page = U.el('div', { class: 'builtin-page', role: 'dialog', 'aria-modal': 'true', 'aria-label': '内置图标' });
    page.appendChild(U.el('header', { class: 'builtin-head' }, [
      U.el('div', {}, [
        U.el('h2', { text: '内置图标' }),
        U.el('p', { text: '从内置 HTML 页面与小组件中选择，点击卡片即添加到当前桌面。' })
      ]),
      U.el('button', {
        type: 'button', class: 'icon-btn', title: '返回',
        onclick: close
      }, [U.el('svg', { class: 'ico', html: '<use href="#i-close"/>' })])
    ]));
    const body = U.el('div', { class: 'builtin-body' });
    body.appendChild(section('内置 HTML 页面', '随扩展离线可用', CATALOG.filter(function (e) { return e.kind === 'html'; })));
    body.appendChild(section('小组件', '在桌面内直接显示', CATALOG.filter(function (e) { return e.kind === 'widget'; })));
    page.appendChild(body);
    layer.appendChild(page);
    layer.hidden = false;
  }

  function close() { layer.hidden = true; layer.textContent = ''; }
  function isOpen() { return !layer.hidden; }

  function init() { layer = U.$('#builtinLayer'); }

  NT.builtin = {
    init: init, open: open, close: close, isOpen: isOpen,
    catalog: CATALOG, url: url
  };
})(window);
