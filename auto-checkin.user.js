// ==UserScript==
// @name         科研通自动签到
// @namespace    local.auto-checkin
// @version      1.0.0
// @description  自动签到科研通，支持跨标签页去重、结果核对、切换账号和登录验证提醒。
// @author       喵喵轩
// @match        http://*/*
// @match        https://*/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @connect      www.ablesci.com
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;
  const TASK_TTL = 2 * MINUTE;
  const MIDNIGHT_WINDOW = 30_000;
  const RETRY_DELAY = 15 * MINUTE;
  const MARKER = 'auto-checkin-task';
  const HOME = 'https://www.ablesci.com/';
  const ORIGIN = new URL(HOME).origin;
  const SIGN_PATH = '/user/sign';
  const LOCK = 'local.auto-checkin.v4';
  const CONFIRMED = 'local.auto-checkin.confirmed-day.v2';
  const KEY = {
    task: 'ac.ablesci.task.v2',
    day: 'ac.ablesci.day',
    status: 'ac.ablesci.status',
    retry: 'ac.ablesci.retry.v2',
    manualDay: 'ac.ablesci.manualDay',
    pending: 'ac.ablesci.pending.v1',
    preferTab: 'ac.ablesci.preferTab.v2',
    siteOnly: 'ac.ablesci.siteOnly',
  };
  const HEADERS = {
    'X-Requested-With': 'XMLHttpRequest',
    Accept: 'application/json, text/javascript, */*; q=0.01',
  };
  const DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const ON_SITE = location.origin === ORIGIN;
  const LOGIN_PATH = /(^|\/)(?:login|signin)(?:\/|$)/i;
  const LOGIN_TEXT = /请先登录|未登录|登录失效|登录过期|not logged in|login required|unauthorized/i;
  const HUMAN_TEXT = /需要.{0,8}(?:验证|验证码)|请.{0,12}(?:人机验证|验证码|完成验证)|人机验证|(?:captcha|turnstile).{0,20}(?:required|failed)|(?:required|verify).{0,20}(?:captcha|turnstile)/i;
  const CHALLENGE_PAGE = /(?:\/cdn-cgi\/challenge-platform\/|id=["'](?:challenge-form|challenge-stage|cf-challenge-running)["']|<title[^>]*>\s*(?:Just a moment|Attention Required|验证您是真人))/i;
  const SIGNED_LABEL = /^(?:今日|今天)?(?:已|已经)(?:签到|打卡)[。！!.]?$/;
  const SIGNED_MESSAGE = /^(?:(?:签到失败[，,：:]\s*)?(?:您)?(?:今天|今日)?已于\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:完成)?签到|(?:今日|今天)?(?:已|已经)签到|重复签到)[。！!.]?$/;
  const SIGN_OUTCOME = /^(?:未签到|尚未签到|(?:今日|今天)(?:还|尚)?未(?:签到|打卡))[。！!.]?$/;

  const read = key => GM_getValue(key, null);
  const put = (key, value) => GM_setValue(key, value);
  const result = (kind, message, retryAfter = 0) => ({ kind, message, retryAfter });
  const text = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  const messageOf = data => text(data?.msg) || text(data?.message);

  function today(now = Date.now()) {
    const parts = Object.fromEntries(DATE_FORMAT.formatToParts(now).map(({ type, value }) => [type, value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
  }

  function nextMidnight(now) {
    return now + DAY - (now + 8 * 60 * MINUTE) % DAY;
  }

  function notify(message) {
    try { GM_notification({ title: '科研通签到', text: message, timeout: 8000 }); } catch (_) {}
  }

  function retryFor(day) {
    const retry = read(KEY.retry);
    return retry && (retry.day === day || retry.kind === 'rate') ? retry : null;
  }

  function pendingFor(day) {
    const pending = read(KEY.pending);
    return pending?.day === day || Boolean(pending?.at && Date.now() - pending.at < TASK_TTL);
  }

  function markPending(day, id) {
    put(KEY.pending, { day, id, at: Date.now() });
  }

  function confirmedDay() {
    try { return localStorage.getItem(CONFIRMED); } catch (_) { return null; }
  }

  function setConfirmedDay(day) {
    try {
      if (day) localStorage.setItem(CONFIRMED, day);
      else localStorage.removeItem(CONFIRMED);
    } catch (_) {}
  }

  function completed(day) {
    return read(KEY.day) === day && read(KEY.manualDay) !== day && !pendingFor(day);
  }

  function availableAt(now, mode) {
    const day = today(now);
    const retry = retryFor(day);
    if (retry?.kind === 'rate' && retry.at > now) return retry.at;
    if (mode === 'auto') {
      if (completed(day) || read(KEY.manualDay) === day) return nextMidnight(now);
      if (retry?.at > now) return retry.at;
      if (retry?.kind === 'unknown' && retry.count >= 3) return nextMidnight(now);
    }
    const midnight = nextMidnight(now);
    return midnight - now <= MIDNIGHT_WINDOW ? midnight + 1000 : now;
  }

  function record(day, outcome, task) {
    const { kind, message, retryAfter } = outcome;
    if (kind === 'ok') {
      put(KEY.day, day);
      put(KEY.manualDay, null);
      put(KEY.retry, null);
    } else if (['manual', 'login', 'denied'].includes(kind)) {
      put(KEY.manualDay, day);
      if (read(KEY.day) === day) put(KEY.day, null);
      put(KEY.retry, null);
    } else {
      const previous = retryFor(day);
      const count = Math.min(5, previous?.kind === kind && previous.day === day ? previous.count + 1 : 1);
      const backoff = Math.min(4 * 60 * MINUTE, RETRY_DELAY * 2 ** (count - 1));
      put(KEY.retry, { day, count, kind, at: Date.now() + Math.max(backoff, retryAfter) });
    }
    put(KEY.status, { day, kind, message, taskId: task.id, time: Date.now() });
    console.info('[科研通自动签到] ' + message);
    if (task.mode !== 'auto' || kind !== 'ok' || message !== '今日已签到') notify(message);
  }

  function resultText() {
    const now = Date.now();
    const day = today(now);
    const status = read(KEY.status);
    const retry = retryFor(day);
    const lines = [status?.day === day ? status.message : '今日暂无记录'];
    if (read(KEY.task)?.until > now) lines.push('签到任务正在处理。');
    if (retry?.kind === 'rate' && retry.at > now) {
      lines.push('限流解除时间 ' + new Date(retry.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + '（北京时间）');
    } else if (pendingFor(day)) {
      lines.push('可从脚本菜单打开科研通，查看站内签到状态。');
    }
    return lines.join('\n');
  }

  function release(task) {
    if (read(KEY.task)?.id === task.id) put(KEY.task, null);
  }

  function settle(task, outcome) {
    if (read(KEY.task)?.id !== task.id) return;
    const day = today();
    if (outcome.kind === 'defer') {
      release(task);
      return;
    }
    if (day !== task.day && outcome.verifiedDay !== day && ['unknown', 'ok'].includes(outcome.kind)) {
      outcome = result('unknown', '签到请求跨过北京时间零点，等待核对今日状态');
    }
    if (task.mode === 'current' && outcome.kind !== 'ok' && read(KEY.day) === day) put(KEY.day, null);
    if (ON_SITE && outcome.kind === 'ok') setConfirmedDay(day);
    record(day, outcome, task);
    if (outcome.kind === 'unknown') {
      markPending(day, task.id);
    } else if (outcome.kind === 'ok' || read(KEY.pending)?.id === task.id) {
      put(KEY.pending, null);
    }
    release(task);
  }

  function launch(mode) {
    const now = Date.now();
    const day = today(now);
    if (mode === 'auto' && !ON_SITE && read(KEY.siteOnly)) return;
    if (mode === 'manual' && completed(day)) {
      notify('今日已签到。若刚切换账号，请选择「按当前账号重新核对」。');
      return;
    }
    if (availableAt(now, mode) > now) {
      if (mode !== 'auto') notify(retryFor(day)?.kind === 'rate' ? resultText() : '临近北京时间零点，请在零点后再试。');
      return;
    }
    if (read(KEY.task)?.until > now) {
      if (mode !== 'auto') notify('已有签到任务在执行。');
      return;
    }

    // GM 存储负责选出目标标签。提交仍由科研通同源的 Web Lock 串行化。
    const id = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    const task = { id, day, until: now + TASK_TTL, mode, manual: mode !== 'auto' };
    put(KEY.task, task);
    setTimeout(() => {
      if (read(KEY.task)?.id !== id) return;
      if (today() !== day || availableAt(Date.now(), mode) > Date.now()) {
        release(task);
        return;
      }
      if (ON_SITE) {
        void work(id, false);
        return;
      }
      const url = new URL(HOME);
      url.hash = MARKER + '=' + id;
      let tab;
      try {
        tab = GM_openInTab(url.href, { active: task.manual, insert: true, setParent: true });
        if (!tab || typeof tab.close !== 'function') throw new Error('没有标签页句柄');
      } catch (_) {
        settle(task, result('network', '无法打开科研通签到标签页'));
        return;
      }
      const timer = setInterval(() => {
        if (read(KEY.task)?.id === id && Date.now() < task.until) return;
        clearInterval(timer);
        if (read(KEY.task)?.id === id) {
          const dispatched = read(KEY.pending)?.id === id;
          settle(task, dispatched
            ? result('unknown', '签到请求未返回，稍后核对站内状态')
            : result('network', '科研通签到标签页加载超时'));
        }
        if (!keepTaskTab(task)) {
          try { tab.close(); } catch (_) {}
        }
      }, 1000);
    }, 150);
  }

  function keepTaskTab(task) {
    const status = read(KEY.status);
    return task.manual && status?.taskId === task.id && ['manual', 'login', 'denied', 'unknown'].includes(status.kind);
  }

  function observe() {
    let timer;
    function schedule() {
      clearTimeout(timer);
      if (!ON_SITE && read(KEY.siteOnly)) return;
      const now = Date.now();
      const task = read(KEY.task);
      const readyAt = availableAt(now, 'auto');
      const wakeAt = Math.min(nextMidnight(now) + 1000, Math.max(readyAt, task?.until || 0));
      timer = setTimeout(() => {
        launch('auto');
        schedule();
      }, Math.max(300 + Math.random() * 700, wakeAt - now));
    }
    for (const key of Object.values(KEY)) GM_addValueChangeListener(key, schedule);
    window.addEventListener('online', schedule);
    window.addEventListener('pageshow', schedule);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') schedule();
    });
    schedule();
  }

  async function work(id, opened) {
    const stored = read(KEY.task);
    if (stored?.id !== id || stored.until <= Date.now()) {
      if (opened) clearMarker();
      return;
    }
    const task = { ...stored, mode: stored.mode || (stored.manual ? 'manual' : 'auto') };
    if (opened) clearMarker();
    try {
      if (!navigator.locks) {
        settle(task, result('denied', '当前浏览器无法取得跨标签页锁，请在官网签到'));
        return;
      }
      await navigator.locks.request(LOCK, {
        signal: AbortSignal.timeout(Math.max(1, task.until - Date.now())),
      }, async () => {
        if (read(KEY.task)?.id !== id || task.until <= Date.now()) return;
        if (today() !== task.day || availableAt(Date.now(), task.mode) > Date.now()) {
          release(task);
          return;
        }
        if (task.mode !== 'current' && completed(task.day)) {
          release(task);
          return;
        }

        if (task.mode === 'current') setConfirmedDay(null);
        if (task.mode !== 'current' && confirmedDay() === task.day && !pendingFor(task.day) && read(KEY.manualDay) !== task.day) {
          settle(task, result('ok', '今日已签到'));
          return;
        }
        const outcome = await checkAblesci(task);
        if (read(KEY.task)?.id === id && !opened && document.visibilityState === 'visible') {
          if (outcome.kind !== 'defer' && (task.mode !== 'auto' || outcome.message !== '今日已签到')) {
            showPageResult(outcome.message);
          }
        }
        settle(task, outcome);
      });
    } catch (_) {
      if (read(KEY.task)?.id !== id) return;
      settle(task, read(KEY.pending)?.id === id
        ? result('unknown', '签到请求中断，稍后核对站内状态')
        : result('network', '未能处理签到任务，稍后重试'));
    } finally {
      if (opened && read(KEY.task)?.id !== id && !keepTaskTab(task)) {
        try { window.close(); } catch (_) {}
      }
    }
  }

  function showPageResult(message) {
    if (!document.body) return;
    const banner = document.createElement('div');
    banner.setAttribute('role', 'status');
    banner.textContent = message;
    banner.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:min(400px,85vw);padding:10px 14px;border-radius:8px;background:#183247;color:#fff;font:14px/1.5 sans-serif;pointer-events:none';
    document.body.append(banner);
    setTimeout(() => banner.remove(), 5000);
  }

  function clearMarker() {
    try { history.replaceState(history.state, '', location.pathname + location.search); } catch (_) {}
  }

  function retryAfter(value) {
    if (!value) return 0;
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Number.isFinite(delay) ? Math.max(0, delay) : 0;
  }

  function parseJSON(body) {
    try { return JSON.parse(body); } catch (_) { return null; }
  }

  function responseProblem(response, data) {
    const { status, url, headers, body } = response;
    if (status === 429) {
      return result('rate', '请求过于频繁，按站点提示稍后重试', retryAfter(headers('Retry-After')));
    }
    if (headers('cf-mitigated') === 'challenge' || HUMAN_TEXT.test(messageOf(data)) || CHALLENGE_PAGE.test(body)) {
      return result('manual', '需要人机验证，请在科研通官网完成验证后签到');
    }
    const finalURL = new URL(url || HOME, HOME);
    if (status === 401 || LOGIN_PATH.test(finalURL.pathname) || LOGIN_TEXT.test(messageOf(data))) {
      return result('login', '需要重新登录科研通');
    }
    if (finalURL.origin !== ORIGIN || status === 403) {
      return result('denied', '站点拒绝请求，请在科研通官网查看');
    }
    return null;
  }

  function classifyAble(response) {
    const { status, body } = response;
    const data = parseJSON(body);
    const problem = responseProblem(response, data);
    if (problem) return problem;
    if (!status || status >= 500) return result('unknown', '签到请求未返回明确结果，稍后核对站内状态');
    if (status < 200 || status >= 300) return result('error', '签到请求被站点拒绝（HTTP ' + status + '）');

    const code = data?.code;
    const msg = messageOf(data);
    if (SIGNED_MESSAGE.test(msg)) return result('ok', '今日已签到');
    if ((code === 0 || code === '0') && (!msg || /^(?:签到|打卡)成功(?:[，,。！!.：:\s]|$)/.test(msg)
      || /^\+?\d+\s*积分(?:[，,。！!.]|$)/.test(msg) || /^(?:ok|success)[.!]?$/i.test(msg)
      || (!/失败|错误|未(?:签|完成)|暂未|没有|尚未|无法|异常/.test(msg) && Number(data?.data?.sign_days) > 0))) {
      return result('ok', msg || '签到成功');
    }
    if (/^(?:(?:签到|打卡)失败|尚未签到|未签到|非法请求|参数错误)(?:[，,。！!.：:\s]|$)/.test(msg)) {
      return result('error', msg);
    }
    return result('unknown', '签到接口返回未识别的内容，稍后核对站内状态');
  }

  async function pageRequest(path, expires, options = {}) {
    const remaining = expires - Date.now();
    if (remaining <= 0) throw new Error('签到任务已到期');
    const response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      signal: AbortSignal.timeout(Math.min(12_000, remaining)),
    });
    return {
      status: response.status,
      url: response.url,
      headers: name => response.headers.get(name),
      body: await response.text(),
    };
  }

  function ableBackground(expires) {
    if (typeof GM_xmlhttpRequest !== 'function') return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timeout = Math.min(15_000, expires - Date.now());
      if (timeout <= 0) { reject(new Error('签到任务已到期')); return; }
      let request;
      const failed = () => {
        clearTimeout(timer);
        reject(new Error('后台请求已发出，结果未确认'));
      };
      const timer = setTimeout(() => {
        failed();
        request?.abort?.();
      }, timeout);
      try {
        request = GM_xmlhttpRequest({
          method: 'GET',
          url: new URL(SIGN_PATH, HOME).href,
          headers: HEADERS,
          timeout,
          onerror: failed,
          ontimeout: failed,
          onabort: failed,
          onload(response) {
            clearTimeout(timer);
            const headers = new Map((response.responseHeaders || '').split(/\r?\n/).flatMap(line => {
              const index = line.indexOf(':');
              return index < 0 ? [] : [[line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()]];
            }));
            resolve({
              status: response.status,
              url: response.finalUrl,
              headers: name => headers.get(name.toLowerCase()),
              body: response.responseText || '',
            });
          },
        });
      } catch (_) {
        // 扩展在发起请求前同步拒绝时，可以尝试同源请求。
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  function personalSignState(doc) {
    // 只认当前账号栏中的明确状态。首页的公开签到播报包含其他用户。
    const account = doc.querySelector('.able-head-user:not(.able-head-user-guest)');
    if (!account) return null;
    let unsigned = false;
    for (const element of account.querySelectorAll('button, a, span, [role="button"], [data-sign-status]')) {
      const status = element.getAttribute('data-sign-status');
      const label = text(element.textContent);
      if (status === 'signed' || SIGNED_LABEL.test(label)) return result('ok', '今日已签到');
      if (status === 'unsigned' || SIGN_OUTCOME.test(label)) unsigned = true;
    }
    return unsigned ? result('unsigned', '今日尚未签到') : null;
  }

  async function readSiteStatus(expires) {
    const day = today();
    try {
      const response = await pageRequest('/', expires);
      const problem = responseProblem(response, null);
      if (problem) return problem;
      if (response.status !== 200 || today() !== day) return null;
      const doc = new DOMParser().parseFromString(response.body, 'text/html');
      if (doc.querySelector('.able-head-user-guest')) return result('login', '需要重新登录科研通');
      const state = personalSignState(doc);
      return state && { ...state, verifiedDay: day };
    } catch (_) {
      return null;
    }
  }

  async function checkAblesci(task) {
    if (LOGIN_PATH.test(location.pathname)) return result('login', '请先在当前页面完成登录');
    if (document.querySelector('#challenge-form, #challenge-stage, #cf-challenge-running')) {
      return result('manual', '需要人机验证，请在科研通官网完成验证后签到');
    }
    const pending = pendingFor(task.day);
    if (pending || task.mode === 'current') {
      const status = await readSiteStatus(task.until);
      if (status && status.kind !== 'unsigned') return status;
      if (pending && !status) return result('unknown', '尚无法确认是否已签到，可打开科研通查看');
    }
    if (today() !== task.day || nextMidnight(Date.now()) - Date.now() <= MIDNIGHT_WINDOW) {
      return pending ? result('unknown', '临近北京时间零点，等待核对站内状态')
        : result('defer', '临近北京时间零点，稍后签到');
    }

    if (read(KEY.task)?.id !== task.id || task.until <= Date.now()) return result('defer', '签到任务已结束');
    // 标签意外关闭时，下一次先读状态，避免立即再提交。
    markPending(task.day, task.id);
    let outcome;
    try {
      const prefersTab = read(KEY.preferTab) > Date.now();
      const response = prefersTab ? null : await ableBackground(task.until);
      if (response) {
        outcome = classifyAble(response);
      } else {
        outcome = classifyAble(await pageRequest(SIGN_PATH, task.until, { headers: HEADERS }));
        if (outcome.kind === 'ok' && !prefersTab) put(KEY.preferTab, Date.now() + 7 * DAY);
      }
    } catch (_) {
      outcome = result('unknown', '签到请求中断或超时，正在核对站内状态');
    }
    if (outcome.kind !== 'unknown' && (outcome.kind !== 'ok' || today() === task.day)) return outcome;
    const verified = await readSiteStatus(task.until);
    if (verified && verified.kind !== 'unsigned') return verified;
    return result('unknown', '签到状态待核对，可打开科研通查看');
  }

  function openSite() {
    const loginRequired = read(KEY.status)?.kind === 'login';
    const target = loginRequired ? new URL('/site/login', HOME).href : HOME;
    if (ON_SITE) {
      if (location.href !== target && !LOGIN_PATH.test(location.pathname)
        && !document.querySelector('#challenge-form, #challenge-stage, #cf-challenge-running')) {
        location.assign(target);
      }
      return;
    }
    try { GM_openInTab(target, { active: true, insert: true, setParent: true }); }
    catch (_) { notify('请打开 www.ablesci.com 查看站内状态。'); }
  }

  GM_registerMenuCommand('科研通：立即签到', () => launch('manual'));
  GM_registerMenuCommand('科研通：按当前账号重新核对', () => launch('current'));
  GM_registerMenuCommand('科研通：打开官网处理登录或验证', openSite);
  GM_registerMenuCommand('科研通：查看今日签到结果', () => alert(resultText()));
  GM_registerMenuCommand('科研通：切换自动触发范围', () => {
    const siteOnly = !read(KEY.siteOnly);
    put(KEY.siteOnly, siteOnly);
    notify(siteOnly ? '仅打开科研通网页时自动签到。' : '打开普通网页时也会自动触发科研通签到。');
  });

  const marker = ON_SITE && new URLSearchParams(location.hash.slice(1)).get(MARKER);
  if (marker) void work(marker, true);
  observe();
})();
