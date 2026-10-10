// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 LiuFudi
//
// This file is part of NiuPic, licensed under the GNU General Public
// License version 3 or (at your option) any later version.
// See the LICENSE file for the full text.

/**
 * 打包与校验脚本的用例（`npm run test:scripts`）
 *
 * 钉住两件在 2.6.1 真机上出过问题、而且**不看魔数就发现不了**的事：
 *
 *   ① 源码包里的 `.zip` 必须**真的是 zip**。
 *      2.6.1 之前用的是 `tar -a -cf x.zip`：GNU tar 的 `-a` 不认 zip，
 *      于是在 Linux 上产出的是换了扩展名的 tar ——
 *        $ file dist/niupic-2.6.1-source.zip
 *        dist/niupic-2.6.1-source.zip: POSIX tar archive (GNU)
 *      而 Windows 的 bsdtar 支持 zip，同一行命令在 Windows 上产出的是真 zip。
 *      更糟的是构建期用 `tar -tf` 去"校验"它 —— 读的是同一个 tar，等于自证清白。
 *
 *   ② 收款码图片的守门检查必须**真能看进包内**，且"扫不了"不能当成"干净"。
 */

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const zip = require(path.join(ROOT, 'scripts', 'lib', 'zip'));
const CHECK_SCRIPT = path.join(ROOT, 'scripts', 'check-donate-images.js');

let tmp = null;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'niupic-zip-test-'));
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/** 造一棵待打包的目录树 */
function makeTree(name) {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, '中文目录'), { recursive: true });
  fs.writeFileSync(path.join(root, 'readme.txt'), 'hello');
  const script = path.join(root, '中文目录', '脚本.sh');
  fs.writeFileSync(script, '#!/bin/sh\necho hi\n');
  fs.chmodSync(script, 0o755);
  return root;
}

// ---------------------------------------------------------------------------
// zip 写出与读取
// ---------------------------------------------------------------------------

test('写出的包是真 zip（PK 魔数），条目能读回来', () => {
  const root = makeTree('t1');
  const out = path.join(tmp, 't1.zip');
  const info = zip.writeZipFromDir({ root, topDirName: 'niupic-9.9.9', outFile: out });

  assert.strictEqual(zip.isZipFile(out), true, '魔数必须是 zip');
  const head = fs.readFileSync(out).subarray(0, 4);
  assert.deepStrictEqual([...head], [0x50, 0x4b, 0x03, 0x04], '前四字节应当是 PK\\x03\\x04');

  const entries = zip.listZipEntries(out);
  assert.ok(entries.includes('niupic-9.9.9/'), '顶层目录条目要在');
  assert.ok(entries.includes('niupic-9.9.9/readme.txt'));
  assert.ok(entries.includes('niupic-9.9.9/中文目录/脚本.sh'), `中文名要原样保留：${entries.join(',')}`);
  assert.strictEqual(info.entries, entries.length);
});

test('中文名置了 UTF-8 标志位（Windows 解压不乱码）', () => {
  const root = makeTree('t2');
  const out = path.join(tmp, 't2.zip');
  zip.writeZipFromDir({ root, topDirName: 'pkg', outFile: out });

  const buf = fs.readFileSync(out);
  const eocd = buf.length - 22;
  const count = buf.readUInt16LE(eocd + 10);
  let pointer = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < count; i += 1) {
    assert.strictEqual(buf.readUInt32LE(pointer), 0x02014b50, '中央目录项签名');
    const flag = buf.readUInt16LE(pointer + 8);
    assert.ok(flag & 0x0800, '第 11 位（UTF-8）必须置位');
    const nameLen = buf.readUInt16LE(pointer + 28);
    const extraLen = buf.readUInt16LE(pointer + 30);
    const commentLen = buf.readUInt16LE(pointer + 32);
    pointer += 46 + nameLen + extraLen + commentLen;
  }
});

