/* ============================================================================
 * 样例 TB 合并 · 引擎（纯逻辑）
 *
 * ★ 一份源、两个宿主（2026-10-08 改造）：同一个文件既被 Node 的 CLI/回归 require，
 *   也被 build.cjs 原样内联进单文件 HTML。为做到这点，本文件里：
 *     · 不再 require 任何东西（core.js 走 globalThis.GLCore —— 两个宿主都会先加载它）
 *     · 碰 fs / path 的只有 mergeAll(maps, dir) 与 readBook()，且是**惰性 require**，
 *       浏览器里那两段是走不到的死代码（浏览器用 mergeInputs(inputs)）
 *     · 导出同时写 module.exports 与 globalThis.TBEngine
 *
 * 口径说明见 docs/compatibility.md。引擎只负责：
 *   认列（按映射）→ 行规范化（剔汇总行 / 剔"父行有辅助子行" / 辅助行继承科目）
 *   → 符号约定自动判 → 逐行自洽检查 → 产出标准行
 * 项目专属的规则（谁家哪一列叫什么）在 maps 里，不在这里。
 * ========================================================================== */
'use strict';

const IS_NODE = (typeof require === 'function') && (typeof module !== 'undefined') && !!module.exports;
const nodeReq = (m) => (IS_NODE ? require(m) : null);

/** core.js（GLCore）必须由宿主先加载 —— 这里只取，不 require（路径是 Node 专属的） */
function core() {
  const G = (typeof globalThis !== 'undefined') && globalThis.GLCore;
  if (!G) throw new Error('engine 需要 core.js：请先加载 engine/core.js（它会挂 globalThis.GLCore）');
  return G;
}

/* ─────────────── 标准列（20 列）─────────────── */
const COLS = [
  { name: '公司', kind: 'text' },
  { name: '来源文件', kind: 'text' },
  { name: '科目编码', kind: 'text' },          // ★ 文本：编码不能被当数值
  { name: '科目名称', kind: 'text' },
  { name: '辅助项', kind: 'text' },
  { name: '年初余额_借方', kind: 'number' },
  { name: '年初余额_贷方', kind: 'number' },
  { name: '年初余额_净额', kind: 'number' },
  { name: '本期发生额_借方', kind: 'number' },
  { name: '本期发生额_贷方', kind: 'number' },
  { name: '本期发生额_净额', kind: 'number' },
  { name: '本年累计_借方', kind: 'number' },
  { name: '本年累计_贷方', kind: 'number' },
  { name: '本年累计_净额', kind: 'number' },
  { name: '期末余额_借方', kind: 'number' },
  { name: '期末余额_贷方', kind: 'number' },
  { name: '期末余额_净额', kind: 'number' },
  { name: '金额口径', kind: 'text' },          // 借贷分列 / 净额 / 混合（混合=该来源两种形态都有）
  { name: '符号约定', kind: 'text' },          // 借-贷 / 借+贷
  { name: '行类型', kind: 'text' },            // 科目 / 科目(无金额) / 辅助明细
];
const G4 = ['年初余额', '本期发生额', '本年累计', '期末余额'];

/** 金额口径：按**整行实际**判。
 *   · 全组借贷分列 → `借贷分列`   · 全组净额 → `净额`   · 两种都有（如借款TB）→ `混合`
 *  2026-10-09 使用者拍板（方案 A），取代旧判据“只看「年初余额」那一组”：
 *   旧判据的毛病 —— 样例压根没有「年初余额」组，于是落到 else 被写成 `借贷分列`，
 *   与它自己那行（借/贷两列全空）**互相打架**；借款TB 被写成 `净额`，而它本期/本年累计是借贷两列。
 *   回归：test_tb.cjs 按 maps 的 EXPECT[].mode 逐家断言（红→绿见 交接文档 §9）。 */
function amountModeOf(map) {
  const gs = Object.keys(map.groups || {}).map((k) => map.groups[k]).filter(Boolean);
  if (!gs.length) return '借贷分列';
  const hasBC = gs.some((g) => g.borrow || g.credit);
  const hasNet = gs.some((g) => g.net);
  if (hasBC && hasNet) return '混合';
  return hasNet ? '净额' : '借贷分列';
}

