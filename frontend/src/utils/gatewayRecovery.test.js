// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 网关会话失效时的自救动作（utils/gatewayRecovery.js）
 *
 * 真机上用户是靠"手动清 Cookie + 完整重新登录"才恢复的 —— 对普通用户太重。
 * 这一组用例把"能自动做的"和"该引导用户做的"钉住：
 *   · 会话失效 → 自动清本机状态并重载一次，但**只试一次**，不许刷屏；
 *   · 清本机登录信息时，localStorage 与非 HttpOnly Cookie 都要清，且常见 Path 都覆盖到。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  AUTO_RETRY_DELAYS, FAILURE_ACTION, canAutoRecoverNow, decideFailureAction, retryDelayFor,
  hasUrlToken,
  shouldAutoReload,
  markRetried,
  hasRetried,
  clearLocalSession,
  platformLoginUrl,
  classifyGatewayFailure,
  isRetryableFailure,
  gatewayFailureHint,
  autoRecoverSession,
  GATEWAY_FAILURE,
} from './gatewayRecovery';

/** 造一个假的 sessionStorage */
function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

describe('hasUrlToken', () => {
  it('认得出桌面带过来的一次性凭据', () => {
    expect(hasUrlToken('?token=abc123')).toBe(true);
    expect(hasUrlToken('?foo=1&token=abc')).toBe(true);
  });

  it('没有凭据时为 false（不要凭这个到处跳转）', () => {
    expect(hasUrlToken('')).toBe(false);
    expect(hasUrlToken('?foo=1')).toBe(false);
    expect(hasUrlToken('?token=')).toBe(false);
  });
});

describe('shouldAutoReload', () => {
  it('本会话没试过 → 试一次', () => {
    const s = fakeStorage();
    expect(shouldAutoReload('?token=abc', s)).toBe(true);
    expect(shouldAutoReload('', s)).toBe(true);
  });

  it('试过就不再试（否则会无限刷新）', () => {
    const s = fakeStorage();
    markRetried(s);
    expect(hasRetried(s)).toBe(true);
    expect(shouldAutoReload('?token=abc', s)).toBe(false);
  });

  it('地址里没有凭据也可以自动重载一次（首次设密的真机情况）', () => {
    const s = fakeStorage();
    expect(shouldAutoReload('', s)).toBe(true);
  });

  it('拿不到 sessionStorage（隐私模式）时按"已试过"处理，宁可不跳', () => {
    const broken = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    };
    expect(hasRetried(broken)).toBe(true);
    expect(shouldAutoReload('?token=abc', broken)).toBe(false);
  });
});

describe('clearLocalSession', () => {
  beforeEach(() => {
    const store = new Map([['niupic_token', 'stale']]);
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    globalThis.__store = store;
  });

  it('清掉本应用 token，并把每个 Cookie 在常见 Path 上清一遍', () => {
    const written = [];
    globalThis.document = {
      get cookie() { return 'niupic_token=stale; trim_session=xyz'; },
      set cookie(v) { written.push(v); },
    };

    const cleared = clearLocalSession();

    expect(globalThis.__store.has('niupic_token')).toBe(false);
    expect(cleared).toBe(2);                        // 两个 Cookie 名
    expect(written.length).toBe(6);                 // 每个名字 3 条 Path
    expect(written.some((w) => w.startsWith('trim_session=; Path=/;'))).toBe(true);
    expect(written.some((w) => w.includes('Path=/app/niupic'))).toBe(true);
    expect(written.every((w) => w.includes('Max-Age=0'))).toBe(true);
  });

  it('没有 Cookie 时也不报错', () => {
    globalThis.document = { get cookie() { return ''; }, set cookie(_v) {} };
    expect(clearLocalSession()).toBe(0);
  });
});

/**
 * 失败分类（2026-09 的两个误报都源于"一律当成会话失效"）：
 *   1. 刚装完设完密码就弹"网关会话失效"
 *   2. 关掉应用再打开跳到"连不上服务"，只有"清除登录信息"管用
 * 这里把"什么情况该等、什么情况该引导回桌面"钉死。
 */
