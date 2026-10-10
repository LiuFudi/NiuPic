// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 真 ZIP 的读与写 —— 构建脚本与校验脚本共用这一份实现。
 *
 * 为什么不能用 `tar`：
 *   2.6.1 之前源码包里的 `.zip` 是 `tar -a -cf x.zip` 产出的。GNU tar 的 `-a` 只认
 *   它自己支持的压缩器（gz/bz2/xz/zst…），**不认 zip** —— 于是在 Linux 上，
 *   那个 `.zip` 其实是一个换了扩展名的 tar：
 *
 *     $ file dist/niupic-2.6.1-source.zip
 *     dist/niupic-2.6.1-source.zip: POSIX tar archive (GNU)     ← 假的 zip
 *
 *   而 Windows 自带的 `tar.exe` 是 bsdtar（libarchive 支持 zip），同一行命令在
 *   Windows 上产出的却是**真 zip**。结果：Windows 上构建没问题，
 *   Linux 上构建出来的"Windows 友好包"Windows 用户根本打不开 —— 而且构建期
 *   用 `tar -tf` 去校验它，读的是同一个 tar，**校验也一起失效了**（自证清白）。
 *
 *   所以这里自己写：Node 自带 zlib 足够做出合法 zip，不引第三方依赖，
 *   跨平台行为一致，还能把"确定性"（固定时间戳、固定顺序、固定压缩参数）掌握在手里 ——
 *   源码包的 SHA-256 才有意义。
 *
 * 规范：(PKWARE APPNOTE) 本地文件头 + 数据 + 中央目录 + EOCD。
 *   - 文件名一律置 UTF-8 标志位（bit 11），中文名在 Windows 上不乱码；
 *   - external attributes 里带上 Unix 权限（解包后脚本仍是 755）；
 *   - 不写 ZIP64：条目数与体积超限直接报错，而不是产出一个坏包。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;

const MAX_ENTRIES = 0xffff;          // 中央目录条目数上限（不写 ZIP64）
const MAX_SIZE = 0xffffffff;         // 单文件/总大小上限（不写 ZIP64）

// ---------------------------------------------------------------------------
// CRC32（zip 必需）
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

/** Date → DOS 时间（zip 用的是 1980 起的本地时间） */
function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// ---------------------------------------------------------------------------
// 写
// ---------------------------------------------------------------------------

/** 递归列出目录下的所有文件与子目录（相对路径，正斜杠，排序稳定） */
function walk(root) {
  const out = [];
  const visit = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push({ rel, full, isDir: true });
        visit(full, rel);
      } else if (entry.isFile()) {
        out.push({ rel, full, isDir: false });
      }
      // 软链接一概忽略：源码包不带链接（与源码打包的既有约定一致）
    }
  };
  visit(root, '');
  return out;
}

/**
 * 把一个目录写成真 zip。
 *
 * @param {object} options
 * @param {string} options.root 要打包的目录（其内容会以 topDirName/ 为前缀进包）
 * @param {string} options.topDirName 包内顶层目录名
 * @param {string} options.outFile 输出路径
 * @param {Date|number} [options.mtime] 统一时间戳（确定性打包；默认 1980-01-01）
 * @returns {{entries: number, size: number}}
 */