/* ─────────────── 工具 ─────────────── */
const str = (v) => (v === null || v === undefined ? '' : String(core().cellStr(v)).trim());
const num = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') { const t = v.replace(/,/g, '').trim(); if (t !== '' && Number.isFinite(Number(t))) return Number(t); }
  return null;
};
const f2 = (n) => (n === null || n === undefined ? '∅' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const nonEmpty = (r) => (r || []).some((v) => v !== null && v !== undefined && v !== '');

/** 汇总行判据 —— ★ 必须锚定，不能拿 /合计/ 满处搜：
 *  借款TB 里有个科目叫「坏账准备-其他应收款组**合计**提」，满处搜会把它**静默丢掉**
 *  （2026-09-30 实测：3 行真数据被误剔）。宁可多留（可见）也不能误删（静默）。 */
function isTotalRow(code, nm, extraRe) {
  const n = String(nm).trim();
  if (/^(合计|总计|小计|本页合计|本期合计|本年累计合计)$/.test(n)) return true;
  // ★ 2026-11-02：有的账套把「总计」写在**科目编号列**、名称留空（样例 18 份里有 2 份这样）。
  //   只检查名称 = 漏剔，合计行混进明细（实测多出 2 行，3,731 vs 3,729）。
  if (/^(合计|总计|小计|本页合计|本期合计|本年累计合计)$/.test(String(code).trim())) return true;
  if (extraRe && extraRe.test(n)) return true;
  return !String(code).trim() && /合计|总计|小计/.test(n);
}

/* ─────────────── 2026-11-02 新增助手（金蝶科目辅助余额表带出来的三件）─────────────── */
/** 取表头：唯一入口。parseSheet / detectMap / 界面显示都必须走这里，
 *  否则 autoHeader 的映射在界面上会显示成"四组全缺"（实测过）。 */
function headerOf(rows, map) {
  let hs = map.headerStart || 0;
  let hr = map.headerRows || 1;
  if (map.autoHeader && map.code) {
    hs = findHeaderRow(rows, map.code);
    hr = 1;
    while (hr < 3 && (rows[hs + hr] || []).some((c) => str(c).includes(map.code))) hr++;
  }
  return { hdr: resolveHeader(rows.slice(hs, hs + hr)), hs, hr };
}

/** 自动找表头行：第一处出现 codeName 的行（金蝶导出常在第 4 行，且有两行表头） */
function findHeaderRow(rows, codeName) {
  const lim = Math.min(rows.length, 40);
  for (let i = 0; i < lim; i++) {
    if ((rows[i] || []).some((c) => str(c).includes(codeName))) return i;
  }
  return 0;
}
/** 公司名去后缀：「安徽某公司-基准账簿」→「安徽某公司」 */
function stripCompany(name, map) {
  let s = str(name).trim();
  for (const tail of (map.companyStrip || [])) {
    const k = s.indexOf(tail);
    if (k >= 0) s = s.slice(0, k);
  }
  return s.trim();
}
/** 按科目合并行：辅助项级的合计因「客商重分类」本身不平，恒等式要在科目层验 */
function aggregateByCode(rows) {
  const m = new Map();
  for (const x of rows) {
    // ★ 必须按「公司×科目」合并。只按科目合并会把不同主体的同一编码加到一起（实测 2,000+ 条塌成 333 条），
    //   恒等式随即失去意义。
    const key = (x.company || '') + '|' + x.code;
    let e = m.get(key);
    if (!e) {
      e = { code: x.code, name: x.name, aux: '', company: x.company, kind: x.kind, g: {} };
      for (const k of G4) e.g[k] = { b: null, c: null, n: null };
      m.set(key, e);
    }
    for (const k of G4) {
      for (const f of ['b', 'c', 'n']) {
        const v = x.g[k][f];
        if (v === null || v === undefined) continue;
        e.g[k][f] = (e.g[k][f] === null ? 0 : e.g[k][f]) + v;
      }
    }
  }
  return Array.from(m.values());
}

/* ─────────────── 认列（2026-11-02 扩：同义词 + 规范化）───────────────
 * 原来只做 hdr.indexOf(name) 精确匹配 —— 那意味着**每个新客户都要手写一条映射**，
 * 与「一份通用工具」的目标相反。加这两层后：
 *   ① 规范化相等：忽略大小写 / 空白 / 全角半角 / 常见分隔符
 *   ② 去括号相等：`期初余额(本位币)` 与 `期初余额` 视为同一列（括号里通常是币种/口径）
 *   ③ 同义词：`科目编号` ↔ `科目代码` ↔ `科目编码` ↔ `GL Account`（见 maps.cjs 的 SYN）
 * 精确匹配永远优先 —— 同义词只是兜底，不会把已知映射的列认错。
 */
function synTable() {
  const g = typeof globalThis !== 'undefined' ? globalThis.TBMAPS : null;
  return (g && g.SYN) || {};
}
function norm(s) {
  return str(s).toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[_\-—–·、，,。:：;；\/\\|"'“”‘’]/g, '')
    .replace(/[（）()\[\]【】《》]/g, '');
}
/** 去掉括号及其内容后的规范形（`期初余额(本位币)` → `期初余额`） */
function bare(s) { return norm(String(s).replace(/[（(][^）)]*[）)]/g, '')); }

/** 在表头里找一列：精确 → 规范化 → 去括号 → 同义词 */
function findCol(hdr, name) {
  if (name === null || name === undefined || name === '') return -1;
  const exact = hdr.indexOf(name);
  if (exact >= 0) return exact;
  const n = norm(name);
  for (let k = 0; k < hdr.length; k++) if (norm(hdr[k]) === n) return k;
  const b = bare(name);
  if (b) for (let k = 0; k < hdr.length; k++) if (bare(hdr[k]) === b) return k;
  const syn = synTable();
  for (const canon of Object.keys(syn)) {
    const group = [canon].concat(syn[canon] || []);
    if (!group.some((a) => norm(a) === n)) continue;
    for (let k = 0; k < hdr.length; k++) if (group.some((a) => norm(a) === norm(hdr[k]))) return k;
  }
  // ★ 2026-11-02 最后一档：前缀匹配。两行表头解析后列名会带叶子后缀（`期初余额` → `期初余额_本币`），
  //   精确/规范化/去括号都对不上，前缀能对上。放最后一档，不影响已知映射的精确命中。
  if (n) for (let k = 0; k < hdr.length; k++) { const nh = norm(hdr[k]); if (nh && nh.startsWith(n)) return k; }
  return -1;
}

/* ─────────────── 认列 ─────────────── */
/** 多行表头 → 规范列名：组名往下填充，拼成「组名_叶子名」 */
function resolveHeader(hdr) {
  if (hdr.length === 1) return hdr[0].map(str);
  const group = [];
  let cur = '';
  for (const v of hdr[0]) { const t = str(v); if (t) cur = t; group.push(cur); }
  return hdr[0].map((_, c) => {
    const leaf = str(hdr[hdr.length - 1][c]);
    const g = group[c];
    if (!leaf) return g;
    return g && !g.endsWith(leaf) ? `${g}_${leaf}` : leaf;
  });
}

function resolveIdx(hdr, map) {
  const find = (n) => findCol(hdr, n);   // ★ 2026-11-02：精确 → 规范化 → 去括号 → 同义词
  const I = { groups: {} };
  I.code = find(map.code);
  I.name = map.nameIdx !== undefined ? map.nameIdx : find(map.name);
  I.aux = (map.auxNames || []).map(find).filter((i) => i >= 0).concat(map.auxIdx || []);
  I.company = map.companyCol ? find(map.companyCol) : -1;
  for (const g of G4) {
    const sp = (map.groups || {})[g] || {};
    I.groups[g] = { borrow: find(sp.borrow), credit: find(sp.credit), net: find(sp.net) };
  }
  return I;
}

/** 解析一张表 → { rows, hasGroup, hdr, stats } */
function parseSheet(rows, map) {
  // ★ 2026-11-02 autoHeader：表头位置因账套而异（金蝶科目辅助余额表在第 4 行、且是两行表头）。
  //   指定 autoHeader 时按"含 code 列名"的行定位，并自动判断连续几行是表头。
  const H = headerOf(rows, map);
  const hdr = H.hdr;
  const I = resolveIdx(hdr, map);
  // ★ 区分两件不同的事：
  //   ① 「来源没有这一列」→ hasGroup=false → 该组留空，且**行内恒等式不适用**
  //   ② 「来源有这一列、但这一格是空」→ 语义就是 0，参与行内恒等式
  const hasGroup = {};
  for (const k of G4) hasGroup[k] = I.groups[k].borrow >= 0 || I.groups[k].credit >= 0 || I.groups[k].net >= 0;
  const dataStart = map.autoHeader ? H.hs + H.hr : map.dataStart;
  const data = rows.slice(dataStart).filter(nonEmpty);
  const out = [];
  const stats = { src: data.length, total: 0, parentDup: 0, kept: 0, blank: 0, aux: 0, totalEx: [], dupEx: [] };
  let curCode = '', curName = '';
  const auxText = (r) => I.aux.map((c) => str(r[c])).filter(Boolean).join(' / ');
  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    const code = I.code >= 0 ? str(r[I.code]) : '';
    const nm = I.name >= 0 ? str(r[I.name]) : '';
    const auxTxt = auxText(r);
    // ★ 2026-11-02 codePattern：金蝶科目辅助余额表有两种汇总写法
    //   「1002\银行存款科目合计」和「核算账簿累计」，只按名字判会漏掉后者（漏掉就整套翻倍）。
    //   「科目编码必须是纯数字」一条就能同时剔掉两种。
    if (map.codePattern && !(new RegExp(map.codePattern)).test(code)) {
      stats.total++;
      if (stats.totalEx.length < 3) stats.totalEx.push(`${code || '(无编码)'} ${nm.slice(0, 18)}`);
      continue;
    }
    if (isTotalRow(code, nm, map.totalExactRe)) {
      stats.total++;
      if (stats.totalEx.length < 3) stats.totalEx.push(`${code || '(无编码)'} ${nm.slice(0, 20)}`);
      continue;
    }
    // ★ 2026-11-02：**科目编码、科目名称、辅助信息都空**的行 → 是合计行（不是科目行）。
    //   判据为什么用"辅助信息"而不是"公司"：借款TB 的辅助明细行编码为空、公司列也空（合并单元格只填首行），
    //   按公司判会把 48 行辅助明细一起剔掉 —— 样例回归 137,668 → 137,620 就是这么来的。
    //   而"币种"这种口径列**不能放进 auxNames**（否则样例的合计行会因带币种而被当成有效行）。
    if (!String(code).trim() && !String(nm).trim() && !auxText(r)) {
      stats.total++;
      if (stats.totalEx.length < 3) stats.totalEx.push('(空行：无科目/无名称/无辅助)');
      continue;
    }
    const isAux = !code && !!auxTxt;
    const nextAux = (() => {
      const n = data[i + 1]; if (!n) return false;
      const nc = I.code >= 0 ? str(n[I.code]) : '';
      const nn = I.name >= 0 ? str(n[I.name]) : '';
      return !nc && !!auxText(n) && !isTotalRow(nc, nn, map.totalExactRe);
    })();
    if (!isAux && nextAux) {          // 父行剔除（它和辅助行同额，留着就是重复计量）
      stats.parentDup++;
      if (stats.dupEx.length < 3) stats.dupEx.push(`${code} ${nm.slice(0, 18)}`);
      if (code) { curCode = code; curName = nm; }
      continue;
    }
    if (code) { curCode = code; curName = nm; }
    const g = {};
    for (const k of G4) {
      const sp = I.groups[k];
      g[k] = {
        b: sp.borrow >= 0 ? num(r[sp.borrow]) : null,
        c: sp.credit >= 0 ? num(r[sp.credit]) : null,
        n: sp.net >= 0 ? num(r[sp.net]) : null,
      };
    }
    // ★ 2026-11-02 dirLeftOf：金蝶的「期初余额 / 期末余额」是**正数 + 左边一列"方向"**（借/贷），
    //   不是带符号净额。不把方向乘进去，贷方余额科目符号必然错、恒等式必不平。
    //   规则：方向列固定在被标记金额列的**左邻列**（实测两行表头里两个「方向」重名，靠列名找会找错）。
    for (const k of (map.dirLeftOf || [])) {
      const sp = I.groups[k];
      const col = sp.net >= 0 ? sp.net : (sp.borrow >= 0 ? sp.borrow : -1);
      if (col <= 0) continue;
      const dir = str(r[col - 1]);
      const sg = (v) => (v === null || v === undefined ? null : (dir === '贷' ? -Math.abs(v) : dir === '借' ? Math.abs(v) : v));
      g[k].b = sg(g[k].b); g[k].c = sg(g[k].c); g[k].n = sg(g[k].n);
    }
    const hasAmt = G4.some((k) => g[k].b !== null || g[k].c !== null || g[k].n !== null);
    if (isAux) stats.aux++;
    if (!hasAmt) stats.blank++;
    stats.kept++;
    out.push({
      code: code || curCode, name: nm || curName, aux: auxTxt, g,
      kind: isAux ? '辅助明细' : hasAmt ? '科目' : '科目(无金额)',
      company: map.companyCol && I.company >= 0 ? stripCompany(str(r[I.company]), map) : '',
    });
  }
  return { rows: out, idx: I, hdr, stats, hasGroup };
}

