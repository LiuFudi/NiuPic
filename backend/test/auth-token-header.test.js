// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  APP_TOKEN_HEADER, createAuthMiddleware, generateToken,
} = require('../src/middleware/authMiddleware');

function fakeResponse() {
  return {
    append() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('网关模式下从 X-NiuPic-Token 认证，不依赖 Authorization', () => {
  const secret = 'test-secret';
  const token = generateToken(secret);
  const middleware = createAuthMiddleware(() => 'hash', () => secret);
  const req = {
    originalUrl: '/app/niupic/api/library',
    headers: { [APP_TOKEN_HEADER]: token },
  };
  const res = fakeResponse();
  let called = false;

  middleware(req, res, () => { called = true; });

  assert.equal(called, true);
  assert.equal(res.statusCode, undefined);
});

test('端口模式仍兼容 Authorization Bearer', () => {
  const secret = 'test-secret';
  const token = generateToken(secret);
  const middleware = createAuthMiddleware(() => 'hash', () => secret);
  const req = {
    originalUrl: '/api/library',
    headers: { authorization: `Bearer ${token}` },
  };
  const res = fakeResponse();
  let called = false;

  middleware(req, res, () => { called = true; });

  assert.equal(called, true);
  assert.equal(res.statusCode, undefined);
});
