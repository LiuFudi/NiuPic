// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 收款码处理脚本。
 *
 * **唯一真源是 `frontend/src/assets/donateQr.js`** —— 内嵌 data URI 的模块。
 * 源码树里**不允许**存在收款码图片文件（《打赏功能规范》5.1/5.2、《开发规范》6.1）：
 * 包内、甚至已安装目录里只要有独立图片文件，拆包覆盖一张就能换成别人的收款码，
 * 一行代码都不用改 —— 用户以为在支持原作者，实际打给了别人。
 *
 * 那怎么换码？把新原图放到**源码树之外**的目录，再跑这个脚本：
 *   默认目录：`/vol1/1000/软件开发/收款码/`（源码树、源码包和包体之外）
 *   也可用环境变量指定：`DONATE_QR_SRC_DIR=<目录> node scripts/make-donate-qr.js`
 * 生成物是代码里的一个 data URI —— diff 与交付物里都看不到图片文件。
 *
 * 原图不在时（绝大多数情况：直接 clone），本脚本改为**校验**已内嵌的模块：
 * 存在、每个 key 都是 data URI、能被解码、PNG 尺寸 ≥ 500px。
 * 校验不过才报错退出 —— "手上没有原图"不该成为构建失败的理由。
 *
 * 用法: node scripts/make-donate-qr.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = process.env.DONATE_QR_SRC_DIR || '/vol1/1000/软件开发/收款码';
const OUTPUT = path.join(ROOT, 'frontend', 'src', 'assets', 'donateQr.js');

// key 与 donate.json 里 qrcodes[].key 对应
const IMAGES = {
  wechat: ['微信.jpg', 'wechat.jpg', 'wechat.png'],
  alipay: ['支付宝.jpg', 'alipay.jpg', 'alipay.png'],
};

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const HEADER = `// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.
//
// 本文件由 scripts/make-donate-qr.js 生成，请勿手改。
// 收款码以 data URI 形式内嵌在这里：源码树、源码包、安装包内与安装后的目录里
// 都不存在一个"覆盖掉就能换成别人的收款码"的独立图片文件。`;

/** 用源码树之外的原图生成模块内容 */
function build() {
  const entries = [];
  for (const key of Object.keys(IMAGES).sort()) {
    const file = findSource(key);
    if (!file) throw new Error(`缺少收款码原图: ${path.join(SRC_DIR, IMAGES[key][0])}`);
    const mime = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const base64 = fs.readFileSync(file).toString('base64');
    entries.push(`  ${key}: 'data:${mime};base64,${base64}',`);
  }
  return `${HEADER}\nexport const DONATE_QR = {\n${entries.join('\n')}\n};\n\nexport default DONATE_QR;\n`;
}

function findSource(key) {
  return IMAGES[key]
    .map((name) => path.join(SRC_DIR, name))
    .find((file) => fs.existsSync(file));
}

/** PNG 尺寸（IHDR 在固定位置：8 字节签名 + 4 长度 + 4 类型，随后就是宽高） */
function pngSize(buffer) {
  const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(SIGNATURE)) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * 没有原图时：校验已内嵌的模块。
 * @returns {Array<{key: string, bytes: number, size: string|null}>} 概要（**不含**收款码内容）
 */
function verifyEmbedded() {
  const rel = path.relative(ROOT, OUTPUT);
  if (!fs.existsSync(OUTPUT)) {
    throw new Error(`既没有原图（${SRC_DIR}），也没有内嵌模块 ${rel} —— 打赏入口会没有收款码`);
  }
  const text = fs.readFileSync(OUTPUT, 'utf8');
  if (!text.includes('export const DONATE_QR')) {
    throw new Error(`${rel} 里没有 DONATE_QR 导出`);
  }

  const summary = [];
  for (const key of Object.keys(IMAGES).sort()) {
    const match = text.match(new RegExp(`${key}:\\s*'data:(image\\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)'`));
    if (!match) throw new Error(`${rel} 缺少 ${key} 的 data URI`);

    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length < 1024) {
      throw new Error(`${key} 的 data URI 只有 ${buffer.length} 字节，像是被截断了`);
    }

    let size = null;
    if (match[1] === 'image/png') {
      const dim = pngSize(buffer);
      if (!dim) throw new Error(`${key} 的 data URI 不是合法 PNG`);
      if (dim.width < 500 || dim.height < 500) {
        throw new Error(`${key} 收款码只有 ${dim.width}×${dim.height}，规范要求边长 ≥ 500px`);
      }
      size = `${dim.width}×${dim.height}`;
    }
    summary.push({ key, bytes: buffer.length, size });
  }
  return summary;
}

function main() {
  const haveAllOriginals = Object.keys(IMAGES).every((key) => Boolean(findSource(key)));

  // 没有原图 → 校验内嵌模块（源码树里本来就不该有图片，这是常态）
  if (!haveAllOriginals) {
    try {
      const summary = verifyEmbedded();
      console.log('make-donate-qr: 使用已内嵌的收款码（源码树内不存图片文件）');
      for (const item of summary) {
        console.log(`  ${item.key}: ${item.bytes} 字节${item.size ? ` / ${item.size}` : ''}`);
      }
      return;
    } catch (err) {
      console.error(`make-donate-qr: ${err.message}`);
      process.exit(1);
    }
  }

  // 有原图 → 重建（换码时走这条路）
  let text;
  try {
    text = build();
  } catch (err) {
    console.error(`make-donate-qr: ${err.message}`);
    process.exit(1);
  }

  const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8') : null;
  if (current === text) {
    console.log(`make-donate-qr: ${path.relative(ROOT, OUTPUT)} 已是最新`);
    return;
  }
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, text);
  console.log(`make-donate-qr: 写入 ${path.relative(ROOT, OUTPUT)}（${text.length} 字节）`);
}

main();
