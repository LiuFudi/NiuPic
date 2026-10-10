// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 打赏功能的静态约束（《打赏功能规范》）
 *
 * 这些检查放在单元测试里而不是只靠端到端，是因为它们大多**在界面上看不出来**：
 * 比如"收款码是不是内嵌的"、"文案里有没有催促的措辞"、"README 那段有没有超长"，
 * 端到端跑一遍也未必发现。规范里每一条硬约束都在这里钉住。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import donateConfig from '../config/donate.json';
import { DONATE_QR } from '../assets/donateQr.js';
import { feedbackParts, feedbackText } from '../utils/donateFeedback.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..', '..', '..');   // 仓库根

function pngSize(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(signature)) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function jpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 4 <= buffer.length) {
    if (buffer[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    const marker = buffer[pos + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (marker === 0xd9) return null;
    const length = buffer.readUInt16BE(pos + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (pos + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(pos + 5), width: buffer.readUInt16BE(pos + 7) };
    }
    if (length < 2) return null;
    pos += 2 + length;
  }
  return null;
}

function embeddedImageSize(dataUri) {
  const buffer = Buffer.from(dataUri.split(',')[1] || '', 'base64');
  return pngSize(buffer) || jpegSize(buffer);
}

describe('打赏入口：收款码内嵌', () => {
  it('微信与支付宝都在，且都是 data URI（不是图片文件路径）', () => {
    const keys = (donateConfig.qrcodes || []).map((q) => q.key);
    expect(keys).toEqual(['wechat', 'alipay']);
    for (const key of keys) {
      expect(typeof DONATE_QR[key]).toBe('string');
      expect(DONATE_QR[key].startsWith('data:image/')).toBe(true);
      // 内嵌是这条规范的核心：不能是 /xxx.png 这种路径
      expect(DONATE_QR[key]).not.toMatch(/^(\/|https?:)/);
    }
  });

  it('收款码是真实 PNG / JPEG 且边长 ≥ 500px（规范 5.3）', () => {
    for (const key of Object.keys(DONATE_QR)) {
      const size = embeddedImageSize(DONATE_QR[key]);
      expect(size, `${key} 不是可识别的 PNG / JPEG`).not.toBeNull();
      expect(size.width).toBeGreaterThanOrEqual(500);
      expect(size.height).toBeGreaterThanOrEqual(500);
    }
  });

  it('收款码体积不失控（单张不超过 512 KiB）', () => {
    for (const key of Object.keys(DONATE_QR)) {
      const bytes = (DONATE_QR[key].split(',')[1] || '').length * 0.75;
      // 防止把整屏截图或无关大图误塞进来；500×500 以上的二维码正常不会超过这个量级。
      expect(bytes).toBeLessThanOrEqual(512 * 1024);
    }
  });

  it('源码树里没有任何收款码图片文件（只允许以 data URI 内嵌在代码里）', () => {
    // 不再只盯几个固定路径：按"图片后缀 + 收款码意味的名字"整体扫一遍，
    // 换目录、换文件名（donate/qr/收款/支付/wechat/alipay…）都会被抓到。
    // 构建期还会用同一个规则扫源码包与成品包（见 scripts/check-donate-images.js）。
    const IMAGE_EXT = /\.(png|jpe?g|webp|gif|svg|bmp|ico|tiff?|avif)$/i;
    const SUSPECT_NAME = /(donate|reward|tip|wechat|alipay|qrcode|qr[-_.]?code|收款|支付|打赏|二维码)/i;
    const SKIP_DIR = /(^|\/)(node_modules|dist|build|\.git)\//;

    const hits = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const rel = full.slice(ROOT.length + 1).replace(/\\/g, '/');
        if (SKIP_DIR.test(`${rel}/`)) continue;
        if (statSync(full).isDirectory()) walk(full);
        else if (IMAGE_EXT.test(name) && SUSPECT_NAME.test(rel)) hits.push(rel);
      }
    };
    walk(ROOT);

    expect(hits).toEqual([]);
  });
});

describe('打赏入口：文案约束（规范第四节 + 附录 B）', () => {
  // 反馈那一段也算"文案"，同样要过下面这些检查（不然它会成为漏网之鱼）
  const feedbackText = (donateConfig.feedback || []).map((p) => p.text).join('');
  const texts = [donateConfig.title, donateConfig.message, donateConfig.note, feedbackText,
    ...(donateConfig.qrcodes || []).map((q) => q.label)].join('\n');

  it('不出现催促 / 祈使 / 情感绑架的措辞', () => {
    for (const bad of ['请支持', '请打赏', '您的支持', '你的支持', '是我更新的动力',
      '立即支持', '感谢您的慷慨', '支持一下作者吧']) {
      expect(texts).not.toContain(bad);
    }
  });

  it('不强调"入口关不掉 / 不会打扰"（那读起来像"你甩不掉它"）', () => {
    for (const bad of ['关不掉', '无法关闭', '没有关闭', '不会打扰', '不会自动弹出']) {
      expect(texts).not.toContain(bad);
    }
  });

  it('说清"自愿"与"不影响功能"', () => {
    expect(texts).toContain('自愿');
    expect(texts).toMatch(/不影响任何功能/);
  });

  it('有 enabled 开关（供分发者在源码层面整体关闭，界面里改不到）', () => {
    expect(typeof donateConfig.enabled).toBe('boolean');
  });
});

