/* NeoTab — i18n layer.
   Both extension and web preview load the same _locales/<lang>/messages.json,
   so switching languages at runtime works in either mode and adding a new
   language only means dropping in another locale directory (+ a row below).
   chrome.i18n remains the fallback for the manifest and for failed fetches. */
(function (global) {
  'use strict';
  const NT = global.NT = global.NT || {};
  const DEFAULT_LOCALE = 'zh_CN';
  const LANG_KEY = 'neotab.lang';
  const MSG_RE = /__MSG_([A-Za-z0-9_@]+)__/g;
  const MSG_TEST = /__MSG_[A-Za-z0-9_@]+__/;
  const RTL_RE = /^(ar|he|fa|ur|ps|sd|ug|yi)(_|$)/i;

  /* Languages offered by the in-app switcher. `name` is endonymous so the
     labels stay readable in every locale; `code` matches _locales/<code>/. */
  const LANGUAGES = [
    { code: 'zh_CN', name: '简体中文' },
    { code: 'en', name: 'English' }
  ];

  // Resolve _locales relative to this script so both newtab.html (js/) and
  // builtin/*.html (../js/) find the same directory.
  const scriptSrc = (document.currentScript && document.currentScript.src) ||
    new URL('js/01-i18n.js', location.href).href;
  const LOCALES_BASE = new URL('../_locales/', scriptSrc).href;

  let dict = null;
  let locale = DEFAULT_LOCALE;
  let selected = '';        // '' = follow browser/system language
  let urlOverride = null;   // ?lang= wins for web preview / debugging
  let readyPromise = null;
  const bindings = [];      // original __MSG_ templates, for live re-rendering

  function hasChrome() {
    return !!(typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage);
  }

  function toUnderscore(code) { return String(code || '').replace(/-/g, '_'); }
  function toBcp47(code) { return String(code || '').replace(/_/g, '-'); }

  function candidates(code) {
    const parts = toUnderscore(code).split('_').filter(Boolean);
    const out = [];
    for (let i = parts.length; i > 0; i--) {
      const prefix = parts.slice(0, i).join('_');
      if (out.indexOf(prefix) < 0) out.push(prefix);
    }
    if (out.indexOf(DEFAULT_LOCALE) < 0) out.push(DEFAULT_LOCALE);
    return out;
  }

  function substitute(message, entry, args) {
    if (!entry || !entry.placeholders || !args || !args.length) return message;
    return message.replace(/\$([A-Za-z0-9_@]+)\$/g, function (full, name) {
      const ph = entry.placeholders[name];
      if (!ph) return full;
      const m = /\$(\d+)/.exec(String(ph.content || ''));
      if (!m) return full;
      const val = args[Number(m[1]) - 1];
      return val === undefined || val === null ? '' : String(val);
    });
  }

  function t(key, params) {
    if (!key) return '';
    const args = params === undefined || params === null ? []
      : (Array.isArray(params) ? params : [params]);
    const entry = dict && dict[key];
    if (entry) return substitute(entry.message, entry, args);
    if (hasChrome()) return chrome.i18n.getMessage(key, args.map(String)) || key;
    return key;
  }

  function renderTemplate(str) {
    return str.replace(MSG_RE, function (full, key) { return t(key); });
  }

  function applyDom(root) {
    const node = root || document;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const texts = [];
    let cur;
    while ((cur = walker.nextNode())) {
      if (MSG_TEST.test(cur.nodeValue)) texts.push(cur);
    }
    texts.forEach(function (textNode) {
      const template = textNode.nodeValue;
      bindings.push({ kind: 'text', node: textNode, template: template });
      textNode.nodeValue = renderTemplate(template);
    });
    const attrs = ['title', 'placeholder', 'aria-label', 'alt', 'value'];
    const elements = [node].concat(Array.prototype.slice.call(node.querySelectorAll('*')));
    elements.forEach(function (el) {
      attrs.forEach(function (name) {
        if (el.hasAttribute && el.hasAttribute(name)) {
          const val = el.getAttribute(name);
          if (MSG_TEST.test(val)) {
            bindings.push({ kind: 'attr', node: el, name: name, template: val });
            el.setAttribute(name, renderTemplate(val));
          }
        }
      });
    });
  }

  /* Re-run the saved __MSG_ templates against the current dictionary so a
     language switch updates static markup, not only t() call sites. */
  function reapplyDom() {
    for (let i = bindings.length - 1; i >= 0; i--) {
      const b = bindings[i];
      const alive = b.kind === 'attr' ? b.node.isConnected : b.node.parentNode !== null;
      if (!alive) { bindings.splice(i, 1); continue; }
      if (b.kind === 'attr') b.node.setAttribute(b.name, renderTemplate(b.template));
      else b.node.nodeValue = renderTemplate(b.template);
    }
  }

  function loadWebDict(code) {
    const list = candidates(code);
    function attempt(i) {
      if (i >= list.length) return Promise.resolve({ locale: DEFAULT_LOCALE, data: {} });
      return fetch(LOCALES_BASE + list[i] + '/messages.json')
        .then(function (res) {
          if (!res.ok) throw new Error('locale not found');
          return res.json();
        })
        .then(function (data) { return { locale: list[i], data: data }; })
        .catch(function () { return attempt(i + 1); });
    }
    return attempt(0);
  }

  function markDocument() {
    const html = document.documentElement;
    if (html) {
      html.lang = toBcp47(locale);
      html.dir = RTL_RE.test(locale) ? 'rtl' : 'ltr';
      html.dataset.locale = locale;
    }
  }

  function systemLang() {
    if (hasChrome() && chrome.i18n.getUILanguage) return chrome.i18n.getUILanguage();
    return navigator.language || DEFAULT_LOCALE;
  }

  function storedLang() {
    try { return (global.localStorage && global.localStorage.getItem(LANG_KEY)) || ''; }
    catch (e) { return ''; }
  }

  function persistLang(code) {
    try {
      if (code) global.localStorage.setItem(LANG_KEY, code);
      else global.localStorage.removeItem(LANG_KEY);
    } catch (e) { /* private mode */ }
  }

  /* Switch the active language at runtime. An empty code means "follow the
     browser", which also clears the hint read by builtin pages. */
  function setLocale(code) {
    selected = code ? toUnderscore(code) : '';
    persistLang(selected);
    return loadWebDict(selected || systemLang()).then(function (res) {
      dict = res.data;
      locale = res.locale;
      reapplyDom();
      markDocument();
      if (NT.bus && NT.bus.emit) NT.bus.emit('i18n:change', { locale: locale, selected: selected });
      return locale;
    });
  }

  function ready(lang) {
    if (!readyPromise) {
      const override = new URLSearchParams(location.search).get('lang');
      urlOverride = override ? toUnderscore(override) : null;
      const wanted = lang || urlOverride || storedLang() || systemLang();
      selected = lang ? toUnderscore(lang) : (urlOverride || storedLang());
      readyPromise = loadWebDict(wanted).then(function (res) {
        dict = res.data;
        locale = res.locale;
        applyDom(document);
        markDocument();
      });
    }
    return readyPromise;
  }

  NT.i18n = {
    t: t,
    ready: ready,
    applyDom: applyDom,
    setLocale: setLocale,
    languages: function () { return LANGUAGES.slice(); },
    locale: function () { return locale; },
    selected: function () { return selected; },
    hasUrlOverride: function () { return !!urlOverride; },
    bcp47: function () { return toBcp47(locale); },
    isRtl: function () { return RTL_RE.test(locale); }
  };

  // Start loading immediately; callers may also await NT.i18n.ready().
  ready();
})(window);
