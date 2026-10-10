// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 登录页面
 */

import { useState } from 'react';
import { authAPI } from '../api/auth';
import { setToken } from '../api/client';
import { useAuthStore } from '../stores/useAuthStore';
import { withBase } from '../utils/appBase';
import {
  FAILURE_ACTION, GATEWAY_FAILURE, autoRecoverSession, canAutoRecoverNow,
  decideFailureAction, gatewayFailureHint, sleep,
} from '../utils/gatewayRecovery';

/**
 * 登录页 Logo 的两个候选地址。
 *
 * 必须走 withBase()：应用挂在飞牛统一网关的 `/app/niupic/` 之后，
 * 写成 `/ICON_256.PNG` 会打到**平台根路径**上 —— 真机实测那里回的是
 * 桌面网页（404 text/html），浏览器解不出图 → 触发 onError → 再设成同样
 * 404 的 `/favicon.png` → 再触发 onError …… **无限循环，logo 一直闪**。
 */
const LOGO_SOURCES = [withBase('/ICON_256.PNG'), withBase('/favicon.png')];

export default function Login() {
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Logo 降级下标：0 = ICON_256.PNG，1 = favicon.png，2 = 都不行（画占位徽标）
  const [logoIndex, setLogoIndex] = useState(0);
  
  const { hasPassword, setAuthStatus } = useAuthStore();

  const handleSubmit = async (e) => {
    e.preventDefault();
    
    if (!password) {
      setError('请输入密码');
      return;
    }

    if (password.length < 4) {
      setError('密码长度至少为 4 位');
      return;
    }

    setLoading(true);
    setError('');

    try {
      /**
       * 提交（登录 / 首次设密）。
       *
       * 为什么要在这里自己重试：全新安装后头几秒，应用才刚被平台拉起来，
       * 网关会回 502/503 —— 此时界面文案说"正在自动重试"，但登录页并不会重试，
       * 用户点了确认只看到一句提示，会以为密码设错了。所以提交动作本身按共用
       * 时间表退避重试（应用起来之前不打扰用户），`attempt` 显式传递。
       */
      const submit = async (attempt = 0) => {
        try {
          return hasPassword
            ? await authAPI.login(password)
            : await authAPI.setupPassword(password);
        } catch (err) {
          const kind = (err && err.data && err.data.kind) || null;
          const decision = decideFailureAction({ kind, attempt, canRecover: canAutoRecoverNow() });

          if (decision.action === FAILURE_ACTION.RECOVER && autoRecoverSession()) {
            return null;   // 已发起重载，这一轮就到这里
          }
          if (decision.action === FAILURE_ACTION.RETRY) {
            setError(`应用正在启动，正在自动重试（第 ${decision.attempt} 次）…`);
            await sleep(decision.delay);
            return submit(decision.attempt);
          }
          throw err;
        }
      };

      const result = await submit();
      if (!result) return;   // 走了"清状态 + 重载"这条路

      // 保存 token
      setToken(result.token);

      // 更新认证状态（已设置密码 + 已认证）
      setAuthStatus(true, true);

    } catch (err) {
      const kind = (err && err.data && err.data.kind) || null;

      // 平台网关这条链路失败（会话失效 / 应用刚启动 / 网络不通）：
      // **不要**把「飞牛网关会话已失效，请重新登录」直接甩在设密码的流程里 ——
      // 刚装完第一次设密码时最容易撞上，用户会以为是自己密码设错了。
      // 先自动恢复（地址里还带着桌面签发的一次性凭据时，清掉本机可清状态再重载一次），
      // 恢复不了再按类型给出准确的下一步。
      if (kind === GATEWAY_FAILURE.SESSION_INVALID
        || kind === GATEWAY_FAILURE.APP_NOT_READY
        || kind === GATEWAY_FAILURE.NETWORK) {
        if (autoRecoverSession()) return;
        // 走到这里说明共用时间表已经用完（上面已经重试过若干次）
        setError(`${gatewayFailureHint(kind)}（已自动重试若干次仍未成功）`);
      } else if (err.status === 401) {
        // 密码错误，检查是否有剩余尝试次数信息
        if (err.data?.error?.remainingAttempts !== undefined) {
          const remaining = err.data.error.remainingAttempts;
          if (remaining > 0) {
            setError(`密码错误，剩余 ${remaining} 次尝试机会`);
          } else {
            setError('密码错误，已达到最大尝试次数，请稍后再试');
          }
        } else {
          setError('密码错误');
        }
      } else if (err.status === 429) {
        // 尝试次数过多
        setError(err.message || '登录尝试次数过多，请稍后再试');
      } else if (err.status === 400 && err.message) {
        setError(err.message);
      } else {
        setError(err.message || '操作失败，请稍后重试');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 dark:from-gray-900 dark:to-gray-800">
      <div className="w-full max-w-md">
        <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl p-8">
          {/* Logo */}
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center mb-4">
              {logoIndex < LOGO_SOURCES.length ? (
                <img
                  src={LOGO_SOURCES[logoIndex]}
                  alt="NiuPic Logo"
                  data-testid="login-logo"
                  className="w-20 h-20 object-contain"
                  onError={() => {
                    // 只往后降一级，而且**不把已失败的地址再设回去** ——
                    // 以前那版会把 src 设成同样 404 的路径，浏览器每次都触发
                    // onError，于是 logo 无限闪烁（真机上就是这么被发现的）。
                    setLogoIndex((i) => (i < LOGO_SOURCES.length ? i + 1 : i));
                  }}
                />
              ) : (
                // 两个地址都拿不到时，画一个不依赖网络的徽标，避免"碎图"图标
                <div
                  data-testid="login-logo-fallback"
                  className="w-20 h-20 rounded-2xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white flex items-center justify-center text-lg font-bold select-none"
                >
                  NiuPic
                </div>
              )}
            </div>
            <h1 className="text-3xl font-bold text-gray-900 dark:text-white mb-2">
              NiuPic
            </h1>
            <p className="text-gray-600 dark:text-gray-400">
              {hasPassword ? '请输入密码访问' : '首次使用，请设置访问密码'}
            </p>
          </div>

          {/* 表单 */}
          <form onSubmit={handleSubmit} className="space-y-6">
            <div>
              <label htmlFor="password" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                {hasPassword ? '访问密码' : '设置密码'}
              </label>
              <input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={hasPassword ? '请输入密码' : '至少 4 位字符'}
                className="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none transition"
                disabled={loading}
                autoFocus
              />
              {!hasPassword && (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  💡 密码将加密存储，请妥善保管
                </p>
              )}
            </div>

            {error && (
              <div className="p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800">
                <p className="text-sm text-red-600 dark:text-red-400">
                  {error}
                </p>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 px-4 bg-gradient-to-r from-blue-500 to-indigo-600 hover:from-blue-600 hover:to-indigo-700 text-white font-medium rounded-lg shadow-lg hover:shadow-xl transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loading ? (
                <span className="flex items-center justify-center">
                  <svg className="animate-spin -ml-1 mr-3 h-5 w-5 text-white" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                  </svg>
                  处理中...
                </span>
              ) : (
                hasPassword ? '登录' : '设置密码并进入'
              )}
            </button>
          </form>

          {/* 底部信息 */}
          <div className="mt-8 pt-6 border-t border-gray-200 dark:border-gray-700">
            <p className="text-center text-xs text-gray-500 dark:text-gray-400">
              轻量 · 快速 · 稳定的图片素材管理
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