/* ─────────────── 表头指纹：自动套用已知映射（界面用；不认文件名）─────────────── */
/** 一条映射"需要"的表头列名 —— 全部从映射自身派生，不另写一份白名单 */
function neededNames(map) {
  const need = [];
  if (map.code) need.push(map.code);
  if (map.name) need.push(map.name);
  for (const n of (map.auxNames || [])) need.push(n);
  for (const g of G4) {
    const sp = (map.groups || {})[g] || {};
    for (const k of ['borrow', 'credit', 'net']) if (sp[k]) need.push(sp[k]);
  }
  return Array.from(new Set(need.filter(Boolean)));
}

/** 核心判据：需要的列名在表头里**一个都不能少**才算识别 */
function matchMaps(hdr, maps) {
  const out = [];
  for (const map of maps) {
    const need = neededNames(map);
    // ★ 2026-11-02：改用 findCol（精确→规范化→去括号→同义词→前缀）。
    //   原来用 hdr.indexOf 精确匹配，两行表头解析出的「期初余额_本币」就认不到映射里的「期初余额」，
    //   于是金蝶科目辅助余额表明明写了映射也判"认不出来"。
    const miss = need.filter((n) => findCol(hdr, n) < 0);
    out.push({
      map, hdr, need: need.length, hit: need.length - miss.length, miss,
      score: need.length ? (need.length - miss.length) / need.length : 0,
      ok: need.length > 0 && miss.length === 0,
    });
  }
  out.sort((a, b) => b.score - a.score || b.need - a.need);
  return out;
}

