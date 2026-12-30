/* NeoTab — automatic site icon resolution.
 *
 * Resolution order (every network step can be turned off in Settings → 通用):
 *   1. a URL / data URL the user set on the tile (including uploaded icons),
 *   2. a previously resolved URL from a small localStorage cache,
 *   3. icons the site declares in its page HTML (<link rel="icon"> — may point
 *      at SVG or 192px bitmaps; extension only, needs the optional
 *      "site access" permission granted from Settings → 通用),
 *   4. the site's own apple-touch-icon files (usually 180×180) and favicon.ico,
 *   5. Chrome's own `_favicon/` cache (extension only — the existing
 *      "favicon" permission, no host permissions and no extra requests),
 *   6. optionally a public icon service (off by default).
 *
 * Only hosts the user added are ever contacted. Nothing is uploaded, no
 * analytics, no fixed third-party endpoint unless step 6 is explicitly
 * enabled. Unresolvable tiles fall back to their generated letter icon.
 * The URL caches store addresses, never image bytes, so no canvas/CORS
 * workarounds there. On top of that, once an icon is settled its image
 * body is fetched once and stored as a data URL in IndexedDB
 * (`icon.<host>`); later renders serve the tile straight from that local
 * copy — zero network requests — until the user clears the icon cache.
 */
