// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 打赏弹窗的「反馈途径」段落（《打赏功能规范》4.5）。
 *
 * 为什么单独抽出来：`feedback` 是**可选字段**，规范要求"旧的 donate.json（没有这个字段）
 * 配新版前端仍然只显示原来那一行，不报错、不显示空白"，而且兼容性自检要专门覆盖这一条。
 * 把规整逻辑做成纯函数，这条兼容性就能被单测钉住 —— 参杂在组件里只能靠肉眼。
 *
 * 规则：
 *   - 不是数组 / 空数组 → 返回 []（界面什么也不渲染，与旧版表现一致）；
 *   - 逐段过滤：`text` 必须是字符串，`url` 若存在必须是字符串，`accent` 取布尔；
 *   - **不做任何转义以外的加工**：返回的是纯数据，渲染由组件用 JSX 完成
 *     （不拼 HTML、不用 dangerouslySetInnerHTML）。
 *
 * @param {object} donateConfig donate.json 的内容
 * @returns {Array<{text: string, url?: string, accent: boolean}>}
 */
export function feedbackParts(donateConfig) {
  const raw = donateConfig && donateConfig.feedback;
  if (!Array.isArray(raw)) return [];

  return raw
    .filter((part) => part && typeof part.text === 'string' && part.text.length > 0)
    .map((part) => ({
      text: part.text,
      ...(typeof part.url === 'string' && part.url.length > 0 ? { url: part.url } : {}),
      accent: part.accent === true,
    }));
}

/** 反馈行的纯文本形态（给测试与无障碍用；不参与渲染） */
export function feedbackText(donateConfig) {
  return feedbackParts(donateConfig).map((part) => part.text).join('');
}

export default feedbackParts;
