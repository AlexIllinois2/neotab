/* NeoTab — automatic site icon resolution.
 *
 * Resolution order (every network step can be turned off in Settings → 通用):
 *   1. a URL / data URL the user set on the tile (including uploaded icons),
 *   2. a previously resolved URL from a small localStorage cache,
 *   3. icons the site declares in its page HTML (<link rel="icon"> — may point
 *      at SVG or 192px bitmaps; extension only, needs the optional
 *      "site access" permission granted from Settings → 通用),
 *   4. the site's own apple-touch-icon files (usually 180×180) and favicon.ico,
 *   5. Chrome's own `_favicon/` cache (Chromium 127+ only, runtime-probed;
 *      silently absent on Firefox / older kernels),
 *   6. optionally a public icon service (off by default).
 *
 * Only hosts the user added are ever contacted. Nothing is uploaded, no
 * analytics, no fixed third-party endpoint unless step 6 is explicitly
 * enabled. Unresolvable tiles fall back to their generated letter icon.
 *
 * WHEN the network may be touched — strictly gated by `resolving[host]`:
 *   1. adding / editing a tile (user gesture; also pops the all-sites
 *      permission request if not granted yet),
 *   2. page initialization (init pass — retries hosts that have no cached
 *      bytes yet, no dialog),
 *   3. manual refresh in Settings / "re-resolve" in the tile menu
 *      (user gesture; requests the all-sites permission first).
 * Every other render serves only local data: memory map → IndexedDB bytes →
 * `chrome-extension://_favicon/` (Chrome's own cache, zero network) → letter.
 * Nothing else in the code path is allowed to auto-request icons.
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
    // faviconEndpoint 探测未通过（老内核 / 分叉浏览器没注册 _favicon/ 端点）
    // 时不发这类 URL——发了必然 ERR_FAILED，还刷屏。
    if (!NT.isExtension || faviconEndpoint !== true || !url) return '';
    try {
      const favicon = new URL(chrome.runtime.getURL('/_favicon/'));
      favicon.searchParams.set('pageUrl', U.normalizeUrl(url));
      favicon.searchParams.set('size', String(size));
      return favicon.toString();
    } catch (e) { return ''; }
  }

  /* ---- _favicon/ 端点能力探测 ----------------------------------------------
   * "favicon" 是 Chromium 127+ 才有的 MV3 权限；老内核会正常加载扩展但不注册
   * _favicon/ 端点，所有请求 net::ERR_FAILED。启动时探测一次（能否加载一张
   * 探针图），探测期间按不支持处理，避免窗口期刷错误。 */
  let faviconEndpoint = null;   // null=未探测，true/false=探测结果
  (function probeFaviconEndpoint() {
    if (!NT.isExtension || typeof chrome === 'undefined' || !chrome.runtime) return;
    faviconEndpoint = false;
    const probe = new Image();
    const timer = setTimeout(function () { faviconEndpoint = false; }, 1500);
    probe.onload = function () { clearTimeout(timer); faviconEndpoint = true; };
    probe.onerror = function () { clearTimeout(timer); faviconEndpoint = false; };
    try {
      const u = new URL(chrome.runtime.getURL('/_favicon/'));
      u.searchParams.set('pageUrl', 'https://www.google.com/');
      u.searchParams.set('size', '32');
      probe.src = u.toString();
    } catch (e) { clearTimeout(timer); faviconEndpoint = false; }
  })();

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

  function remember(h, src, rank, w, done, pageUrl) {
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
    cacheBytes(h, src, rank, w, pageUrl);
  }
  function miss(h) {
    if (!h) return;
    // 离线时的级联失败是"没网"，不是"站点没有图标"——写进去会毒化缓存
    // 半小时，恢复联网后明明正常的站点也解析不出来。
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    // Several tiles can share a host and resolve concurrently; a late miss
    // must not erase an icon that another tile already verified.
    if (cache[h] && cache[h].src) return;
    cache[h] = { src: null, ts: Date.now() };
    save();
  }
  const upgraded = {};   // 本会话已做过高清升级探测的站点，避免每次渲染重复探测

  /* ---- 图标字节缓存（三层）----
   * ① memBytes：会话内内存层，key → data URL。文件夹重开 / 重排时同步命中，
   *    零等待零请求，关掉网络也立刻有图——这是"刚显示过的图标不再消失"的关键。
   * ② IndexedDB（icon.<host>）：跨刷新持久层。手动图标存 man.<hash>，避免与
   *    同站点的自动解析记录互踩。
   * ③ 抓取：优先 fetch 定案的 URL（需要站点访问权限）；失败（未授权 / CORS /
   *    离线）退回 Chrome 自带 `_favicon/` 端点——同源、零网络、无需任何额外
   *    权限，保证离线至少有图可用。bytesTried 保证每会话每来源只尝试一次。 */
  const BYTES_PREFIX = 'icon.';
  const BYTES_MAX = 512 * 1024;   // 超过 512KB 的"图标"基本不是图标，不缓存
  const bytesTried = {};          // "key\x1fsrc" → 本会话已尝试抓取
  const memBytes = {};            // key → data URL（会话内）

  function bytesKey(h) { return BYTES_PREFIX + h; }
  function manKey(src) {          // djb2：手动图标按内容寻址
    let x = 5381;
    for (let i = 0; i < src.length; i++) x = ((x << 5) + x + src.charCodeAt(i)) >>> 0;
    return 'man.' + x.toString(36);
  }

  /* ---- 解析调度：联网只发生在白名单时机 ------------------------------------
   * resolving[host] 是"允许该站点联网解析"的窗口标志：渲染级联只对窗口内的
   * 站点发出网络候选，窗口在字节落地（putBytes）或解析定案（giveUp / 定时）
   * 后关闭。渲染永远只读本地；chrome-extension:（_favicon/）与本地 data:
   * 不算网络请求，任何渲染都可用。允许开窗的时机见文件头部说明。 */
  const resolving = {};            // host → 允许联网解析
  function allSitesOrigins() { return ['http://*/*', 'https://*/*']; }
  function hasPermissionsApi() {
    return NT.isExtension && typeof chrome !== 'undefined' && !!chrome.permissions;
  }
  /* 尽力拿"最高权限"：全部 http(s) 站点。没有就当场弹申请（须在用户手势
     里调用才会真正弹窗；初始化等非手势时机申请会静默失败）。 */
  function requestAllSites(cb) {
    if (!hasPermissionsApi()) { cb(false, ''); return; }
    chrome.permissions.contains({ origins: allSitesOrigins() }, function (ok) {
      if (ok) { cb(true, ''); return; }
      try {
        chrome.permissions.request({ origins: allSitesOrigins() }, function (g) {
          const err = (chrome.runtime.lastError && chrome.runtime.lastError.message) || '';
          cb(!!g && !err, err);
        });
      } catch (e) { cb(false, String(e && e.message || e)); }
    });
  }
  /* 本地可显示（零网络）的候选：本地数据、扩展内部 URL、无协议的扩展内相对路径。 */
  function offlineSafe(src) {
    return /^(data:|blob:|chrome-extension:)/i.test(src) ||
      !/^[a-z][a-z0-9+.-]*:/i.test(src);
  }
  /* 缺字节 + 没权限时，武装一次性点击监听：用户在新标签页的第一次点击
     （用户手势）弹全站权限申请。按用户要求"没有权限就弹申请"：不做持久
     冷却——每个新标签页只要仍缺字节且未授权就再武装一次；手势失效类错误
     不算拒绝，换一次点击重试（最多两次）。授权后清掉本会话的抓取失败
     标记并重新开窗解析，让字节真正落盘。 */
  function maybePromptPermission(dirty) {
    if (!hasPermissionsApi() || !dirty) return;
    chrome.permissions.contains({ origins: allSitesOrigins() }, function (ok) {
      if (ok) return;
      let tries = 0, toastShown = false;
      const arm = function () {
        document.removeEventListener('click', arm, true);
        tries += 1;
        requestAllSites(function (granted, err) {
          if (granted) {
            Object.keys(bytesTried).forEach(function (key) { delete bytesTried[key]; });
            resolvePass();
            return;
          }
          // 手势失效等环境性失败：不是用户拒绝，下一个点击再弹（限两次）。
          if (err && /gesture|activation|user/i.test(err) && tries < 2) {
            document.addEventListener('click', arm, true);
            return;
          }
          if (!toastShown) { toastShown = true; U.toast(NT.i18n.t('toastPermDenied')); }
        });
      };
      document.addEventListener('click', arm, true);
    });
  }

  /* 解析一批站点：检查字节缓存，缺字节的站点开解析窗口并触发一次渲染，
     让可见磁贴的级联去联网解析。gesture=true 时先尽力申请全站权限。 */
  function resolvePass(gesture) {
    const start = function () {
      if (!NT.state || !NT.state.allItems) return;
      const seen = {};
      const hosts = [];
      NT.state.allItems().forEach(function (entry) {
        const url = entry.item && entry.item.url;
        const o = origin(url);
        const h = host(url);
        if (!o || !h || !/^https?:$/.test(new URL(o).protocol) || seen[h]) return;
        seen[h] = 1;
        hosts.push(h);
      });
      let left = hosts.length, dirty = 0;
      hosts.forEach(function (h) {
        if (memBytes[bytesKey(h)]) { left--; return; }   // 本会话已有字节
        if (!NT.blobs) { resolving[h] = 1; dirty++; left--; return; }
        NT.blobs.get(bytesKey(h)).then(function (rec) {
          if (!(rec && typeof rec.data === 'string' && /^data:/i.test(rec.data))) {
            resolving[h] = 1;
            dirty++;
            if (cache[h] && !cache[h].src) { delete cache[h]; save(); }   // 清掉失败毒化，允许重试
          }
        }).catch(function () {}).then(function () {
          if (--left === 0) {
            if (dirty && NT.grid && NT.grid.render) NT.grid.render();
            maybePromptPermission(dirty);
          }
        });
      });
    };
    if (gesture) requestAllSites(start);
    else start();
  }
  /* 添加 / 编辑磁贴：开解析窗口 + 弹全站权限申请（用户手势上下文）。 */
  function noteItem(item) {
    const url = item && item.url;
    const o = origin(url);
    const h = host(url);
    if (!o || !h || !/^https?:$/.test(new URL(o).protocol)) return;
    resolving[h] = 1;
    requestAllSites(function () {
      if (NT.grid && NT.grid.render) NT.grid.render();
    });
  }

  function byteCacheCount() {
    if (!NT.blobs || !NT.blobs.keys) return Promise.resolve(0);
    return NT.blobs.keys(BYTES_PREFIX).then(function (keys) { return keys.length; })
      .catch(function () { return 0; });
  }

  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || '')); };
      fr.onerror = function () { reject(fr.error || new Error('read fail')); };
      fr.readAsDataURL(blob);
    });
  }

  function fetchAsDataUrl(url) {
    return fetch(url, { credentials: 'omit' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.blob();
    }).then(function (blob) {
      if (!blob || !blob.size || blob.size > BYTES_MAX) throw new Error('bad blob');
      return blobToDataUrl(blob);
    }).then(function (data) {
      if (!/^data:/i.test(data)) throw new Error('bad data');
      return data;
    });
  }

  function putBytes(key, src, data, rank, w) {
    memBytes[key] = data;
    if (key.indexOf(BYTES_PREFIX) === 0) delete resolving[key.slice(BYTES_PREFIX.length)];
    return NT.blobs.set(key, { src: src, data: data, rank: rank, w: w, ts: Date.now() });
  }

  function cacheBytes(h, src, rank, w, pageUrl) {
    if (!NT.isExtension || !h || !src || !NT.blobs) return;
    // 不要求 htmlIcon：跨域 fetch 失败会退回 _favicon/ 兜底，尽量把字节落盘。
    if (config().autoIcon === false) return;
    if (/^(data:|blob:)/i.test(src)) return;   // 本地数据无需缓存
    if (typeof fetch !== 'function' || typeof FileReader !== 'function') return;
    const key = Number(rank) === 0 ? manKey(src) : bytesKey(h);
    const tried = key + '\x1f' + src;
    if (bytesTried[tried]) return;
    bytesTried[tried] = 1;
    NT.blobs.get(key).then(function (rec) {
      if (rec && rec.src === src) return;      // 同一张图已在本地
      return fetchAsDataUrl(src).catch(function () {
        // 站点 / 图标服务未授权或网络失败：退回 Chrome 自带 favicon 缓存
        //（_favicon/ 端点零网络零权限），离线也能至少显示一个可用图标。
        const fb = pageUrl ? chromeFavicon(pageUrl, 64) : '';
        if (!fb) throw new Error('no fallback');
        return fetchAsDataUrl(fb);
      });
    }).then(function (data) {
      if (data) return putBytes(key, src, data, Number(rank) || 1, Number(w) || 0);
    }).catch(function (e) {
      console.warn('[icons] 图标字节缓存失败', h, e && e.message || e);
    });
  }

  /* Attach a cascading loader to an <img> inside an icon box. Each failure
     advances to the next candidate; a 0×0 image counts as a failure. */
  function apply(img, box, item) {
    const built = buildCandidates(item);
    let list = built.list;                            // [{ src, rank }]
    const h = built.h;
    const base = built.base;
    const manualCount = item && item.icon ? 1 : 0;    // 用户手动设置的图标不参与清晰度筛选
    // 渲染不联网门：只有解析窗口内的站点（或用户手动设置的图标）才允许发出
    // 网络候选；窗口外的渲染只保留零网络候选（本地数据 / _favicon/ / 扩展内
    // 相对路径），没有字节缓存就显示字母占位，绝不自动请求。
    const gateClosed = NT.isExtension && manualCount === 0 && !resolving[h];
    if (gateClosed) {
      list = list.filter(function (cand) { return offlineSafe(cand.src); });
    }
    let index = 0, settled = false, acceptedW = 0, restorePending = false;
    let bestSmall = null;   // 暂存最清晰的小图 { src, rank, w }，全部候选都不达标时退回它
    const failed = {};      // 本轮加载失败的候选 URL，高清升级探测时跳过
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
    // 本地字节缓存（内存层 → IndexedDB）优先于一切网络候选：
    //   内存命中是同步的——文件夹重开、重排时零等待零请求，离线也立刻有图；
    //   IndexedDB 命中若晚于首轮加载开始，只要还没定案就中断网络候选、直接
    //   换成本地 data URL（浏览器会放弃未完成的请求）。
    //   在线给读取 500ms 上限，不挡正常解析；离线则反过来了——网络候选必然
    //   瞬间全灭并把字母定案，和 IDB 读取赛跑必输。此时不启动级联、安心等
    //   IndexedDB（它不依赖网络不会挂），4s 兜底 begin 防 IndexedDB 异常。
    const OFFLINE = typeof navigator !== 'undefined' && navigator.onLine === false;
    const bkey = manualCount > 0 ? manKey(item.icon) : (h ? bytesKey(h) : '');
    if (bkey && NT.blobs) {
      const mem = memBytes[bkey];
      if (mem) {
        list.unshift({ src: mem, rank: 1, w: 0, done: true, local: true, key: bkey });
        begin();
      } else {
        if (!OFFLINE) setTimeout(begin, 500);   // 在线：限时等待，缓存慢也不挡网络候选
        else setTimeout(begin, 4000);           // 离线：仅作 IndexedDB 异常的兜底
        NT.blobs.get(bkey).then(function (rec) {
          const ok = rec && typeof rec.data === 'string' && /^data:/i.test(rec.data) &&
            (manualCount === 0 || rec.src === item.icon);
          if (!settled && ok && (!begun || index === 0)) {
            list.unshift({
              src: rec.data, rank: Number(rec.rank) || 1,
              w: Number(rec.w) || 0, done: true, local: true, key: bkey
            });
            index = 0;
            memBytes[bkey] = rec.data;   // 回灌内存层：本次之后全部同步命中
            if (begun && img.src !== rec.data) img.src = rec.data;   // 中断网络候选
          }
          begin();
        }).catch(function () { begin(); });
      }
    } else begin();

    function accept(rank, w, done) {
      settled = true;
      acceptedW = Number(w) || 0;
      clearTimeout(placeholder);
      img.classList.add('is-ready');
      box.classList.remove('is-letter');
      // 字节落地时 putBytes 会关闭解析窗口；这里再加一个兜底定时，防止
      // 字节抓取永久失败导致窗口一直开着、后续渲染反复联网。
      if (h && resolving[h]) setTimeout(function () { delete resolving[h]; }, 10000);
      if (h && config().autoIcon !== false) remember(h, img.src, rank, w, done, item && item.url);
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
      // 门关着的字母占位不是"站点没有图标"，不写 miss；解析窗口关闭。
      if (!gateClosed && h && config().autoIcon !== false) miss(h);
      delete resolving[h];
    }
    function next() {
      if (settled) return;
      if (index >= list.length) { fallback(); return; }
      img.src = list[index].src;
    }
    img.addEventListener('error', function () {
      failed[img.src] = 1;
      const cur = list[index];
      if (cur && cur.local && cur.key && NT.blobs) {
        delete memBytes[cur.key];
        NT.blobs.remove(cur.key).catch(function () {});   // 本地副本损坏：清掉，退回网络解析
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
    if (!gateClosed && h && base && manualCount === 0 &&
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
              remember(h, cand.src, cand.rank, w, false, item && item.url);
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
      delete memBytes[bytesKey(h)];
      if (NT.blobs) NT.blobs.remove(bytesKey(h)).catch(function () {});
    }
  }
  function clear() {
    Object.keys(cache).forEach(function (key) { delete cache[key]; });
    save();
    Object.keys(htmlCache).forEach(function (key) { delete htmlCache[key]; });
    saveHtml();
    Object.keys(memBytes).forEach(function (key) { delete memBytes[key]; });
    Object.keys(resolving).forEach(function (key) { delete resolving[key]; });
    if (NT.blobs && NT.blobs.keys) {
      [BYTES_PREFIX, 'man.'].forEach(function (prefix) {
        NT.blobs.keys(prefix).then(function (keys) {
          keys.forEach(function (key) { NT.blobs.remove(key); });
        }).catch(function () {});
      });
    }
    Object.keys(bytesTried).forEach(function (key) { delete bytesTried[key]; });
  }
  /* 手动刷新（设置页按钮 / 右键重新解析）：唯一的重建入口。手势上下文里
     先弹全站权限申请，再清缓存、开解析窗口重解析一遍。 */
  function refreshAll() {
    clear();
    requestAllSites(function () {
      resolvePass();
      if (NT.grid && NT.grid.render) NT.grid.render();
    });
    U.toast(NT.i18n.t('toastIconsCleared'));
  }
  function count() { return Object.keys(cache).length; }

  NT.icons = {
    candidates: candidates, apply: apply, forget: forget,
    clear: clear, refreshAll: refreshAll, count: count,
    byteCacheCount: byteCacheCount, resolvePass: resolvePass, noteItem: noteItem
  };
})(window);