(function (global) {
  'use strict';
  const NT = global.NT;
  const U = NT.util;
  // v5：缓存记录新增 w（确认到的真实分辨率）与 done（已试完全部候选）。
  // 采纳策略改为"够大才定案"：来源不足 64px 时继续试完剩余候选（含公共
  // 图标服务），全都不行才退回最清晰的小图并标记 done，避免每次渲染重复
  // 探测。旧记录没有 w 字段，整体作废重解析。
  const CACHE_KEY = 'neotab.iconCache.v5';
  const OK_TTL = 30 * 24 * 60 * 60 * 1000;   // resolved URL: 30 days
  const FAIL_TTL = 30 * 60 * 1000;           // known miss: retry after 30 min
  // 低于 32px 的位图放大到磁贴尺寸必然起块（"像素风"），只在没有更清晰
  // 的候选时才退而求其次；达到 64px 才算"够大、可立即定案"。
  // Chrome 的 _favicon/ 会把仅有的小位图硬拉到请求尺寸，返回值的天然尺寸
  // 无法反映真实清晰度，因此带 unknownSize 标记、一律按 0px 对待。
  const SHARP_MIN = 32;
  const GOOD_MIN = 64;
  // 站点页面声明的图标（<link rel="icon">）：缓存 7 天；抓取失败（未授权、
  // 网络错误）30 分钟内不再重试。
  const HTML_KEY = 'neotab.iconHtml.v1';
  const HTML_TTL = 7 * 24 * 60 * 60 * 1000;
  const HTML_FAIL_TTL = 30 * 60 * 1000;
  let cache = load();
  let htmlCache = loadHtml();

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) { return {}; }
  }
  function save() {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); }
    catch (e) { /* quota — the in-memory copy still serves this session */ }
  }
  function loadHtml() {
    try {
      const raw = JSON.parse(localStorage.getItem(HTML_KEY) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) { return {}; }
  }
  function saveHtml() {
    try { localStorage.setItem(HTML_KEY, JSON.stringify(htmlCache)); }
    catch (e) { /* quota — the in-memory copy still serves this session */ }
  }
  function config() {
    return (NT.state && NT.state.data && NT.state.data.config) || {};
  }
  function host(url) {
    try { return new URL(U.normalizeUrl(url)).hostname.replace(/^www\./, '').toLowerCase(); }
    catch (e) { return ''; }
  }
  function origin(url) {
    try { return new URL(U.normalizeUrl(url)).origin; }
    catch (e) { return ''; }
  }
  function chromeFavicon(url, size) {
    if (!NT.isExtension || !url) return '';
    try {
      const favicon = new URL(chrome.runtime.getURL('/_favicon/'));
      favicon.searchParams.set('pageUrl', U.normalizeUrl(url));
      favicon.searchParams.set('size', String(size));
      return favicon.toString();
    } catch (e) { return ''; }
  }

  /* Ordered, de-duplicated candidate list for one tile. Each entry carries a
     clarity rank (lower = preferred when sizes tie): 0 user-set;
     1 page-declared ≥64px/SVG; 2 page-declared small / apple-touch-icon;
     3 favicon.ico; 8/9 Chrome local cache (tiny bitmaps scaled up, true
     size unknown → unknownSize); 10 public icon service. */
  function buildCandidates(item) {
    if (!item) return { list: [], h: '', base: '', freshHit: false };
    const cfg = config();
    const h = host(item.url);
    const base = origin(item.url);
    const manual = item.icon ? [{ src: item.icon, rank: 0 }] : [];
    if (item.textIcon || cfg.autoIcon === false || !h || !base ||
        !/^https?:$/.test(new URL(base).protocol)) {
      return { list: manual, h: h, base: base, freshHit: false };
    }

    const hit = cache[h];
    const fresh = hit && Date.now() - (Number(hit.ts) || 0) < (hit.src ? OK_TTL : FAIL_TTL);
    if (fresh && !hit.src) {
      return { list: manual, h: h, base: base, freshHit: false };   // known miss: stay offline
    }
    const freshHit = !!(fresh && hit.src);
    const list = [];
    if (freshHit) {
      list.push({ src: hit.src, rank: Number(hit.rank) || 0, w: Number(hit.w) || 0,
        done: !!hit.done, unknownSize: !Number(hit.w) });
    }
    // 顺序即清晰度优先级：apple-touch-icon 通常 180×180 最优；favicon.ico
    // 常有真实 32px 位图，也先于 Chrome 缓存——_favicon/ 会把仅有的小位图
    // 硬拉到请求尺寸返回（模糊但"永不失败"），只能排在真实文件之后兜底。
    list.push(
      { src: base + '/apple-touch-icon.png', rank: 2 },
      { src: base + '/apple-touch-icon-precomposed.png', rank: 2 }
    );
    list.push({ src: base + '/favicon.ico', rank: 3 });
    if (NT.isExtension) {
      const f64 = chromeFavicon(item.url, 64);
      const f32 = chromeFavicon(item.url, 32);
      if (f64) list.push({ src: f64, rank: 8, unknownSize: true });
      if (f32) list.push({ src: f32, rank: 9, unknownSize: true });
    }
    if (cfg.iconService) list.push(
      { src: 'https://api.iowen.cn/favicon/' + h + '.png', rank: 10 },
      { src: 'https://api.xinac.net/icon/?url=' + encodeURIComponent(base), rank: 10 },
      { src: 'https://icons.duckduckgo.com/ip3/' + h + '.ico', rank: 10 }
    );

    const seen = {};
    return { h: h, base: base, freshHit: freshHit,
      list: manual.concat(list).filter(function (cand) {
        if (!cand.src || typeof cand.src !== 'string' || seen[cand.src]) return false;
        seen[cand.src] = 1;
        return true;
      }) };
  }
  function candidates(item) { return buildCandidates(item).list.map(function (c) { return c.src; }); }

  /* 抓站点首页 HTML，解析声明的图标链接，按声明尺寸从大到小排序。
     需要「站点访问权限」；失败或未授权时 30 分钟内不再尝试。 */
  function htmlLinks(h, base, cb) {
    const hit = htmlCache[h];
    if (hit && Date.now() - (Number(hit.ts) || 0) < (hit.urls ? HTML_TTL : HTML_FAIL_TTL)) {
      cb(hit.urls || []); return;
    }
    if (typeof fetch !== 'function' || typeof DOMParser !== 'function') { cb([]); return; }
    fetch(base + '/', { credentials: 'omit' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    }).then(function (text) {
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const found = [];
      doc.querySelectorAll('link[href][rel]').forEach(function (link) {
        const rel = (link.getAttribute('rel') || '').toLowerCase();
        if (!/(^|\s)(apple-touch-icon|icon)(\s|$)/.test(rel)) return;
        let score = 0;
        const sizes = (link.getAttribute('sizes') || '').toLowerCase();
        if (sizes.indexOf('any') >= 0) score = 999;
        else {
          const pairs = sizes.match(/\d+\s*x\s*\d+/g);
          if (pairs) score = Math.max.apply(null, pairs.map(function (s) { return parseInt(s, 10) || 0; }));
        }
        if ((link.getAttribute('type') || '').toLowerCase().indexOf('svg') >= 0) score = 999;
        try {
          const abs = new URL(link.getAttribute('href'), base).href;
          if (/^https?:/.test(abs)) found.push({ src: abs, rank: score >= 64 ? 1 : 2 });
        } catch (e) { /* 非法 href 直接忽略 */ }
      });
      found.sort(function (a, b) { return a.rank - b.rank; });
      const urls = found.slice(0, 6);
      htmlCache[h] = { urls: urls, ts: Date.now() };
      saveHtml();
      cb(urls);
    }).catch(function () {
      htmlCache[h] = { urls: null, ts: Date.now() };
      saveHtml();
      cb([]);
    });
  }

  function remember(h, src, rank, w, done) {
    if (!h || !src || /^data:/i.test(src)) return;      // uploaded icons live on the item
    rank = Number(rank) || 0;
    w = Number(w) || 0;                                 // 确认到的真实分辨率（未知记 0）
    const prev = cache[h];
    // 磁贴、搜索、文件夹预览会并发解析同一站点：分辨率更大才覆盖；
    // 同尺寸保留来源等级更优的。未知尺寸（Chrome 缓存）按 0 对待。
    if (prev && prev.src && Date.now() - (Number(prev.ts) || 0) < OK_TTL) {
      const prevW = Number(prev.w) || 0;
      if (prevW > w) return;
      if (prevW === w && (Number(prev.rank) || 0) < rank) return;
    }
    cache[h] = { src: src, ts: Date.now(), rank: rank, w: w, done: !!done };
    save();
    cacheBytes(h, src, rank, w);
  }
  function miss(h) {
    if (!h) return;
    // Several tiles can share a host and resolve concurrently; a late miss
    // must not erase an icon that another tile already verified.
    if (cache[h] && cache[h].src) return;
    cache[h] = { src: null, ts: Date.now() };
    save();
  }
  const upgraded = {};   // 本会话已做过高清升级探测的站点，避免每次渲染重复探测

  /* ---- 图标字节缓存（IndexedDB，键：icon.<host>）----
   * 解析定案后把图片本体抓回来存成 data URL；之后的渲染直接用本地数据，
   * 不再向站点重复请求。抓取依赖扩展被授予站点访问权限（可选），未授权
   * 或跨域失败时静默跳过，退回原有的"只缓存 URL"行为。 */
  const BYTES_PREFIX = 'icon.';
  const BYTES_MAX = 512 * 1024;   // 超过 512KB 的"图标"基本不是图标，不缓存
  const bytesTried = {};          // "host\x1fsrc" → 本会话已尝试抓取，避免重复请求

  function bytesKey(h) { return BYTES_PREFIX + h; }

  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || '')); };
      fr.onerror = function () { reject(fr.error || new Error('read fail')); };
      fr.readAsDataURL(blob);
    });
  }

  function cacheBytes(h, src, rank, w) {
    if (!NT.isExtension || !h || !src || !NT.blobs) return;
    // 不再要求 htmlIcon：跨域 fetch 失败会静默跳过、维持"只缓存 URL"的行为，
    // 而一旦具备站点访问权限（无论是否开启页面声明图标）就把字节存进本地，
    // 之后的渲染零请求。bytesTried 保证每会话每来源只尝试一次。
    if (config().autoIcon === false) return;
    if (/^(data:|blob:)/i.test(src)) return;   // 本地数据无需缓存
    if (typeof fetch !== 'function' || typeof FileReader !== 'function') return;
    const tried = h + '\x1f' + src;
    if (bytesTried[tried]) return;
    bytesTried[tried] = 1;
    NT.blobs.get(bytesKey(h)).then(function (rec) {
      if (rec && rec.src === src) return;      // 同一张图已在本地
      return fetch(src, { credentials: 'omit' }).then(function (res) {
        if (!res.ok) return null;
        return res.blob();
      }).then(function (blob) {
        if (!blob || !blob.size || blob.size > BYTES_MAX) return;
        return blobToDataUrl(blob).then(function (data) {
          if (!/^data:/i.test(data)) return;
          return NT.blobs.set(bytesKey(h), {
            src: src, data: data, rank: Number(rank) || 1, w: Number(w) || 0, ts: Date.now()
          });
        });
      });
    }).catch(function (e) {
      console.warn('[icons] 图标字节缓存失败（多为站点未授权站点访问）', h, e && e.message || e);
    });
  }

  /* ---- 图标离线缓存：窄授权 -------------------------------------------------
     字节缓存需要扩展能 fetch 图标本体；没有站点访问权限时跨域 fetch 被 CORS
     拦截、缓存永远建不起来，每个磁贴每次渲染都得重新联网。这里把用户桌面上
     出现过的 http(s) 站点整理成 origin 列表，一次弹窗只授权这些站点（不动
     <all_urls>），授权后重渲染一遍即可把字节全部落盘。 */
  function byteCacheOrigins() {
    const seen = {};
    const out = [];
    (NT.state && NT.state.allItems ? NT.state.allItems() : []).forEach(function (entry) {
      const o = origin(entry.item && entry.item.url);
      if (!o || !/^https?:$/.test(new URL(o).protocol) || seen[o]) return;
      seen[o] = 1;
      out.push(o + '/*');
    });
    return out.slice(0, 100);   // Chrome 单次请求的 origins 数量上限远大于此
  }

  function byteCacheCount() {
    if (!NT.blobs || !NT.blobs.keys) return Promise.resolve(0);
    return NT.blobs.keys(BYTES_PREFIX).then(function (keys) { return keys.length; })
      .catch(function () { return 0; });
  }

  function requestOfflineCache(done) {
    const origins = byteCacheOrigins();
    const fail = function (ok) { if (done) done(!!ok, origins.length); };
    if (!NT.isExtension || typeof chrome === 'undefined' || !chrome.permissions) {
      return fail(false);                       // 网页版没有权限体系
    }
    if (!origins.length) { fail(true); return; }
    chrome.permissions.request({ origins: origins }, function (granted) {
      if (granted) {
        Object.keys(bytesTried).forEach(function (key) { delete bytesTried[key]; });
        if (NT.grid && NT.grid.render) NT.grid.render();   // 立即重解析一轮，把字节落盘
      }
      fail(granted);
    });
  }

  /* Attach a cascading loader to an <img> inside an icon box. Each failure
     advances to the next candidate; a 0×0 image counts as a failure. */
  function apply(img, box, item) {
    const built = buildCandidates(item);
    const list = built.list;                          // [{ src, rank }]
    const h = built.h;
    const base = built.base;
    const manualCount = item && item.icon ? 1 : 0;    // 用户手动设置的图标不参与清晰度筛选
    let index = 0, settled = false, acceptedW = 0, restorePending = false;
    let bestSmall = null;   // 暂存最清晰的小图 { src, rank, w }，全部候选都不达标时退回它
    const failed = {};      // 本轮加载失败的候选 URL，高清升级探测时跳过
    // 本地字节缓存（IndexedDB）优先：先等一次异步读取再开始加载，命中时把
    // data URL 放到候选队首（done 标记，加载成功即定案），整个解析过程对
    // 站点零请求——这是"加载过的图标不再重复请求"的关键。此前先同步发起了
    // 网络候选、再异步查缓存，请求已经发出，缓存命中也救不回来。读取最长
    // 等 500ms，万一 IndexedDB 卡住也不挡正常解析。
    let begun = false, placeholder = 0;
    function begin() {
      if (begun) return;
      begun = true;
      // A slow or unreachable host must never leave a blank square: show the
      // letter as a placeholder, then swap in the image if it arrives later.
      placeholder = setTimeout(function () {
        if (!settled) box.classList.add('is-letter');
      }, 4000);
      if (!list.length) fallback();
      else next();
    }
    if (h && NT.blobs && manualCount === 0) {
      setTimeout(begin, 500);
      NT.blobs.get(bytesKey(h)).then(function (rec) {
        if (!begun && rec && typeof rec.data === 'string' && /^data:/i.test(rec.data) &&
            !(list[0] && list[0].local)) {
          list.unshift({
            src: rec.data, rank: Number(rec.rank) || 1,
            w: Number(rec.w) || 0, done: true, local: true
          });
        }
        begin();
      }).catch(function () { begin(); });
    } else begin();

    function accept(rank, w, done) {
      settled = true;
      acceptedW = Number(w) || 0;
      clearTimeout(placeholder);
      img.classList.add('is-ready');
      box.classList.remove('is-letter');
      if (h && config().autoIcon !== false) remember(h, img.src, rank, w, done);
    }
    // 候选试完仍没有"够大"的：退回本轮最清晰的小图；一张都没加载出来才
    // 用字母兜底。
    function fallback() {
      if (bestSmall) {
        restorePending = true;
        if (img.src !== bestSmall.src) img.src = bestSmall.src;  // load 后采纳
        else accept(bestSmall.rank, bestSmall.w, true);
        return;
      }
      giveUp();
    }
    function giveUp() {
      settled = true;
      clearTimeout(placeholder);
      if (img.parentNode) img.remove();
      box.classList.add('is-letter');
      if (h && config().autoIcon !== false) miss(h);
    }
    function next() {
      if (settled) return;
      if (index >= list.length) { fallback(); return; }
      img.src = list[index].src;
    }
    img.addEventListener('error', function () {
      failed[img.src] = 1;
      const cur = list[index];
      if (cur && cur.local && h && NT.blobs) {
        NT.blobs.remove(bytesKey(h)).catch(function () {});   // 本地副本损坏：清掉，退回网络解析
      }
      if (restorePending) { restorePending = false; giveUp(); return; }
      index += 1; next();
    });
    img.addEventListener('load', function () {
      if (settled) return;
      if (!img.naturalWidth || !img.naturalHeight) {
        failed[img.src] = 1; index += 1; next(); return;
      }
      if (restorePending) {
        restorePending = false;
        accept(bestSmall.rank, bestSmall.w, true);   // done：已试完全部候选
        return;
      }
      const cand = list[index];
      // 手动图标与已试完全部候选的缓存结果无条件采纳；自动候选真实分辨率
      // 不足 GOOD_MIN（favicon.ico 32px、Chrome 缓存小图等）就先记下、继续
      // 试完剩余候选（含公共图标服务），全都不行才退回最清晰的并标记 done。
      const w = cand.unknownSize ? 0 : Math.min(img.naturalWidth, img.naturalHeight);
      if (index < manualCount || cand.done ||
          (!cand.unknownSize && w >= GOOD_MIN)) {
        accept(cand.rank, w); return;
      }
      const entry = { src: img.src, rank: cand.rank, w: w };
      if (!bestSmall ||
          entry.w > bestSmall.w ||
          (entry.w === bestSmall.w && entry.rank < bestSmall.rank)) {
        bestSmall = entry;
      }
      if (index < list.length - 1) { index += 1; next(); return; }
      // 最后一个候选加载成功但仍不够大：直接采纳最清晰的小图
      if (img.src !== bestSmall.src) { img.src = bestSmall.src; restorePending = true; return; }
      accept(bestSmall.rank, bestSmall.w, true);
    });
    // 高清解析：读站点页面声明的图标（含 SVG / 192px 级别位图）。候选还没
    // 定案就插队到当前候选之后；已定案但来源不够清晰（favicon.ico 32px、
    // Chrome 缓存小图等先到先得）就用隐藏 Image 探测声明的高清链接，
    // 成功且更大才原位替换，失败则保留现状。
    if (h && base && manualCount === 0 &&
        !(item && item.textIcon) && NT.isExtension &&
        config().htmlIcon && config().autoIcon !== false) {
      htmlLinks(h, base, function (links) {
        if (!links.length) return;
        if (!settled) {
          const known = {};
          list.forEach(function (cand) { known[cand.src] = 1; });
          const add = links.filter(function (cand) { return !known[cand.src] && !failed[cand.src]; });
          if (add.length) list.splice(Math.min(index + 1, list.length), 0, ...add);
          return;
        }
        // 已定案：来源确认分辨率不足 GOOD_MIN（favicon.ico 32px、Chrome
        // 缓存小图等先到先得）才值得升级；手动图标绝不替换。
        if (!img.isConnected || manualCount > 0 || acceptedW >= GOOD_MIN ||
            upgraded[h]) return;
        upgraded[h] = 1;
        const cur = acceptedW;
        (function tryLink(i) {
          if (!img.isConnected || i >= links.length) return;
          const cand = links[i];
          if (failed[cand.src]) { tryLink(i + 1); return; }
          const probe = new Image();
          probe.onload = function () {
            const w = Math.min(probe.naturalWidth || 0, probe.naturalHeight || 0);
            if (w >= SHARP_MIN && w > cur) {
              img.src = cand.src;
              img.classList.add('is-ready');
              box.classList.remove('is-letter');
              remember(h, cand.src, cand.rank, w);
            } else tryLink(i + 1);
          };
          probe.onerror = function () { tryLink(i + 1); };
          probe.src = cand.src;
        })(0);
      });
    }
    // 首个候选的加载由 begin() 统一门控（等待本地字节缓存读取），不再在此
    // 同步发起网络请求。
  }

  function forget(url) {
    const h = host(url);
    if (h) {
      delete cache[h]; delete htmlCache[h]; save(); saveHtml();
      if (NT.blobs) NT.blobs.remove(bytesKey(h)).catch(function () {});
    }
  }
  function clear() {
    Object.keys(cache).forEach(function (key) { delete cache[key]; });
    save();
    Object.keys(htmlCache).forEach(function (key) { delete htmlCache[key]; });
    saveHtml();
    if (NT.blobs && NT.blobs.keys) {
      NT.blobs.keys(BYTES_PREFIX).then(function (keys) {
        keys.forEach(function (key) { NT.blobs.remove(key); });
      }).catch(function () {});
    }
    Object.keys(bytesTried).forEach(function (key) { delete bytesTried[key]; });
  }
  function refreshAll() {
    clear();
    if (NT.grid && NT.grid.render) NT.grid.render();
    U.toast(NT.i18n.t('toastIconsCleared'));
  }
  function count() { return Object.keys(cache).length; }

  NT.icons = {
    candidates: candidates, apply: apply, forget: forget,
    clear: clear, refreshAll: refreshAll, count: count,
    byteCacheOrigins: byteCacheOrigins, byteCacheCount: byteCacheCount,
    requestOfflineCache: requestOfflineCache
  };
})(window);