/** 用**每条映射自己的表头布局**去解表头再比指纹（表头行数与起点因家而异）→ 候选排序 */
function detectMap(rows, maps) {
  const cands = [];
  for (const map of maps) {
    // ★ 与 parseSheet 保持一致：autoHeader 的映射要先自动定位表头，否则按固定 headerStart 切
    //   会切到"期间/币种"那几行，指纹必然对不上（金蝶科目辅助余额表就是这么被判成认不出的）。
    const hdr = headerOf(rows, map).hdr;
    const m = matchMaps(hdr, [map])[0];
    cands.push({ map, hdr, need: m.need, hit: m.hit, miss: m.miss, score: m.score, ok: m.ok });
  }
  cands.sort((a, b) => b.score - a.score || b.need - a.need);
  return cands;
}

/* ─────────────── 通用推断：认不出来的格式，按表头猜一份映射 ───────────────
 * 目标（使用者 2026-11-02）：**尽可能通用**，别每来一个客户就手写一条映射。
 * 做法：仍以「表头文字」为唯一依据，猜出 科目编码 / 科目名称 / 公司 / 四个金额组，
 * 然后在界面上明确标成「通用推断」——**猜的结果要让人看见**，不能装作认识。
 * 保守原则：
 *   · 科目编码、科目名称、金额组三者缺一 → 不猜（宁可报"认不出来"，也不产出错数）
 *   · 金额列的分类只按关键词，无法判断期间时只归「期末余额」
 *   · 值不为负的借贷列一律按 borrow / credit 两列；单列按 net
 */
const AMT_HINT = /(金额|余额|发生|借方|贷方|借|贷|borrow|debit|credit|balance|activity|amount|净额|net)/i;