function writeZipFromDir(options) {
  const { root, topDirName, outFile } = options;
  const when = dosDateTime(options.mtime || new Date(1980, 0, 1, 0, 0, 0));
  const items = walk(root);

  if (items.length + 1 > MAX_ENTRIES) {
    throw new Error(`条目数 ${items.length + 1} 超过 ${MAX_ENTRIES}（本实现不写 ZIP64）`);
  }

  const chunks = [];
  const central = [];
  let offset = 0;

  const pushLocal = (nameBuf, data, mode, isDir) => {
    const compressed = isDir || data.length === 0
      ? Buffer.alloc(0)
      : zlib.deflateRawSync(data, { level: 9 });

    // 压不小就原样存（小文件/已压缩内容很常见）
    const useStore = isDir || compressed.length >= data.length;
    const payload = useStore ? data : compressed;
    const method = useStore ? 0 : 8;
    const crc = isDir ? 0 : crc32(data);
    const size = isDir ? 0 : data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER_SIG, 0);
    local.writeUInt16LE(20, 4);              // version needed
    local.writeUInt16LE(UTF8_FLAG, 6);       // 文件名是 UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(when.time, 10);
    local.writeUInt16LE(when.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18); // compressed size
    local.writeUInt32LE(size, 22);           // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);              // extra length

    chunks.push(local, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(20, 4);        // version made by
    centralHeader.writeUInt16LE(20, 6);        // version needed
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(when.time, 12);
    centralHeader.writeUInt16LE(when.date, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);        // extra
    centralHeader.writeUInt16LE(0, 32);        // comment
    centralHeader.writeUInt16LE(0, 34);        // disk number
    centralHeader.writeUInt16LE(0, 36);        // internal attrs
    // Unix 权限放在高 16 位：解包后脚本仍是 755，普通文件 644
    const unixMode = isDir ? 0o40755 : (mode & 0o111 ? 0o100755 : 0o100644);
    centralHeader.writeUInt32LE((unixMode << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);   // 本地头偏移
    central.push(centralHeader, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  };

  // 顶层目录条目
  pushLocal(Buffer.from(`${topDirName}/`, 'utf8'), Buffer.alloc(0), 0o755, true);

  for (const item of items) {
    const mode = item.isDir ? 0o755 : (fs.statSync(item.full).mode & 0o777);
    const name = item.isDir ? `${topDirName}/${item.rel}/` : `${topDirName}/${item.rel}`;
    pushLocal(Buffer.from(name, 'utf8'), item.isDir ? Buffer.alloc(0) : fs.readFileSync(item.full), mode, item.isDir);
  }

  const centralBuf = Buffer.concat(central);
  const entryCount = items.length + 1;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const total = offset + centralBuf.length + eocd.length;
  if (total > MAX_SIZE) throw new Error(`包体积 ${total} 超过 ${MAX_SIZE}（本实现不写 ZIP64）`);

  fs.writeFileSync(outFile, Buffer.concat([...chunks, centralBuf, eocd]));
  return { entries: entryCount, size: total };
}

// ---------------------------------------------------------------------------
// 读（校验脚本用）
// ---------------------------------------------------------------------------

/** 这个文件是不是 zip（看魔数，不看扩展名 —— 2.6.1 的教训就是扩展名会骗人） */
function isZipFile(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    return head.readUInt32LE(0) === LOCAL_HEADER_SIG
      || head.readUInt32LE(0) === 0x08074b50   // 空 zip 的 EOCD 也可能出现在开头
      || head.readUInt32LE(0) === EOCD_SIG;
  } catch {
    // 打不开（权限/不存在）由调用方去判断，这里不下结论
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 忽略 */ } }
  }
}

/**
 * 列出 zip 内的条目名。
 * @returns {string[]|null} null = 这不是 zip（或读不出来）
 */
function listZipEntries(filePath) {
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  if (buf.length < 22) return null;

  // 从尾部找 EOCD（注释最长 65535）
  const maxComment = Math.min(buf.length, 22 + 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= buf.length - maxComment; i -= 1) {
    if (i < 0) break;
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) return null;

  const count = buf.readUInt16LE(eocd + 10);
  let pointer = buf.readUInt32LE(eocd + 16);
  const names = [];

  for (let i = 0; i < count; i += 1) {
    if (pointer + 46 > buf.length || buf.readUInt32LE(pointer) !== CENTRAL_HEADER_SIG) return null;
    const nameLen = buf.readUInt16LE(pointer + 28);
    const extraLen = buf.readUInt16LE(pointer + 30);
    const commentLen = buf.readUInt16LE(pointer + 32);
    const nameStart = pointer + 46;
    names.push(buf.toString('utf8', nameStart, nameStart + nameLen));
    pointer = nameStart + nameLen + extraLen + commentLen;
  }

  return names;
}

module.exports = {
  isZipFile,
  listZipEntries,
  writeZipFromDir,
  crc32,
};
