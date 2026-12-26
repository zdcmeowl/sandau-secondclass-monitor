// ==UserScript==
// @name         杉达二课活动监测器
// @namespace    https://sandau.edu.cn/sscm
// @version      2.4.1
// @description  实时关注学工系统「二课-活动中心」的新活动：自动剔除长期/周期性活动，按你的校区·学院·部落·年级精准判断能否报名，标注时间、内容、校级/院级、五育与可获学时；临近开始右下角闪动倒计时（校级优先），检测活动之间的时间冲突并标出各自五育学时；支持星标收藏、五育学时统计与目标进度、CSV 导出、免打扰时段、配置备份及新手引导。可接入你自己的 AI 服务做智能判断。
// @author       you
// @match        *://*/*
// @connect      *
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_notification
// @run-at       document-idle
// @noframes
// ==/UserScript==

/* eslint-disable no-console */
(function () {
  'use strict';

  // ---------------------------------------------------------------- 常量
  const HOST = 'https://stuworkpc.sandau.edu.cn';
  const API = HOST + '/api/supwisdom-stuwork-secendclass';
  const LIST_PATH = '/actpublish/publishedpage';                 // 活动中心主列表
  const SUBJECT_PATH = '/actSubject/getActivitiesBySubjectId';   // 专题活动列表
  const DETAIL_PATH = '/actpublish/getPublishDetailById';        // 活动详情（含参与范围/可获学时）
  const ON_SITE = location.hostname === 'stuworkpc.sandau.edu.cn';
  const detailUrl = (id) => `${HOST}/#/sandau/secondclass/activityCenter/activityDetail?id=${encodeURIComponent(id)}`;
  const centerUrl = `${HOST}/#/sandau/secondclass/activityCenter/activityCenter`;

  const K = {
    config: 'sscm.config.v1',
    seen: 'sscm.seen.v1',
    items: 'sscm.items.v1',
    filtered: 'sscm.filtered.v1',
    cache: 'sscm.aicache.v1',
    token: 'sscm.token.v1',
    diag: 'sscm.diag.v1',
    stars: 'sscm.stars.v1',
    onboard: 'sscm.onboard.v1'
  };

  const DEFAULTS = {
    enabled: true,
    intervalSec: 120,
    notify: true,
    notifyFirstRun: false,
    countdownAlert: true, // 活动开始前闪动倒计时
    countdownMin: 15,     // 提前多少分钟开始倒计时
    conflictAlert: true,  // 检测活动之间的时间冲突
    quietEnabled: false,  // 免打扰时段不弹窗、不闪动
    quietStart: '22:00',
    quietEnd: '07:30',
    goalHours: 0,         // 每类五育目标学时，0 = 不设目标
    filterLongTerm: true,
    singleSessionNotLong: true, // 单场活动（每次单独发布）不算长期活动
    actSpanDays: 30,      // 活动起止跨度超过该天数 → 视为长期活动
    applySpanDays: 45,    // 报名跨度超过该天数 → 视为长期活动
    dropIneligible: true, // 明确不符合我的身份时直接剔除（否则仅标注）
    onlyUpcoming: true,   // 只看未结束的活动（历史活动直接跳过，不进列表也不进已过滤）
    onlyOpen: false,      // 报名已截止的活动也剔除
    hideFull: false,      // 已报满的活动直接隐藏（false = 置灰并排到最后）
    longTermKeywords: '日常,长期,每周,每晚,每日,持续,常驻,值班,常态化,周期性,长期招募,辅导答疑,固定时间',
    campus: '',
    college: '',
    tribe: '',
    grade: '',
    aiEnabled: false,
    apiBase: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat'
  };

  // ---------------------------------------------------------------- 存储
  const hasGM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
  const store = {
    get(key, def) {
      try {
        if (hasGM) {
          const raw = GM_getValue(key, null);
          if (raw === null || raw === undefined) return def;
          return JSON.parse(raw);
        }
        const raw = localStorage.getItem(key);
        return raw === null ? def : JSON.parse(raw);
      } catch (e) { return def; }
    },
    set(key, val) {
      try {
        if (hasGM) GM_setValue(key, JSON.stringify(val));
        else localStorage.setItem(key, JSON.stringify(val));
      } catch (e) { /* ignore */ }
    }
  };

  let cfg = Object.assign({}, DEFAULTS, store.get(K.config, {}));
  const saveCfg = () => store.set(K.config, cfg);
  let seen = store.get(K.seen, {}) || {};
  let items = store.get(K.items, []) || [];
  let filtered = store.get(K.filtered, []) || [];
  let aiCache = store.get(K.cache, {}) || {};
  let diag = store.get(K.diag, {}) || {};
  let tokenInfo = store.get(K.token, null);
  let stars = store.get(K.stars, []) || [];
  let onboard = store.get(K.onboard, {}) || {};
  let timer = null;
  let cdTimer = null;
  let checking = false;
  let lastError = '';
  let demoItems = [];                 // 测试用模拟活动，不写入本地存储
  let cdDismissedSig = '';            // 用户收起倒计时时记住当前集合
  let knownConflictKeys = null;       // 本次会话已知冲突，避免重复弹通知

  const saveStars = () => store.set(K.stars, stars);
  const saveOnboard = () => store.set(K.onboard, onboard);

  // ---------------------------------------------------------------- 工具
  const esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const pick = (obj, keys) => {
    if (!obj) return '';
    for (const k of keys) {
      const v = obj[k];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return '';
  };
  const toDate = (s) => {
    if (!s) return null;
    const t = String(s).trim().replace(/-/g, '/').replace(/T/, ' ').replace(/\.\d+Z?$/, '');
    const d = new Date(t);
    return isNaN(d.getTime()) ? null : d;
  };
  const fmt = (s) => {
    const d = toDate(s);
    if (!d) return s ? String(s) : '—';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  // 紧凑时间：1月5日 18:00
  const fmtShort = (s) => {
    const d = toDate(s);
    if (!d) return s ? String(s) : '—';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  // 紧凑区间：同一天 → 1月5日 18:00–19:30；跨天 → 1月5日 18:00 – 1月6日 20:00
  const fmtRange = (s, e) => {
    const a = toDate(s), b = toDate(e);
    if (!a) return e ? fmtShort(e) : '时间待定';
    if (!b) return fmtShort(s);
    const p = (n) => String(n).padStart(2, '0');
    const sameDay = a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay) return `${a.getMonth() + 1}月${a.getDate()}日 ${p(a.getHours())}:${p(a.getMinutes())}–${p(b.getHours())}:${p(b.getMinutes())}`;
    return fmtShort(s) + ' – ' + fmtShort(e);
  };
  const days = (a, b) => {
    const x = toDate(a), y = toDate(b);
    if (!x || !y) return null;
    return Math.round((y.getTime() - x.getTime()) / 86400000);
  };
  const shortText = (s, n) => {
    const t = String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  };

  // ---------------------------------------------------------------- 登录态
  function pageWindow() {
    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow; } catch (e) { /* ignore */ }
    return window;
  }

  function captureToken() {
    if (!ON_SITE) return;
    let tk = '';
    try { tk = pageWindow().sessionStorage.getItem('webfront-Token') || ''; } catch (e) { /* ignore */ }
    if (tk && (!tokenInfo || tokenInfo.token !== tk)) {
      tokenInfo = { token: tk, at: Date.now(), from: 'sessionStorage' };
      store.set(K.token, tokenInfo);
    }
  }

  // 兜底：从页面自身请求头里抓 Blade-Auth
  function hookXhrForToken() {
    if (!ON_SITE) return;
    try {
      const w = pageWindow();
      const proto = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
      if (!proto || proto.__sscmHooked) return;
      proto.__sscmHooked = true;
      const orig = proto.setRequestHeader;
      proto.setRequestHeader = function (name, value) {
        try {
          if (String(name).toLowerCase() === 'blade-auth' && value) {
            const tk = String(value).replace(/^bearer\s+/i, '').trim();
            if (tk && (!tokenInfo || tokenInfo.token !== tk)) {
              tokenInfo = { token: tk, at: Date.now(), from: 'xhr-header' };
              store.set(K.token, tokenInfo);
            }
          }
        } catch (e) { /* ignore */ }
        return orig.apply(this, arguments);
      };
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------ 旁路观察页面自身的活动请求
  // 目的：平台数据结构变了也能自适应——记住页面真实使用的列表地址与参数，
  // 并从任意层级的返回体里找出活动数组。
  const K_LEARNED = 'sscm.learned.v1';
  let learned = store.get(K_LEARNED, null) || null;
  let captured = [];

  const isNameKey = (k) => /(^|_)name$|title|activityname/i.test(k);
  const isIdKey = (k) => /(^|_)id$|publishid/i.test(k);

  function looksLikeRecord(o, strict) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    const keys = Object.keys(o);
    if (!keys.some(isNameKey)) return false;
    return strict ? keys.some(isIdKey) : keys.length >= 3;
  }

  function deepRecords(node, depth, strict) {
    const d = depth || 0;
    if (!node || d > 7) return [];
    if (Array.isArray(node)) {
      const objs = node.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
      if (objs.length && objs.filter((x) => looksLikeRecord(x, strict)).length >= Math.ceil(objs.length / 2)) return objs;
      for (const x of node) {
        const r = deepRecords(x, d + 1, strict);
        if (r.length) return r;
      }
      return [];
    }
    if (typeof node === 'object') {
      const keys = Object.keys(node);
      const preferred = keys.filter((k) => /records|list|rows|data|volist|result|items/i.test(k));
      for (const k of preferred.concat(keys.filter((k) => preferred.indexOf(k) < 0))) {
        const r = deepRecords(node[k], d + 1, strict);
        if (r.length) return r;
      }
    }
    return [];
  }

  function pickRecords(j) {
    const strict = deepRecords(j, 0, true);
    return strict.length ? strict : deepRecords(j, 0, false);
  }

  function findObject(node, depth) {
    const d = depth || 0;
    if (!node || typeof node !== 'object' || d > 6) return null;
    if (Array.isArray(node)) {
      for (const x of node) {
        const r = findObject(x, d + 1);
        if (r) return r;
      }
      return null;
    }
    const keys = Object.keys(node);
    if (keys.indexOf('activityName') >= 0 || keys.indexOf('publishId') >= 0) return node;
    for (const k of keys) {
      const r = findObject(node[k], d + 1);
      if (r) return r;
    }
    return null;
  }

  function pickDetail(j) {
    if (!j || typeof j !== 'object') return null;
    const d = (j.data && typeof j.data === 'object' && j.data.data && typeof j.data.data === 'object')
      ? j.data.data
      : (j.data && typeof j.data === 'object' && !Array.isArray(j.data) ? j.data : null);
    if (d && (d.activityName || d.publishId || d.activityIntroduce)) return d;
    return findObject(j, 0) || d;
  }

  function recordCapture(method, url, status, text) {
    try {
      let j = null;
      try { j = JSON.parse(text); } catch (e) { /* 非 JSON */ }
      const recs = j ? pickRecords(j) : [];
      captured.push({
        method,
        url: String(url).slice(0, 300),
        status,
        topKeys: j && typeof j === 'object' ? Object.keys(j).slice(0, 20) : null,
        n: recs.length,
        keys: recs[0] ? Object.keys(recs[0]).slice(0, 80) : null,
        body: String(text).slice(0, 1500)
      });
      if (captured.length > 6) captured.shift();
      // 只记录列表类数据地址，避免把详情地址当成列表地址
      if (recs.length && method === 'GET' && /publishedpage|getActivitiesBySubjectId|list|page/i.test(String(url))) {
        const u = new URL(url, location.href);
        const marker = '/api/supwisdom-stuwork-secendclass';
        const i = u.pathname.indexOf(marker);
        const params = {};
        u.searchParams.forEach((v, k) => { params[k] = v; });
        learned = {
          method,
          path: i >= 0 ? u.pathname.slice(i + marker.length) : null,
          fullUrl: u.origin + u.pathname,
          params,
          n: recs.length,
          at: Date.now()
        };
        store.set(K_LEARNED, learned);
      }
    } catch (e) { /* ignore */ }
  }

  function hookFetchForCapture() {
    if (!ON_SITE) return;
    try {
      const w = pageWindow();
      if (typeof w.fetch !== 'function' || w.__sscmFetchHooked) return;
      w.__sscmFetchHooked = true;
      const origFetch = w.fetch;
      w.fetch = function (input, init) {
        let url = '';
        let method = 'GET';
        try {
          url = typeof input === 'string' ? input : (input && input.url) || '';
          method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        } catch (e) { /* ignore */ }
        const p = origFetch.apply(this, arguments);
        try {
          if (/actpublish|actSubject|secondclass|activity/i.test(url)) {
            p.then((res) => {
              try {
                res.clone().text().then((text) => { recordCapture(method, url, res.status, text); }).catch(() => {});
              } catch (e) { /* ignore */ }
            }).catch(() => {});
          }
        } catch (e) { /* ignore */ }
        return p;
      };
    } catch (e) { /* ignore */ }
  }

  function hookXhrForCapture() {
    if (!ON_SITE) return;
    try {
      const w = pageWindow();
      const proto = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
      if (!proto || proto.__sscmCapHooked) return;
      proto.__sscmCapHooked = true;
      const origOpen = proto.open;
      proto.open = function (method, url) {
        try { this.__sscmUrl = String(url || ''); this.__sscmMethod = String(method || 'GET').toUpperCase(); } catch (e) { /* ignore */ }
        return origOpen.apply(this, arguments);
      };
      const origSend = proto.send;
      proto.send = function () {
        try {
          const url = this.__sscmUrl || '';
          if (/actpublish|actSubject|secondclass|activity/i.test(url)) {
            this.addEventListener('load', function () {
              try {
                const text = String(this.responseText || '');
                let j = null;
                try { j = JSON.parse(text); } catch (e) { /* 非 JSON */ }
                const recs = j ? pickRecords(j) : [];
                captured.push({
                  method: this.__sscmMethod,
                  url: url.slice(0, 300),
                  status: this.status,
                  topKeys: j && typeof j === 'object' ? Object.keys(j).slice(0, 20) : null,
                  n: recs.length,
                  keys: recs[0] ? Object.keys(recs[0]).slice(0, 80) : null,
                  body: text.slice(0, 1500)
                });
                if (captured.length > 6) captured.shift();
                if (recs.length) {
                  const u = new URL(url, location.href);
                  const marker = '/api/supwisdom-stuwork-secendclass';
                  const i = u.pathname.indexOf(marker);
                  const params = {};
                  u.searchParams.forEach((v, k) => { params[k] = v; });
                  learned = {
                    method: this.__sscmMethod,
                    path: i >= 0 ? u.pathname.slice(i + marker.length) : null,
                    fullUrl: u.origin + u.pathname,
                    params,
                    n: recs.length,
                    at: Date.now()
                  };
                  store.set(K_LEARNED, learned);
                }
              } catch (e) { /* ignore */ }
            });
          }
        } catch (e) { /* ignore */ }
        return origSend.apply(this, arguments);
      };
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- HTTP
  function buildHeaders() {
    const h = {
      endPoint: 'web',
      Authorization: 'Basic ' + btoa('pcweb:pcweb_secret'),
      pt: String(1001 + Math.random()),
      Accept: 'application/json, text/plain, */*'
    };
    if (tokenInfo && tokenInfo.token) h['Blade-Auth'] = 'bearer ' + tokenInfo.token;
    return h;
  }

  function httpRequest(opt) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        // 无 GM 授权时退回同源 fetch（仅在二课站内可用）
        fetch(opt.url, { method: opt.method || 'GET', headers: opt.headers, body: opt.data })
          .then((r) => r.text()).then(resolve).catch(reject);
        return;
      }
      GM_xmlhttpRequest({
        method: opt.method || 'GET',
        url: opt.url,
        headers: opt.headers || {},
        data: opt.data,
        timeout: opt.timeout || 25000,
        onload: (r) => resolve(r.responseText),
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('请求超时'))
      });
    });
  }

  async function apiGet(path, params, fullUrl) {
    const qs = Object.keys(params || {})
      .filter((k) => params[k] !== undefined && params[k] !== null)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
      .join('&');
    const url = (fullUrl || (API + path)) + (qs ? '?' + qs : '');
    const text = await httpRequest({ url, headers: buildHeaders() });
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('响应不是 JSON：' + shortText(text, 120)); }
    if (j && (j.code === 401 || j.code === 403)) {
      throw new Error('登录态已过期（' + j.code + '），请打开二课活动中心页面重新登录');
    }
    if (!j || j.code !== 200) throw new Error('服务返回异常：' + shortText(JSON.stringify(j), 160));
    return j;
  }

  // ---------------------------------------------------------------- 数据归一化
  function normalize(rec, detail) {
    const d = detail || {};
    const id = String(pick(rec, ['publishId', 'id']) || pick(d, ['publishId', 'id']) || '');
    const a = {
      id,
      title: pick(rec, ['activityName', 'name', 'actName', 'title']) || pick(d, ['activityName', 'name']),
      level: pick(rec, ['actLevelName', 'activityLevelName']) || pick(d, ['actLevelName', 'activityLevelName']),
      levelCode: pick(rec, ['actLevel', 'activityLevel']) || pick(d, ['actLevel', 'activityLevel']),
      fiveEdu: pick(rec, ['sportTypeName']) || pick(d, ['sportTypeName']),
      typeName: pick(rec, ['className', 'actTypeName']) || pick(d, ['className', 'actTypeName']),
      dept: pick(rec, ['startDepartmentname', 'departmentsName', 'deptName']) || pick(d, ['startDepartmentname', 'departmentsName']),
      actStart: pick(rec, ['activityStartTime', 'startTime']) || pick(d, ['activityStartTime', 'startTime']),
      actEnd: pick(rec, ['activityEndTime', 'endTime']) || pick(d, ['activityEndTime', 'endTime']),
      applyStart: pick(rec, ['activityApplyStartTime', 'applyStartTime']) || pick(d, ['activityApplyStartTime', 'applyStartTime']),
      applyEnd: pick(rec, ['activityApplyEndTime', 'applyEndTime']) || pick(d, ['activityApplyEndTime', 'applyEndTime']),
      place: pick(rec, ['activityPlacedetail', 'activityPlaceDetail', 'activityPlace', 'address']) || pick(d, ['activityPlacedetail', 'activityPlaceDetail', 'activityPlace']),
      joined: pick(rec, ['alreadyEntryNum', 'entryNum', 'signNum']) || pick(d, ['alreadyEntryNum']),
      limit: pick(rec, ['applyLimit', 'limitNum', 'maxNum']) || pick(d, ['applyLimit']),
      introduce: pick(d, ['activityIntroduce', 'introduce']) || pick(rec, ['activityIntroduce', 'introduce']),
      hourRule: pick(rec, ['gradeHourRule']) || pick(d, ['gradeHourRule']),
      allowLeave: pick(rec, ['allowLeaveName']) || pick(d, ['allowLeaveName']),
      manager: pick(rec, ['actManager']) || pick(d, ['actManager']),
      regions: {
        campus: pick(rec, ['limitCampusName']) || pick(d, ['limitCampusName']),
        college: pick(rec, ['limitCollegeName']) || pick(d, ['limitCollegeName']),
        tribe: pick(rec, ['limitTribeName']) || pick(d, ['limitTribeName']),
        grade: pick(rec, ['limitGradeName']) || pick(d, ['limitGradeName'])
      },
      raw: rec,
      rawDetail: d
    };
    a.actSpanDays = days(a.actStart, a.actEnd);
    a.applySpanDays = days(a.applyStart, a.applyEnd || a.actStart);
    a.full = Number(a.limit) > 0 && Number(a.joined) >= Number(a.limit);
    const nowTs = Date.now();
    const endD = toDate(a.actEnd) || toDate(a.applyEnd);
    const applyEndD = toDate(a.applyEnd);
    const applyStartD = toDate(a.applyStart);
    a.ended = !!(endD && endD.getTime() < nowTs);
    a.applyClosed = !!(applyEndD && applyEndD.getTime() < nowTs);
    a.applyNotStarted = !!(applyStartD && applyStartD.getTime() > nowTs);
    a.regionsText = cleanRegions([a.regions.campus, a.regions.college, a.regions.tribe, a.regions.grade]
      .filter((x) => x).join('、'));
    return a;
  }

  // ---------------------------------------------------------------- 规则判断
  // 从标题/简介里找「X月X日 - Y月Y日」这类日期区间，返回最长跨度（天）；找不到返回 null
  function textRangeDays(text) {
    const s = String(text || '').replace(/[‑–—~～]|至|到/g, '-');
    const re = /(\d{4})?\s*[年.\/-]?\s*(\d{1,2})\s*[月.\/-]\s*(\d{1,2})\s*日?\s*(?:\d{1,2}:\d{2})?\s*-\s*(\d{4})?\s*[年.\/-]?\s*(\d{1,2})\s*[月.\/-]\s*(\d{1,2})\s*日?/g;
    const year = new Date().getFullYear();
    let m;
    let best = null;
    while ((m = re.exec(s))) {
      const y1 = m[1] ? Number(m[1]) : year;
      const y2 = m[4] ? Number(m[4]) : y1;
      const d1 = new Date(y1, Number(m[2]) - 1, Number(m[3]));
      let d2 = new Date(y2, Number(m[5]) - 1, Number(m[6]));
      if (isNaN(d1.getTime()) || isNaN(d2.getTime())) continue;
      if (d2.getTime() < d1.getTime()) d2 = new Date(y2 + 1, Number(m[5]) - 1, Number(m[6]));
      const days = Math.round((d2.getTime() - d1.getTime()) / 86400000);
      if (best === null || days > best) best = days;
    }
    return best;
  }

  function ruleLongTerm(a) {
    const reasons = [];
    const text = [a.title, a.typeName, a.introduce].join(' ');
    const actSpan = a.actSpanDays;
    const applySpan = a.applySpanDays;
    const textSpan = textRangeDays(text);
    // 单场活动：活动起止在同一天、报名窗口不长、简介也没写跨多天的周期
    // —— 每次都是单独发布的（哪怕类型写着「周期性培训」、标题含「辅导答疑」），不算长期活动
    const single = cfg.singleSessionNotLong !== false
      && (actSpan == null || actSpan <= 1)
      && (applySpan == null || applySpan <= Number(cfg.applySpanDays))
      && (textSpan === null || textSpan <= Number(cfg.actSpanDays));
    if (single) return reasons;
    const kws = String(cfg.longTermKeywords || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
    for (const kw of kws) {
      if (text.indexOf(kw) >= 0) { reasons.push('含关键词「' + kw + '」'); break; }
    }
    if (/周期性|长期|日常|常驻|常态化/.test(String(a.typeName))) reasons.push('活动类型「' + a.typeName + '」');
    if (a.actSpanDays !== null && a.actSpanDays > Number(cfg.actSpanDays)) {
      reasons.push('活动持续 ' + a.actSpanDays + ' 天');
    }
    if (a.applySpanDays !== null && a.applySpanDays > Number(cfg.applySpanDays)) {
      reasons.push('报名窗口 ' + a.applySpanDays + ' 天');
    }
    if (textSpan !== null && textSpan > Number(cfg.actSpanDays)) {
      reasons.push('简介写明活动周期 ' + textSpan + ' 天');
    }
    return reasons;
  }

  function matchProfile(a) {
    const notes = [];
    let ok = true;
    let boost = 0;
    const check = (limitStr, mine, label, weight) => {
      if (!limitStr) return;
      const parts = String(limitStr).split(/[、,，;；\s]+/).filter(Boolean);
      if (!mine) { notes.push(label + '限「' + limitStr + '」（未填我的' + label + '）'); return; }
      const hit = parts.some((p) => p.indexOf(mine) >= 0 || mine.indexOf(p) >= 0);
      if (hit) { notes.push(label + '匹配「' + mine + '」'); boost += weight; }
      else { ok = false; notes.push(label + '限「' + limitStr + '」，与你（' + mine + '）不符'); }
    };
    check(a.regions.campus, cfg.campus, '校区', 1);
    check(a.regions.college, cfg.college, '学院', 1);
    check(a.regions.tribe, cfg.tribe, '部落', 3);
    check(a.regions.grade, cfg.grade, '年级', 1);
    return { ok, notes, boost };
  }

  function levelText(a) {
    const s = String(a.level || '');
    if (/校级/.test(s)) return '校级';
    if (/院级/.test(s)) return '院级';
    if (s) return s;
    const code = String(a.levelCode || '');
    if (code === '1') return '校级(推测)';
    if (code === '2') return '院级(推测)';
    return '未知';
  }

  function fiveEduText(a) {
    const s = String(a.fiveEdu || '').trim();
    if (s) return s.split(/[,，、]/).filter(Boolean).join(' / ');
    const t = String(a.typeName || '');
    const m = t.match(/[德智体美劳]育/);
    return m ? m[0] : '未标注';
  }

  // ---------------------------------------------------------------- 倒计时 / 冲突
  const levelOf = (a) => a.levelText || levelText(a);
  const eduOf = (a) => a.fiveEduText || fiveEduText(a);
  const hourOf = (a) => {
    if (a.hourRule) return shortText(a.hourRule, 16);
    if (a.ai && a.ai.scoreText) return shortText(a.ai.scoreText, 16);
    return '学时未标注';
  };
  // 五育分说明：五育类别 + 学时
  const eduScoreOf = (a) => '五育：' + eduOf(a) + ' · ' + hourOf(a);
  const LEVEL_RANK = (a) => {
    const s = levelOf(a);
    if (/校级/.test(s)) return 0;
    if (/院级/.test(s)) return 1;
    return 2;
  };
  const fmtCountdown = (ms) => {
    if (ms <= 0) return '已开始';
    const total = Math.ceil(ms / 1000);
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
  };
  const allItems = () => items.concat(demoItems);
  const conflictKey = (x, y) => [String(x.id), String(y.id)].sort().join('~');

  // ---------------------------------------------------------------- 星标 / 五育学时规划
  const EDU_CATS = ['德育', '智育', '体育', '美育', '劳育'];
  const isStarred = (id) => stars.some((s) => String(s.id) === String(id));
  const starSnapshot = (a) => ({
    id: a.id, title: a.title, levelText: levelOf(a), fiveEduText: eduOf(a),
    hourRule: hourOf(a), actStart: a.actStart, actEnd: a.actEnd
  });
  const starredItems = () => {
    const live = new Map();
    allItems().forEach((a) => live.set(String(a.id), a));
    const seenIds = new Set();
    return stars.map((s) => {
      const hit = live.get(String(s.id)) || s;
      seenIds.add(String(hit.id));
      return hit;
    }).filter((a, i, arr) => arr.findIndex((x) => String(x.id) === String(a.id)) === i);
  };
  const toggleStar = (a) => {
    if (!a || a.id === undefined || a.id === null) return;
    const id = String(a.id);
    const idx = stars.findIndex((s) => String(s.id) === id);
    if (idx >= 0) stars.splice(idx, 1);
    else stars.push(starSnapshot(a));
    saveStars();
    renderAll();
  };
  // 从「2学时」「1.5 学时」「30分」「0.5小时」等文本中取数值
  const hoursNum = (a) => {
    const m = String(a && (a.hourRule || a.scoreText) || '').match(/(\d+(?:\.\d+)?)\s*(学时|小时|分)/);
    if (!m) return 0;
    const n = parseFloat(m[1]);
    if (!isFinite(n)) return 0;
    return m[2] === '分' ? n / 60 : n;
  };
  const eduCatsOf = (a) => {
    const s = eduOf(a);
    const cats = EDU_CATS.filter((c) => s.indexOf(c) >= 0);
    return cats.length ? cats : (s && s !== '未标注' ? [s] : []);
  };
  const fmtNum = (n) => String(Math.round(n * 100) / 100);
  const eduTotals = (list) => {
    const out = {};
    EDU_CATS.forEach((c) => { out[c] = 0; });
    (list || []).forEach((a) => {
      const h = hoursNum(a), cats = eduCatsOf(a);
      if (!h || !cats.length) return;
      cats.forEach((c) => { out[c] = (out[c] || 0) + h / cats.length; });
    });
    return out;
  };

  // 免打扰时段：支持跨午夜（如 22:00–07:30）
  const inQuiet = (d = new Date()) => {
    if (!cfg.quietEnabled) return false;
    const toMin = (s) => {
      const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
      return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    };
    const a = toMin(cfg.quietStart), b = toMin(cfg.quietEnd);
    if (a === null || b === null || a === b) return false;
    const cur = d.getHours() * 60 + d.getMinutes();
    return a < b ? (cur >= a && cur < b) : (cur >= a || cur < b);
  };

  // 活动起止时间有交集即视为冲突（校级在前，其次按重叠开始时间）
  function findConflicts(list) {
    const arr = (list || []).map((a) => ({ a, s: toDate(a.actStart), e: toDate(a.actEnd) }))
      .filter((x) => x.s && x.e && x.e.getTime() > x.s.getTime() && !x.a.ended)
      .map((x) => ({ a: x.a, s: x.s.getTime(), e: x.e.getTime() }));
    const pairs = [];
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const x = arr[i], y = arr[j];
        if (x.s < y.e && y.s < x.e) {
          pairs.push({ a: x.a, b: y.a, start: Math.max(x.s, y.s), end: Math.min(x.e, y.e) });
        }
      }
    }
    pairs.sort((p, q) =>
      (Math.min(LEVEL_RANK(p.a), LEVEL_RANK(p.b)) - Math.min(LEVEL_RANK(q.a), LEVEL_RANK(q.b))) ||
      (p.start - q.start));
    return pairs;
  }

  // 即将开始的活动：按校级 → 院级 → 其他排序，同级按开始时间升序
  function upcomingSoon() {
    const now = Date.now();
    const lead = Math.max(1, Number(cfg.countdownMin) || 15) * 60000;
    return allItems().filter((a) => {
      if (a.full || a.ended) return false;
      const s = toDate(a.actStart);
      return s && s.getTime() >= now - 60000 && s.getTime() <= now + lead;
    }).sort((x, y) =>
      (LEVEL_RANK(x) - LEVEL_RANK(y)) ||
      (toDate(x.actStart).getTime() - toDate(y.actStart).getTime()));
  }

  // ---------------------------------------------------------------- AI 判断
  const AI_SYSTEM = [
    '你是高校第二课堂活动助手。根据活动信息与学生身份，输出严格的 JSON，不要任何多余文字。',
    '字段：',
    '{"isLongTerm":bool,"longTermReason":str,"level":"校级|院级|未知","fiveEdu":["德育"|"智育"|"体育"|"美育"|"劳育"],',
    '"scoreText":str,"summary":str,"eligible":bool,"eligibleReason":str,"priority":1-5,"tags":[str]}',
    '判定要点：',
    '1) 报名时间或活动时间跨度很长、持续多天、每周固定开展/长期招募/常驻值班的活动，isLongTerm=true；但若活动只是单场（活动起止在同一天、简介未写明跨多天的周期），即使类型名为「周期性培训」或标题含「辅导答疑」「日常」，也判 isLongTerm=false。',
    '2) level 根据活动级别字段判断；缺失则结合主办单位推测，无法判断填"未知"。',
    '3) fiveEdu 根据活动类别/类型/名称判断五育归属。',
    '4) scoreText 填写可获学时/加分说明，没有就写"未标注"。',
    '5) summary 用不超过 40 字概括活动内容与时间地点。',
    '6) eligible 表示该学生能否报名：参与范围限制与学生身份冲突则为 false。',
    '7) priority：与学生高度相关（尤其部落/学院专属）、校级、加分明确、时间临近的给高分。'
  ].join('\n');

  function aiPayload(a, profile) {
    return {
      学生身份: { 校区: profile.campus, 学院: profile.college, 部落: profile.tribe, 年级: profile.grade },
      活动: {
        标题: a.title,
        级别: a.level || a.levelCode,
        五育类别: a.fiveEdu,
        活动类型: a.typeName,
        主办单位: a.dept,
        活动开始: a.actStart,
        活动结束: a.actEnd,
        报名开始: a.applyStart,
        报名结束: a.applyEnd,
        地点: a.place,
        已报名: a.joined,
        报名上限: a.limit,
        可获学时: a.hourRule,
        参与范围: a.regionsText || '不限',
        简介: shortText(a.introduce, 500)
      }
    };
  }

  async function callAI(messages, maxTokens) {
    let base = String(cfg.apiBase || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('未填写 API 地址');
    const url = /\/chat\/completions$/.test(base) ? base : base + '/chat/completions';
    const body = {
      model: String(cfg.model || '').trim(),
      temperature: 0.2,
      max_tokens: maxTokens || 700,
      messages
    };
    const text = await httpRequest({
      method: 'POST',
      url,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + String(cfg.apiKey || '').trim()
      },
      data: JSON.stringify(body),
      timeout: 60000
    });
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('AI 响应不是 JSON：' + shortText(text, 160)); }
    if (j && j.error) throw new Error('AI 服务报错：' + shortText(JSON.stringify(j.error), 160));
    const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!content) throw new Error('AI 未返回内容');
    return content;
  }

  function parseAiJson(content) {
    let s = String(content).trim();
    s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const i = s.indexOf('{'), k = s.lastIndexOf('}');
    if (i >= 0 && k > i) s = s.slice(i, k + 1);
    return JSON.parse(s);
  }

  async function aiJudge(a) {
    if (!cfg.aiEnabled || !cfg.apiKey || !cfg.apiBase || !cfg.model) return null;
    const cached = aiCache[a.id];
    if (cached && Date.now() - cached.at < 7 * 86400000) return cached.value;
    try {
      const content = await callAI([
        { role: 'system', content: AI_SYSTEM },
        { role: 'user', content: JSON.stringify(aiPayload(a, cfg)) }
      ]);
      const v = parseAiJson(content);
      aiCache[a.id] = { at: Date.now(), value: v };
      store.set(K.cache, aiCache);
      return v;
    } catch (e) {
      lastError = 'AI 判断失败：' + (e && e.message ? e.message : e);
      return null;
    }
  }

  // ---------------------------------------------------------------- 轮询
  async function fetchLists() {
    const attempts = [];
    const out = [];
    const tries = [];
    if (learned && learned.fullUrl && learned.method !== 'POST') {
      tries.push({ learned: true, path: learned.path, fullUrl: learned.fullUrl, params: Object.assign({}, learned.params) });
    }
    tries.push(
      { current: 1, size: 50 },
      { current: 1, size: 50, classId: '', classSportType: '', activityLevel: '' },
      { current: 1, size: 50, activityLevel: '' }
    );
    let mainOk = false;
    for (const t of tries) {
      const p = t.params || t;
      try {
        const j = t.fullUrl ? await apiGet(t.path, p, t.fullUrl) : await apiGet(LIST_PATH, p);
        const recs = pickRecords(j);
        attempts.push({
          path: t.fullUrl || LIST_PATH,
          params: p,
          ok: true,
          n: recs.length,
          topKeys: j && typeof j === 'object' ? Object.keys(j).slice(0, 20) : null,
          learned: !!t.learned
        });
        recs.forEach((r) => out.push(r));
        if (recs.length) { mainOk = true; break; }
      } catch (e) {
        attempts.push({ path: t.fullUrl || LIST_PATH, params: p, ok: false, learned: !!t.learned, err: String(e && e.message ? e.message : e) });
        if (/登录态/.test(String(e && e.message))) throw e;
      }
    }
    try {
      const p = { current: 1, size: 50, actType: '', actLevel: '', sportType: '', id: '', planId: '', activitySchool: '' };
      const j = await apiGet(SUBJECT_PATH, p);
      const recs = pickRecords(j);
      attempts.push({ path: SUBJECT_PATH, params: p, ok: true, n: recs.length });
      recs.forEach((r) => out.push(r));
    } catch (e) {
      attempts.push({ path: SUBJECT_PATH, ok: false, err: String(e && e.message ? e.message : e) });
    }
    if (!mainOk && !out.length) {
      const first = attempts.find((x) => x.err);
      throw new Error(first ? first.err : '活动列表暂时不可用');
    }
    return { records: out, attempts };
  }

  function mergeRecords(records) {
    const map = new Map();
    for (const r of records) {
      const id = String(pick(r, ['publishId', 'id']) || '');
      if (!id) continue;
      if (!map.has(id)) { map.set(id, Object.assign({}, r)); continue; }
      const cur = map.get(id);
      for (const k of Object.keys(r)) if (cur[k] === undefined || cur[k] === '') cur[k] = r[k];
    }
    return [...map.values()];
  }

  function pruneSeen() {
    const cut = Date.now() - 60 * 86400000;
    let changed = false;
    for (const k of Object.keys(seen)) if (seen[k] < cut) { delete seen[k]; changed = true; }
    if (changed) store.set(K.seen, seen);
  }

  async function checkNow(manual) {
    if (checking) return;
    if (!cfg.enabled && !manual) return;
    checking = true;
    renderStatus();
    try {
      captureToken();
      if (!tokenInfo || !tokenInfo.token) {
        throw new Error('尚未获取登录态：请先在浏览器打开并登录二课活动中心页面');
      }
      const { records, attempts } = await fetchLists();
      const merged = mergeRecords(records);
      const firstRun = Object.keys(seen).length === 0;
      const fresh = merged.filter((r) => {
        const id = String(pick(r, ['publishId', 'id']) || '');
        return id && !seen[id];
      });

      diag = {
        at: Date.now(),
        attempts,
        listCount: merged.length,
        newCount: fresh.length,
        sampleKeys: merged[0] ? Object.keys(merged[0]) : [],
        sample: merged[0] || null,
        detailKeys: diag.detailKeys || [],
        error: ''
      };

      const results = [];
      let skippedEnded = 0;
      for (const rec of fresh) {
        const id = String(pick(rec, ['publishId', 'id']) || '');
        // 先用列表字段判断是否已结束，避免为历史活动额外获取详情
        const pre = normalize(rec, null);
        if (cfg.onlyUpcoming && pre.ended) {
          skippedEnded++;
          seen[id] = Date.now();
          continue;
        }
        let detail = null;
        const detailAttempts = [];
        for (const p of [{ publishId: id }, { id: id }, { publishId: id, id: id }]) {
          try {
            const j = await apiGet(DETAIL_PATH, p);
            const d = pickDetail(j);
            detailAttempts.push({ params: p, ok: true, keys: d ? Object.keys(d).slice(0, 40) : null });
            if (d) { detail = d; break; }
          } catch (e) {
            detailAttempts.push({ params: p, ok: false, err: String(e && e.message ? e.message : e) });
          }
        }
        diag.detailAttempts = detailAttempts;
        if (detail && !diag.detailKeys.length) diag.detailKeys = Object.keys(detail);
        const a = normalize(rec, detail);
        a.longTermReasons = ruleLongTerm(a);
        const prof = matchProfile(a);
        a.eligible = prof.ok;
        a.matchNotes = prof.notes;
        a.boost = prof.boost;
        a.levelText = levelText(a);
        a.fiveEduText = fiveEduText(a);
        const ai = await aiJudge(a);
        if (ai) {
          a.ai = ai;
          if (ai.isLongTerm) a.longTermReasons.push('AI：' + (ai.longTermReason || '判定为长期活动'));
          if (typeof ai.eligible === 'boolean' && ai.eligible === false) {
            a.eligible = false;
            a.matchNotes.push('AI：' + (ai.eligibleReason || '可能无法报名'));
          }
        }
        a.isLongTerm = a.longTermReasons.length > 0;
        const dropReasons = [];
        if (cfg.filterLongTerm && a.isLongTerm) dropReasons.push(a.longTermReasons.join('；'));
        if (cfg.dropIneligible && !a.eligible) dropReasons.push(a.matchNotes.join('；'));
        if (cfg.onlyOpen && a.applyClosed) dropReasons.push('报名已截止');
        if (cfg.hideFull && a.full) dropReasons.push('名额已满（' + (a.joined || 0) + ' / ' + a.limit + '）');
        a.dropped = dropReasons.length > 0;
        a.dropReason = dropReasons.join('；');
        a.score = (a.boost || 0) * 10 + (a.ai && a.ai.priority ? Number(a.ai.priority) : 0) * 5
          + (a.levelText.indexOf('校级') === 0 ? 3 : 0);
        a.foundAt = Date.now();
        results.push(a);
        seen[id] = Date.now();
      }

      store.set(K.seen, seen);
      pruneSeen();
      diag.skippedEnded = skippedEnded;

      const kept = results.filter((a) => !a.dropped).sort(sortKept);
      const dropped = results.filter((a) => a.dropped);
      if (kept.length) {
        items = kept.concat(items).slice(0, 200);
        store.set(K.items, items);
      }
      invalidateConflictCache();
      if (dropped.length) {
        filtered = dropped.concat(filtered).slice(0, 200);
        store.set(K.filtered, filtered);
      }

      const open = kept.filter((a) => !a.full);
      const shouldNotify = results.length && (cfg.notifyFirstRun || !firstRun) && open.length > 0;
      diag.error = '';
      diag.alertCount = shouldNotify ? open.length : 0;
      store.set(K.diag, diag);
      lastError = '';

      if (shouldNotify) {
        notify(open);
      }
      if (cfg.conflictAlert) {
        const pairs = findConflicts(allItems());
        const keys = new Set(pairs.map((p) => conflictKey(p.a, p.b)));
        if (knownConflictKeys === null) knownConflictKeys = keys;
        else {
          const fresh = pairs.filter((p) => !knownConflictKeys.has(conflictKey(p.a, p.b)));
          knownConflictKeys = keys;
          if (fresh.length) alertConflicts(fresh);
        }
      }
      if (firstRun && results.length) {
        lastError = '首次运行：已把当前 ' + results.length + ' 条活动记为基线（其中 ' + open.length + ' 条可报名' +
          (kept.length - open.length ? '，另有 ' + (kept.length - open.length) + ' 条已报满（置灰显示）' : '') + '），后续只提醒新增。';
      }
    } catch (e) {
      lastError = String(e && e.message ? e.message : e);
      diag = Object.assign({}, diag, { at: Date.now(), error: lastError });
      store.set(K.diag, diag);
      if (manual) alert('检查失败：' + lastError);
    } finally {
      checking = false;
      renderCountdown();
      renderAll();
    }
  }

  // 统一的桌面通知出口：ScriptCat / Tampermonkey 走 GM_notification（常驻 + 高亮 + 系统提示音），
  // 不支持时退回浏览器 Notification。点击通知直接打开活动中心。
  function pushNotification(title, text) {
    const onClick = () => { window.open(centerUrl, '_blank'); };
    try {
      if (typeof GM_notification === 'function') {
        GM_notification({
          title,
          text,
          timeout: 0,          // 0 = 不自动消失，直到用户点击或关闭
          highlight: true,     // 闪烁高亮窗口
          silent: false,       // 允许 Windows 播放通知提示音
          onclick: onClick
        });
        return;
      }
    } catch (e) { /* ignore */ }
    try {
      if (window.Notification) {
        if (Notification.permission === 'granted') {
          const n = new Notification(title, { body: text, requireInteraction: true, tag: 'sscm-alert' });
          n.onclick = () => { onClick(); n.close(); };
        } else {
          Notification.requestPermission().then((p) => {
            if (p === 'granted') { const n = new Notification(title, { body: text, requireInteraction: true }); n.onclick = onClick; }
          });
        }
      }
    } catch (e) { /* ignore */ }
  }

  function notify(list) {
    if (!cfg.notify || inQuiet()) return;
    const title = '🔔 二课新活动 ' + list.length + ' 条';
    const text = list.slice(0, 5).map((a) => '[' + a.levelText + '] ' + shortText(a.title, 26)).join('\n') +
      (list.length > 5 ? '\n…另有 ' + (list.length - 5) + ' 条' : '');
    pushNotification(title, text);
    showAlertToast(list);
  }

  function notifyTest() {
    pushNotification('🔔 二课监测 · 测试通知', '桌面提醒可用！\n发现符合条件的新活动时会常驻弹出，点这里直达活动中心。');
    showAlertToast([
      { title: '这是一条测试提醒：发现新活动时会这样弹出来', levelText: '校级', actStart: Date.now() + 86400000, place: '嘉善校区' }
    ], true);
  }

  // 全站常驻弹窗：不依赖 Windows 通知权限，任何网页上都能直接看到提醒
  function showAlertToast(list, isTest) {
    const old = document.getElementById('sscm-toast');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = 'sscm-toast';
    const rows = list.slice(0, 5).map((a) =>
      '<div class="row"><b>' + esc(a.levelText || '') + '</b> ' + esc(shortText(a.title, 40)) +
      (a.actStart ? '<span>' + esc(fmtShort(a.actStart)) + '</span>' : '') + '</div>'
    ).join('') + (list.length > 5 ? '<div class="more">…另有 ' + (list.length - 5) + ' 条</div>' : '');
    showAlertToastHtml(isTest ? '🔔 二课监测 · 测试提醒' : '🔔 二课新活动 ' + list.length + ' 条',
      rows, '打开活动中心', () => window.open(centerUrl, '_blank'));
  }

  function showAlertToastHtml(title, rows, goLabel, onGo, onOk) {
    const old = document.getElementById('sscm-toast');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = 'sscm-toast';
    if (document.getElementById('sscm-countdown')) el.classList.add('shift');
    el.innerHTML = '<div class="hd"><b>' + esc(title) +
      '</b><span id="sscm-toast-x">✕</span></div><div class="lst">' + rows + '</div>' +
      '<div class="ft"><button id="sscm-toast-go">' + esc(goLabel) + '</button><button id="sscm-toast-ok">知道了</button></div>';
    (document.body || document.documentElement).appendChild(el);
    el.querySelector('#sscm-toast-x').onclick = el.querySelector('#sscm-toast-ok').onclick = () => el.remove();
    el.querySelector('#sscm-toast-go').onclick = () => { if (onGo) onGo(); el.remove(); };
  }

  // 新出现的时间冲突：桌面通知 + 全站弹窗，列出双方级别与五育学时
  function alertConflicts(pairs) {
    if (!cfg.notify || !pairs.length || inQuiet()) return;
    const title = '⚠ 二课时间冲突 ' + pairs.length + ' 组';
    const text = pairs.slice(0, 4).map((p) =>
      shortText(p.a.title, 20) + '（' + levelOf(p.a) + ' · ' + eduScoreOf(p.a) + '）↔ ' +
      shortText(p.b.title, 20) + '（' + levelOf(p.b) + ' · ' + eduScoreOf(p.b) + '）').join('\n') +
      (pairs.length > 4 ? '\n…另有 ' + (pairs.length - 4) + ' 组' : '');
    pushNotification(title, text);
    const rows = pairs.slice(0, 5).map((p) =>
      '<div class="row"><b>⚠ 冲突</b> ' + esc(shortText(p.a.title, 22)) + ' ↔ ' + esc(shortText(p.b.title, 22)) +
      '<span>' + esc(levelOf(p.a) + ' · ' + eduScoreOf(p.a)) + ' ｜ ' +
      esc(levelOf(p.b) + ' · ' + eduScoreOf(p.b)) + ' · ' + esc(fmtRange(p.start, p.end)) + '</span></div>'
    ).join('') + (pairs.length > 5 ? '<div class="more">…另有 ' + (pairs.length - 5) + ' 组</div>' : '');
    showAlertToastHtml(title, rows, '查看冲突详情', () => {
      tab = 'conflict';
      if (panel) {
        panel.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'conflict'));
        openPanel();
      } else window.open(centerUrl, '_blank');
    });
  }

  function conflictPartners() {
    if (cpCache) return cpCache;
    const map = new Map();
    findConflicts(allItems()).forEach((p) => {
      if (!map.has(p.a.id)) map.set(p.a.id, []);
      if (!map.has(p.b.id)) map.set(p.b.id, []);
      map.get(p.a.id).push(p.b);
      map.get(p.b.id).push(p.a);
    });
    const rank = (a) => (a.full ? 2 : 0) + LEVEL_RANK(a);
    map.forEach((list) => list.sort((x, y) => rank(x) - rank(y)));
    cpCache = map;
    return map;
  }
  let cpCache = null;
  const invalidateConflictCache = () => { cpCache = null; };

  // 右下角闪动倒计时：每秒刷新倒计时文字，集合变化时才重建 DOM
  function renderCountdown() {
    let el = document.getElementById('sscm-countdown');
    const toast = document.getElementById('sscm-toast');
    const hide = () => { if (el) el.remove(); if (toast) toast.classList.remove('shift'); };
    if (!cfg.countdownAlert) { hide(); return; }
    const now = Date.now();
    const lead = Math.max(1, Number(cfg.countdownMin) || 15) * 60000;
    const beforeDemo = demoItems.length;
    demoItems = demoItems.filter((a) => { const e = toDate(a.actEnd); return e && e.getTime() > now; });
    if (demoItems.length !== beforeDemo) invalidateConflictCache();
    const soon = upcomingSoon();
    if (!soon.length) { hide(); return; }
    const partners = conflictPartners();
    const quiet = inQuiet();
    const sig = soon.map((a) => a.id + ':' + (partners.get(a.id) || []).map((p) => p.id).join(',')).join('|') + '#q' + (quiet ? 1 : 0);
    if (sig === cdDismissedSig) { hide(); return; }
    if (toast) toast.classList.add('shift');
    if (!el || el.dataset.sig !== sig) {
      const box = el || document.createElement('div');
      box.id = 'sscm-countdown';
      box.dataset.sig = sig;
      box.classList.toggle('quiet', quiet);
      const rows = soon.map((a) => {
        const lv = levelOf(a);
        const ps = cfg.conflictAlert ? (partners.get(a.id) || []) : [];
        const conflictHtml = ps.length
          ? '<span class="conflict">⚠ 与《' + esc(shortText(ps[0].title, 22)) + '》时间冲突（' +
            esc(levelOf(ps[0])) + ' · ' + esc(eduScoreOf(ps[0])) + '）' +
            (ps.length > 1 ? ' 等 ' + ps.length + ' 项' : '') + '</span>'
          : '';
        return '<div class="row" data-id="' + esc(a.id) + '">' +
          '<div class="r1"><span class="lv' + (/校级/.test(lv) ? ' lv-school' : '') + '">' + esc(lv) + '</span>' +
          '<b>' + esc(a.title || '(无标题)') + '</b>' +
          '<span class="cd-time" data-start="' + esc(toDate(a.actStart).getTime()) + '"></span></div>' +
          '<div class="r2">' + esc(fmtShort(a.actStart)) + ' 开始 · ' + esc(eduScoreOf(a)) + '</div>' +
          (applyEndHint(a, now, lead)) +
          conflictHtml + '</div>';
      }).join('');
      box.innerHTML = '<div class="hd"><b>⏰ 即将开始 · 倒计时</b>' +
        (quiet ? '<span class="q-tag">🌙 免打扰</span>' : '') + '<span id="sscm-cd-x">✕</span></div>' +
        '<div class="lst">' + rows + '</div>' +
        '<div class="ft"><button id="sscm-cd-go">打开活动中心</button><button id="sscm-cd-ok">收起</button></div>';
      if (!el) (document.body || document.documentElement).appendChild(box);
      box.querySelector('#sscm-cd-x').onclick = box.querySelector('#sscm-cd-ok').onclick = () => {
        cdDismissedSig = box.dataset.sig;
        box.remove();
        const t = document.getElementById('sscm-toast');
        if (t) t.classList.remove('shift');
      };
      box.querySelector('#sscm-cd-go').onclick = () => window.open(centerUrl, '_blank');
      el = box;
    }
    el.querySelectorAll('.cd-time').forEach((n) => {
      n.textContent = fmtCountdown(Number(n.dataset.start) - Date.now());
    });
    el.querySelectorAll('.apply-soon').forEach((n) => {
      n.textContent = '⏳ 报名 ' + fmtCountdown(Number(n.dataset.end) - Date.now()) + ' 截止';
    });
  }

  // 报名即将截止（尚未报满/截止）时给出提示
  function applyEndHint(a, now, lead) {
    if (a.full || a.applyClosed) return '';
    const e = toDate(a.applyEnd);
    if (!e || e.getTime() < now || e.getTime() > now + lead) return '';
    return '<span class="apply-soon" data-end="' + e.getTime() + '"></span>';
  }

  function startCountdownLoop() {
    if (cdTimer) clearInterval(cdTimer);
    renderCountdown();
    cdTimer = setInterval(renderCountdown, 1000);
  }

  // 已报满的排到最后，其余按推荐分排序
  function sortKept(x, y) {
    const fx = x.full ? 1 : 0;
    const fy = y.full ? 1 : 0;
    if (fx !== fy) return fx - fy;
    return (y.score || 0) - (x.score || 0);
  }

  function schedule() {
    if (timer) clearInterval(timer);
    const sec = Math.max(30, Number(cfg.intervalSec) || 120);
    timer = setInterval(() => { checkNow(false); }, sec * 1000);
  }

  // ---------------------------------------------------------------- 界面
  let panel = null;
  let tab = 'new';

  function injectCss() {
    const old = document.getElementById('sscm-css');
    if (old) old.remove();
    const st = document.createElement('style');
    st.id = 'sscm-css';
    st.textContent = `
#sscm-btn{position:fixed;right:20px;bottom:20px;z-index:2147483000;display:flex;align-items:center;gap:8px;background:#16181d;color:#fff;border:none;border-radius:999px;
 padding:10px 16px;font-size:13px;font-weight:500;cursor:pointer;box-shadow:0 8px 24px rgba(15,23,42,.28);font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;transition:transform .15s,box-shadow .15s}
#sscm-btn:hover{transform:translateY(-1px);box-shadow:0 12px 28px rgba(15,23,42,.34)}
#sscm-btn .dot{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;border-radius:999px;background:#3b5bfd;color:#fff;font-size:11px;font-weight:600;padding:0 6px}
#sscm-btn .dot.zero{display:none}

#sscm-panel{--bg:#fff;--sub:#f6f7f9;--text:#16181d;--t2:#5b6270;--t3:#8b93a1;--line:#eceef2;--acc:#3b5bfd;--acc-s:#eef1ff;--ok:#0f9d58;--ok-s:#e9f8ef;--warn:#b45309;--warn-s:#fff4e5;
 --sh:0 24px 64px rgba(15,23,42,.2),0 2px 10px rgba(15,23,42,.08);
 position:fixed;right:20px;bottom:72px;width:404px;max-height:78vh;z-index:2147483000;background:var(--bg);border-radius:16px;box-shadow:var(--sh);display:none;flex-direction:column;
 font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-size:13px;color:var(--text);overflow:hidden}
@media (prefers-color-scheme:dark){#sscm-panel{--bg:#15171c;--sub:#1e2128;--text:#e9ebef;--t2:#a3aab7;--t3:#767e8c;--line:#282c35;--acc:#8090ff;--acc-s:#22273f;--ok:#3ddc84;--ok-s:#16301f;--warn:#f0a04b;--warn-s:#33261a;--sh:0 24px 64px rgba(0,0,0,.55)}}
#sscm-panel.open{display:flex}
#sscm-panel header{padding:14px 16px 10px;display:flex;align-items:center;justify-content:space-between}
#sscm-panel header b{font-size:15px;font-weight:650;letter-spacing:.2px}
#sscm-panel header i{font-style:normal;font-size:11px;color:var(--t3);margin-left:8px}
#sscm-panel #sscm-close{cursor:pointer;color:var(--t3);width:26px;height:26px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:13px}
#sscm-panel #sscm-close:hover{background:var(--sub);color:var(--text)}
#sscm-panel .tabs{display:flex;gap:2px;margin:0 16px 12px;padding:3px;background:var(--sub);border-radius:10px}
#sscm-panel .tabs button{flex:1;border:none;background:none;padding:6px 4px;border-radius:8px;cursor:pointer;font-size:12px;color:var(--t2);font-family:inherit;transition:background .15s,color .15s}
#sscm-panel .tabs button:hover{color:var(--text)}
#sscm-panel .tabs button.on{background:var(--bg);color:var(--acc);font-weight:600;box-shadow:0 1px 3px rgba(15,23,42,.12)}
#sscm-panel .body{padding:0 16px 16px;overflow:auto;flex:1}
#sscm-panel .body::-webkit-scrollbar{width:6px}
#sscm-panel .body::-webkit-scrollbar-thumb{background:var(--line);border-radius:3px}

#sscm-panel .meta-bar{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;font-size:11px;color:var(--t3);margin-bottom:12px}
#sscm-panel .meta-bar .p{display:inline-flex;align-items:center;gap:5px}
#sscm-panel .meta-bar .p::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--t3)}
#sscm-panel .meta-bar .p.ok::before{background:var(--ok)}
#sscm-panel .meta-bar .p.bad::before{background:var(--warn)}
#sscm-panel .note{font-size:12px;line-height:1.6;color:var(--t2);background:var(--sub);border-radius:10px;padding:8px 10px;margin-bottom:10px}
#sscm-panel .note.warn{color:var(--warn);background:var(--warn-s)}
#sscm-panel .note button{margin-left:8px;border:1px solid var(--line);background:var(--bg);color:var(--acc);border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer;font-family:inherit}

#sscm-panel .sec{display:flex;align-items:baseline;justify-content:space-between;margin:14px 0 8px}
#sscm-panel .sec b{font-size:13px;color:var(--text);font-weight:650}
#sscm-panel .sec span{font-size:11px;color:var(--t3)}
#sscm-panel .sec.muted b{color:var(--t3);font-weight:600}

#sscm-panel .btns{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px}
#sscm-panel .btns button{border:1px solid var(--line);background:var(--bg);color:var(--t2);border-radius:8px;padding:5px 10px;cursor:pointer;font-size:12px;font-family:inherit;transition:border-color .15s,color .15s}
#sscm-panel .btns button:hover{border-color:var(--acc);color:var(--acc)}
#sscm-panel .btns button.primary{background:var(--acc);border-color:var(--acc);color:#fff}
#sscm-panel .btns button.primary:hover{opacity:.92;color:#fff}

#sscm-panel .card{border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:8px;transition:border-color .15s,box-shadow .15s}
#sscm-panel .card:hover{border-color:var(--acc);box-shadow:0 4px 14px rgba(15,23,42,.06)}
#sscm-panel .card .top{display:flex;align-items:center;gap:6px;margin-bottom:8px;flex-wrap:wrap}
#sscm-panel .card .quota{margin-left:auto;font-size:11px;color:var(--t3);font-variant-numeric:tabular-nums}
#sscm-panel .card h4{margin:0 0 6px;font-size:14px;font-weight:600;line-height:1.45}
#sscm-panel .card h4 a{color:var(--text);text-decoration:none}
#sscm-panel .card h4 a:hover{color:var(--acc)}
#sscm-panel .chip{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:11px;background:var(--sub);color:var(--t2);white-space:nowrap}
#sscm-panel .chip.lv{background:var(--acc-s);color:var(--acc);font-weight:600}
#sscm-panel .chip.ok{background:var(--ok-s);color:var(--ok)}
#sscm-panel .chip.no{background:var(--warn-s);color:var(--warn)}
#sscm-panel .line{font-size:12px;color:var(--t2);line-height:1.7}
#sscm-panel .line.sub{color:var(--t3)}
#sscm-panel .bar{height:3px;border-radius:2px;background:var(--sub);margin:9px 0 0;overflow:hidden}
#sscm-panel .bar i{display:block;height:100%;background:var(--acc);border-radius:2px}
#sscm-panel .card.dim .bar i{background:var(--t3)}
#sscm-panel .ai{margin:9px 0 0;font-size:12px;line-height:1.6;color:var(--t2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
#sscm-panel details{margin-top:8px}
#sscm-panel summary{cursor:pointer;font-size:11px;color:var(--t3);list-style:none;user-select:none}
#sscm-panel summary::-webkit-details-marker{display:none}
#sscm-panel summary::after{content:" ▾"}
#sscm-panel details[open] summary::after{content:" ▴"}
#sscm-panel summary:hover{color:var(--acc)}
#sscm-panel .kv{margin-top:6px;font-size:12px;line-height:1.75;color:var(--t2)}
#sscm-panel .kv div{display:flex;gap:8px}
#sscm-panel .kv b{color:var(--t3);font-weight:500;flex:none;min-width:56px}
#sscm-panel .card.dim{opacity:.55;filter:grayscale(1)}
#sscm-panel .card.dim h4 a{color:var(--t2)}
#sscm-panel .card.dim:hover{border-color:var(--line);box-shadow:none}

#sscm-panel .row{display:flex;align-items:center;gap:10px;margin:8px 0}
#sscm-panel .row label{width:96px;color:var(--t2);flex:none;font-size:12px}
#sscm-panel .row label.wide{width:auto;display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--text)}
#sscm-panel input[type=text],#sscm-panel input[type=password],#sscm-panel input[type=number],#sscm-panel textarea{
 flex:1;border:1px solid var(--line);background:var(--bg);color:var(--text);border-radius:8px;padding:6px 9px;font-size:12px;font-family:inherit;outline:none}
#sscm-panel input:focus,#sscm-panel textarea:focus{border-color:var(--acc)}
#sscm-panel textarea{min-height:52px;resize:vertical}
#sscm-panel input[type=checkbox]{accent-color:var(--acc);width:15px;height:15px;margin:0}
#sscm-panel pre{background:var(--sub);color:var(--t2);padding:10px;border-radius:10px;overflow:auto;font-size:11px;line-height:1.55;max-height:280px;margin:0}
#sscm-panel .empty{color:var(--t3);text-align:center;padding:34px 0;font-size:12px;line-height:1.9}

#sscm-mini{position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;align-items:center;gap:6px;
  background:#16181d;color:#fff;border:none;border-radius:999px;padding:8px 12px;cursor:pointer;font:600 12px/1 system-ui,sans-serif;
  box-shadow:0 6px 22px rgba(15,23,42,.3)}
#sscm-mini:hover{transform:translateY(-1px)}
#sscm-mini .dot{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;border-radius:999px;
  background:#3b5bfd;color:#fff;font-size:11px;padding:0 6px}
#sscm-mini .dot.hot{background:#ef4444;animation:sscm-pulse 1.6s ease-in-out infinite}
#sscm-mini .dot.zero{display:none}
@keyframes sscm-pulse{0%,100%{box-shadow:0 0 0 0 rgba(239,68,68,.6)}50%{box-shadow:0 0 0 7px rgba(239,68,68,0)}}

#sscm-toast{position:fixed;right:16px;bottom:64px;z-index:2147483001;width:340px;max-width:calc(100vw - 32px);
  max-height:60vh;overflow:auto;background:#16181d;color:#fff;border:1px solid rgba(255,255,255,.16);
  border-top:3px solid #ef4444;border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.45);
  padding:12px 14px;font:12px/1.5 system-ui,sans-serif}
#sscm-toast .hd{display:flex;align-items:center;justify-content:space-between;font-size:14px;margin-bottom:8px}
#sscm-toast .hd span{cursor:pointer;color:#94a3b8;padding:0 4px}
#sscm-toast .hd span:hover{color:#fff}
#sscm-toast .row{padding:6px 0;border-top:1px solid rgba(255,255,255,.08)}
#sscm-toast .row b{color:#93c5fd;font-weight:600;margin-right:4px}
#sscm-toast .row span{display:block;color:#94a3b8;font-size:11px;margin-top:2px}
#sscm-toast .more{color:#94a3b8;padding:4px 0}
#sscm-toast .ft{display:flex;gap:8px;margin-top:10px}
#sscm-toast .ft button{flex:1;border:1px solid rgba(255,255,255,.2);background:transparent;color:#e2e8f0;
  border-radius:8px;padding:7px 10px;cursor:pointer;font:600 12px/1 system-ui,sans-serif}
#sscm-toast .ft button:first-child{background:#3b5bfd;border-color:#3b5bfd;color:#fff}
#sscm-toast .ft button:hover{opacity:.9}
#sscm-toast.shift{right:368px}

/* 临近开始：右下角闪动倒计时卡片 */
#sscm-countdown{position:fixed;right:16px;bottom:64px;z-index:2147483002;width:360px;max-width:calc(100vw - 32px);
  max-height:70vh;overflow:auto;background:#1b1214;color:#fff;border:2px solid #f97316;border-radius:14px;
  padding:12px 14px;font:12px/1.5 system-ui,sans-serif;animation:sscm-flash 1.1s ease-in-out infinite}
body.sscm-panel-open #sscm-countdown{top:16px;bottom:auto;right:440px}
@media (max-width:900px){body.sscm-panel-open #sscm-countdown{right:16px;max-width:calc(100vw - 32px)}body.sscm-panel-open #sscm-panel{max-height:52vh}}
#sscm-countdown.quiet{animation:none;border-color:#64748b;box-shadow:0 18px 50px rgba(0,0,0,.45)}
#sscm-countdown .q-tag{font-size:11px;color:#94a3b8;margin-left:auto;margin-right:6px}
#sscm-countdown .apply-soon{display:block;margin-top:4px;color:#fde68a;font-size:11px}
@keyframes sscm-flash{0%,100%{border-color:#f97316;box-shadow:0 0 0 0 rgba(249,115,22,.6),0 18px 50px rgba(0,0,0,.45)}
  50%{border-color:#ef4444;box-shadow:0 0 0 8px rgba(239,68,68,0),0 18px 50px rgba(0,0,0,.45)}}
#sscm-countdown .hd{display:flex;align-items:center;justify-content:space-between;font-size:14px;margin-bottom:8px;color:#fde68a}
#sscm-countdown .hd span{cursor:pointer;color:#94a3b8;padding:0 4px}
#sscm-countdown .row{padding:8px 0;border-top:1px solid rgba(255,255,255,.1)}
#sscm-countdown .r1{display:flex;align-items:center;gap:6px}
#sscm-countdown .r1 .lv{background:#3b5bfd;color:#fff;border-radius:5px;padding:1px 6px;font-size:10px;flex:none}
#sscm-countdown .r1 .lv.lv-school{background:#e11d48}
#sscm-countdown .r1 b{flex:1;min-width:0;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#sscm-countdown .cd-time{font:700 17px/1 ui-monospace,Consolas,monospace;color:#fbbf24;flex:none}
#sscm-countdown .r2{color:#cbd5e1;font-size:11px;margin-top:3px}
#sscm-countdown .conflict{display:block;margin-top:4px;color:#fecaca;background:rgba(239,68,68,.16);
  border-radius:6px;padding:3px 6px;font-size:11px}
#sscm-countdown .ft{display:flex;gap:8px;margin-top:10px}
#sscm-countdown .ft button{flex:1;border:1px solid rgba(255,255,255,.22);background:transparent;color:#e2e8f0;
  border-radius:8px;padding:7px 10px;cursor:pointer;font:600 12px/1 system-ui,sans-serif}
#sscm-countdown .ft button:first-child{background:#f97316;border-color:#f97316;color:#fff}
#sscm-panel .chip.conflict-chip{background:rgba(239,68,68,.16);color:#fca5a5;border-color:rgba(239,68,68,.35)}
#sscm-panel .conflict-pair{border:1px solid rgba(239,68,68,.4);background:rgba(239,68,68,.07);
  border-radius:10px;padding:10px 12px;margin:10px 0}
#sscm-panel .conflict-pair .hh{color:#fca5a5;font-weight:700;font-size:12px;margin-bottom:6px}
#sscm-panel .conflict-pair .side{padding:6px 0;border-top:1px dashed rgba(255,255,255,.1)}
#sscm-panel .conflict-pair .side b{color:var(--text)}
#sscm-panel .conflict-pair .side .edu{color:#93c5fd;font-size:11px;display:block;margin-top:2px}
#sscm-panel .meta-bar .p.link{cursor:pointer;color:#fca5a5;border-color:rgba(239,68,68,.4)}
#sscm-panel .star-btn{border:none;background:transparent;color:var(--t3);cursor:pointer;font-size:15px;line-height:1;padding:0 3px}
#sscm-panel .star-btn:hover{color:#f59e0b}
#sscm-panel .star-btn.on{color:#f59e0b}
#sscm-panel .plan-stat{display:flex;align-items:center;gap:10px;margin:6px 0}
#sscm-panel .plan-stat .nm{width:32px;flex:none;font-size:12px;color:var(--text);font-weight:600}
#sscm-panel .plan-stat .track{flex:1;height:7px;border-radius:4px;background:var(--sub);overflow:hidden}
#sscm-panel .plan-stat .track i{display:block;height:100%;background:linear-gradient(90deg,#3b5bfd,#f59e0b);border-radius:4px}
#sscm-panel .plan-stat .val{width:96px;flex:none;text-align:right;font-size:11px;color:var(--t2);font-variant-numeric:tabular-nums}
#sscm-panel .plan-row{border:1px solid var(--line);border-radius:10px;padding:9px 10px;margin-bottom:7px;display:flex;align-items:flex-start;gap:6px}
#sscm-panel .plan-row .main{flex:1;min-width:0}
#sscm-panel .plan-row .main b{display:block;font-size:12px;line-height:1.45;color:var(--text)}
#sscm-panel .plan-row .main b a{color:inherit;text-decoration:none}
#sscm-panel .plan-row .main b a:hover{color:var(--acc)}
#sscm-panel .plan-row .sub{margin-top:3px;font-size:11px;color:var(--t3)}
#sscm-panel .plan-row .sub .warn{color:#fca5a5}
#sscm-panel .guide{border:1px solid var(--line);border-radius:12px;background:var(--sub);padding:10px 11px;margin-bottom:10px}
#sscm-panel .guide .gh{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--text);font-weight:700}
#sscm-panel .guide .gh .gp{margin-left:auto;font-size:11px;color:var(--t3);font-weight:500}
#sscm-panel .guide .gs{list-style:none;margin:8px 0;padding:0}
#sscm-panel .guide .gs li{display:flex;align-items:flex-start;gap:7px;font-size:12px;color:var(--t2);line-height:1.5;margin:6px 0}
#sscm-panel .guide .gs li .gchk{flex:none;width:16px;height:16px;border-radius:50%;border:1px solid var(--t3);font-size:10px;line-height:14px;text-align:center;color:var(--t3);margin-top:1px}
#sscm-panel .guide .gs li.done .gchk{background:var(--ok);border-color:var(--ok);color:#fff}
#sscm-panel .guide .gs li.done{color:var(--t2)}
#sscm-panel .guide .gs li b{color:var(--text)}
#sscm-panel .guide .gs li .gbtn{margin-left:auto;flex:none;border:1px solid var(--line);background:var(--bg);border-radius:6px;color:var(--acc);font-size:11px;padding:2px 7px;cursor:pointer}
#sscm-panel .guide .gs li .gbtn:hover{border-color:var(--acc)}
#sscm-panel .guide .gfoot{display:flex;align-items:center;gap:6px;margin-top:8px}
#sscm-panel .guide .gfoot .gdismiss{margin-left:auto;border:none;background:transparent;color:var(--t3);font-size:11px;cursor:pointer}
#sscm-panel .guide .gfoot .gdismiss:hover{color:var(--text)}
#sscm-panel .guide-hl{border:1px solid #f59e0b !important;border-radius:10px;padding:6px 8px;background:rgba(245,158,11,.09)}
`;
    document.head.appendChild(st);
  }

  function buildUi() {
    if (panel) return;
    injectCss();
    if (!ON_SITE) {
      const mini = document.createElement('button');
      mini.id = 'sscm-mini';
      mini.innerHTML = '二课监测<span class="dot zero" id="sscm-mini-dot">0</span>';
      mini.title = '后台监测杉达二课新活动，点击查看活动中心';
      mini.onclick = () => window.open(centerUrl, '_blank');
      (document.body || document.documentElement).appendChild(mini);
      return;
    }
    const btn = document.createElement('button');
    btn.id = 'sscm-btn';
    btn.innerHTML = '二课监测<span class="dot" id="sscm-dot">0</span>';
    btn.onclick = () => { panel.classList.contains('open') ? closePanel() : openPanel(); };
    document.body.appendChild(btn);

    panel = document.createElement('div');
    panel.id = 'sscm-panel';
    panel.innerHTML = `
      <header><div><b>二课监测</b><i>杉达 · 活动中心</i></div><span id="sscm-close">✕</span></header>
      <div class="tabs">
        <button data-tab="new" class="on">新增活动</button>
        <button data-tab="conflict">时间冲突</button>
        <button data-tab="plan">我的规划</button>
        <button data-tab="filtered">已过滤</button>
        <button data-tab="settings">设置</button>
        <button data-tab="diag">诊断</button>
      </div>
      <div class="body" id="sscm-body"></div>`;
    document.body.appendChild(panel);
    panel.querySelector('#sscm-close').onclick = closePanel;
    panel.querySelectorAll('.tabs button').forEach((b) => {
      b.onclick = () => {
        tab = b.dataset.tab;
        panel.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
        renderAll();
      };
    });
    renderAll();
  }

  function openPanel() { if (panel) { panel.classList.add('open'); document.body.classList.add('sscm-panel-open'); renderAll(); } }
  function closePanel() { if (panel) { panel.classList.remove('open'); document.body.classList.remove('sscm-panel-open'); } }

  function statusHtml() {
    const hasToken = !!(tokenInfo && tokenInfo.token);
    const last = diag && diag.at ? new Date(diag.at) : null;
    const hm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const parts = [
      '<span class="p ' + (hasToken ? 'ok' : 'bad') + '">' + (hasToken ? '已登录' : '未登录') + '</span>',
      '<span class="p">' + (last ? hm(last) + ' 更新' : '尚未检查') + (checking ? '…' : '') + '</span>',
      '<span class="p">' + (cfg.aiEnabled && cfg.apiKey ? 'AI ' + esc(cfg.model) : '仅规则') + '</span>',
      '<span class="p">每 ' + esc(cfg.intervalSec) + ' 秒</span>'
    ];
    if (cfg.conflictAlert) {
      const n = findConflicts(allItems()).length;
      if (n) parts.push('<span class="p link" id="sscm-conflict-link">⚠ ' + n + ' 组时间冲突</span>');
    }
    if (inQuiet()) parts.push('<span class="p">🌙 免打扰中</span>');
    let html = '<div class="meta-bar">' + parts.join('') + '</div>';
    if (lastError) html += '<div class="note">' + esc(lastError) + '</div>';
    return html;
  }

  // 平台偶尔返回「2嘉善校区」这种 id+名称拼接，去掉每段开头的数字（年级如 2026级 不处理）
  function cleanRegions(text) {
    return String(text || '').replace(/(^|、)[0-9]{1,2}(?=[\u4e00-\u9fa5])/g, '$1');
  }

  function cardHtml(a) {
    const chips = [];
    chips.push('<span class="chip lv">' + esc(levelOf(a)) + '</span>');
    if (eduOf(a) !== '未标注') chips.push('<span class="chip">' + esc(eduOf(a)) + '</span>');
    if (a.hourRule) chips.push('<span class="chip ok">' + esc(shortText(a.hourRule, 12)) + '</span>');
    if (cfg.conflictAlert && conflictPartners().has(a.id)) chips.push('<span class="chip conflict-chip">⚠ 时间冲突</span>');
    if (a.full) chips.push('<span class="chip no">已报满</span>');
    if (a.applyClosed) chips.push('<span class="chip no">报名截止</span>');
    else if (a.applyNotStarted) chips.push('<span class="chip">未开始</span>');
    if (!a.eligible) chips.push('<span class="chip no">可能报不了</span>');
    else if (a.boost >= 3) chips.push('<span class="chip ok">与你相关</span>');
    if (a.ai && a.ai.priority) chips.push('<span class="chip">★ ' + esc(a.ai.priority) + '</span>');
    const starred = isStarred(a.id);
    if (starred) chips.push('<span class="chip ok">★ 已收藏</span>');

    const limit = Number(a.limit) > 0 ? Number(a.limit) : 0;
    const joined = Number(a.joined) || 0;
    const quota = limit ? joined + '/' + limit : joined + ' 人';
    const pct = limit ? Math.min(100, Math.round(joined / limit * 100)) : 0;

    const applyLine = a.applyStart
      ? '报名 ' + esc(fmtShort(a.applyStart)) + ' 起' + (a.applyEnd ? ' · 止 ' + esc(fmtShort(a.applyEnd)) : '')
      : '';
    const line2 = [applyLine, a.dept ? esc(a.dept) : ''].filter(Boolean).join(' · ');

    const kv = [];
    if (a.typeName) kv.push(['类型', a.typeName]);
    if (a.regionsText) kv.push(['范围', cleanRegions(a.regionsText)]);
    kv.push(['名额', quota + (a.full ? '（已满）' : '')]);
    if (a.matchNotes && a.matchNotes.length) kv.push(['匹配', a.matchNotes.join('；')]);
    if (a.dropReason) kv.push(['过滤原因', a.dropReason]);
    if (a.ai) {
      if (a.ai.scoreText) kv.push(['加分', a.ai.scoreText]);
      if (a.ai.longTermReason) kv.push(['长期判定', a.ai.longTermReason]);
      if (a.ai.eligibleReason) kv.push(['可否报名', a.ai.eligibleReason]);
    }
    if (a.introduce) kv.push(['简介', shortText(a.introduce, 200)]);
    const kvHtml = kv.map((p) => '<div><b>' + esc(p[0]) + '</b><span>' + esc(p[1]) + '</span></div>').join('');

    const summary = a.ai && a.ai.summary ? a.ai.summary : (a.introduce ? shortText(a.introduce, 60) : '');

    return '<article class="card' + (a.full ? ' dim' : '') + '">' +
      '<div class="top">' + chips.join('') +
      '<span class="quota">' + esc(quota) + '</span>' +
      '<button class="star-btn' + (starred ? ' on' : '') + '" data-star="' + esc(a.id) + '" title="收藏到「我的规划」">' +
      (starred ? '★' : '☆') + '</button></div>' +
      '<h4><a href="' + esc(detailUrl(a.id)) + '" target="_blank">' + esc(a.title || '(无标题)') + '</a></h4>' +
      '<div class="line">' + esc(fmtRange(a.actStart, a.actEnd)) + (a.place ? ' · ' + esc(a.place) : '') + '</div>' +
      (line2 ? '<div class="line sub">' + line2 + '</div>' : '') +
      (limit ? '<div class="bar"><i style="width:' + pct + '%"></i></div>' : '') +
      (summary ? '<p class="ai">' + esc(summary) + '</p>' : '') +
      '<details data-id="' + esc(a.id) + '"><summary>详情</summary><div class="kv">' + kvHtml + '</div></details>' +
      '</article>';
  }

  function renderStatus() {
    const dot = document.getElementById('sscm-dot');
    // 角标只数还能报名的，已报满的不算
    const n = items.filter((a) => !a.full).length;
    if (dot) {
      dot.textContent = String(n);
      dot.classList.toggle('zero', n === 0);
    }
    const m = document.getElementById('sscm-mini-dot');
    if (m) {
      const c = Number(diag && diag.alertCount) || 0;
      m.textContent = String(c);
      m.classList.toggle('zero', c === 0);
      m.classList.toggle('hot', c > 0);
    }
  }

  // 记住哪些卡片的「详情」是展开的，轮询重绘后恢复，避免每 120 秒被折叠
  const openDetails = new Set();
  function bindDetails(body) {
    body.querySelectorAll('details[data-id]').forEach((d) => {
      const id = d.dataset.id;
      if (openDetails.has(id)) d.open = true;
      d.addEventListener('toggle', () => {
        if (d.open) openDetails.add(id);
        else openDetails.delete(id);
      });
    });
  }

  function bindStars(body) {
    body.querySelectorAll('[data-star]').forEach((b) => {
      b.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = String(b.dataset.star);
        const a = allItems().concat(stars).find((x) => String(x.id) === id);
        if (a) toggleStar(a);
      };
    });
  }

  function downloadText(filename, text) {
    try {
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { alert('导出失败：' + (e && e.message ? e.message : e)); }
  }

  const csvCell = (v) => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
  function exportPlanCsv() {
    const list = starredItems().slice().sort((x, y) =>
      (toDate(x.actStart) ? toDate(x.actStart).getTime() : Infinity) -
      (toDate(y.actStart) ? toDate(y.actStart).getTime() : Infinity));
    if (!list.length) { alert('还没有收藏活动，先点活动卡片右上角的 ☆ 收藏吧。'); return; }
    const partnerMap = conflictPartners();
    const rows = [['标题', '级别', '五育', '学时', '开始', '结束', '时间冲突', '详情链接'].map(csvCell).join(',')];
    list.forEach((a) => {
      const ps = partnerMap.get(a.id) || [];
      rows.push([
        a.title || '', levelOf(a), eduOf(a), hourOf(a),
        fmt(a.actStart), fmt(a.actEnd),
        ps.length ? '⚠ 与 ' + ps.map((p) => p.title).join(' / ') + ' 冲突' : '',
        detailUrl(a.id)
      ].map(csvCell).join(','));
    });
    downloadText('二课规划-' + new Date().toISOString().slice(0, 10) + '.csv', '\ufeff' + rows.join('\r\n'));
  }

  function exportConfig() {
    downloadText('sandau-secondclass-config.json',
      JSON.stringify({ version: 2.3, exportedAt: new Date().toISOString(), cfg, stars }, null, 2));
  }

  function importConfig(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const j = JSON.parse(String(reader.result || ''));
        if (!j || typeof j !== 'object' || (!j.cfg && !j.stars)) throw new Error('文件不是有效的备份 JSON');
        if (j.cfg && typeof j.cfg === 'object') {
          cfg = Object.assign({}, DEFAULTS, j.cfg);
          saveCfg();
        }
        if (Array.isArray(j.stars)) {
          stars = j.stars.filter((s) => s && s.id !== undefined && s.id !== null);
          saveStars();
        }
        onboard.saved = true;
        saveOnboard();
        invalidateConflictCache();
        schedule();
        startCountdownLoop();
        renderAll();
        alert('导入成功：配置与 ' + stars.length + ' 条收藏已恢复。');
      } catch (e) { alert('导入失败：' + (e && e.message ? e.message : e)); }
    };
    reader.readAsText(file, 'utf-8');
  }

  function planHtml() {
    const list = starredItems().slice().sort((x, y) =>
      (toDate(x.actStart) ? toDate(x.actStart).getTime() : Infinity) -
      (toDate(y.actStart) ? toDate(y.actStart).getTime() : Infinity));
    const totals = eduTotals(list);
    const goal = Math.max(0, Number(cfg.goalHours) || 0);
    const stat = EDU_CATS.map((c) => {
      const v = totals[c] || 0;
      const pct = goal ? Math.min(100, Math.round(v / goal * 100)) : 0;
      return '<div class="plan-stat"><span class="nm">' + c + '</span>' +
        '<span class="track"><i style="width:' + (goal ? pct : Math.min(100, v * 20)) + '%"></i></span>' +
        '<span class="val">' + fmtNum(v) + ' 学时' + (goal ? ' / ' + fmtNum(goal) : '') + '</span></div>';
    }).join('');
    const partners = conflictPartners();
    const rows = list.map((a) => {
      const ps = partners.get(a.id) || [];
      return '<div class="plan-row">' +
        '<button class="star-btn on" data-star="' + esc(a.id) + '" title="取消收藏">★</button>' +
        '<div class="main"><b><a href="' + esc(detailUrl(a.id)) + '" target="_blank">' +
        esc(a.title || '(无标题)') + '</a></b>' +
        '<div class="sub">' + esc(levelOf(a)) + ' · ' + esc(eduScoreOf(a)) + ' · ' + esc(fmtRange(a.actStart, a.actEnd)) + '</div>' +
        (ps.length ? '<div class="sub warn">⚠ 与《' + esc(shortText(ps[0].title, 24)) + '》时间冲突' +
          (ps.length > 1 ? ' 等 ' + ps.length + ' 项' : '') + '</div>' : '') +
        '</div></div>';
    }).join('');
    return statusHtml() +
      '<div class="sec"><b>五育学时统计</b><span>' + (goal ? '目标每类 ' + fmtNum(goal) + ' 学时' : '未设目标') + '</span></div>' +
      stat +
      '<div class="btns" style="margin-top:10px"><button id="sscm-plan-csv">导出 CSV</button>' +
      (list.length ? '<button id="sscm-plan-clear">清空收藏</button>' : '') + '</div>' +
      '<div class="sec"><b>已收藏 ' + list.length + '</b><span>按开始时间排序 · 仅保存在本机</span></div>' +
      (list.length ? rows : '<div class="empty">还没有收藏活动<br>在「新增活动」或「已过滤」里点卡片右上角 ☆ 收藏，即可在这里统计五育学时并导出清单</div>') +
      '<div class="note">多活动类别的学时按类别均分统计；星标与配置只存在你的浏览器本地，不会上传。</div>';
  }

  function renderAll() {
    invalidateConflictCache();
    renderStatus();
    if (!panel) return;
    const body = panel.querySelector('#sscm-body');
    if (!body) return;
    if (tab === 'new') {
      const needProfile = !cfg.campus || !cfg.college;
      const profileHint = needProfile
        ? (onboard.dismissed
          ? '<div class="note warn">未填「我的身份」（校区 / 学院），精准判断未生效。<button id="sscm-go-settings">去填写</button></div>'
          : '')
        : '';
      // 已报满的：默认置灰并单独成段；开了 hideFull 就直接不显示
      const shown = items.filter((a) => !(cfg.hideFull && a.full)).slice().sort(sortKept);
      const openList = shown.filter((a) => !a.full);
      const fullList = shown.filter((a) => a.full);
      const openHead = shown.length
        ? '<div class="sec"><b>可报名 ' + openList.length + '</b><span>' +
          (fullList.length ? '另有 ' + fullList.length + ' 条已报满' : '') + '</span></div>'
        : '';
      const fullHead = fullList.length
        ? '<div class="sec muted"><b>已报满 ' + fullList.length + '</b><span>置灰 · 无法报名</span></div>'
        : '';
      body.innerHTML = statusHtml() + profileHint +
        '<div class="btns"><button class="primary" id="sscm-now">刷新</button>' +
        '<button id="sscm-open">活动中心</button>' +
        '<button id="sscm-clear">清空</button>' +
        '<button id="sscm-reset">重置基线</button></div>' +
        openHead + openList.map(cardHtml).join('') + fullHead + fullList.map(cardHtml).join('') +
        (shown.length ? '' : '<div class="empty">暂无新增活动<br>保持二课页面登录，插件会自动轮询</div>');
      body.querySelector('#sscm-now').onclick = () => checkNow(true);
      body.querySelector('#sscm-open').onclick = () => window.open(centerUrl, '_blank');
      body.querySelector('#sscm-clear').onclick = () => { items = []; store.set(K.items, items); renderAll(); };
      const cLink = body.querySelector('#sscm-conflict-link');
      if (cLink) cLink.onclick = () => {
        tab = 'conflict';
        panel.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'conflict'));
        renderAll();
      };
      const goSet = body.querySelector('#sscm-go-settings');
      if (goSet) goSet.onclick = () => {
        switchTab('settings', { highlightIdentity: true });
      };
      body.querySelector('#sscm-reset').onclick = () => {
        seen = {};
        items = [];
        filtered = [];
        store.set(K.seen, seen);
        store.set(K.items, items);
        store.set(K.filtered, filtered);
        checkNow(true);
      };
    } else if (tab === 'filtered') {
      body.innerHTML = '<div class="sec"><b>已过滤 ' + filtered.length + '</b><span>长期 · 不符身份 · 名额已满</span></div>' +
        (filtered.length ? filtered.map(cardHtml).join('') : '<div class="empty">暂无被过滤的活动</div>');
    } else if (tab === 'plan') {
      body.innerHTML = planHtml();
      const csvBtn = body.querySelector('#sscm-plan-csv');
      if (csvBtn) csvBtn.onclick = exportPlanCsv;
      const clearBtn = body.querySelector('#sscm-plan-clear');
      if (clearBtn) clearBtn.onclick = () => {
        if (confirm('确定清空全部 ' + stars.length + ' 条收藏吗？（不影响已监测的活动）')) {
          stars = [];
          saveStars();
          renderAll();
        }
      };
      const cLink = body.querySelector('#sscm-conflict-link');
      if (cLink) cLink.onclick = () => {
        tab = 'conflict';
        panel.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'conflict'));
        renderAll();
      };
    } else if (tab === 'conflict') {
      const pairs = findConflicts(allItems());
      const side = (a) => '<div class="side"><b>' + esc(levelOf(a)) + ' · ' + esc(a.title || '(无标题)') + '</b>' +
        '<div>' + esc(fmtRange(a.actStart, a.actEnd)) + '</div>' +
        '<span class="edu">' + esc(eduScoreOf(a)) + '</span></div>';
      body.innerHTML = statusHtml() +
        '<div class="sec"><b>时间冲突 ' + pairs.length + ' 组</b><span>活动起止时间有重叠 · 校级优先</span></div>' +
        (pairs.length ? pairs.map((p, i) =>
          '<div class="conflict-pair"><div class="hh">⚠ 冲突 ' + (i + 1) + ' · 重叠 ' +
          esc(fmtRange(p.start, p.end)) + '（同时报名只能二选一）</div>' +
          side(p.a) + side(p.b) + '</div>').join('')
          : '<div class="empty">当前筛选出的活动没有时间冲突<br>活动起止时间重叠时会在这里列出，并标出各自的五育与学时</div>');
      const cLink = body.querySelector('#sscm-conflict-link');
      if (cLink) cLink.onclick = () => { tab = 'conflict'; renderAll(); };
    } else if (tab === 'settings') {
      body.innerHTML = settingsHtml();
      bindSettings(body);
    } else {
      body.innerHTML = diagHtml();
      const c = body.querySelector('#sscm-copy');
      if (c) c.onclick = () => {
        const txt = JSON.stringify({ cfg: Object.assign({}, cfg, { apiKey: cfg.apiKey ? '***' : '' }), diag, token: tokenInfo ? { at: tokenInfo.at, from: tokenInfo.from } : null }, null, 2);
        navigator.clipboard && navigator.clipboard.writeText(txt).then(() => alert('诊断信息已复制'));
      };
    }
    bindDetails(body);
    bindStars(body);
    if (!onboard.dismissed) {
      body.insertAdjacentHTML('afterbegin', guideHtml());
      bindGuide(body);
    }
  }

  function switchTab(name, opts) {
    tab = name;
    if (panel) {
      panel.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === name));
      renderAll();
      if (opts && opts.highlightIdentity) {
        const sec = panel.querySelector('#sscm-body [data-sec="identity"]');
        if (sec) {
          sec.classList.add('guide-hl');
          sec.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }
    }
  }

  // 新手引导：告诉用户第一步从哪配置，并按本机实际状态实时打勾
  function guideHtml() {
    const hasToken = !!(tokenInfo && tokenInfo.token);
    const hasProfile = !!(cfg.campus && cfg.college);
    const saved = !!onboard.saved;
    const done = [hasToken, hasProfile, saved];
    const n = done.filter(Boolean).length;
    const step = (i, title, desc, btn) =>
      '<li class="' + (done[i] ? 'done' : '') + '"><span class="gchk">' + (done[i] ? '✓' : (i + 1)) + '</span>' +
      '<span><b>' + title + '</b><br>' + desc + '</span>' + (btn || '') + '</li>';
    return '<div class="guide" id="sscm-guide">' +
      '<div class="gh"><span>' + (n === 3 ? '🎉 新手引导已完成' : '👋 新手引导 · 从这里开始') +
      '</span><span class="gp">已完成 ' + n + ' / 3</span></div>' +
      '<ol class="gs">' +
      step(0, '打开并登录二课活动中心', '本工具从你已登录的页面读取登录态，无需填账号密码。',
        '<button class="gbtn" id="sscm-guide-open">打开</button>') +
      step(1, '填写「我的身份」（最重要）', '设置 → 我的身份：校区、学院必填，部落 / 年级可选，用于精准判断能否报名。',
        '<button class="gbtn" id="sscm-guide-settings">去填写</button>') +
      step(2, '点「保存」并体验提醒', '保存后自动轮询新活动；可用「测试桌面通知」「测试倒计时与冲突」立即看效果。',
        '<button class="gbtn" id="sscm-guide-test">测试提醒</button>') +
      '</ol>' +
      '<div class="gfoot"><button id="sscm-guide-dismiss" class="gdismiss">' +
      (n === 3 ? '收起引导' : '我知道了，暂时收起') + '</button></div>' +
      '</div>';
  }

  function bindGuide(body) {
    const open = body.querySelector('#sscm-guide-open');
    if (open) open.onclick = () => window.open(centerUrl, '_blank');
    const settings = body.querySelector('#sscm-guide-settings');
    if (settings) settings.onclick = () => switchTab('settings', { highlightIdentity: true });
    const test = body.querySelector('#sscm-guide-test');
    if (test) test.onclick = notifyTest;
    const dismiss = body.querySelector('#sscm-guide-dismiss');
    if (dismiss) dismiss.onclick = () => { onboard.dismissed = true; saveOnboard(); renderAll(); };
  }

  function settingsHtml() {
    const chk = (k, label) => `<div class="row"><label class="wide"><input type="checkbox" data-k="${k}" ${cfg[k] ? 'checked' : ''}> ${label}</label></div>`;
    const txt = (k, label, type, ph) => `<div class="row"><label>${label}</label><input type="${type || 'text'}" data-k="${k}" value="${esc(cfg[k])}" placeholder="${ph || ''}"></div>`;
    return `
      <div class="note">配置只存在你自己的浏览器里，API Key 只会发往你填写的 API 地址。</div>
      <div class="btns"><button id="sscm-show-guide">新手引导：从哪里开始配置</button></div>
      <div class="sec"><b>监测</b></div>
      ${chk('enabled', '自动监测')}
      ${chk('notify', '发现新活动时桌面通知')}
      ${chk('notifyFirstRun', '首次运行也提醒')}
      ${txt('intervalSec', '轮询间隔（秒）', 'number')}
      <div class="sec"><b>临近提醒与冲突</b><span>校级优先 · 活动起止重叠判冲突</span></div>
      ${chk('countdownAlert', '活动开始前右下角闪动倒计时')}
      ${txt('countdownMin', '提前多少分钟提醒（分钟）', 'number')}
      ${chk('conflictAlert', '检测同时报名的活动是否时间冲突')}
      <div class="sec"><b>免打扰与我的规划</b><span>免打扰内仍记录活动与冲突，只是不弹窗</span></div>
      ${chk('quietEnabled', '免打扰时段（不弹窗、不闪动）')}
      ${txt('quietStart', '免打扰开始（HH:MM）', 'text', '22:00')}
      ${txt('quietEnd', '免打扰结束（HH:MM）', 'text', '07:30')}
      ${txt('goalHours', '每类五育目标学时（0 = 不设目标）', 'number')}
      <div class="sec"><b>筛选</b></div>
      ${chk('filterLongTerm', '剔除长期 / 周期性活动')}
      ${chk('singleSessionNotLong', '单场活动不算长期活动')}
      ${chk('dropIneligible', '不符合我的身份时剔除')}
      ${chk('onlyUpcoming', '只看未结束的活动')}
      ${chk('onlyOpen', '报名已截止的也剔除')}
      ${chk('hideFull', '已报满的直接隐藏')}
      ${txt('actSpanDays', '活动跨度阈值（天）', 'number')}
      ${txt('applySpanDays', '报名跨度阈值（天）', 'number')}
      <div class="row"><label>长期关键词</label><textarea data-k="longTermKeywords" placeholder="逗号分隔">${esc(cfg.longTermKeywords)}</textarea></div>
      <div data-sec="identity">
        <div class="sec"><b>我的身份</b><span>新手请先填这里：校区 / 学院必填</span></div>
        ${txt('campus', '校区', 'text', '如 嘉善校区')}
        ${txt('college', '学院', 'text', '如 计算与智能技术学院')}
        ${txt('tribe', '部落')}
        ${txt('grade', '年级', 'text', '如 2026级')}
      </div>
      <div class="sec"><b>AI 服务</b><span>OpenAI 兼容，各自填各自的</span></div>
      ${chk('aiEnabled', '启用 AI 判断')}
      ${txt('apiBase', 'API 地址', 'text', 'https://api.deepseek.com/v1')}
      ${txt('apiKey', 'API Key', 'password')}
      ${txt('model', '模型名', 'text', 'deepseek-chat')}
      <div class="btns">
        <button class="primary" id="sscm-save">保存</button>
        <button id="sscm-notify-test">测试桌面通知</button>
        <button id="sscm-cd-test">测试倒计时与冲突</button>
        <button id="sscm-test">测试 AI 服务</button>
      </div>
      <div class="sec"><b>备份与迁移</b><span>配置与星标只在本机，导出文件含 API Key 请妥善保管</span></div>
      <div class="btns">
        <button id="sscm-cfg-export">导出配置与星标</button>
        <button id="sscm-cfg-import">导入配置与星标</button>
        <input type="file" id="sscm-import-file" accept=".json,application/json" style="display:none">
      </div>`;
  }

  function bindSettings(body) {
    body.querySelector('#sscm-notify-test').onclick = notifyTest;
    body.querySelector('#sscm-cd-test').onclick = () => {
      const fmtD = (d) => d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' +
        String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      const now = Date.now();
      const lead = Math.max(1, Number(cfg.countdownMin) || 15) * 60000;
      const start = new Date(now + lead - 60000);
      const end = new Date(start.getTime() + 90 * 60000);
      demoItems = [
        { id: 'demo-school', title: '【测试】校级活动 · 德育 2 学时', levelText: '校级',
          fiveEduText: '德育', hourRule: '2学时', actStart: fmtD(start), actEnd: fmtD(end) },
        { id: 'demo-college', title: '【测试】院级活动 · 智育 1.5 学时', levelText: '院级',
          fiveEduText: '智育', hourRule: '1.5学时',
          actStart: fmtD(new Date(start.getTime() + 10 * 60000)),
          actEnd: fmtD(new Date(end.getTime() + 10 * 60000)) }
      ];
      cdDismissedSig = '';
      invalidateConflictCache();
      renderCountdown();
      renderAll();
      alert('已生成 2 条模拟活动：右下角闪动倒计时并显示时间冲突与五育学时（10 分钟后自动清除）。');
    };
    body.querySelector('#sscm-save').onclick = () => {
      body.querySelectorAll('[data-k]').forEach((el) => {
        const k = el.dataset.k;
        if (el.type === 'checkbox') cfg[k] = el.checked;
        else if (el.type === 'number') cfg[k] = Number(el.value);
        else cfg[k] = el.value.trim();
      });
      saveCfg();
      onboard.saved = true;
      saveOnboard();
      schedule();
      renderCountdown();
      renderAll();
      alert('已保存');
    };
    body.querySelector('#sscm-show-guide').onclick = () => {
      onboard.dismissed = false;
      saveOnboard();
      renderAll();
    };
    body.querySelector('#sscm-test').onclick = async () => {
      try {
        const c = await callAI([{ role: 'user', content: '只回复 OK' }], 20);
        alert('AI 服务可用，返回：' + shortText(c, 60));
      } catch (e) { alert('AI 服务不可用：' + (e && e.message ? e.message : e)); }
    };
    body.querySelector('#sscm-cfg-export').onclick = exportConfig;
    const fileInput = body.querySelector('#sscm-import-file');
    body.querySelector('#sscm-cfg-import').onclick = () => fileInput.click();
    fileInput.onchange = () => {
      const f = fileInput.files && fileInput.files[0];
      if (f) importConfig(f);
      fileInput.value = '';
    };
  }

  function diagHtml() {
    const d = diag || {};
    return '<div class="sec"><b>诊断</b><span>排查问题用，可复制给开发者</span></div>' +
      '<div class="btns"><button id="sscm-copy">复制诊断信息</button></div>' +
      '<pre>' + esc(JSON.stringify({
        登录态: tokenInfo ? { 来源: tokenInfo.from, 时间: new Date(tokenInfo.at).toLocaleString() } : null,
        通知通道: typeof GM_notification === 'function' ? 'GM_notification（ScriptCat / Tampermonkey）' :
          (window.Notification ? '浏览器 Notification：' + Notification.permission : '不可用'),
        上次检查: d.at ? new Date(d.at).toLocaleString() : null,
        列表条数: d.listCount,
        新增条数: d.newCount,
        获取尝试: d.attempts,
        已识别数据地址: learned,
        页面请求记录: captured,
        列表字段: d.sampleKeys,
        详情字段: d.detailKeys,
        详情尝试: d.detailAttempts,
        跳过已结束: d.skippedEnded,
        错误: d.error || lastError,
        样本: d.sample
      }, null, 2)) + '</pre>';
  }

  // ---------------------------------------------------------------- 启动
  function boot() {
    hookXhrForToken();
    hookXhrForCapture();
    hookFetchForCapture();
    captureToken();
    buildUi();
    knownConflictKeys = new Set(findConflicts(allItems()).map((p) => conflictKey(p.a, p.b)));
    startCountdownLoop();
    if (cfg.enabled) {
      setTimeout(() => checkNow(false), 4000);
      schedule();
    }
    // 页面从后台切回前台时顺手查一次
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { captureToken(); checkNow(false); }
    });
    window.__SSCM = { checkNow, getCfg: () => cfg, getDiag: () => diag, openPanel,
      renderCountdown, findConflicts: () => findConflicts(allItems()), upcomingSoon,
      setDemo: (arr) => { demoItems = arr || []; invalidateConflictCache(); renderCountdown(); renderAll(); } };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
