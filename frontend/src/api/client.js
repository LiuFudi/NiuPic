// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

import { appBase, apiBase } from '../utils/appBase.js';
import { classifyGatewayFailure, GATEWAY_FAILURE } from '../utils/gatewayRecovery.js';

/**
 * HTTP 客户端
 * 使用原生 Fetch API
 */

const API_BASE = apiBase();
export const APP_TOKEN_HEADER = 'X-NiuPic-Token';

/**
 * API 错误类
 */
class APIError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'APIError';
    this.status = status;
    this.data = data;
    // 统一暴露一个 code：既认"客户端自己标的"（如 GATEWAY_SESSION_INVALID），
    // 也认服务端返回的 error.code（如 PASSWORD_NOT_SET）——
    // 调用方只需要看 error.code，不用记住两种嵌套结构。
    this.code = (data && (data.code || (data.error && data.error.code))) || null;
  }
}

/**
 * 获取存储的 Token
 */
function getToken() {
  return localStorage.getItem('niupic_token');
}

/**
 * 设置 Token
 */
function setToken(token) {
  if (token) {
    localStorage.setItem('niupic_token', token);
  } else {
    localStorage.removeItem('niupic_token');
  }
}

/**
 * 发送请求
 */
/**
 * 读响应体：**先当文本读，再尝试解析 JSON**。
 *
 * 为什么不能直接 `response.json()`：应用是挂在飞牛统一网关后面的，
 * 网关在会话失效时返回的既不是 JSON、也不是 401 —— 实测是
 *
 *     HTTP/1.1 200 OK
 *     Content-Type: text/plain; charset=utf-8
 *
 *     invalid token
 *
 * 直接 `json()` 会抛 `Unexpected token 'i', "invalid token" is not valid JSON`：
 * 用户看到的就是这句天书，而且**后面判断状态的代码根本不会执行**
 * （401 该触发的登出、该给的提示全都跳过）。200 + 非 JSON 尤其危险：
 * 会被当成"成功但数据为空"。所以这里统一按"文本 → 试解析"处理。
 */
async function readBody(response) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    return { data: null, raw: '', nonJson: false };
  }
  if (text.length === 0) return { data: null, raw: '', nonJson: false };
  try {
    return { data: JSON.parse(text), raw: text, nonJson: false };
  } catch {
    return { data: null, raw: text, nonJson: true };
  }
}

/**
 * 非 JSON 响应该怎么报 —— 先分类，再给"该做什么"。
 *
 * 分类规则只有一处（`utils/gatewayRecovery.js` 的 classifyGatewayFailure）：
 *   SESSION_INVALID → 平台会话真失效，只有桌面能签发新凭据（不可重试）
 *   APP_NOT_READY   → 网关 502/503/504 或平台错误页：应用刚被启动，**可以重试**
 *   NETWORK/OTHER   → 网络不通 / 其它非 JSON，如实报出来
 *
 * 2026-09 的两个误报都源于"一律当成会话失效"：刚装完设密码、以及关掉应用再打开时，
 * 用户看到的是"会话已失效、请重新登录"，而其实只是应用还没起来 —— 见 gatewayRecovery.js。
 * 错误对象带上 `kind` 与 `retryable`，界面据此决定"自动重试"还是"引导回桌面"。
 */
function nonJsonError(response, raw) {
  const snippet = raw.trim().slice(0, 120);
  const kind = classifyGatewayFailure({ status: response.status, raw: snippet });

  if (kind === GATEWAY_FAILURE.SESSION_INVALID) {
    return new APIError(
      '飞牛网关会话已失效：平台没有认下这次请求。请回到飞牛桌面，点桌面上的「牛图库」图标重新打开。',
      response.status,
      { code: 'GATEWAY_SESSION_INVALID', kind, retryable: false, raw: snippet }
    );
  }

  if (kind === GATEWAY_FAILURE.APP_NOT_READY) {
    return new APIError(
      `NiuPic 服务还没就绪（HTTP ${response.status}）—— 刚安装或刚被启动时会有几秒这样，正在自动重试。`,
      response.status,
      { code: 'GATEWAY_HTML_RESPONSE', kind, retryable: true, raw: snippet }
    );
  }

  return new APIError(
    `服务端返回了非 JSON 响应（HTTP ${response.status}）：${snippet || '空内容'}`,
    response.status,
    { code: 'NON_JSON_RESPONSE', kind, retryable: false, raw: snippet }
  );
}

async function request(url, options = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...options.headers
  };

  // 网关模式下不要使用 Authorization：飞牛网关会把这个头当作平台凭据校验，
  // 看到应用自己的 JWT 后回 `invalid token`。应用 JWT 改用专属头，Cookie 仍用于图片。
  if (token) {
    if (appBase()) headers[APP_TOKEN_HEADER] = token;
    else headers.Authorization = `Bearer ${token}`;
  }

  const config = {
    headers,
    ...options
  };

  try {
    const response = await fetch(`${API_BASE}${url}`, config);
    const { data, raw, nonJson } = await readBody(response);

    // 非 JSON：先按失败处理（不管 HTTP 状态码是多少），再走下面的鉴权分支
    if (nonJson) {
      if (response.status === 401) {
        handleUnauthorized(url);
      }
      throw nonJsonError(response, raw);
    }

    if (!response.ok) {
      // 401 未授权处理
      if (response.status === 401) {
        handleUnauthorized(url);
      }

      throw new APIError(
        data?.error?.message || data?.error || 'Request failed',
        response.status,
        data
      );
    }

    // 直接返回数据，不包装
    if (data === null) return null;
    return data.data !== undefined ? data.data : data;
  } catch (error) {
    if (error instanceof APIError) {
      throw error;
    }

    // 网络错误（fetch 本身失败）：也带上分类，界面据此自动重试（网络抖动不该丢一页报错）
    throw new APIError(
      error.message || 'Network error',
      0,
      { code: 'NETWORK_ERROR', kind: GATEWAY_FAILURE.NETWORK, retryable: true }
    );
  }
}

/** 401 的统一处理：清 token + 通知界面回登录页（认证检查接口除外，避免自我循环） */
function handleUnauthorized(url) {
  const isAuthCheck = url.includes('/auth/status');
  if (isAuthCheck) return;
  setToken(null);
  window.dispatchEvent(new Event('auth:unauthorized'));
}

/**
 * GET 请求
 */
function get(url, options = {}) {
  return request(url, { method: 'GET', ...options });
}

/**
 * POST 请求
 */
function post(url, body, options = {}) {
  return request(url, { 
    method: 'POST', 
    body: JSON.stringify(body),
    ...options 
  });
}

/**
 * PUT 请求
 */
function put(url, body, options = {}) {
  return request(url, { 
    method: 'PUT', 
    body: JSON.stringify(body),
    ...options 
  });
}

/**
 * PATCH 请求
 */
function patch(url, body, options = {}) {
  return request(url, { 
    method: 'PATCH', 
    body: JSON.stringify(body),
    ...options 
  });
}

/**
 * DELETE 请求
 * 支持带 body 的 DELETE 请求（用于批量删除等操作）
 */
function del(url, body, options = {}) {
  // 如果 body 是对象（非 options），则作为请求体发送
  if (body && typeof body === 'object' && !body.method) {
    return request(url, { 
      method: 'DELETE', 
      body: JSON.stringify(body),
      ...options 
    });
  }
  // 否则，body 实际上是 options
  return request(url, { method: 'DELETE', ...body });
}

export const api = {
  get,
  post,
  put,
  patch,
  delete: del
};

export { APIError, getToken, setToken };
