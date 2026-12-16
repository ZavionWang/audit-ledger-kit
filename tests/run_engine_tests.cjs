#!/usr/bin/env node
/* audit-ledger-kit v0.1 · engine 回归测试（无 npm 依赖；Node ≥ 18/20 推荐，需 Web Streams）
 *
 * 读 examples/data 的 3 份合成 xlsx（不依赖 Python）：
 *   S01 → TB detectMap = cn_standard_2row；parseSheet kept=4；4 行恒等式成立
 *   S02 → TB detectMap = en_net_only；parseSheet kept=3；关键金额对
 *   S03 → JE detectFormat = A；6 行分录；借方合计 = 贷方合计 = 14,200
 *
 * 用法： node tests/run_engine_tests.cjs
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const ENGINE = path.join(ROOT, 'engine');
const DATA = path.join(ROOT, 'examples', 'data');

let passed = 0, failed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra !== undefined ? '  →  ' + extra : '')); }
}
function eq(actual, expected, name) {
  ok(actual === expected, name, 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}
function close(a, b, name) { ok(Math.abs(a - b) < 1e-6, name, a + ' != ' + b); }

function makeContext(files) {
  const ctx = vm.createContext({
    console, TextEncoder, TextDecoder,
    Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
    ArrayBuffer, DataView, atob, btoa,
    DecompressionStream, CompressionStream, ReadableStream, WritableStream, TransformStream,
    URL, Blob, crypto, setTimeout, clearTimeout,
  });
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(ENGINE, f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
async function readXlsx(ctx, file) {
  const buf = fs.readFileSync(file);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return ctx.GLCore.readWorkbook(ab);
}
function rowNet(g) {
  // TBEngine 的标准口径：有净额用净额；否则借 − 贷（恒等式在“净额”上验）
  if (g.net !== null && g.net !== undefined) return g.net;
  return (g.b || 0) - (g.c || 0);
}
function n(x) { return typeof x === 'number' && isFinite(x); }

(async () => {
  console.log('engine: ' + ENGINE);
  console.log('data  : ' + DATA + '\n');

  // ── load engines in documented order ────────────────────────────────
  console.log('[load]');
  const tbCtx = makeContext(['core.js', 'xls.js', 'tb-maps.js', 'tb-engine.js', 'import-kit.js']);
  for (const g of ['GLCore', 'TBXLS', 'TBMAPS', 'TBEngine', 'ImportKit']) ok(typeof tbCtx[g] === 'object' || typeof tbCtx[g] === 'function', 'TB 链全局 ' + g);
  const jeCtx = makeContext(['core.js', 'xls.js', 'column-alias.js', 'rules.js', 'je-engine.js', 'je-export.js', 'import-kit.js']);
  for (const g of ['GLCore', 'TBXLS', 'ColumnAlias', 'GLRules', 'GLX', 'GLXOut', 'ImportKit']) ok(typeof jeCtx[g] === 'object' || typeof jeCtx[g] === 'function', 'JE 链全局 ' + g);

  // ── S01: cn_standard_2row ───────────────────────────────────────────
  console.log('\n[S01 · cn_standard_2row]');
  {
    const wb = await readXlsx(tbCtx, path.join(DATA, 'S01_样例甲公司_TB_20251231.xlsx'));
    ok(Array.isArray(wb.rows), 'readWorkbook 返回 rows', JSON.stringify(Object.keys(wb)));
    eq(wb.sheetName, '余额表', '工作表名');
    const hit = tbCtx.TBEngine.detectMap(wb.rows, tbCtx.TBMAPS.MAPS).find(c => c.ok);
    ok(!!hit, 'detectMap 命中');
    eq(hit && hit.map.id, 'cn_standard_2row', '映射 id');
    eq(hit && hit.hit, 10, '必需列命中数 = 10');
    eq(hit && hit.miss.length, 0, '无缺失必需列');
    const hdr = tbCtx.TBEngine.headerOf(wb.rows, hit.map).hdr;
    ok(hdr.includes('年初余额_借方') && hdr.includes('期末余额_贷方'), '两行表头拼成 年初余额_借方 / 期末余额_贷方', JSON.stringify(hdr));
    const ps = tbCtx.TBEngine.parseSheet(wb.rows, hit.map);
    eq(ps.stats.src, 4, '源数据行 4');
    eq(ps.stats.kept, 4, 'kept 4');
    eq(ps.stats.total, 0, '汇总行剔除 0');
    eq(ps.rows.length, 4, '解析行 4');
    for (const r of ps.rows) {
      const g = r.g;
      const lhs = rowNet(g.期末余额);
      const rhs = rowNet(g.年初余额) + rowNet(g.本年累计);
      close(lhs, rhs, '恒等式 ' + r.code + '：期末净 = 年初净 + 本年累计净');
    }
    const r1001 = ps.rows.find(r => r.code === '1001');
    ok(!!r1001, '含科目 1001');
    if (r1001) {
      close(rowNet(r1001.g.年初余额), 1000, '1001 年初净 1000');
      close(rowNet(r1001.g.本年累计), 300, '1001 本年累计净 300');
      close(rowNet(r1001.g.期末余额), 1300, '1001 期末净 1300');
    }
  }

  // ── S02: en_net_only ────────────────────────────────────────────────
  console.log('\n[S02 · en_net_only]');
  {
    const wb = await readXlsx(tbCtx, path.join(DATA, 'S02_样例酒店_TB_20251231.xlsx'));
    const hit = tbCtx.TBEngine.detectMap(wb.rows, tbCtx.TBMAPS.MAPS).find(c => c.ok);
    ok(!!hit, 'detectMap 命中');
    eq(hit && hit.map.id, 'en_net_only', '映射 id');
    eq(hit && hit.hit, 3, '必需列命中数 = 3');
    const ps = tbCtx.TBEngine.parseSheet(wb.rows, hit.map);
    eq(ps.stats.src, 3, '源数据行 3');
    eq(ps.stats.kept, 3, 'kept 3');
    eq(ps.rows.length, 3, '解析行 3');
    const r = ps.rows.find(x => /^1200/.test(x.code));
    ok(!!r, '含科目 1200 Accounts Receivable');
    if (r) {
      close(r.g.本期发生额.n, 1500, '1200 本期净 1500');
      close(r.g.期末余额.n, 8200, '1200 期末净 8200');
    }
  }

  // ── S03: JE preset A ────────────────────────────────────────────────
  console.log('\n[S03 · JE preset A]');
  {
    const wb = await readXlsx(jeCtx, path.join(DATA, 'S03_样例甲公司_JE_2026-12.xlsx'));
    ok(Array.isArray(wb.rows) && wb.rows.length === 7, 'readWorkbook 返回 7 行（1 表头 + 6 分录）', wb.rows && wb.rows.length);
    const hdr = wb.rows[0];
    const fmt = jeCtx.GLRules.detectFormat(hdr);
    ok(!!fmt, 'detectFormat 返回对象');
    eq(fmt && fmt.format, 'A', '预设格式 = A');
    ok(fmt && fmt.hits > 0, '有命中', fmt && fmt.hits);
    const idx = name => hdr.indexOf(name);
    const iDr = idx('借方'), iCr = idx('贷方'), iNo = idx('凭证号'), iCo = idx('科目编码');
    ok(iDr >= 0 && iCr >= 0 && iNo >= 0 && iCo >= 0, '表头含 借方/贷方/凭证号/科目编码');
    let drSum = 0, crSum = 0; const vouchers = new Set();
    for (const row of wb.rows.slice(1)) {
      const dr = Number(row[iDr] || 0), cr = Number(row[iCr] || 0);
      drSum += dr; crSum += cr;
      if (n(dr)) ok(dr >= 0, '借方数值行 ' + row[iNo]);
      vouchers.add(row[iNo]);
    }
    close(drSum, 14200, '借方合计 = 14,200');
    close(crSum, 14200, '贷方合计 = 14,200');
    eq(vouchers.size, 3, '凭证数 = 3');
  }

  console.log('\n────────────────────────────────────────────');
  console.log(failed ? ('❌ FAILED · ' + passed + ' passed, ' + failed + ' failed') : ('✅ ALL PASS · ' + passed + ' checks'));
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('❌ ERROR', e); process.exit(2); });