describe('打赏入口：反馈入口（Github 链接 + QQ 群）', () => {
  const parts = feedbackParts(donateConfig);
  const link = parts.find((p) => p.url);
  const qq = parts.find((p) => (p.text || '').includes('QQ群'));

  it('整句与要求一致：Github 与 QQ 群在同一行里', () => {
    expect(parts.map((p) => p.text).join(''))
      .toBe('如果遇到BUG，欢迎前往Github反馈或者添加QQ群：818299505');
  });

  it('Github 是可点的超链接，指向仓库', () => {
    expect(link && link.text).toBe('Github');
    expect(link && link.url).toBe('https://github.com/LiuFudi/NiuPic');
  });

  it('Github 与 QQ 群号都标成红色，且组件真的把 accent 渲染成红色类', () => {
    expect(link && link.accent).toBe(true);
    expect(qq && qq.text).toBe('QQ群：818299505');
    expect(qq && qq.accent).toBe(true);
    // 只写在配置里不算数：组件侧必须真的用项目的 --err 红（与打赏按钮同色）
    const src = readFileSync(join(ROOT, 'frontend', 'src', 'components', 'DonateDialog.jsx'), 'utf8');
    expect(src).toContain("part.accent ? 'text-err");
  });

  it('反馈与"自愿"那句分成两行，原来那句一字未改', () => {
    expect(donateConfig.note).toBe('打赏完全自愿，不影响任何功能，也不会改变软件的任何行为。');
    expect(donateConfig.note).not.toContain('QQ群');
  });

  it('字段名按规范用 url（不是 href）', () => {
    const raw = JSON.parse(readFileSync(join(ROOT, 'frontend', 'src', 'config', 'donate.json'), 'utf8'));
    expect(JSON.stringify(raw.feedback)).not.toContain('href');
    expect(JSON.stringify(raw.feedback)).toContain('"url"');
  });
});

/**
 * 规范 4.5 的向后兼容要求：`feedback` 是**可选字段**。
 * 旧的 donate.json（没有它）配新版前端必须**只显示原来那一行**，不报错、不显示空白。
 * 这里用纯函数把这条钉死 —— 组件里只负责把返回值渲染出来。
 */
describe('打赏入口：feedback 向后兼容（可选字段）', () => {
  it('没有 feedback 字段时返回空数组（界面不渲染这一段，也不报错）', () => {
    expect(feedbackParts({ note: 'x' })).toEqual([]);
    expect(feedbackText({ note: 'x' })).toBe('');
  });

  it('只有原来那一行的旧配置拿来做兼容性判断：note 在、feedback 不在', () => {
    const legacy = { enabled: true, title: '支持作者', message: 'm', qrcodes: [], note: '打赏完全自愿' };
    expect(feedbackParts(legacy)).toEqual([]);
    expect(legacy).not.toHaveProperty('feedback');
  });

  it('字段类型不对（null / 字符串 / 对象）都当成没有，不抛异常', () => {
    for (const bad of [null, undefined, 'not-array', {}, 0, false]) {
      expect(() => feedbackParts({ feedback: bad })).not.toThrow();
      expect(feedbackParts({ feedback: bad })).toEqual([]);
    }
  });

  it('段落里的非法项被丢掉，合法的保留；url 可选、accent 只认 true', () => {
    const parts = feedbackParts({
      feedback: [
        { text: '正常' },
        { text: '' },
        null,
        { notText: 1 },
        { text: '链接', url: 'https://example.com', accent: 'yes' },
        { text: '红字', accent: true },
      ],
    });
    expect(parts).toEqual([
      { text: '正常', accent: false },
      { text: '链接', url: 'https://example.com', accent: false },
      { text: '红字', accent: true },
    ]);
  });
});

describe('打赏入口：README 文案（规范 4.4：不超过 5 行）', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const section = readme.split(/^## 打赏支持$/m)[1]?.split(/^## /m)[0] ?? '';

  it('有"打赏支持"这一节', () => {
    expect(readme).toMatch(/^## 打赏支持$/m);
  });

  it('正文不超过 5 行', () => {
    const body = section.split('\n').filter((l) => l.trim() !== '');
    expect(body.length).toBeLessThanOrEqual(5);
  });

  it('不写实现细节、不写"怎么替换收款码"、不说"关不掉"', () => {
    expect(section).not.toMatch(/donate\.json|donateQr|data URI|make-donate-qr/);
    expect(section).not.toMatch(/替换|换成自己的/);
    expect(section).not.toMatch(/关不掉|无法关闭|不会打扰|不会自动弹出/);
  });

  it('写明纯本地与自愿', () => {
    expect(section).toMatch(/纯本地|不联网/);
    expect(section).toMatch(/自愿/);
  });
});
