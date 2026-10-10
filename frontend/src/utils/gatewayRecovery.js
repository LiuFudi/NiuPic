// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 平台网关把请求拦下时的自救动作。
 *
 * 背景（2026-09-23 真机）：飞牛桌面打开应用时会在地址后面带一次性凭据
 * （`/app/niupic?token=…`），网关用它建立会话。NAS 重启、会话过期之后，
 * 浏览器手里那份会话失效，网关就对所有 `/app/niupic*` 请求回
 * `HTTP 200 + 纯文本 invalid token`，而应用页面还在（缓存），于是全线失败。
 *
 * 用户当时的解法是"手动清 Cookie + 完整重新登录" —— 对普通用户太重。这里把能自动做的做掉：
 *
 *   1. 页面地址里**还带着 token** 时，先自动重载一次：那次请求由网关重新校验凭据，
 *      可能就把会话 Cookie 重新种上（能自动好的情况就不打扰用户）。只试一次。
 *   2. 需要用户出手时，直接把他送到**平台的登录页**（`/login`），而不是让他自己在桌面里找；
 *      重新登录会让平台换一份新的会话 —— 等价于"清 Cookie + 重新登录"，但不用手工清。
 *   3. 顺手清掉本页能清的登录痕迹（localStorage 里的 token、非 HttpOnly 的 Cookie）。
 *      HttpOnly 的平台会话 Cookie 页面清不掉（这是浏览器的规矩），所以才需要第 2 步兜底。
 */

const RETRY_FLAG = 'niupic_gateway_retry';

/** 本页地址里是否带着平台给的一次性凭据 */
export function hasUrlToken(search) {
  const q = typeof search === 'string' ? search : (typeof window !== 'undefined' ? window.location.search : '');
  try {
    return Boolean(new URLSearchParams(q).get('token'));
  } catch {
    return false;
  }
}

/** 这一次会话里是否已经自动重载过（避免来回刷新） */
export function hasRetried(storage) {
  const s = storage || (typeof window !== 'undefined' ? window.sessionStorage : null);
  if (!s) return true;
  try {
    return s.getItem(RETRY_FLAG) === '1';
  } catch {
    return true;
  }
}

/** 记下"已经自动重载过一次" */
export function markRetried(storage) {
  const s = storage || (typeof window !== 'undefined' ? window.sessionStorage : null);
  if (!s) return;
  try {
    s.setItem(RETRY_FLAG, '1');
  } catch { /* 隐私模式下写不了，忽略 */ }
}

/**
 * 该不该自动重载一次？
 *
 * 真机实测：首次设完密码时页面地址未必还带一次性 token，但清除旧 Cookie /
 * localStorage 后重载确实能恢复。因此这里只保留“本标签页只自动做一次”的限制。
 */
export function shouldAutoReload(search, storage) {
  return !hasRetried(storage);
}

/**
 * 清掉本页能清的登录痕迹。
 * 返回清掉的 Cookie 名数量 —— HttpOnly 的那些**清不掉**，界面上要说清楚。
 */