describe('classifyGatewayFailure', () => {
  it('平台说 invalid token → 会话失效（不可重试，只能回桌面）', () => {
    const kind = classifyGatewayFailure({ status: 200, raw: 'invalid token' });
    expect(kind).toBe(GATEWAY_FAILURE.SESSION_INVALID);
    expect(isRetryableFailure(kind)).toBe(false);
  });

  it('平台错误页（HTML）→ 应用还没就绪，可重试', () => {
    const kind = classifyGatewayFailure({ status: 404, raw: '<!doctype html><html>' });
    expect(kind).toBe(GATEWAY_FAILURE.APP_NOT_READY);
    expect(isRetryableFailure(kind)).toBe(true);
  });

  it('502/503/504 → 应用还没就绪（按需启动那几秒），可重试', () => {
    for (const status of [502, 503, 504]) {
      const kind = classifyGatewayFailure({ status, raw: 'Bad Gateway' });
      expect(kind).toBe(GATEWAY_FAILURE.APP_NOT_READY);
      expect(isRetryableFailure(kind)).toBe(true);
    }
  });

  it('status 0（fetch 失败）→ 网络不通，可重试', () => {
    const kind = classifyGatewayFailure({ status: 0, raw: '' });
    expect(kind).toBe(GATEWAY_FAILURE.NETWORK);
    expect(isRetryableFailure(kind)).toBe(true);
  });

  it('其它非 JSON（限流页之类）→ OTHER，不谎称会话失效、也不自动重试', () => {
    const kind = classifyGatewayFailure({ status: 429, raw: 'too many requests' });
    expect(kind).toBe(GATEWAY_FAILURE.OTHER);
    expect(isRetryableFailure(kind)).toBe(false);
  });

  it('提示文案按类型分开：会话失效让人回桌面，没就绪说会自动重试', () => {
    expect(gatewayFailureHint(GATEWAY_FAILURE.SESSION_INVALID)).toContain('桌面');
    expect(gatewayFailureHint(GATEWAY_FAILURE.APP_NOT_READY)).toContain('自动重试');
    expect(gatewayFailureHint(GATEWAY_FAILURE.NETWORK)).toContain('网络');
    // 别把"重新登录飞牛"当成万能解药
    expect(gatewayFailureHint(GATEWAY_FAILURE.APP_NOT_READY)).not.toContain('重新登录');
  });
});

describe('autoRecoverSession（清了再重载，只做一次）', () => {
  function fakeLocation() {
    const calls = [];
    return { href: 'https://nas/app/niupic?token=abc', replace: (u) => calls.push(u), calls };
  }

  it('地址里带凭据且没试过 → 清本机登录信息后重载一次', () => {
    const storage = fakeStorage();
    const loc = fakeLocation();
    globalThis.document = { get cookie() { return ''; }, set cookie(_v) {} };

    expect(autoRecoverSession('?token=abc', storage, loc)).toBe(true);
    expect(loc.calls).toEqual(['https://nas/app/niupic?token=abc']);
    expect(hasRetried(storage)).toBe(true);
  });

  it('没有凭据 → 仍然清本机状态后重载一次（首次设密的真机情况）', () => {
    const storage = fakeStorage();
    const loc = fakeLocation();
    globalThis.document = { get cookie() { return ''; }, set cookie(_v) {} };
    expect(autoRecoverSession('', storage, loc)).toBe(true);
    expect(loc.calls).toEqual(['https://nas/app/niupic?token=abc']);
  });

  it('已经自动恢复过一次 → 不再重载（不许刷屏）', () => {
    const storage = fakeStorage();
    markRetried(storage);
    const loc = fakeLocation();
    expect(autoRecoverSession('?token=abc', storage, loc)).toBe(false);
    expect(loc.calls).toEqual([]);
  });
});

describe('platformLoginUrl', () => {
  it('指向平台的登录页（而不是桌面首页）—— 会话卡住时桌面首页可能还显示"已登录"', () => {
    // 用通用示例地址：测试夹具同样不该带真实内网 IP（规范 6.1）
    expect(platformLoginUrl('http://localhost:5666')).toBe('http://localhost:5666/login');
  });
});