test('可执行位跟着进包（解包后脚本仍是 755）', () => {
  const root = makeTree('t3');
  const out = path.join(tmp, 't3.zip');
  zip.writeZipFromDir({ root, topDirName: 'pkg', outFile: out });

  const buf = fs.readFileSync(out);
  const eocd = buf.length - 22;
  const count = buf.readUInt16LE(eocd + 10);
  let pointer = buf.readUInt32LE(eocd + 16);
  const modes = new Map();

  for (let i = 0; i < count; i += 1) {
    const nameLen = buf.readUInt16LE(pointer + 28);
    const extraLen = buf.readUInt16LE(pointer + 30);
    const commentLen = buf.readUInt16LE(pointer + 32);
    const name = buf.toString('utf8', pointer + 46, pointer + 46 + nameLen);
    const attrs = buf.readUInt32LE(pointer + 38) >>> 16;
    modes.set(name, attrs & 0o777);
    pointer += 46 + nameLen + extraLen + commentLen;
  }

  assert.strictEqual(modes.get('pkg/readme.txt'), 0o644, '普通文件 644');
  assert.strictEqual(modes.get('pkg/中文目录/脚本.sh'), 0o755, '脚本 755');
});

test('同一个目录两次打包字节一致（固定时间戳，哈希才有意义）', () => {
  const root = makeTree('t4');
  const a = path.join(tmp, 't4-a.zip');
  const b = path.join(tmp, 't4-b.zip');
  zip.writeZipFromDir({ root, topDirName: 'pkg', outFile: a });
  zip.writeZipFromDir({ root, topDirName: 'pkg', outFile: b });
  assert.ok(fs.readFileSync(a).equals(fs.readFileSync(b)), '两次产出应当逐字节相同');
});

test('**回归**：换成扩展名的 tar 必须被认出来不是 zip', () => {
  // 这就是 2.6.1 的 `tar -a -cf x.zip` 在 Linux 上的产物形态
  const root = makeTree('t5');
  const tarNamedZip = path.join(tmp, 'fake.zip');
  execFileSync('tar', ['-cf', tarNamedZip, '-C', root, '.']);

  assert.strictEqual(zip.isZipFile(tarNamedZip), false, 'tar 不能冒充 zip');
  assert.strictEqual(zip.listZipEntries(tarNamedZip), null, '读不出条目');
});

// ---------------------------------------------------------------------------
// 收款码图片守门检查
// ---------------------------------------------------------------------------

/** 跑校验脚本，返回 { status, stdout, stderr } */
function runCheck(targets) {
  const result = spawnSync(process.execPath, [CHECK_SCRIPT, ...targets], { encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

test('干净的真 zip 能过，且"读进去了"不是靠 tar 蒙的', () => {
  const root = makeTree('clean');
  const out = path.join(tmp, 'clean.zip');
  zip.writeZipFromDir({ root, topDirName: 'pkg', outFile: out });

  const { status, out: log } = runCheck([out]);
  assert.strictEqual(status, 0, `应当通过：${log}`);
  assert.match(log, /✅ 没有收款码图片文件/);
});

test('**真 zip 里**夹带收款码图片必须被抓住（旧脚本读不了 zip，这里等于没守门）', () => {
  const root = makeTree('dirty');
  fs.mkdirSync(path.join(root, 'assets', 'donate'), { recursive: true });
  fs.writeFileSync(path.join(root, 'assets', 'donate', 'wechat.png'), 'not-really-a-png');

  const out = path.join(tmp, 'dirty.zip');
  zip.writeZipFromDir({ root, topDirName: 'pkg', outFile: out });

  const { status, out: log } = runCheck([out]);
  assert.strictEqual(status, 1, '必须失败');
  assert.match(log, /assets\/donate\/wechat\.png/, `要指出是哪个文件：${log}`);
  assert.ok(!/not-really-a-png/.test(log), '只许打印路径名，不许打印内容');
});

test('tar.gz 与目录两种输入同样能扫（覆盖源码树与源码包两种交付物）', () => {
  const root = makeTree('tree');
  const { status } = runCheck([root]);
  assert.strictEqual(status, 0, '目录扫描应当通过');

  const tarGz = path.join(tmp, 'tree.tar.gz');
  execFileSync('tar', ['-czf', tarGz, '-C', path.dirname(root), path.basename(root)]);
  const second = runCheck([tarGz]);
  assert.strictEqual(second.status, 0);
});

test('扫不了就说扫不了，绝不当成"干净"', () => {
  const unreadable = path.join(tmp, 'unreadable.zip');
  fs.writeFileSync(unreadable, 'whatever');
  fs.chmodSync(unreadable, 0o000);

  const { status, out: log } = runCheck([unreadable]);
  // 以 root 跑测试时权限拦不住（读得到），那就至少要求它别声称"干净"
  if (fs.readFileSync) {
    let readable = true;
    try { fs.accessSync(unreadable, fs.constants.R_OK); } catch { readable = false; }
    if (readable) {
      assert.strictEqual(status, 1, '读不成 zip 也不能说"干净"');
    } else {
      assert.strictEqual(status, 1);
      assert.match(log, /读不了/, log);
    }
  }
  fs.chmodSync(unreadable, 0o644);
  assert.ok(!/✅ 没有收款码图片文件/.test(log), `不许在扫不了的情况下给出"干净"结论：${log}`);
});

test('规则只有一份真源：脚本与前端单测读同一个 JSON', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'donate-image-rules.json'), 'utf8'));
  for (const key of ['imageExt', 'suspectName', 'skipDirs']) {
    assert.ok(rules[key], `规则里缺少 ${key}`);
  }
  // 目录名也要能被认出来（donate/1.png 这种"名字干净、目录露馅"的情况）
  assert.ok(new RegExp(rules.suspectName, 'i').test('assets/donate/1.png'), '目录名应当参与判定');
  assert.ok(!new RegExp(rules.suspectName, 'i').test('niupic/ICON_256.PNG'), '图标不该被误伤');
});