function classifyAmt(h) {
  const t = str(h);
  if (!AMT_HINT.test(t)) return null;
  let k = 'net';
  if (/(借|debit|dr\b)/i.test(t) && !/(贷|credit|cr\b)/i.test(t)) k = 'borrow';
  else if (/(贷|credit|cr\b)/i.test(t) && !/(借|debit|dr\b)/i.test(t)) k = 'credit';
  else if (/(借|debit|dr\b)/i.test(t) && /(贷|credit|cr\b)/i.test(t)) return null;  // 「借贷差额」这类既非借也非贷
  if (/(本年累计|累计发生|ytd|cumulative)/i.test(t)) return { g: '本年累计', k: 'net' === k ? 'net' : k };
  if (/(年初|期初|opening)/i.test(t)) return { g: '年初余额', k };
  if (/(期末|closing)/i.test(t)) return { g: '期末余额', k };
  if (/(本期|本月|当期|period)/i.test(t)) return { g: '本期发生额', k };
  if (/(余额|balance|净额|net)/i.test(t)) return { g: '期末余额', k };
  return null;
}

function inferMapFromHdr(hdr, hs, hr) {
  let code = -1, name = -1, company = -1;
  const codeish = [];   // 长得像"科目"的列（不只是强特征）
  for (let k = 0; k < hdr.length; k++) {
    const t = str(hdr[k]);
    if (!t) continue;
    const isNameish = /(科目名称|总账科目长文本|账户名称|科目全称|account name|descr|description|名称)/i.test(t) && !/公司/.test(t);
    if (name < 0 && isNameish) { name = k; continue; }
    if (company < 0 && /(公司名称|公司全名|主体|单位名称|entity|company)/i.test(t)) { company = k; continue; }
    if (/(科目|账户|account|acct|gl)/i.test(t)) {
      codeish.push(k);
      // 强特征（编号/代码/编码/号/code/no）优先
      if (code < 0 && /(编号|代码|编码|号|code|no\b)/i.test(t)) code = k;
    }
  }
  // ★ 弱特征兜底：`会计科目` 这种只有"科目"两字的列也应该当编码列（原来会判失败，
  //   于是整张表"认不出来" —— 通用推断就白加了）。只有当名称列另有着落时才敢这么认。
  if (code < 0 && name >= 0 && codeish.length === 1) code = codeish[0];
  if (code < 0 || name < 0) return null;          // 连"科目"都认不出，不猜
  const groups = {};
  for (let k = 0; k < hdr.length; k++) {
    if (k === code || k === name || k === company) continue;
    const c = classifyAmt(hdr[k]);
    if (!c) continue;
    groups[c.g] = groups[c.g] || {};
    if (groups[c.g][c.k] === undefined) groups[c.g][c.k] = str(hdr[k]);
  }
  if (!Object.keys(groups).length) return null;    // 一个金额列都没有，没意义
  const map = {
    id: 'generic',
    label: '通用推断（按表头自动猜，请人工核对一遍）',
    generic: true,
    companyRe: null,
    headerStart: hs, headerRows: hr, dataStart: hs + hr,
    code: str(hdr[code]), name: str(hdr[name]),
    totalExactRe: /^(合计|总计|小计)$/,
    groups,
  };
  if (company >= 0) map.companyCol = str(hdr[company]);
  const score = 2 + (company >= 0 ? 1 : 0) + Object.keys(groups).length * 2;
  return { map, hdr, score, need: Object.keys(groups).length, hit: 0, miss: [], ok: true, generic: true };
}

/** 给一张（未命中任何已知映射的）表猜映射
 *  ⚠️ 2026-11-02：原来只在**前 3 行**里找表头，实测把「金蝶科目辅助余额表」判成"认不出来" ——
 *     它第 1 行标题、第 2 行期间、第 3 行币种，表头才到第 4 行。放宽到前 7 行、表头最多 3 行高。 */
function detectRows(rows) {
  if (!rows || !rows.length) return null;
  // ★ 先找"含科目编码/科目代码"的行 —— 表头必然在那里。
  //   （此前按 hs∈0..6 × hr∈1..3 全组合试，会把**数据行**当表头：实测金蝶余额表
  //     解出 headerStart=5、组名成了「期间：2026-01--2026-09_科目编码」，全是垃圾。）
  const idxs = [];
  const lim = Math.min(rows.length, 40);
  for (let i = 0; i < lim; i++) {
    if ((rows[i] || []).some((c) => { const s = str(c); return s.includes('科目编码') || s.includes('科目代码'); })) idxs.push(i);
  }
  if (!idxs.length) {
    // 锚点找不到（表头可能写「会计科目」「账户」等）→ 退回组合扫描，按得分取最好的一个。
    // 组合扫描容易把数据行当表头，所以只在锚点失败时用，且必须能解出 code+name+金额组。
    let best = null;
    for (const hs2 of [0, 1, 2, 3, 4, 5, 6]) {
      for (const hr2 of [1, 2, 3]) {
        if (!rows || rows.length < hs2 + hr2 + 1) continue;
        const r2 = inferMapFromHdr(resolveHeader(rows.slice(hs2, hs2 + hr2)), hs2, hr2);
        if (r2 && (!best || r2.score > best.score)) best = r2;
      }
    }
    return best;
  }
  const hs = idxs[0];
  // 连续重复的表头行（金蝶这类会写两行：中文名 + 单位）
  let hr = 1;
  while (idxs.includes(hs + hr) && hr < 3) hr++;
  for (const tries of (hr > 1 ? [hr, 1] : [1])) {   // 两行表头优先，解不出再退回一行
    if (rows.length < hs + tries + 1) continue;
    const r = inferMapFromHdr(resolveHeader(rows.slice(hs, hs + tries)), hs, tries);
    if (r) return r;
  }
  return null;
}