// ---------------------------------------------------------------------------
// 决策收敛（2.6.2 新增）
//
// 起因是三个调用点各写一遍"要不要重试"：AuthWrapper 的重试回调闭包住了旧的 attempt
// （退避时间表卡在第一档、次数上限永远到不了），App.jsx 还在按 error.code 判断
// （把"应用还没就绪"当成"会话失效"），Login.jsx 只显示"正在自动重试"却根本不重试。
// 现在统一走 decideFailureAction，attempt 由调用方显式传入。
// ---------------------------------------------------------------------------
describe('retryDelayFor（共用退避时间表）', () => {
  it('按时间表逐档变长，而不是一直用第一档', () => {
    expect(retryDelayFor(0)).toBe(500);
    expect(retryDelayFor(1)).toBe(800);
    expect(retryDelayFor(2)).toBe(1200);
    expect(retryDelayFor(3)).toBeGreaterThan(retryDelayFor(2));
  });

  it('用完就返回 null（上层据此收手，不能无限重试）', () => {
    expect(retryDelayFor(AUTO_RETRY_DELAYS.length)).toBeNull();
    expect(retryDelayFor(-1)).toBeNull();
    expect(retryDelayFor('abc')).toBeNull();
  });

  it('时间表总时长够扛过"按需启动"那几秒（规范 10.3 实测 4~5 秒）', () => {
    const total = AUTO_RETRY_DELAYS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(20000);
  });
});

describe('decideFailureAction（三处调用点共用）', () => {
  it('应用没就绪 → 自动重试，并给出这一档的等待时间与下一次的序号', () => {
    const d = decideFailureAction({ kind: GATEWAY_FAILURE.APP_NOT_READY, attempt: 0 });
    expect(d.action).toBe(FAILURE_ACTION.RETRY);
    expect(d.delay).toBe(500);
    expect(d.attempt).toBe(1);
  });

  it('没就绪的重试次数用完 → 收手给说明页（不再无限打网关）', () => {
    const d = decideFailureAction({ kind: GATEWAY_FAILURE.APP_NOT_READY, attempt: AUTO_RETRY_DELAYS.length });
    expect(d.action).toBe(FAILURE_ACTION.SCREEN);
  });

  it('网络抖动同样自动重试', () => {
    expect(decideFailureAction({ kind: GATEWAY_FAILURE.NETWORK, attempt: 0 }).action).toBe(FAILURE_ACTION.RETRY);
  });

  it('会话真失效且地址里还有凭据 → 自动恢复（清了再重载）', () => {
    const d = decideFailureAction({ kind: GATEWAY_FAILURE.SESSION_INVALID, attempt: 0, canRecover: true });
    expect(d.action).toBe(FAILURE_ACTION.RECOVER);
  });

  it('会话失效但没有凭据 / 已经恢复过 → 直接给说明页（不空转）', () => {
    expect(decideFailureAction({ kind: GATEWAY_FAILURE.SESSION_INVALID, canRecover: false }).action)
      .toBe(FAILURE_ACTION.SCREEN);
  });

  it('会话失效**不会被重试**（重试换不到新凭据，只会白刷）', () => {
    const d = decideFailureAction({ kind: GATEWAY_FAILURE.SESSION_INVALID, attempt: 0, canRecover: false });
    expect(d.action).not.toBe(FAILURE_ACTION.RETRY);
  });

  it('OTHER（限流页之类）既不重试也不自动恢复，如实给说明页', () => {
    expect(decideFailureAction({ kind: GATEWAY_FAILURE.OTHER, attempt: 0 }).action).toBe(FAILURE_ACTION.SCREEN);
  });

  it('kind 缺失时按"不可重试"处理（宁可不打扰用户，也别盲目刷请求）', () => {
    expect(decideFailureAction({}).action).toBe(FAILURE_ACTION.SCREEN);
    expect(decideFailureAction().action).toBe(FAILURE_ACTION.SCREEN);
  });
});

describe('canAutoRecoverNow', () => {
  it('地址里带凭据且本次会话没恢复过 → 可以自动恢复', () => {
    expect(canAutoRecoverNow('?token=abc', fakeStorage())).toBe(true);
  });

  it('恢复过一次就不再自动恢复（避免重载循环）', () => {
    const s = fakeStorage();
    markRetried(s);
    expect(canAutoRecoverNow('?token=abc', s)).toBe(false);
  });

  it('地址里没有凭据、本会话没恢复过 → 仍允许自动恢复一次', () => {
    expect(canAutoRecoverNow('', fakeStorage())).toBe(true);
  });
});