export function clearLocalSession() {
  let cleared = 0;
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem('niupic_token');
  } catch { /* 忽略 */ }

  try {
    if (typeof document === 'undefined' || !document.cookie) return cleared;
    const names = document.cookie
      .split(';')
      .map((part) => part.split('=')[0].trim())
      .filter(Boolean);
    for (const name of names) {
      // 同一个名字可能挂在不同 Path 上，常见的几条都清一遍
      for (const path of ['/', '/app', '/app/niupic']) {
        document.cookie = `${name}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
      }
      cleared += 1;
    }
  } catch { /* 忽略 */ }

  return cleared;
}

/** 平台登录页地址（与当前页面同源） */
export function platformLoginUrl(origin) {
  const base = origin || (typeof window !== 'undefined' ? window.location.origin : '');
  return `${base}/login`;
}

// ---------------------------------------------------------------------------
// 失败分类：三种"连不上"要区别对待 —— 用户该做的事完全不同
//
// 2026-09 用户实测的两个误报，都出在"把所有失败当成会话失效"：
//   1. 刚装完、设完密码就弹"网关会话已失效"（其实那次是平台会话还没就绪）
//   2. 关掉应用再打开，跳到"连接不到服务"页，三个按钮里只有"清除登录信息"管用
//      （真相多半是应用刚被按需启动、socket 还没建好；"清信息"那套动作花掉的
//       时间刚好够它起来，于是被误以为非它不可）
//
// 所以先分类，再决定"等 / 重载 / 引导"：
//   SESSION_INVALID 平台网关明确说 invalid token：凭据真的不可用，只有桌面能签发新的
//   APP_NOT_READY   网关 502/503/504 或平台错误页：应用刚启动，**应该自动重试**
//   NETWORK         fetch 本身失败（断网、代理）
//   OTHER           其它非 JSON（限流页、负载均衡…），如实报出来
// ---------------------------------------------------------------------------

export const GATEWAY_FAILURE = {
  SESSION_INVALID: 'SESSION_INVALID',
  APP_NOT_READY: 'APP_NOT_READY',
  NETWORK: 'NETWORK',
  OTHER: 'OTHER',
};

/** 平台网关会话失效时的固定文案（真机实测：HTTP 200 + text/plain `invalid token`） */
export function isGatewayTokenError(raw) {
  return /invalid token/i.test(String(raw || ''));
}

/** 看起来是网页（平台桌面页 / 错误页），不是我们的接口在应答 */
export function looksLikeHtml(raw) {
  return /^\s*<!doctype html|^\s*<html/i.test(String(raw || ''));
}

/** 把一次失败归类 */
export function classifyGatewayFailure(failure = {}) {
  const status = Number(failure.status) || 0;
  const raw = failure.raw || '';

  if (isGatewayTokenError(raw)) return GATEWAY_FAILURE.SESSION_INVALID;
  if (looksLikeHtml(raw)) return GATEWAY_FAILURE.APP_NOT_READY;
  if (status === 502 || status === 503 || status === 504) return GATEWAY_FAILURE.APP_NOT_READY;
  if (status === 0) return GATEWAY_FAILURE.NETWORK;
  return GATEWAY_FAILURE.OTHER;
}

/** 这类失败"等一下再来一次"通常就好（应用启动 / 网络抖动） */
export function isRetryableFailure(kind) {
  return kind === GATEWAY_FAILURE.APP_NOT_READY || kind === GATEWAY_FAILURE.NETWORK;
}

/**
 * 自动重试的时间表（毫秒，先密后疏，合计约 30 秒）。
 *
 * 为什么需要：飞牛打开应用时会**按需启动**它，而服务从进程启动到 socket 可用有几秒窗口
 * （规范 10.3 实测 4~5 秒）。这段窗口里网关会回 502 或平台错误页 ——
 * 旧版直接把用户丢到"连接不到服务"那一页，还只留一条"清除登录信息"的出路。
 */
export const AUTO_RETRY_DELAYS = [500, 800, 1200, 1600, 2000, 2500, 3000, 3000, 3000, 4000, 4000];

/** 每种失败该显示什么（准确、可执行；不要让人去重登） */
export function gatewayFailureHint(kind) {
  switch (kind) {
    case GATEWAY_FAILURE.SESSION_INVALID:
      return '飞牛网关没有认下这次请求（桌面签发的会话已失效）。请回到飞牛桌面，点桌面上的「牛图库」图标打开 —— 新凭据只能由桌面签发，反复刷新本页或重新登录飞牛都不解决。';
    case GATEWAY_FAILURE.APP_NOT_READY:
      return 'NiuPic 服务还没就绪（刚安装或刚被启动时会有几秒是这样）。正在自动重试；若一直没有反应，请在「应用中心 → 牛图库」确认应用处于运行中，然后再重新打开。';
    case GATEWAY_FAILURE.NETWORK:
      return '网络暂时不通（连不上 NAS）。正在自动重试，也可以检查网络后点「重试」。';
    default:
      return '暂时连不上 NiuPic 服务。可以先点「重试」；仍然不行请把下面的诊断信息发给作者。';
  }
}

/**
 * 会话失效时的**自动恢复**：先清掉本页能清的登录痕迹，再用当前地址重载一次。
 *
 * 为什么"清了再重载"比 2.5.4 的"直接重载"更可能成功：实测里"清除本机登录信息"
 * 是唯一有效的动作，说明**浏览器里那份旧状态本身**会让网关继续拒绝 —— 只重载不清理，
 * 等于带着同样的旧状态再问一次。首次设密时页面未必还带一次性 token，因此不能把
 * token 当成自动恢复的前置条件；仍只自动做一次，避免刷新循环。
 *
 * @returns {boolean} 是否已发起重载
 */
export function autoRecoverSession(search, storage, locationLike) {
  const loc = locationLike || (typeof window !== 'undefined' ? window.location : null);
  if (!loc) return false;
  if (hasRetried(storage)) return false;

  markRetried(storage);
  clearLocalSession();
  try {
    loc.replace(loc.href);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 决策收敛：三个调用点（AuthWrapper / App / Login）都走这里
//
// 为什么要有这一层：分类做在 client.js 之后，三个调用点各写一遍"要不要重试、
// 重试几次、要不要引导"——2026-09 的残留 bug 就是这么来的：
//   · AuthWrapper 的定时器回调闭包住了旧的 retryAttempt，退避时间表永远停在第一档，
//     重试次数上限也永远到不了（一直 500ms 打网关）；
//   · App.jsx 还在按 error.code 判断，而 GATEWAY_HTML_RESPONSE 现在代表
//     "应用还没就绪（可重试）"，于是它把可重试的失败当成"会话失效"直接停在错误页；
//   · Login.jsx 在提交失败时只显示一句"正在自动重试"，而登录页根本不会重试。
// 现在：一次决策、一处实现，三处引用。`attempt` 由调用方**显式传递**，
// 不放进闭包 —— 闭包住状态正是上面第一个 bug 的成因。
// ---------------------------------------------------------------------------

export const FAILURE_ACTION = {
  /** 等一会儿自动重试（应用刚启动 / 网络抖动） */
  RETRY: 'retry',
  /** 先清本页能清的登录痕迹再重载（会话失效且地址里还有桌面签发的凭据） */
  RECOVER: 'recover',
  /** 重试次数用完或不可重试：显示说明页 */
  SCREEN: 'screen',
};

/** 第 attempt 次（0 起）重试前等多久；返回 null = 时间表已用完 */
export function retryDelayFor(attempt) {
  const i = Number(attempt);
  if (!Number.isInteger(i) || i < 0 || i >= AUTO_RETRY_DELAYS.length) return null;
  return AUTO_RETRY_DELAYS[i];
}

/**
 * 决定"这次失败该怎么办"。
 *
 * @param {object} failure
 * @param {string} failure.kind      GATEWAY_FAILURE 之一（可空）
 * @param {number} failure.attempt   已经自动重试过几次（0 起，由调用方显式传）
 * @param {boolean} [failure.canRecover] 地址里是否还有桌面签发的一次性凭据、且本次会话没试过
 * @returns {{action: string, delay?: number, attempt?: number}}
 */
export function decideFailureAction(failure = {}) {
  const { kind, attempt = 0, canRecover = false } = failure;

  if (isRetryableFailure(kind)) {
    const delay = retryDelayFor(attempt);
    if (delay !== null) return { action: FAILURE_ACTION.RETRY, delay, attempt: attempt + 1 };
    return { action: FAILURE_ACTION.SCREEN };
  }

  if (kind === GATEWAY_FAILURE.SESSION_INVALID && canRecover) {
    return { action: FAILURE_ACTION.RECOVER };
  }

  return { action: FAILURE_ACTION.SCREEN };
}

/** 本次会话是否还能自动恢复（只允许一次） */
export function canAutoRecoverNow(search, storage) {
  return !hasRetried(storage);
}

/** 定时器用的小工具（三处共用，避免各写各的 setTimeout） */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