/* ─────────────── 判据 ─────────────── */
const groupNet = (o, sign) => (o.n !== null ? o.n : (o.b || 0) + (sign === 'plus' ? 1 : -1) * (o.c || 0));
const groupHasValue = (o) => o.n !== null || o.b !== null || o.c !== null;

/** 符号约定自动判：两个公式各跑一遍逐行恒等式，取成立率高的 */
function detectSign(rows, hasGroup) {
  // ★ 2026-11-02 扩：期间组不一定是「本年累计」。
  //   样例/净额式 的余额表**没有本年累计列**，只有 期初 + 本期发生借/贷 + 期末 ——
  //   这种情况下「期末 = 期初 + 本期发生额」照样可验，不该整条跳过（跳过 = 没验）。
  //   优先级：本年累计（年度口径更严）→ 本期发生额（期间口径）→ 不适用。
  const pg = hasGroup.本年累计 ? '本年累计' : (hasGroup.本期发生额 ? '本期发生额' : null);
  if (!(hasGroup.年初余额 && pg && hasGroup.期末余额)) {
    return { sign: 'minus', plus: 0, minus: 0, tested: 0, applicable: false, periodGroup: null,
      label: '不适用（来源缺 年初 / 期末 / 期间发生额 三者之一）' };
  }
  let minus = 0, plus = 0, tested = 0;
  for (const x of rows) {
    const y = x.g.年初余额, b = x.g[pg], q = x.g.期末余额;
    if (!(groupHasValue(y) || groupHasValue(b) || groupHasValue(q))) continue;
    tested++;
    const ok = (sign) => Math.abs(groupNet(q, sign) - (groupNet(y, sign) + groupNet(b, sign))) < 0.01;
    if (ok('minus')) minus++;
    if (ok('plus')) plus++;
  }
  const sign = plus > minus ? 'plus' : 'minus';
  return { sign, plus, minus, tested, applicable: true, periodGroup: pg,
    label: (sign === 'plus' ? '借+贷' : '借-贷') + '（期末=年初+' + pg + '）' };
}

/** 逐行自洽（使用者口径：只看行、不做全表加总） */
function checkRowIdentity(rows, sign, hasGroup) {
  const bad = [];
  // 期间组与 detectSign 保持同一口径（样例这类没有本年累计的，用本期发生额代）
  const pg = hasGroup.本年累计 ? '本年累计' : (hasGroup.本期发生额 ? '本期发生额' : null);
  if (!(hasGroup.年初余额 && pg && hasGroup.期末余额)) return { tested: 0, bad, applicable: false, periodGroup: null };
  let tested = 0;
  for (let i = 0; i < rows.length; i++) {
    const x = rows[i];
    const y = x.g.年初余额, b = x.g[pg], q = x.g.期末余额;
    if (!(groupHasValue(y) || groupHasValue(b) || groupHasValue(q))) continue;
    tested++;
    const yN = groupNet(y, sign), bN = groupNet(b, sign), qN = groupNet(q, sign);
    const d = qN - (yN + bN);
    if (Math.abs(d) >= 0.01) bad.push({ line: i, code: x.code, name: x.name, d, q: qN, y: yN, b: bN });
  }
  return { tested, bad, applicable: true, periodGroup: pg };
}

/* ─────────────── 读文件（Node 专属；浏览器用 mergeInputs）─────────────── */
async function readBook(file) {
  const fs = nodeReq('fs');
  if (!fs) throw new Error('readBook 只能在 Node 里用');
  const G = core();
  const nb = fs.readFileSync(file);
  const ab = nb.buffer.slice(nb.byteOffset, nb.byteOffset + nb.byteLength);   // ★ 要 ArrayBuffer，不是 Buffer
  const ls = await G.listSheets(ab);
  const wb = await G.readWorkbook(ab, { sheetName: ls.sheets[0].name });
  return { bytes: nb.length, sheets: ls.sheets, wb };
}

/** 一个来源 → 标准行 */
function toStandardRows(parsed, map, det, company, fileName) {
  const v = (o, k) => (k === 'b' ? o.b : k === 'c' ? o.c : (o.n !== null ? o.n : ((o.b !== null || o.c !== null) ? groupNet(o, det.sign) : null)));
  const mode = amountModeOf(map);            // ★ 2026-10-09 方案 A：按整行实际判（原为只看年初余额那一组）
  return parsed.map((x) => {
    const g = x.g;
    return [
      company || x.company || map.label, fileName || map.file, x.code, x.name, x.aux,
      v(g.年初余额, 'b'), v(g.年初余额, 'c'), v(g.年初余额, 'n'),
      v(g.本期发生额, 'b'), v(g.本期发生额, 'c'), v(g.本期发生额, 'n'),
      v(g.本年累计, 'b'), v(g.本年累计, 'c'), v(g.本年累计, 'n'),
      v(g.期末余额, 'b'), v(g.期末余额, 'c'), v(g.期末余额, 'n'),
      mode, det.label, x.kind,
    ];
  });
}

