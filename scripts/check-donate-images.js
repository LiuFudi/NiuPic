// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 守门检查：收款码不得以**图片文件**存在（源码树 / 源码包 / 成品包）。
 *
 * 为什么（《打赏功能规范》5.1/5.2、《开发规范》6.1）：包内或安装目录里只要有一个独立的
 * 收款码图片文件，拆包换一张、甚至在已安装目录里直接覆盖，就能把它换成别人的收款码 ——
 * 用户以为在支持原作者，实际打给了别人。所以收款码必须**内嵌成 data URI**（在代码里）。
 *
 * 识别规则只认一份真源：`scripts/donate-image-rules.json`（前端单测读同一个文件）。
 * 判定 = 是图片（后缀）**且** 路径里带收款码意味的词 —— 只看后缀会误伤图标/logo，
 * 只看名字会漏掉 `donate/1.png` 这类。
 *
 * 用法：
 *   node scripts/check-donate-images.js <路径> [更多路径…]
 * 路径可以是：目录（递归）、`.tar.gz` / `.zip`（读条目名）、`.fpk`
 * （**外层与内层 app.tgz 一起扫** —— 成品包的负载是嵌套的 tar.gz）。
 *
 * 退出码 0 = 干净，1 = 命中（构建脚本据此中止）。
 * ⚠️ 只打印**路径名**，绝不打印任何文件内容 —— 收款码本身不该出现在日志里。
 */

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const { listArchiveEntries, listFpkEntries } = require('./lib/archive');

const RULES = JSON.parse(fs.readFileSync(path.join(__dirname, 'donate-image-rules.json'), 'utf8'));
const IMAGE_EXT = new RegExp(RULES.imageExt, 'i');
const SUSPECT_NAME = new RegExp(RULES.suspectName, 'i');
const SKIP_DIRS = new Set(RULES.skipDirs || []);

/** 扫不成的路径数：有它在，结论就不能是"干净"（否则等于自证清白） */
let scanErrors = 0;

/** 单个条目名是否违规（分隔符统一成 /） */
function isOffender(entry) {
  const rel = String(entry).replace(/\\/g, '/');
  if (!IMAGE_EXT.test(rel)) return false;
  return SUSPECT_NAME.test(rel);
}

function scanDir(root, hits) {
  const walk = (dir, relBase) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // 读不了就说读不了 —— 不要抛一坨栈让人以为是脚本坏了
      const reason = error.code === 'EACCES' || error.code === 'EPERM' ? '没有读权限' : error.code || error.message;
      console.error(`✖ 扫不了目录 ${dir}：${reason}`);
      scanErrors += 1;
      return;
    }
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel);
      } else if (isOffender(rel)) {
        hits.push(rel);
      }
    }
  };
  walk(root, '');
}

/** 读包内条目：zip / tar / tar.gz / fpk（外层 + 内层 app.tgz）都走 scripts/lib/archive.js */
function readEntries(file) {
  return /\\.fpk$/i.test(file) ? listFpkEntries(file) : listArchiveEntries(file);
}

function main() {
  const targets = process.argv.slice(2);
  if (targets.length === 0) {
    console.error('用法: node scripts/check-donate-images.js <目录或包文件> [更多路径…]');
    process.exit(1);
  }

  const hits = [];
  for (const target of targets) {
    if (!fs.existsSync(target)) {
      console.error(`✖ 路径不存在: ${target}`);
      process.exit(1);
    }
    if (fs.statSync(target).isDirectory()) {
      scanDir(target, hits);
    } else {
      const { entries, error } = readEntries(target);
      if (!entries) {
        // 说清楚是"读不了"还是"不支持"，别让人对着"不认识的包格式"去猜权限问题
        console.error(`✖ 扫不了 ${target}：${error}`);
        console.error('  支持的输入：目录 / .fpk / .tar.gz / .tar / .zip（真 zip 或 tar 都按内容识别）');
        process.exit(1);
      }
      for (const entry of entries) {
        if (isOffender(entry)) hits.push(`${path.basename(target)}!${entry}`);
      }
    }
    console.log(`check-donate-images: 已扫描 ${target}`);
  }

  if (scanErrors > 0) {
    console.error(`\n✖ 有 ${scanErrors} 处没扫成（见上）—— 这次检查的结论不可信，先解决读取问题`);
    process.exit(1);
  }

  if (hits.length > 0) {
    console.error('\n✖ 发现收款码图片文件（必须内嵌成 data URI，不能作为文件存在）：');
    for (const hit of hits) console.error(`  - ${hit}`);
    console.error('\n修复：删掉这些文件，把收款码内嵌进 frontend/src/assets/donateQr.js（见 scripts/make-donate-qr.js 的说明）。');
    process.exit(1);
  }

  console.log('✅ 没有收款码图片文件');
}

main();