// ---------------------------------------------------------------------------
// 归档读取器（scripts/lib/archive.js）
//
// 2.6.2 的教训：读包这件事原来在两个脚本里各写了一遍、都只认 tar ——
// 源码包改成真 zip 之后，两个脚本同时读不了自己的产物，构建直接失败。
// 这一组用例把"四种输入都能读"钉住。
// ---------------------------------------------------------------------------

const archive = require(path.join(ROOT, 'scripts', 'lib', 'archive'));

test('归档读取器：真 zip / tar / tar.gz 都能列出条目', () => {
  const root = makeTree('arch');
  const zipFile = path.join(tmp, 'arch.zip');
  zip.writeZipFromDir({ root, topDirName: 'pkg', outFile: zipFile });

  const fromZip = archive.listArchiveEntries(zipFile);
  assert.strictEqual(fromZip.error, null, `zip 应当能读：${fromZip.error}`);
  assert.ok(fromZip.entries.includes('pkg/readme.txt'));

  const tarFile = path.join(tmp, 'arch.tar');
  execFileSync('tar', ['-cf', tarFile, '-C', path.dirname(root), path.basename(root)]);
  const fromTar = archive.listArchiveEntries(tarFile);
  assert.strictEqual(fromTar.error, null);
  assert.ok(fromTar.entries.some((e) => e.endsWith('readme.txt')));

  const tarGz = path.join(tmp, 'arch.tar.gz');
  execFileSync('tar', ['-czf', tarGz, '-C', path.dirname(root), path.basename(root)]);
  const fromTarGz = archive.listArchiveEntries(tarGz);
  assert.strictEqual(fromTarGz.error, null);
  assert.ok(fromTarGz.entries.some((e) => e.endsWith('readme.txt')));
});

test('归档读取器：读不了就报错，不返回空清单（空的会被当成"干净"）', () => {
  const missing = path.join(tmp, 'nope.zip');
  const result = archive.listArchiveEntries(missing);
  assert.strictEqual(result.entries, null);
  assert.ok(result.error, '必须给出原因');
});

test('归档读取器：fpk 要连内层 app.tgz 的负载一起列出来', () => {
  // 造一个"像 fpk"的包：外层 tar.gz 里放 manifest 与 app.tgz（内层 tar.gz）
  const outer = path.join(tmp, 'outer');
  fs.mkdirSync(outer, { recursive: true });
  fs.writeFileSync(path.join(outer, 'manifest'), 'appname = niupic\n');
  const innerDir = path.join(tmp, 'inner');
  fs.mkdirSync(path.join(innerDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(innerDir, 'server', 'server.js'), '// app\n');
  execFileSync('tar', ['-czf', path.join(outer, 'app.tgz'), '-C', innerDir, '.']);
  const fpk = path.join(tmp, 'fake.fpk');
  // 条目名显式给（不写 `.`），与 fnpack 产出的形状一致：manifest 与 app.tgz 在顶层
  execFileSync('tar', ['-czf', fpk, '-C', outer, 'manifest', 'app.tgz']);

  const result = archive.listFpkEntries(fpk);
  assert.strictEqual(result.error, null, `fpk 应当能读：${result.error}`);
  assert.ok(result.entries.includes('manifest'), '外层条目要在');
  assert.ok(result.entries.some((e) => e.startsWith('app.tgz!') && e.includes('server.js')),
    `内层 app.tgz 的负载也要在：${result.entries.slice(0, 6).join(', ')}`);
});