/** 一个已读进来的来源 → { 标准行, 报告 }（★ 两个宿主共用这一段，浏览器走这里） */
function mergeOne(input) {
  const map = input.map;
  const fileName = input.fileName || map.file || '';
  // ★ 2026-11-02 修：这里原来先 filter(nonEmpty) 再交给 parseSheet，
  //   但 map.headerStart 是按**未过滤**的数组算出来的 —— 文件顶部有空行时（金蝶导出很常见）
  //   一过滤行号全移，表头落到数据行上，整表被判成"汇总行"剔光（实测样例 TB：20,004 行全删、输出 0）。
  //   parseSheet 内部本来就对数据区做了 nonEmpty，这里不该再滤。
  const rows = input.rows || [];
  const parsed = parseSheet(rows, map);
  // ★ 2026-11-02 identityAt:'code'：辅助项级格式（金蝶科目辅助余额表）的每一行**本身就不平** ——
  //   实测客商 203 期初 29,340,227（贷）+ 本期借贷都 0 ≠ 期末 54,338,202，差的 25M 是客商重分类，
  //   只体现在期末。此时恒等式必须在**科目层**验（把辅助行先按科目合并）。
  const signRows = map.identityAt === 'code' ? aggregateByCode(parsed.rows) : parsed.rows;
  const det = detectSign(signRows, parsed.hasGroup);
  const chk = checkRowIdentity(signRows, det.sign, parsed.hasGroup);
  let company = '';
  const m = map.companyRe ? fileName.match(map.companyRe) : null;
  // ★ trim：文件名里日期前常有空格（样例有 2 份这样），不 trim 就会得到「…分公司 」带尾巴，
  //   于是同一个主体被当成两个（按公司去重时静默多一个）。
  if (m) company = str(m[1]).trim();
  const std = toStandardRows(parsed.rows, map, det, company, fileName);
  const report = {
    id: map.id, label: map.label, file: fileName, bytes: input.bytes || 0,
    sheets: (input.sheets || []).map((x) => (typeof x === 'string' ? x : x.name)),
    hdr: parsed.hdr, hasGroup: parsed.hasGroup, idx: parsed.idx,
    src: parsed.stats.src, kept: parsed.stats.kept, total: parsed.stats.total, dup: parsed.stats.parentDup,
    aux: parsed.stats.aux, blank: parsed.stats.blank, totalEx: parsed.stats.totalEx, dupEx: parsed.stats.dupEx,
    sign: det, chk, company, mode: amountModeOf(map),
  };
  return { rows: std, report };
}

/** 浏览器/通用入口：inputs = [{ map, fileName, bytes, sheets, rows }]（rows 是整表含表头） */
function mergeInputs(inputs) {
  const allRows = [], report = [];
  for (const inp of inputs) {
    const one = mergeOne(inp);
    for (const r of one.rows) allRows.push(r);
    report.push(one.report);
  }
  return { rows: allRows, report, cols: COLS };
}

/** Node 入口（CLI 与回归用）：maps + 目录 → 读文件 → 合并 */
async function mergeAll(maps, dir) {
  const path = nodeReq('path');
  if (!path) throw new Error('mergeAll(maps, dir) 只能在 Node 里用；浏览器请用 mergeInputs(inputs)');
  const inputs = [];
  for (const map of maps) {
    const file = path.join(dir, map.file);
    const { bytes, sheets, wb } = await readBook(file);
    inputs.push({ map, fileName: map.file, bytes, sheets, rows: wb.rows || [] });
  }
  return mergeInputs(inputs);
}

/* ─────────────── 自检线（界面显示 + 写进产物「说明」表，两处同源，不许各写一份）─────────────── */
/** 六个金额列组的下标（与 COLS 对应，写死在这里比到处 indexOf 稳） */
const AMT_COLS = { 年初余额: [5, 6, 7], 本期发生额: [8, 9, 10], 本年累计: [11, 12, 13], 期末余额: [14, 15, 16] };

/**
 * 自检线：report = mergeInputs 的 report，rows = 合并后的标准行。
 * 界面与产物里的「说明」都调它 —— 屏幕上看到的与文件里写下的必须是同一批结论。
 */
