// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 读归档里的条目名 —— **构建脚本与校验脚本共用这一份**。
 *
 * 为什么必须收敛：2.6.2 之前，"读包内条目"这件事在两个脚本里各写了一遍，
 * 两遍都只认 tar：
 *
 *   · `scripts/build-fpk.js` 的 archiveEntries()：读不出就报"读不出包内条目"；
 *   · `scripts/check-donate-images.js` 的 listArchive()：读不出就当"不认识的包格式"。
 *
 * 于是 2.6.2 把源码包改成**真 zip** 之后，两个脚本同时读不了自己的产物 ——
 * 构建直接失败（`assertNoDistInside` 先炸），而失败信息还长得像"包有问题"。
 * 这类"同一件事写两遍"在本项目里已经栽过多次（排序字段、筛选参数、格式清单…），
 * 所以这里再收敛一次：**先看魔数，再决定用什么解**，zip / tar / tar.gz / fpk 全覆盖。
 *
 * 约定：
 *   · 目录：不在这里处理（调用方自己走文件系统）
 *   · `.fpk`：外层是 tar.gz，负载 `app.tgz` 是内层 tar.gz —— 两层都读
 *   · 读不了时返回 { entries: null, error }，**绝不把"读不了"当成"干净"**
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { isZipFile, listZipEntries } = require('./zip');

const MAX_STDOUT = 64 * 1024 * 1024;

/** 用 tar 列条目（tar 家族：.tar / .tar.gz / .tgz） */
function tarEntries(file, extraArgs = []) {
  const tried = [];
  for (const args of [['-tzf', file], ['-tf', file]]) {
    const result = spawnSync('tar', [...args, ...extraArgs], { encoding: 'utf8', maxBuffer: MAX_STDOUT });
    if (result.status === 0) return { entries: String(result.stdout).split('\n').filter(Boolean), error: null };
    const first = String(result.stderr || '').trim().split('\n')[0];
    if (first) tried.push(first);
  }
  return { entries: null, error: tried[0] || 'tar 读不出来' };
}

/**
 * 列出归档（tar / tar.gz / zip）里的条目名。
 *
 * @returns {{entries: string[]|null, error: string|null}}
 */
function listArchiveEntries(file) {
  try {
    fs.accessSync(file, fs.constants.R_OK);
  } catch {
    return { entries: null, error: '读不了（没有读权限或文件不存在）' };
  }

  const zipMagic = isZipFile(file);
  if (zipMagic === true) {
    const entries = listZipEntries(file);
    return entries
      ? { entries, error: null }
      : { entries: null, error: '有 zip 魔数但解析失败（包可能损坏）' };
  }
  if (zipMagic === null) return { entries: null, error: '打不开文件' };

  return tarEntries(file);
}

/**
 * fpk：外层（manifest / cmd / wizard / config / app.tgz…）**加上**内层 app.tgz 的负载。
 * 内层条目带上 `app.tgz!` 前缀，调用方一眼能看出它来自哪一层。
 *
 * @returns {{entries: string[]|null, error: string|null}}
 */
function listFpkEntries(file) {
  const outer = listArchiveEntries(file);
  if (!outer.entries) return outer;

  const entries = [...outer.entries];
  if (!outer.entries.includes('app.tgz')) return { entries, error: null };

  const inner = spawnSync('tar', ['-xzOf', file, 'app.tgz'], { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 });
  if (inner.status !== 0) return { entries: null, error: '读不出包内 app.tgz' };

  const nested = spawnSync('tar', ['-tzf', '-'], { input: inner.stdout, encoding: 'utf8', maxBuffer: MAX_STDOUT });
  if (nested.status !== 0) return { entries: null, error: '读不出 app.tgz 的条目' };

  for (const name of String(nested.stdout).split('\n').filter(Boolean)) {
    entries.push(`app.tgz!${name}`);
  }
  return { entries, error: null };
}

/** 按扩展名/魔数判断该用哪条路（校验脚本的入口用） */
function listEntriesAuto(file) {
  return /\.fpk$/i.test(file) ? listFpkEntries(file) : listArchiveEntries(file);
}

module.exports = {
  listArchiveEntries,
  listFpkEntries,
  listEntriesAuto,
  isZipFile,
  listZipEntries,
  basename: path.basename,
};
