// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 认证包装器
 * 检查认证状态，未认证时显示登录页面
 */

import { useEffect, useRef, useState } from 'react';
import { useAuthStore } from '../stores/useAuthStore';
import { authAPI } from '../api/auth';
import { getToken } from '../api/client';
import { appBase, apiBase } from '../utils/appBase';
import {
  FAILURE_ACTION, GATEWAY_FAILURE, autoRecoverSession, canAutoRecoverNow, clearLocalSession,
  decideFailureAction, gatewayFailureHint, platformLoginUrl, sleep,
} from '../utils/gatewayRecovery';
import Login from './Login';
import { AlertTriangle, RefreshCw, ExternalLink } from 'lucide-react';

export default function AuthWrapper({ children }) {
  const { hasPassword, isAuthenticated, isChecking, setAuthStatus, logout } = useAuthStore();
  // 平台网关把请求拦下时（会话失效）单独记一条：这种情况**不能**当成"没设口令"放行。
  // 存整个错误对象（含 status / 原始响应片段），界面上给折叠的"诊断信息"。
  const [gatewayError, setGatewayError] = useState(null);
  // 应用刚被按需启动的那几秒会连续失败 —— 这段用自动重试扛过去，不要立刻甩错误页
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  // 卸载后不要再继续重试（递归重试必须有个"停"的开关）
  const cancelledRef = useRef(false);

  useEffect(() => {
    // StrictMode 开发模式会执行一次 setup -> cleanup -> setup。
    // cleanup 把 cancelledRef 置 true 后，第二次 setup 必须显式复位，
    // 否则后续的重试判断会永久停在“已取消”。
    cancelledRef.current = false;

    // 检查认证状态
    checkAuth();

    // 监听 401 未授权事件
    const handleUnauthorized = () => {
      logout();
    };

    window.addEventListener('auth:unauthorized', handleUnauthorized);
    return () => {
      window.removeEventListener('auth:unauthorized', handleUnauthorized);
      cancelledRef.current = true;
    };
  }, []);

  /**
   * 检查认证状态。
   *
   * `attempt` **由参数显式传递**，不读组件 state 里的计数 —— 之前那版用
   * `setTimeout(() => { setRetryAttempt(n => n+1); checkAuth(); })`，回调里调用的
   * 还是旧渲染的 checkAuth，闭包里的 attempt 永远不涨：退避时间表卡在第一档（一直 500ms）、
   * 次数上限也永远到不了。递归 + 显式参数把这类 bug 从根上去掉。
   */
  const checkAuth = async (attempt = 0) => {
    try {
      setGatewayError(null);
      const status = await authAPI.getAuthStatus();
      const token = getToken();

      console.log('🔐 认证状态检查:', { hasPassword: status.hasPassword, hasToken: !!token });

      // 会话有效性优先用服务端给的 authenticated（它认 HttpOnly Cookie），
      // 没有这个字段时再退回"看 localStorage 有没有 token"的老逻辑
      const authenticated = typeof status.authenticated === 'boolean'
        ? status.authenticated
        : (status.hasPassword ? !!token : true);
      setAuthStatus(status.hasPassword, authenticated);
      setRetrying(false);
      setRetryAttempt(0);
    } catch (error) {
      const kind = (error && error.data && error.data.kind) || null;
      console.error('❌ 检查认证状态失败:', error);

      // 平台网关这条链路失败（或后端整体连不上）：先分清"应用还没起来"与"会话真失效"，
      // 再决定"自动重试 / 自动恢复 / 给说明页" —— 绝不能一律报"会话失效"（2026-09 的误报）。
      if (kind || error.code === 'GATEWAY_SESSION_INVALID' || error.code === 'GATEWAY_HTML_RESPONSE') {
        const effectiveKind = kind || GATEWAY_FAILURE.SESSION_INVALID;
        const decision = decideFailureAction({
          kind: effectiveKind,
          attempt,
          canRecover: canAutoRecoverNow(),
        });

        // ① 会话真失效、且地址里还有桌面签发的凭据：清掉本页能清的旧状态再重载
        //    （实测：只重载不清理会继续被拒 ——"清除本机登录信息"之所以有效，正是因为它清了）
        if (decision.action === FAILURE_ACTION.RECOVER) {
          if (autoRecoverSession()) return;
        }

        // ② 应用刚被启动 / 网络抖动：按共用时间表自动重试，界面显示"正在连接"，不吓用户
        if (decision.action === FAILURE_ACTION.RETRY) {
          setGatewayError(null);
          setRetrying(true);
          setRetryAttempt(decision.attempt);
          console.warn(`⚠️ 服务还没就绪（${effectiveKind}），${decision.delay}ms 后自动重试（第 ${decision.attempt} 次）`);
          await sleep(decision.delay);
          if (cancelledRef.current) return;
          return checkAuth(decision.attempt);
        }

        // ③ 重试次数用完 / 不可重试：给一页按类型写清楚的说明
        setRetrying(false);
        setGatewayError({ ...error, kind: effectiveKind });
        return;
      }

      if (error.status === 401) {
        // 明确的 401 错误，说明需要认证
        setAuthStatus(true, false);
      } else {
        // 其它错误：**不要**再"假设未设密码"放行（那会把已设密码的用户带到"首次设置密码"页），
        // 给一页可重试的说明更准确
        console.warn('⚠️ 无法验证认证状态，给出可重试的说明页');
        setRetrying(false);
        setGatewayError({ ...error, kind: GATEWAY_FAILURE.OTHER });
      }
    }
  };

  // 自动重试中：应用可能刚被按需启动，这几秒只显示"正在连接"，不要甩一页错误
  if (retrying && !gatewayError) {
    return (
      <div
        data-testid="gateway-retrying"
        className="min-h-screen flex flex-col items-center justify-center gap-4 bg-gray-50 dark:bg-gray-900 p-6 text-center"
      >
        <div className="w-12 h-12 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
        <div className="text-lg font-medium text-gray-700 dark:text-gray-300">正在连接 NiuPic 服务…</div>
        <div className="text-sm text-gray-500 dark:text-gray-400">
          应用可能刚被启动，等几秒就好（第 {Math.max(1, retryAttempt)} 次重试）
        </div>
      </div>
    );
  }

  // 连不上时：按**失败类型**给准确、可执行的说明（不再一律让人重新登录）
  if (gatewayError) {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    // 平台登录页（会话真失效、且桌面也已登出时才会用到这一步）
    const loginUrl = platformLoginUrl(origin);
    const kind = gatewayError.kind || null;
    const detail = gatewayError && gatewayError.data ? gatewayError.data.raw : '';

    const retryNow = () => {
      setGatewayError(null);
      setRetryAttempt(0);
      setRetrying(false);
      useAuthStore.setState({ isChecking: true });
      checkAuth(0);
    };
    const clearAndReload = () => {
      const cleared = clearLocalSession();
      console.info(`已清除本机登录信息（${cleared} 个 Cookie），重新加载本页`);
      try {
        window.location.reload();
      } catch {
        retryNow();
      }
    };

    return (
      <div
        data-testid="gateway-error"
        className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900 p-6"
      >
        <div className="max-w-lg w-full bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-8">
          <div className="flex justify-center mb-4">
            <AlertTriangle className="w-12 h-12 text-amber-500" />
          </div>
          <h1 className="text-xl font-semibold text-gray-900 dark:text-white mb-3 text-center">
            连接不到 NiuPic 服务
          </h1>
          <p className="text-sm text-gray-600 dark:text-gray-300 leading-relaxed mb-5 text-center">
            {gatewayFailureHint(kind)}
          </p>

          {kind === GATEWAY_FAILURE.SESSION_INVALID && (
            <ol className="text-left text-sm text-gray-600 dark:text-gray-300 space-y-2 mb-5 list-decimal pl-5">
              <li>
                回到<strong>飞牛桌面</strong>，点桌面上的<strong>「牛图库」图标</strong>重新打开
                —— 新凭据只能由桌面在打开时签发
              </li>
              <li>
                如果桌面本身也已经退出登录，先<strong>重新登录飞牛</strong>，再点桌面图标
              </li>
              <li>不要用书签 / 历史记录打开应用地址，也别反复刷新这一页</li>
            </ol>
          )}

          <div className="text-left text-xs text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-900/60 rounded-lg p-3 mb-5 leading-relaxed">
            <div className="font-medium text-gray-600 dark:text-gray-300 mb-1">还连不上时按顺序试：</div>
            {/* 这里**不要**写具体地址（哪怕是"示例"）：当初写的是作者自己 NAS 的内网 IP，
                它会随界面发给所有人 —— 规范 6.1 明确禁止交付物里出现内网 IP/主机名。 */}
            <div>① 确认桌面和应用是<strong>同一个地址</strong>（同一个 IP、同一个端口，别一个用 IP 一个用主机名）</div>
            <div>② 在「应用中心 → 牛图库」确认应用处于<strong>运行中</strong>（被停掉就点启动）</div>
            <div>③ 换一个<strong>无痕窗口</strong>重新登录，排除浏览器禁用 Cookie / 拦截脚本</div>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-3">
            <button
              type="button"
              data-testid="gateway-retry"
              onClick={retryNow}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm"
            >
              <RefreshCw className="w-4 h-4" />
              重试
            </button>
            <button
              type="button"
              data-testid="gateway-clear-relogin"
              onClick={clearAndReload}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 text-sm hover:bg-gray-50 dark:hover:bg-gray-700"
            >
              清除本机登录信息并重试
            </button>
            <a
              href={loginUrl}
              target="_blank"
              rel="noreferrer"
              data-testid="gateway-open-desktop"
              className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg border border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-300 text-sm hover:bg-blue-50 dark:hover:bg-blue-900/30"
            >
              <ExternalLink className="w-4 h-4" />
              重新登录飞牛
            </a>
          </div>

          {detail ? (
            <details className="mt-5 text-left">
              <summary className="text-xs text-gray-400 cursor-pointer">诊断信息（反馈问题时请附上）</summary>
              <pre className="mt-2 text-[11px] text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-900/60 rounded p-2 overflow-auto max-h-32 whitespace-pre-wrap break-all">
{`请求：${apiBase()}/auth/status
类型：${kind || '未知'}
HTTP：${gatewayError.status}
响应：${String(detail).slice(0, 200)}`}
              </pre>
            </details>
          ) : null}
        </div>
      </div>
    );
  }

  // 检查中，显示加载状态
  if (isChecking) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-gray-50 dark:bg-gray-900">
        <div className="flex flex-col items-center gap-4">
          <div className="w-12 h-12 border-4 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
          <div className="text-lg font-medium text-gray-700 dark:text-gray-300">
            正在检查认证状态...
          </div>
        </div>
      </div>
    );
  }

  // 未设置密码，强制设置（首次使用）
  if (!hasPassword) {
    return <Login />;
  }

  // 已设置密码但未认证，显示登录页面
  if (hasPassword && !isAuthenticated) {
    return <Login />;
  }

  // 已认证，显示应用
  return children;
}