function selfChecks(report, rows, unrecognized) {
  const bad = unrecognized || [];
  const out = [];

  // ① 识别：每个文件都认出了映射（没认出来的不静默跳过，明确列出来）
  out.push({
    ok: bad.length === 0,
    k: '每个文件都认出了映射',
    v: bad.length ? `${bad.length} 个没认出（不在产物里）` : `${report.length}/${report.length} 认出`,
  });

  // ② 行数守恒：逐家 源 − 剔汇总 − 剔父行 = 输出行，且 Σ 各家 = 合并行数
  const perOk = report.every((r) => r.src - r.total - r.dup === r.kept);
  const sumKept = report.reduce((a, r) => a + r.kept, 0);
  out.push({
    ok: perOk && sumKept === rows.length,
    k: '行数守恒（源 − 剔汇总 − 剔父行 = 输出；Σ = 合并行数）',
    v: `${sumKept.toLocaleString()} = ${rows.length.toLocaleString()}` + (perOk ? '' : ' ← 逐家对不上'),
  });

  // ③ 逐行自洽（使用者口径：只看行，不做全表加总）
  const applic = report.filter((r) => r.chk.applicable);
  const tested = applic.reduce((a, r) => a + r.chk.tested, 0);
  const viol = applic.reduce((a, r) => a + r.chk.bad.length, 0);
  out.push({
    ok: applic.length > 0 && viol === 0,
    k: '逐行自洽：期末净 = 年初净 + 本年累计净',
    v: applic.length ? `${tested.toLocaleString()} 行可判，违反 ${viol}` : '没有一家可判（都缺列）',
  });

  // ④ 锚定判据不误伤：产物里不许有任何行会被自己的汇总行判据判成汇总行
  const selfHit = rows.filter((r) => isTotalRow(r[2], r[3], null));
  const keptTotalLike = rows.filter((r) => /合计|总计|小计/.test(String(r[3]))).length;
  out.push({
    ok: selfHit.length === 0,
    k: '剔的判据不误伤产物里的行（锚定，不是满处搜「合计」）',
    v: `名称含「合计」的真数据行保留了 ${keptTotalLike} 行` + (selfHit.length ? ` ← ${selfHit.length} 行自相矛盾` : ''),
  });

  // ⑤ 缺列留空：来源没有的金额组，三列必须全为空（不是 0）
  let blankOk = true, blankEx = '';
  for (const r of report) {
    const mine = rows.filter((x) => x[1] === r.file);
    for (const k of Object.keys(AMT_COLS)) {
      if (r.hasGroup[k]) continue;
      if (mine.some((x) => AMT_COLS[k].some((c) => x[c] !== null))) { blankOk = false; blankEx = `${r.file} 的「${k}」不是空`; }
    }
  }
  out.push({
    ok: blankOk,
    k: '缺列留空：来源没有的列是空，不是 0',
    v: blankOk ? '所有缺列都留空' : blankEx,
  });

  // ⑥ 列类型：科目编码必须是文本、12 个金额列必须是数值或空（R-04 的教训）
  const typeBad = rows.filter((r) => typeof r[2] !== 'string'
    || Object.values(AMT_COLS).flat().some((c) => r[c] !== null && typeof r[c] !== 'number')).length;
  out.push({
    ok: typeBad === 0,
    k: '列类型：科目编码是文本 / 金额是数值',
    v: typeBad === 0 ? `${rows.length.toLocaleString()} 行都合规` : `${typeBad} 行类型不对`,
  });

  return out;
}

/** 产物「说明」表的内容 —— CLI 与界面共用 */
function noteRows(report, rows, checks) {
  return [
    ['生成时间', new Date().toLocaleString('zh-CN')],
    ['口径', '本年累计为准；余额/发生额均「借/贷/净」三列并存；缺列留空；逐行自洽(期末净=年初净+本年累计净)；不做 JE↔TB 勾稽'],
    ...report.flatMap((r, i) => [
      [`来源${i + 1}`, `${r.label} —— ${r.file}`],
      [`来源${i + 1} 字节`, String(r.bytes)],
      [`来源${i + 1} 行数`, `源 ${r.src} → 输出 ${r.kept}（剔汇总 ${r.total} · 剔重复父行 ${r.dup}；辅助明细 ${r.aux} / 无金额 ${r.blank}）`],
      [`来源${i + 1} 符号约定`, r.sign.label],
      [`来源${i + 1} 逐行自洽`, r.chk.applicable ? `检查 ${r.chk.tested} 行，违反 ${r.chk.bad.length} 行` : '不适用（来源缺列）'],
    ]),
    ['合计输出行', String(rows.length)],
    ...(checks || []).map((c) => [`自检 ${c.k}`, (c.ok ? '✓ ' : '✗ ') + c.v]),
  ];
}

/** 一个工作簿 = 合并TB + 说明（CLI 与界面共用，保证两条路的产物逐格一致） */
function buildSheets(report, rows, unrecognized) {
  const checks = selfChecks(report, rows, unrecognized);
  return {
    checks,
    sheets: [
      { name: '合并TB', cols: COLS, rows },
      { name: '说明', cols: [{ name: '项', kind: 'text' }, { name: '值', kind: 'text' }], rows: noteRows(report, rows, checks) },
    ],
  };
}

const API = {
  COLS, G4, AMT_COLS, parseSheet, resolveHeader, resolveIdx, detectSign, checkRowIdentity, amountModeOf,
  isTotalRow, groupNet, groupHasValue, readBook, toStandardRows, mergeAll, mergeInputs, mergeOne,
  neededNames, matchMaps, detectMap, nonEmpty, selfChecks, noteRows, buildSheets, f2, num, str,
  // 2026-11-02 通用化新增：认列的同义词层 + 认不出格式时的通用推断
  norm, bare, findCol, classifyAmt, inferMapFromHdr, detectRows, synTable,
  // 2026-11-02 金蝶科目辅助余额表带出的三件
  findHeaderRow, stripCompany, aggregateByCode, headerOf,
};

if (typeof module !== 'undefined' && module.exports) module.exports = API;
if (typeof globalThis !== 'undefined') globalThis.TBEngine = API;
