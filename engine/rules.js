/* ============================================================
 *  序时账筛选与合并·样例项目 —— 规则层 rules.js
 *
 *  职责：把「三类格式各不相同的序时账」翻译成一套统一口径。
 *    ① 三类内置预设（列名指纹 / 科目列 / 借贷表达 / 凭证键 / 公司标识）
 *    ② 表头行探测（B 类表头在第 2 行）
 *    ③ 未知格式的别名表与模糊猜列
 *    ④ 科目编码归一化 + 层级边界前缀匹配
 *    ⑤ 借贷归一化（两列 / 一列带符号 / 标识列+两列）
 *    ⑥ 中英科目对照词典 + 关键词匹配
 *
 *  本文件在 Node 与浏览器都能跑（不依赖 DOM、不依赖 core.js）。
 *  实测依据见项目的历史实测记录
 * ============================================================ */
(function (root) {
  'use strict';

  // ══════════════════════════════════════════════════════════
  //  1. 标准列（固定 17 列，用户不可取消）
  // ══════════════════════════════════════════════════════════
  const STANDARD_COLS = [
    '来源文件', '公司', '源表行号', '凭证序号', '凭证键',
    '记账日期', '会计期间', '凭证类型', '凭证号', '摘要',
    '科目编码', '科目名称', '借方金额', '贷方金额',
    '行角色', '命中科目', '凭证内行数',
  ];
  const FIXED_COL_COUNT = STANDARD_COLS.length;   // 17

  // ══════════════════════════════════════════════════════════
  //  0. 列名规范化（唯一一套）
  //
  //  为什么要有：客户导出的列名带前后空格、中间半角/全角空格。实测样例是
  //    '借方金额 本币  '（中间 1 个半角空格 + 尾部 2 个）。
  //  只 trim 认不到；而"去空格"若只对表头做、不对指纹做，反而**制造**新的不匹配。
  //  ⇒ 规矩：**表头与指纹两边必须调同一个函数**。
  // ══════════════════════════════════════════════════════════
  function normCol(s) {
    return String(s == null ? '' : s)
      .replace(/\u3000/g, ' ')     // 全角空格 → 半角
      .replace(/\s+/g, '')         // 去掉全部空白（含中间空格）
      .trim();
  }

  // ══════════════════════════════════════════════════════════
  //  2. 三类内置预设
  //
  //   fingerprint：列名指纹。同时命中 >= 3 个才算这一类。
  //   amount：借贷表达方式，三种之一
  //     { kind:'twoCols',   dr, cr }                    —— 借方/贷方两列
  //     { kind:'signedOne', col, positiveIsDebit }      —— 一列带符号
  //     { kind:'flagCols',  flag, debitFlags, dr, cr }  —— 标识列 + 借方/贷方两列
  //   companyIgnore：表内公司列取到这些值视为无效（A 类整列是「已脱敏」）
  // ══════════════════════════════════════════════════════════
  const PRESETS = {
    A: {
      key: 'A',
      label: 'A 类 · 中文标准导出（用友/金蝶式）',
      fingerprint: ['科目编码', '借方', '贷方', '凭证号'],
      subject: '科目编码',
      subjectName: '科目名称',
      amount: { kind: 'twoCols', dr: '借方', cr: '贷方' },
      // 只用凭证号会把不同凭证压成一张（实测 16 张变 4 张），必须带公司/期间/凭证类型
      voucherKey: ['公司', '期间', '凭证类型', '凭证号'],
      date: '记账日期',
      period: '期间',
      voucherType: '凭证类型',
      voucherNo: '凭证号',
      memo: ['摘要'],
      companyCol: '公司',
      companyIgnore: ['已脱敏', '', '-', '—'],
    },
    B: {
      key: 'B',
      label: 'B 类 · 英文导出（单列带符号金额）',
      fingerprint: ['Account', 'Journal ID', 'Base Amount', 'GL BU'],
      subject: 'Account',
      subjectName: 'Account Description',
      // 实测证实：正数 = 借方（费用科目为正、分摊转出为负），详见 设计文档 §2.1
      amount: { kind: 'signedOne', col: 'Base Amount', positiveIsDebit: true },
      voucherKey: ['GL BU', 'Year', 'Accounting Period', 'Journal ID'],
      date: 'Journal Date',
      period: 'Accounting Period',
      voucherType: '',                 // 该格式没有对应列，标准列留空
      voucherNo: 'Journal ID',
      memo: ['Line Description', 'Description'],   // 行级优先，回退凭证级
      companyCol: 'GL BU',
      companyIgnore: [''],
      headerHint: 2,                   // 表头通常在第 2 行（第 1 行是标题+计数），仅作提示
    },
    C: {
      key: 'C',
      label: 'C 类 · SAP 式中文导出（宽表）',
      fingerprint: ['会计科目', '借方/贷方', '凭证编码', '公司代码'],
      subject: '会计科目',
      subjectName: '会计科目名称',
      // 实测：标识列与金额列 0 行矛盾；两侧同时非零 0 行
      amount: { kind: 'flagCols', flag: '借方/贷方', debitFlags: ['S', '借', 'D', '1'], dr: '借方本币金额', cr: '贷方本币金额' },
      voucherKey: ['公司代码', '会计年度', '凭证编码'],
      date: '过账日期',
      period: '会计期间',
      voucherType: '凭证类型',
      voucherNo: '凭证编码',
      memo: ['行项目摘要', '凭证摘要'],   // 实测「行项目摘要」整列全空，会回退到凭证摘要
      companyCol: '公司代码',            // 注意该表内有两列同名「公司代码」，取第一个
      companyIgnore: ['已脱敏', ''],
    },
    D: {
      key: 'D',
      id: 'gl_report_wide',         // 档案 id：报告/界面用它，便于复核对上是哪一套档案
      label: 'D 类 · 总账分录报表式（宽表，科目代码 + 控制号）',
      // ⚠️ 指纹只放**样例特有**的词，绝不放「摘要 / 货币 / 凭证日期」这类通用列名。
      //    档案是"加法"，但加法最容易被写成"宽松匹配" —— 判据：
      //    **拿其它已知格式（样例 A/B/C、样例金蝶、样例 SAP×2、样例 净额式）跑一遍，D 的命中数必须 ≤1**。
      //    '借方金额本币' 用规范化写法（去全部空白），见 normCol()。
      fingerprint: ['科目代码', '单位码1', '控制号', '处理号', '借方金额本币'],
      subject: '科目代码',
      subjectName: '科目名称',
      // 金额：样例有「借方金额/贷方金额」（原币）与「借方金额 本币/贷方金额 本币」（本币）两对
      amount: { kind: 'twoCols', dr: '借方金额', cr: '贷方金额' },
      // 凭证：样例没有「凭证号」列，凭证由「控制号」标识（实测 AP-2026-1-1 形态）
      voucherKey: ['控制号'],
      date: '凭证日期',
      period: '会计期',
      voucherType: '',            // 「类型」列是 AP Dist 这类业务类型，不是凭证类型语义 —— 留空不猜
      voucherNo: '控制号',
      memo: ['摘要'],
      companyCol: '',             // 样例没有公司列：公司由文件名/目录决定（resolveCompany 回退）
      companyIgnore: [''],
      // 仅合并模式用的四个金额列（原币 + 本币）。名字一律**不带空格**，与 normCol() 对齐。
      fx: { drFx: '借方金额', crFx: '贷方金额', drBase: '借方金额本币', crBase: '贷方金额本币' },
      headerHint: 3,              // 表头通常在文件第 3 行（第 1 行标题、第 2 行空；XML 里 R2 无元素）
    },
    // 2026-11-16 新增：SAP 样例 26JE 导出（40 列；金额单列带符号；无期间列；有「职能范围」维度）
    E: {
      key: 'E',
      id: 'sap_ledger_signed',
      label: 'E 类 · SAP 分类账式（单列带符号，本位币）',
      fingerprint: ['分类账', '总账科目', '公司代码货币价值', '职能范围'],
      subject: '总账科目',
      subjectName: '总账科目：短文本',
      // 实测：银行存款减少记负数 ⇒ 负数=贷方；正数=借方
      amount: { kind: 'signedOne', col: '公司代码货币价值', positiveIsDebit: true },
      // 凭证编号同一天内唯一、跨天重号 ⇒ 键里带凭证日期
      voucherKey: ['公司代码', '凭证日期', '凭证类型', '凭证编号'],
      date: '凭证日期',
      period: '',
      voucherType: '凭证类型',
      voucherNo: '凭证编号',
      memo: ['文本', '凭证抬头文本'],
      companyCol: '公司代码',
      companyIgnore: ['已脱敏', ''],
      dim: '职能范围',
    },
  };

  // ══════════════════════════════════════════════════════════
  //  3. 表头行探测
  //
  //  2026-11-02 改：原来是「非空字符串单元格最多的一行」，被**合并标题行**骗。
  //  实测（样例 17 份金蝶序时账）：第 5 行是标题「序时账」铺满 16 格，
  //  非空 16 个 → 原规则必胜；但去重后只有 **1 种**取值，而真表头在第 8 行（去重 13 种）。
  //
  //  新评分：score = 指纹命中数 × 10 + 去重后的非空取值数
  //    · 标题行：命中 0、去重 1 → 1 分，自动掉队
  //    · 真表头：命中 4、去重 13 → 53 分
  //    · 双行表头（第 1 行是大类「借方/借方」，第 2 行是「原币/本币」）：
  //      第 1 行命中 4 → 命中项压过第 2 行（命中 2），仍选第 1 行 —— 与 A 类预设一致
  //
  //  为什么把「指纹」放进探测：指纹本来就是"表头长什么样"的先验。
  //  没有指纹命中时（未知格式），score 退化成去重数，行为与旧规则近似但不被标题行骗。
  // ══════════════════════════════════════════════════════════
  function fingerprintHitCount(cells) {
    let bestHit = 0;
    const test = (fp) => {
      if (!fp || !fp.length) return;
      let n = 0;
      for (const name of fp) if (cells.indexOf(name) >= 0) n++;
      if (n > bestHit) bestHit = n;
    };
    for (const k in PRESETS) test(PRESETS[k].fingerprint);
    // ⚠️ 自定义预设也存在 PRESETS 里（registerPreset 写的就是 PRESETS[p.key]），
    //    只由 CUSTOM_KEYS 记哪些是自定义的。别写成不存在的 CUSTOM —— 那会在"存过预设之后"
    //    才抛 ReferenceError（空表时循环体不执行，所以测不出来，实机一存预设就全体"读不出来"）。
    for (const k of CUSTOM_KEYS) { const p = PRESETS[k]; if (p) test(p.fingerprint); }
    return bestHit;
  }

  function detectHeaderRow(headRows, opts) {
    opts = opts || {};
    const minScore = opts.minScore === undefined ? 5 : opts.minScore;
    const lim = Math.min(opts.limit || 12, headRows.length);
    let best = -1, bestScore = -1, bestHit = 0, bestUniq = 0;
    for (let i = 0; i < lim; i++) {
      const row = headRows[i] || [];
      const cells = [];
      const seen = {};
      for (let c = 0; c < row.length; c++) {
        const v = row[c];
        if (typeof v !== 'string') continue;
        const s = v.trim();
        if (s === '') continue;
        cells.push(s);
        seen[s] = 1;
      }
      const uniq = Object.keys(seen).length;
      const hit = fingerprintHitCount(cells);
      const score = hit * 10 + uniq;
      if (score > bestScore) { bestScore = score; best = i; bestHit = hit; bestUniq = uniq; }
    }
    if (bestScore < minScore) return { row: -1, score: bestScore, reason: `表头行得分仅 ${bestScore}（指纹命中 ${bestHit}、去重取值 ${bestUniq}），低于阈值 ${minScore}` };
    return { row: best, score: bestScore, hit: bestHit, uniq: bestUniq };
  }

  /** 把某行取成去空白的列名数组 */
  function headerNamesOf(headRows, rowIdx) {
    const row = headRows[rowIdx] || [];
    const out = new Array(row.length);
    for (let i = 0; i < row.length; i++) {
      const v = row[i];
      out[i] = (v === null || v === undefined) ? '' : String(v).trim();
    }
    return out;
  }

  // ══════════════════════════════════════════════════════════
  //  4. 格式识别（列名指纹）
  //
  //  先试三类内置；都不像，再试用户存下来的自定义预设（按指纹命中**比例**，阈值 0.8）。
  //  这样第 4、5、6 类格式只要配过一次，之后自动认。
  // ══════════════════════════════════════════════════════════
  function detectFormat(headers, opts) {
    opts = opts || {};
    const need = opts.minHits === undefined ? 3 : opts.minHits;
    // ★ 2026-11-10：指纹与表头**两边用同一套规范化**（去全部空白），否则「借方金额 本币  」这种
    //   带空格/尾随空格的列名永远认不到。注意"去空格"本身也可能制造新不匹配 —— 所以两边必须同一个函数，
    //   见 normCol()。
    const set = new Set((headers || []).map((h) => normCol(h)).filter(Boolean));
    const builtin = Object.keys(PRESETS).filter((k) => CUSTOM_KEYS.indexOf(k) < 0);
    const scored = builtin.map((k) => {
      const fp = PRESETS[k].fingerprint;
      const hitNames = fp.filter((n) => set.has(normCol(n)));
      return { format: k, hits: hitNames.length, hitNames, missing: fp.filter((n) => !set.has(normCol(n))), custom: false };
    }).sort((a, b) => b.hits - a.hits);
    const best = scored[0];
    if (best && best.hits >= need) {
      return { format: best.format, hits: best.hits, hitNames: best.hitNames, scored, unknown: false, custom: false };
    }
    // 内置都不像 → 试自定义预设
    let cbKey = null, cbRatio = 0, cbHits = 0;
    for (const k of CUSTOM_KEYS) {
      const fp = PRESETS[k].fingerprint || [];
      if (!fp.length) continue;
      let hit = 0;
      for (const n of fp) if (set.has(normCol(n))) hit++;
      const ratio = hit / fp.length;
      if (ratio >= 0.8 && ratio > cbRatio) { cbKey = k; cbRatio = ratio; cbHits = hit; }
    }
    if (cbKey) {
      return {
        format: cbKey, hits: cbHits, hitNames: [], scored, unknown: false, custom: true,
        ratio: cbRatio,
      };
    }
    return { format: null, hits: best ? best.hits : 0, hitNames: best ? best.hitNames : [], scored, unknown: true };
  }

  // ══════════════════════════════════════════════════════════
  //  4b. 自定义预设（未知格式兜底的第 4 层）
  //
  //  用户在界面上为一个未识别文件配好列映射后，可以命名存成预设。
  //  下次遇到表头相同（或高度相似）的文件就自动套用，不用再配。
  //  预设的形状与内置预设完全一致，所以 engine 不用改一行。
  // ══════════════════════════════════════════════════════════
  const CUSTOM_KEYS = [];

  function registerPreset(p) {
    if (!p || !p.key) throw new Error('自定义预设必须有 key');
    if (!p.fingerprint || !p.fingerprint.length) throw new Error('自定义预设必须有 fingerprint（用来认表头）');
    PRESETS[p.key] = p;
    if (CUSTOM_KEYS.indexOf(p.key) < 0) CUSTOM_KEYS.push(p.key);
    return p;
  }
  function unregisterPreset(key) {
    const i = CUSTOM_KEYS.indexOf(key);
    if (i >= 0) CUSTOM_KEYS.splice(i, 1);
    delete PRESETS[key];
  }
  function clearCustomPresets() { for (const k of CUSTOM_KEYS.slice()) unregisterPreset(k); }
  function listCustomPresets() { return CUSTOM_KEYS.map((k) => PRESETS[k]); }
  function isCustom(key) { return CUSTOM_KEYS.indexOf(key) >= 0; }

  /** 造一个自定义预设。mapping 是界面上的列映射结果。 */
  function makeCustomPreset(m) {
    m = m || {};
    const voucherKey = (m.voucherKey || []).filter(Boolean);
    if (!m.subject) throw new Error('必须指定科目列');
    if (!voucherKey.length) throw new Error('必须指定凭证键（至少一列）');
    const amount = m.amount;
    if (!amount || !amount.kind) throw new Error('必须指定金额表达方式');
    if (amount.kind === 'twoCols' && (!amount.dr || !amount.cr)) throw new Error('两列式必须指定借方列与贷方列');
    if (amount.kind === 'signedOne' && !amount.col) throw new Error('单列式必须指定金额列');
    if (amount.kind === 'flagCols' && (!amount.flag || !amount.dr || !amount.cr)) throw new Error('标识列式必须指定标识列与借贷两列');

    const fingerprint = [];
    const push = (n) => { if (n && fingerprint.indexOf(n) < 0) fingerprint.push(n); };
    push(m.subject); push(m.subjectName);
    for (const c of voucherKey) push(c);
    if (amount.kind === 'twoCols') { push(amount.dr); push(amount.cr); }
    else if (amount.kind === 'signedOne') push(amount.col);
    else { push(amount.flag); push(amount.dr); push(amount.cr); }

    const key = m.key || ('U' + (CUSTOM_KEYS.length + 1));
    return {
      key: key,
      label: m.label || ('自定义 · ' + key),
      custom: true,
      fingerprint: fingerprint,
      subject: m.subject,
      subjectName: m.subjectName || '',
      amount: amount,
      voucherKey: voucherKey,
      date: m.date || '',
      period: m.period || '',
      voucherType: m.voucherType || '',
      voucherNo: m.voucherNo || '',
      memo: (m.memo || []).filter(Boolean),
      companyCol: m.companyCol || '',
      companyIgnore: m.companyIgnore || ['', '已脱敏', '-', '—'],
    };
  }

  // ══════════════════════════════════════════════════════════
  //  5. 列别名表（未知格式的模糊猜列）
  //
  //  ★ 2026-10-10 接线：**12 个通用槽的原文已搬进公共件**
  //    `engine/column-alias.js`（v1.0.0，共用实现）。统一约定的分工：
  //    **件只放通用词汇/常见叫法，项目专有叫法留项目侧**（见下面的 PROJECT_ALIAS_EXTRA）。
  //    本文件现在只做三件事：
  //      ① 取件；② 把项目扩展并进去，得到**本项目的表**；③ 把这张表传给件的每个 API。
  //    ⚠️ `merge()` 返回**新表**、绝不动 `core` —— 两个项目共用一个件，原地改 core 就是串味。
  //    ⚠️ `guess` / `candidates` / `hints` / `suggest` **每一个都要传表**；
  //       漏传就读 core（= 退回通用表、静默丢掉项目词条：样例那份会从 10 槽掉回 5 槽）。
  // ══════════════════════════════════════════════════════════
  const CA = (function loadColumnAlias() {
    if (root.ColumnAlias) return root.ColumnAlias;         // 浏览器：脚本顺序已保证（index.html / libText 都把件排在 rules 之前）
    // Node 侧：一堆测试脚本直接 `require('src/rules.js')`，不一定先 require 件 —— 这里补一次。
    // 浏览器里没有 `require`，这行自动跳过（不会误伤）。
    if (typeof require === 'function') {
      try { require('./column-alias.js'); } catch (e) { /* 找不到就交给下面的 throw 统一报 */ }
    }
    return root.ColumnAlias || null;
  })();
  if (!CA) {
    // ⚠️ 这句报错里**绝不能写出占位符的字面量**（连 `<!--` 带 `-->` 那种）：
    //    本文件是在占位符替换**之后**才被内联的，写进去就等于把占位符又塞回产物，
    //    build.cjs 末尾的自检会当场判"占位符未替换成功"（2026-10-10 实测踩到）。
    throw new Error('列别名表没内联进来：build.cjs 的 parts 里要在 rules **之前**放列别名表的占位符'
      + '（COLUMN_ALIAS_JS），并且 app.js 的 libText() 也要带上 glx-columnalias（Worker 侧同样依赖它）');
  }

  /* ──────────────────────────────────────────────────────────────
   *  ★ 项目侧扩展（R-08，2026-10-10）—— **公共件只放通用词汇，专有叫法留项目侧**
   *
   *  统一约定的分工：把上面那份通用表抽成 `engine/column-alias.js`
   *  （导出 `{core, merge(projectExtra)}`）时，**这一块原样留在项目里**，合并方式不变。
   *  所以这块单独成段、不改上面那 12 槽的原文 —— 抽件时搬走上面、留下这块。
   *
   *  词条来自样例那份 JE 的**开箱实测**（只读实测）：
   *    加之前：45 列那份只猜出 **4/12** 槽、43 列那份 4/12，金额槽全空（判不出借贷 → 工具用不了）
   *    加之后：**9/12** 与 **8/12**，且「科目 + 凭证号 + 任一金额」三个关键槽齐
   *    A/B/C 三份既有样本**逐槽零变化**（指纹识别走的是另一条路，不碰这张表）。
   *
   *  ⚠️ `借项` / `贷项` 用 contains：`原币借项` 与 `本币借项` **都能命中** ——
   *     这必然造成"币种多候选"。所以配套有 `aliasHints()` 把这些槽**标出来让人挑**，
   *     并守住那条硬约束：**原币/本币同时在时绝不替使用者挑币种**（不许静默）。
   * ────────────────────────────────────────────────────────────── */
  const PROJECT_ALIAS_EXTRA = {
    subjectName: { exact: ['科目说明'], contains: ['科目说明'] },   // 除「科目名称/科目描述」外的第三种叫法
    voucherNo: { exact: ['单据编号'], contains: ['单据编号'] },     // SAP 系中文译法（原来只到「单号」）
    amountDr: { exact: [], contains: ['借项'] },                     // 借项 ≠ 借方
    amountCr: { exact: [], contains: ['贷项'] },
    flag: { exact: ['借正贷负'], contains: ['借正贷负'] },           // 「借正贷负」这种把符号约定写进列名的
  };
  // ★ 合并成**本项目的表**（件 core + 项目扩展）—— `merge()` 返回新表、不动件的 core。
  //   接件前这里是「原地 mutate 自建表」；2026-10-10 明确要求删掉那种写法。
  const COL_ALIASES = CA.merge(PROJECT_ALIAS_EXTRA);

  /** 给一批列名，猜「每个角色对应哪一列」。返回 { 角色: {col, name, how} }
   *  2026-10-10 接件：实现搬进 `column-alias.js`（`CA.guess`），这里只把**本项目的表**递进去。 */
  function guessColumns(headers) {
    return CA.guess(headers || [], COL_ALIASES);
  }

  /* ── 多候选 / 低置信提示（R-08）────────────────────────────────────────
   *  `guessColumns` 只给**每个槽一个**答案（默认先预填），但"它挑的那个是不是唯一的"
   *  必须单独说清楚 —— 否则「原币借项 / 本币借项」两个候选会被**静默**挑掉一个，那就是
   *  「识别静默改变口径」。这里把候选摊开，交给界面标出来让人挑。 */

  /** 「币种」这一类前缀：只有币种不同的两个候选 = 币种歧义，绝不能替使用者定
   *  （2026-10-10 接件：正则本身也搬进件了，这里只是留个说明；实现见 `CA.CUR_RE`） */

  /** 某个角色在一批表头里的**全部**候选下标（顺序同 guessColumns 的取法：先 exact 后 contains）*/
  function aliasCandidates(role, headers) {
    return CA.candidates(role, headers, COL_ALIASES);
  }

  /** 多候选 / 低置信。返回 { cands: {角色:[列名…]}, low: [{role,label,cands,why}] }
   *  ⚠️ `guessColumns` 的返回形状**一个字段都没动** —— 低置信信息只走这里（消费方照旧）。 */
  function aliasHints(headers) {
    return CA.hints(headers || [], COL_ALIASES);
  }

  /* ── ★ R-08 方向 B1：语义建议「成不成立」──────────────────────────────
   *  这一条是**最要紧的反向闸门**：垃圾表头（A/B/C/D…）**不许瞎给建议**。
   *  判据只有一条、能对人解释：**关键槽齐才算建议成立** ——
   *     科目（subject） + 凭证号（voucherNo） + 至少一个金额槽（amountDr / amountCr / amountOne）。
   *  这三个槽缺任何一个，这份建议**拿去跑也一定跑不出东西**（没凭证号成不了凭证、没科目没法筛、
   *  没金额判不出借贷）→ 不如干脆说「建议不可用，请手工指定」。
   *  ⚠️ 漏认看得见（人一看"没建议"就去手工配）、误认看不见（给了建议人就信了）→ 这里默认**宁可不给**。
   *  返回 { ok, slots, missing[], map, low, cands, conf, source } */
  function aliasSuggestion(headers) {
    // 2026-10-10 接件：判据与文案都搬进 `column-alias.js`（`CA.suggest`，required 可覆盖，默认就是上面这条规矩）；
    // 这里只把**本项目的表**递进去 —— `merge()` 出来的表才含项目词条（漏传 = 退回通用表）。
    return CA.suggest(headers || [], { aliases: COL_ALIASES });
  }

  // ══════════════════════════════════════════════════════════
  //  6. 科目编码归一化与层级匹配
  // ══════════════════════════════════════════════════════════
  const SEP_RE = /[.\-\/_\s]/g;

  /** 归一化：去分隔符、去空白、转大写 */
  function normCode(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(SEP_RE, '').toUpperCase().trim();
  }

  /**
   * 科目编码匹配（层级边界）。
   *
   *   6401.06.02.03.01.01  用 '6401'        → 命中（第 1 级）
   *   6401.06.02.03.01.01  用 '6401.06'     → 命中（第 2 级）
   *   6401.06.02.03.01.01  用 '6401.0'      → 不命中（切在半级上）
   *   6603030300           用 '6603'        → 命中（多出 6 位）
   *   6603030300           用 '66030'       → 命中（多出 5 位）
   *   6602                 用 '66020' 之类的对照 → 不命中（只多出 1 位）
   *
   * 规则：有分隔符的按「逐级累积」精确比；无分隔符的按前缀 + 至少多 2 位。
   */
  function matchCode(code, kw) {
    const co = String(code === null || code === undefined ? '' : code).trim();
    const k = String(kw === null || kw === undefined ? '' : kw).trim();
    if (!co || !k) return false;
    const coN = normCode(co), kN = normCode(k);
    if (!coN || !kN) return false;
    if (coN === kN) return true;

    const parts = co.split(SEP_RE).filter(Boolean);
    if (parts.length > 1) {
      // 有分隔符：逐级累积，只有正好落在某一级上才算命中
      let acc = '';
      for (let i = 0; i < parts.length; i++) {
        acc += parts[i].toUpperCase();
        if (acc === kN) return true;
      }
      return false;
    }
    // 无分隔符：前缀 + 至少多 2 位（防 6602 误伤 66020）
    return coN.indexOf(kN) === 0 && (coN.length - kN.length) >= 2;
  }

  // ══════════════════════════════════════════════════════════
  //  7. 借贷归一化
  //     统一产出 { dr, cr }，**保留符号不清零**。
  //     A 类实测存在「两行都记在借方列、一正一负」的凭证（红字冲销利息收入），
  //     所以绝不能用「哪列非零」来判断借贷方向。
  // ══════════════════════════════════════════════════════════
  function toNum(v, cellNum) {
    if (v === null || v === undefined || v === '') return 0;
    const n = cellNum ? cellNum(v) : Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * 造一个「从一行里取出 {dr, cr}」的函数。
   * @param rule  预设里的 amount 配置
   * @param idx   列名 -> 列号 的映射
   * @param cellNum core.js 的取值函数
   */
  function makeAmountFn(rule, idx, cellNum) {
    const at = (cells, name) => {
      const c = idx[name];
      return c === undefined ? null : cells[c];
    };
    if (rule.kind === 'twoCols') {
      return (cells) => ({
        dr: toNum(at(cells, rule.dr), cellNum),
        cr: toNum(at(cells, rule.cr), cellNum),
      });
    }
    if (rule.kind === 'signedOne') {
      const posIsDr = rule.positiveIsDebit !== false;
      return (cells) => {
        const v = toNum(at(cells, rule.col), cellNum);
        if (v === 0) return { dr: 0, cr: 0 };
        const isDr = posIsDr ? v > 0 : v < 0;
        return isDr ? { dr: v, cr: 0 } : { dr: 0, cr: -v };
      };
    }
    if (rule.kind === 'flagCols') {
      // 实测 C 类「借方/贷方」标识列与「借方本币/贷方本币」两列 0 行矛盾，
      // 所以金额以两列为准；标识列的用途是**交叉核对**（见 makeFlagChecker），
      // 而不是当兜底 —— 两侧都为零时标识列也给不出金额，那是真的没金额。
      return (cells) => ({
        dr: toNum(at(cells, rule.dr), cellNum),
        cr: toNum(at(cells, rule.cr), cellNum),
      });
    }
    throw new Error('未知的金额表达方式：' + rule.kind);
  }

  /**
   * 造一个「标识列与金额列是否矛盾」的检查函数（仅 flagCols 有）。
   * 用途：数据质量信号。实测 C 类 0 行矛盾；别处若有矛盾，说明客户系统导出有问题。
   * @returns (cells) => 'ok' | 'mismatch' | 'bothZero' | 'na'
   */
  function makeFlagChecker(rule, idx, cellStr) {
    if (rule.kind !== 'flagCols') return () => 'na';
    const flags = (rule.debitFlags || ['S']).map((x) => String(x).toUpperCase());
    return (cells) => {
      const iF = idx[rule.flag], iD = idx[rule.dr], iC = idx[rule.cr];
      if (iF === undefined) return 'na';
      const get = (i) => (i === undefined ? null : cells[i]);
      const f = String(cellStr ? cellStr(get(iF)) : get(iF)).trim().toUpperCase();
      const dz = toNum(get(iD), null) === 0;
      const cz = toNum(get(iC), null) === 0;
      if (dz && cz) return 'bothZero';
      if (!f) return 'na';
      if (!dz && cz) return flags.indexOf(f) >= 0 ? 'ok' : 'mismatch';
      if (dz && !cz) return flags.indexOf(f) >= 0 ? 'mismatch' : 'ok';
      return 'mismatch';   // 两侧都非零：与「一次只能记一边」的凭证模型矛盾
    };
  }

  /**
   * 借贷平衡核对：Σ借 − Σ贷。
   * 容差 0.01。返回 { ok, diff }
   */
  function balanceOf(rows, amountFn) {
    let dr = 0, cr = 0;
    for (const r of rows) { const a = amountFn(r); dr += a.dr; cr += a.cr; }
    const diff = dr - cr;
    return { dr, cr, diff, ok: Math.abs(diff) <= 0.01 };
  }

  // ══════════════════════════════════════════════════════════
  //  8. 公司标识
  //     优先级：用户对照表 > 文件名提取 > 表内列
  //     实测 A 类表内「公司」列整列是「已脱敏」，只能靠文件名。
  // ══════════════════════════════════════════════════════════
  const COMPANY_PATTERNS = [
    /\b([A-Za-z]{1,4}\d{3,8})\b/,     // 示例文件 / CN0012 / A1001
    /([A-Za-z]{1,4}\d{3,8})/,
    /(?:^|[^\d])(\d{3,6})(?=[^\d]|$)/, // 纯数字（要排除年份，见下）
  ];

  function baseName(filename) {
    return String(filename || '').replace(/^.*[\\\/]/, '').replace(/\.[^.]+$/, '');
  }

  /** 从文件名提取公司标识。提取不到返回 '' */
  function companyFromFilename(filename) {
    const base = baseName(filename);
    if (!base) return '';
    for (let i = 0; i < COMPANY_PATTERNS.length; i++) {
      const m = COMPANY_PATTERNS[i].exec(base);
      if (!m) continue;
      const v = m[1];
      // 纯数字时排除年份（1900-2099），免得把「2025序时账」当成公司
      if (/^\d+$/.test(v)) {
        const n = +v;
        if (n >= 1900 && n <= 2099) continue;
      }
      return v;
    }
    return '';
  }

  /**
   * 定公司标识。
   * @param filename  文件名
   * @param row       该行单元格（用来读表内公司列）
   * @param preset    预设（提供 companyCol / companyIgnore）
   * @param idx       列名 -> 列号
   * @param table     用户对照表 { 文件名: 公司名 }，可为 null
   */
  function resolveCompany(filename, row, preset, idx, table, cellStr) {
    const base = baseName(filename);
    if (table && Object.prototype.hasOwnProperty.call(table, base)) return String(table[base]);
    if (table && Object.prototype.hasOwnProperty.call(table, filename)) return String(table[filename]);
    const fromName = companyFromFilename(filename);
    if (fromName) return fromName;
    // 退到表内列
    const c = idx[preset.companyCol];
    if (c !== undefined && row) {
      const v = cellStr ? cellStr(row[c]) : String(row[c] === null || row[c] === undefined ? '' : row[c]);
      const t = v.trim();
      const bad = (preset.companyIgnore || []).map((x) => x.toUpperCase());
      if (t && bad.indexOf(t.toUpperCase()) < 0) return t;
    }
    return base || '(未知公司)';
  }

  // ══════════════════════════════════════════════════════════
  //  9b. 标准会计科目表 + 费用类明细词典
  //
  //  为什么需要：样例 C 类那家公司，管理费用的编码段用的是自定义的 6600（不是
  //  财政部的 6602），而且科目名**只有明细名**（办公费 / 差旅费 / 业务招待费…），
  //  「管理费用」这四个字一次都不出现。所以：
  //    · 输「管理费用」→ 只命中名字里带这四个字的那家
  //    · 输「6602」  → 还是只命中那家
  //  靠字面永远跨不过去，只能靠**通用会计知识**：
  //    ① 标准科目表把「6602」翻回「管理费用」，让编码与名称两条路殊途同归
  //    ② 明细词典把「管理费用」扩到它的典型明细名，跨命名习惯命中
  // ══════════════════════════════════════════════════════════

  /** 财政部《企业会计准则——应用指南》常用一级科目 */
  const STANDARD_ACCOUNTS = {
    '1001': '库存现金', '1002': '银行存款', '1012': '其他货币资金',
    '1101': '交易性金融资产', '1121': '应收票据', '1122': '应收账款', '1123': '预付账款',
    '1131': '应收股利', '1132': '应收利息', '1221': '其他应收款', '1231': '坏账准备',
    '1401': '材料采购', '1402': '在途物资', '1403': '原材料', '1404': '材料成本差异',
    '1405': '库存商品', '1406': '发出商品', '1407': '商品进销差价', '1408': '委托加工物资',
    '1471': '存货跌价准备', '1501': '债权投资', '1503': '其他债权投资', '1511': '长期股权投资',
    '1601': '固定资产', '1602': '累计折旧', '1603': '固定资产减值准备', '1604': '在建工程',
    '1605': '工程物资', '1606': '固定资产清理',
    '1701': '无形资产', '1702': '累计摊销', '1703': '无形资产减值准备', '1711': '商誉',
    '1801': '长期待摊费用', '1811': '递延所得税资产', '1901': '待处理财产损溢',
    '2001': '短期借款', '2201': '应付票据', '2202': '应付账款', '2203': '预收账款',
    '2211': '应付职工薪酬', '2221': '应交税费', '2231': '应付利息', '2232': '应付股利',
    '2241': '其他应付款', '2501': '长期借款', '2502': '应付债券', '2701': '长期应付款',
    '2801': '预计负债', '2901': '递延所得税负债',
    '4001': '实收资本', '4002': '资本公积', '4101': '盈余公积', '4103': '本年利润', '4104': '利润分配',
    '5001': '生产成本', '5101': '制造费用', '5201': '劳务成本', '5301': '研发支出',
    '6001': '主营业务收入', '6051': '其他业务收入', '6101': '公允价值变动损益', '6111': '投资收益',
    '6301': '营业外收入', '6401': '主营业务成本', '6402': '其他业务成本', '6403': '税金及附加',
    '6601': '销售费用', '6602': '管理费用', '6603': '财务费用',
    '6701': '资产减值损失', '6702': '信用减值损失', '6711': '营业外支出',
    '6801': '所得税费用', '6901': '以前年度损益调整',
  };

  // 反查：名称 -> 编码（同名只保留第一个）
  const NAME_TO_CODE = (function () {
    const m = {};
    for (const c of Object.keys(STANDARD_ACCOUNTS)) {
      const n = STANDARD_ACCOUNTS[c];
      if (m[n] === undefined) m[n] = c;
    }
    return m;
  })();

  /**
   * 费用类一级科目的明细词典。
   *   strong —— 几乎只属于该科目，**自动命中**
   *   weak   —— 跨科目常见（折旧费 / 人工成本 / 租赁费… 也可能在销售费用或成本里），
   *             **不自动命中**，只在科目总览里列为「建议」，由使用者勾选
   *   en     —— 英文别名（外企科目名）
   * 词典内容是通用会计知识，不依赖具体客户。
   */
  const SUBJECT_FAMILY = {
    '管理费用': {
      en: ['Administrative Expenses', 'Administration Expenses', 'G&A', 'General and Administrative', 'Admin Expenses', 'Operating Expenses', 'Management Expenses'],
      strong: ['办公费', '业务招待费', '差旅费', '会议费', '董事会费', '开办费', '专业机构费',
        '中介代理费', '协会费用', '党建工作经费', '共青团工作经费', '劳动保护费', '车辆使用费',
        '通讯网络费', '通讯费', '物业管理费', '残疾人就业保障金', '辞退福利', '团体会费'],
      weak: ['折旧费', '折旧费用', '人工成本', '职工薪酬', '社会保险费', '住房公积金', '职工福利费',
        '工会经费', '职工教育经费', '企业年金', '租赁费', '水电费', '水电能源费', '修理费',
        '保险费', '低值易耗品摊销', '周转材料及低值易耗品摊销', '长期待摊费用摊销', '无形资产摊销',
        '使用权资产折旧费', '其他费用', '信息系统服务', '研究费用', '技术转让费', '取暖费',
        '绿化费', '保洁费', '税金', '营业成本结转'],
    },
    '销售费用': {
      en: ['Selling Expenses', 'Selling and Distribution Expenses', 'Distribution Costs', 'Selling Expense'],
      strong: ['广告费', '广告及业务宣传费', '业务宣传费', '展览费', '佣金', '销售佣金', '运输费',
        '装卸费', '包装费', '销售服务费', '售后服务费', '样品费', '投标费', '中标服务费', '居间服务费'],
      weak: ['折旧费', '折旧费用', '人工成本', '职工薪酬', '社会保险费', '住房公积金', '职工福利费',
        '工会经费', '职工教育经费', '租赁费', '水电费', '差旅费', '会议费', '办公费', '保险费', '其他费用'],
    },
    '财务费用': {
      en: ['Finance Expenses', 'Financial Expenses', 'Finance Costs', 'Interest Expense', 'Bank Charges'],
      strong: ['手续费', '一般手续费', '银行手续费', '利息支出', '利息收入', '汇兑损益', '汇兑收益',
        '汇兑损失', '现金折扣', '金融机构手续费'],
      weak: ['折旧费', '人工成本', '其他费用'],
    },
    '研发费用': {
      en: ['Research and Development Expenses', 'R&D Expenses', 'Research Expenses'],
      strong: ['研发支出', '研究费用', '开发费用', '技术开发费', '试验费', '研发人员薪酬'],
      weak: ['折旧费', '折旧费用', '人工成本', '职工薪酬', '社会保险费', '住房公积金', '材料费',
        '租赁费', '水电费', '其他费用'],
    },
    '主营业务成本': {
      en: ['Cost of Sales', 'Cost of Goods Sold', 'COGS', 'Cost of Revenue', 'Operating Cost'],
      strong: ['餐饮成本', '商品成本', '材料成本', '销售成本', '营业成本结转'],
      weak: ['人工成本', '职工薪酬', '社会保险费', '折旧费', '折旧费用', '租赁费', '水电费', '其他费用'],
    },
    '税金及附加': {
      en: ['Taxes and Surcharges', 'Business Taxes and Surcharges'],
      strong: ['城建税', '城市维护建设税', '教育费附加', '地方教育附加', '印花税', '房产税',
        '土地使用税', '车船使用税', '车船税', '资源税', '消费税', '土地增值税'],
      weak: ['税金', '其他费用'],
    },
  };

  /** 名称 -> 家族键（支持用别名反查） */
  const FAMILY_BY_NAME = (function () {
    const m = {};
    for (const zh of Object.keys(SUBJECT_FAMILY)) {
      m[normText(zh)] = zh;
      for (const en of (SUBJECT_FAMILY[zh].en || [])) m[normText(en)] = zh;
    }
    return m;
  })();

  /**
   * 把一个关键词解析成「科目家族」。
   *   「管理费用」 → '管理费用'
   *   「6602」    → '管理费用'   （查标准科目表反查）
   *   「Administrative Expenses」 → '管理费用'
   *   「办公费」  → null        （它是明细，不是一级科目）
   */
  function familyOf(kw) {
    const t = String(kw === null || kw === undefined ? '' : kw).trim();
    if (!t) return null;
    const byName = FAMILY_BY_NAME[normText(t)];
    if (byName) return byName;
    const code = normCode(t);
    const std = STANDARD_ACCOUNTS[code];
    if (std && SUBJECT_FAMILY[std]) return std;
    return null;
  }

  // ══════════════════════════════════════════════════════════
  //  9. 中英科目对照词典
  //     用途：使用者只输入一个中文关键词，靠这张表扩到英文别名，
  //           才能命中 B 类那种英文科目的公司。
  //     键会被 normText 归一化（去多余空白、转大写）。
  // ══════════════════════════════════════════════════════════
  const SUBJECT_DICT = {
    '应收账款': ['Accounts Receivable', 'Trade Receivables', 'AR'],
    '应付账款': ['Accounts Payable', 'Trade Payables', 'AP'],
    '预收账款': ['Advances from Customers', 'Receipts in Advance', 'Deferred Revenue'],
    '预付账款': ['Prepayments', 'Prepaid Expenses', 'Advances to Suppliers'],
    '其他应收款': ['Other Receivables'],
    '其他应付款': ['Other Payables'],
    '应收票据': ['Notes Receivable'],
    '应付票据': ['Notes Payable'],
    '库存现金': ['Cash on Hand', 'Petty Cash'],
    '银行存款': ['Bank Deposits', 'Cash at Bank', 'Bank'],
    '货币资金': ['Cash and Cash Equivalents'],
    '存货': ['Inventory', 'Inventories'],
    '原材料': ['Raw Materials'],
    '库存商品': ['Finished Goods', 'Merchandise Inventory'],
    '固定资产': ['Fixed Assets', 'Property Plant and Equipment', 'PPE'],
    '累计折旧': ['Accumulated Depreciation'],
    '在建工程': ['Construction in Progress', 'CIP'],
    '无形资产': ['Intangible Assets'],
    '长期待摊费用': ['Long-term Deferred Expenses', 'Long-term Prepaid Expenses'],
    '使用权资产': ['Right-of-Use Assets', 'ROU Assets'],
    '短期借款': ['Short-term Borrowings', 'Short-term Loans'],
    '长期借款': ['Long-term Borrowings', 'Long-term Loans'],
    '应付职工薪酬': ['Employee Benefits Payable', 'Payroll Payable', 'Accrued Payroll', 'Salary Payable', 'Payroll Expense'],
    '应交税费': ['Taxes Payable', 'Tax Payable'],
    '实收资本': ['Paid-in Capital', 'Share Capital'],
    '资本公积': ['Capital Reserve', 'Additional Paid-in Capital'],
    '盈余公积': ['Surplus Reserve', 'Statutory Reserve'],
    '未分配利润': ['Retained Earnings', 'Undistributed Profits'],
    '本年利润': ['Current Year Profit', 'Profit for the Year'],
    '主营业务收入': ['Revenue', 'Sales Revenue', 'Operating Revenue'],
    '其他业务收入': ['Other Operating Income'],
    '主营业务成本': ['Cost of Sales', 'Cost of Goods Sold', 'COGS', 'Food Cost'],
    '税金及附加': ['Taxes and Surcharges'],
    '销售费用': ['Selling Expenses', 'Selling and Distribution Expenses'],
    '管理费用': ['Administrative Expenses', 'General and Administrative', 'G&A', 'Expense Allocation'],
    '研发费用': ['Research and Development Expenses', 'R&D Expenses'],
    '财务费用': ['Finance Expenses', 'Financial Expenses', 'Finance Costs'],
    '营业外收入': ['Non-operating Income'],
    '营业外支出': ['Non-operating Expenses'],
    '所得税费用': ['Income Tax Expense'],
    '长期股权投资': ['Long-term Equity Investments'],
    '短期投资': ['Short-term Investment'],
    '其他应收款-汇兑损益调整': ['Other Receivables'],
  };

  /** 名称匹配用的归一化：合并空白、去首尾、转大写 */
  function normText(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/\s+/g, ' ').trim().toUpperCase();
  }

  // 反向索引：英文别名 -> 中文词。支持使用者直接输英文。
  const DICT_BY_ALIAS = (function () {
    const m = {};
    for (const zh of Object.keys(SUBJECT_DICT)) {
      m[normText(zh)] = zh;
      for (const en of SUBJECT_DICT[zh]) m[normText(en)] = zh;
    }
    return m;
  })();

  /**
   * 把一个关键词扩成一组「同义关键词」。四级扩展：
   *   ① 家族解析：若它是标准科目编码（6602）或一级科目名（管理费用），先归一到一级科目名
   *   ② 中英对照：应收账款 → Accounts Receivable
   *   ③ 家族英文别名：管理费用 → Administrative Expenses / G&A
   *   ④ **强特征明细**：管理费用 → 办公费 / 业务招待费 / 差旅费…（跨「只有明细名」的公司）
   * 弱特征明细（折旧费 / 人工成本…）**不在这里**，它们只作建议，见 weakDetails()。
   */
  function expandKeyword(kw) {
    const t = String(kw === null || kw === undefined ? '' : kw).trim();
    if (!t) return [];
    const out = [];
    const push = (x) => { const s = String(x === null || x === undefined ? '' : x).trim(); if (s && out.indexOf(s) < 0) out.push(s); };
    const fam = familyOf(t);
    const zh = DICT_BY_ALIAS[normText(t)];
    // 规范形放最前：英文词先回中文，编码先回科目名
    push(zh || fam || t);
    push(t);
    if (zh) for (const en of (SUBJECT_DICT[zh] || [])) push(en);
    if (fam) {
      const F = SUBJECT_FAMILY[fam];
      for (const en of (F.en || [])) push(en);
      for (const d of (F.strong || [])) push(d);
    }
    return out;
  }

  /** 弱特征明细：跨科目常见，**不自动命中**，只在科目总览里作为「建议」列出 */
  function weakDetails(kw) {
    const fam = familyOf(kw);
    return fam ? (SUBJECT_FAMILY[fam].weak || []).slice() : [];
  }

  /** 这个关键词能不能解析成某个费用类一级科目（用于界面上给提示） */
  function familyInfo(kw) {
    const fam = familyOf(kw);
    if (!fam) return null;
    const F = SUBJECT_FAMILY[fam];
    return { name: fam, code: NAME_TO_CODE[fam] || '', strong: (F.strong || []).length, weak: (F.weak || []).length, en: (F.en || []).slice() };
  }

  /**
   * 预编译一个匹配器。逐行调用会反复 expandKeyword / normText，
   * 10 万行时白烧很多时间——这里把每条规则的匹配文本预先算好，
   * 并缓存科目名的归一化结果。
   *
   * @param keywords    使用者输入的关键词
   * @param useDict     是否启用词典/明细扩展
   * @param includeSet  **按科目编码强制命中**（界面上手工勾选的科目）
   * @param excludeSet  **按科目编码强制排除**（界面上取消勾选的科目）
   * @returns (code, name) => [{ kw, how }]，how ∈ literal | alias | detail | code | manual
   */
  function makeMatcher(keywords, useDict, includeSet, excludeSet) {
    // ⚠️ 这两个集合从界面经 postMessage 到 Worker 后会变成**普通数组**，
    //    所以这里必须两种都收 —— 只认 Set 的话会抛 "has is not a function"，
    //    而那个错会被 Worker 的 catch 吞掉（2026-09-22 真浏览器测试抓到）。
    const incSet = includeSet ? (includeSet instanceof Set ? includeSet : new Set(includeSet)) : null;
    const excSet = excludeSet ? (excludeSet instanceof Set ? excludeSet : new Set(excludeSet)) : null;
    const list = [];
    const seenKw = new Set();
    const dictOn = useDict !== false;
    for (const raw of (keywords || [])) {
      const kw = String(raw === null || raw === undefined ? '' : raw).trim();
      if (!kw || seenKw.has(kw)) continue;
      seenKw.add(kw);
      const fam = dictOn ? familyOf(kw) : null;
      const entries = [];
      const add = (x, how) => {
        const t = normText(x);
        if (!t) return;
        for (const e of entries) if (e.text === t) return;   // 同一段文本只留最先出现的来源
        entries.push({ text: t, how: how });
      };
      add(kw, 'literal');
      if (dictOn) {
        const zh = DICT_BY_ALIAS[normText(kw)];
        if (zh) { add(zh, 'alias'); for (const en of (SUBJECT_DICT[zh] || [])) add(en, 'alias'); }
        if (fam) {
          add(fam, 'alias');
          for (const en of (SUBJECT_FAMILY[fam].en || [])) add(en, 'alias');
          for (const d of (SUBJECT_FAMILY[fam].strong || [])) add(d, 'detail');
        }
      }
      list.push({
        kw: kw,
        famName: fam ? normText(fam) : '',     // 强特征明细要拿它当护栏
        entries: entries,
        // 标准科目编码：输「管理费用」也认 6602 段的科目
        stdCode: (dictOn && fam) ? (NAME_TO_CODE[fam] || '') : '',
      });
    }

    const nameCache = new Map();
    const normName = (name) => {
      let v = nameCache.get(name);
      if (v === undefined) { v = normText(name); nameCache.set(name, v); }
      return v;
    };
    const codeOf = (c) => {
      const s = String(c === null || c === undefined ? '' : c).trim();
      return s;
    };

    return function (code, name) {
      const cd = codeOf(code);
      if (excSet && excSet.has(cd)) return [];
      if (incSet && incSet.has(cd)) return [{ kw: '(手工勾选)', how: 'manual' }];
      const nm = normName(name);
      const hits = [];
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        let how = null;
        if (nm) {
          for (let j = 0; j < e.entries.length; j++) {
            const en = e.entries[j];
            if (nm.indexOf(en.text) < 0) continue;
            // ★ 强特征明细的护栏：明细名可能在别的科目里也出现
            //   （「汇兑损益」也在「其他应收款-汇兑损益调整」里）。
            //   所以要求「名字以它开头」或「名字里含该一级科目名」才算。
            //     管理费用_办公费        → 含「管理费用」 ✓
            //     办公费                → 以「办公费」开头 ✓
            //     其他应收款-汇兑损益调整 → 两条都不满足 ✗ 拒绝
            //   （2026-09-22 实测：没有这条护栏时，财务费用把三个资产/负债科目也网进来了）
            if (en.how === 'detail') {
              const startsWithIt = nm.indexOf(en.text) === 0;
              const hasFamName = e.famName && nm.indexOf(e.famName) >= 0;
              if (!startsWithIt && !hasFamName) continue;
            }
            how = en.how;
            break;
          }
        }
        if (!how && matchCode(cd, e.kw)) how = 'code';
        if (!how && e.stdCode && matchCode(cd, e.stdCode)) how = 'code';
        if (how) hits.push({ kw: e.kw, how: how });
      }
      return hits;
    };
  }

  /**
   * 判断一行是否命中关键词集合。
   * 三条腿：① 名称包含 ② 词典扩展后的名称包含 ③ 科目编码层级匹配
   * @returns 命中的原始关键词，未命中返回 null
   */
  function subjectHit(subjectCode, subjectName, keywords) {
    const nm = normText(subjectName);
    for (let i = 0; i < keywords.length; i++) {
      const kw = String(keywords[i] === null || keywords[i] === undefined ? '' : keywords[i]).trim();
      if (!kw) continue;
      // ① 名称直接包含
      if (nm && nm.indexOf(normText(kw)) >= 0) return kw;
      // ② 词典扩展
      const syn = expandKeyword(kw);
      for (let j = 1; j < syn.length; j++) {
        const s = normText(syn[j]);
        if (s && nm.indexOf(s) >= 0) return kw;
      }
      // ③ 科目编码
      if (matchCode(subjectCode, kw)) return kw;
    }
    return null;
  }

  /**
   * 同上，但返回**全部**命中的关键词。
   * 用途：一张凭证可能同时命中多个输入的科目（比如同时筛「应收账款」「其他应收款」），
   *      输出里要把它们都列出来，所以不能只取第一个就返回。
   */
  function subjectHits(subjectCode, subjectName, keywords) {
    const nm = normText(subjectName);
    const hits = [];
    for (let i = 0; i < keywords.length; i++) {
      const kw = String(keywords[i] === null || keywords[i] === undefined ? '' : keywords[i]).trim();
      if (!kw) continue;
      if (hits.indexOf(kw) >= 0) continue;
      let ok = false;
      if (nm && nm.indexOf(normText(kw)) >= 0) ok = true;
      if (!ok) {
        const syn = expandKeyword(kw);
        for (let j = 1; j < syn.length && !ok; j++) {
          const s = normText(syn[j]);
          if (s && nm.indexOf(s) >= 0) ok = true;
        }
      }
      if (!ok && matchCode(subjectCode, kw)) ok = true;
      if (ok) hits.push(kw);
    }
    return hits;
  }

  // ══════════════════════════════════════════════════════════
  //  10. 列映射：把预设 + 表头，变成「列名 -> 列号」和缺口清单
  // ══════════════════════════════════════════════════════════
  function buildIndex(headers) {
    const idx = {};
    const dup = {};
    // ★ 2026-11-10：同时登记「原文名」与「规范化名」两套键。
    //   原文名给"表头里本来就这样写"的预设用（A/B/C 都没空格，行为不变）；
    //   规范化名给「借方金额 本币  」这类带空格的列名用 —— 预设里写的是 '借方金额本币'，
    //   引擎直接 idx[preset.fx.drBase] 就能取到，engine 不用改。
    //   重名列两边都按"先到先得"，与既有 dup 语义一致。
    for (let i = 0; i < headers.length; i++) {
      const raw = String(headers[i] || '').trim();
      if (!raw) continue;
      const key = normCol(raw);
      if (idx[raw] === undefined) idx[raw] = i;
      else { (dup[raw] = dup[raw] || [idx[raw]]).push(i); }
      if (key && idx[key] === undefined) idx[key] = i;
    }
    return { idx, dup };
  }

  /** 预设需要哪些列；返回缺了哪几个（缺关键列就不能自动跑） */
  function requiredCols(preset) {
    const need = [preset.subject, preset.subjectName];
    for (const c of preset.voucherKey) if (c) need.push(c);
    if (preset.date) need.push(preset.date);
    if (preset.period) need.push(preset.period);
    if (preset.voucherType) need.push(preset.voucherType);
    if (preset.voucherNo) need.push(preset.voucherNo);
    for (const m of (preset.memo || [])) need.push(m);
    const a = preset.amount;
    if (a.kind === 'twoCols') need.push(a.dr, a.cr);
    else if (a.kind === 'signedOne') need.push(a.col);
    else if (a.kind === 'flagCols') need.push(a.dr, a.cr);
    return need.filter(Boolean);
  }

  /** 关键列（缺了就没法抽分录） */
  function criticalCols(preset) {
    const a = preset.amount;
    const need = [preset.subject].concat(preset.voucherKey.filter(Boolean));
    if (a.kind === 'twoCols') need.push(a.dr, a.cr);
    else if (a.kind === 'signedOne') need.push(a.col);
    else if (a.kind === 'flagCols') need.push(a.dr, a.cr);
    return need;
  }

  function checkMapping(preset, headers) {
    const { idx, dup } = buildIndex(headers);
    const missing = requiredCols(preset).filter((n) => idx[n] === undefined);
    const missingCritical = criticalCols(preset).filter((n) => idx[n] === undefined);
    return { idx, dup, missing, missingCritical, ok: missingCritical.length === 0 };
  }

  // ══════════════════════════════════════════════════════════
  //  导出
  // ══════════════════════════════════════════════════════════

  /** R-10：产物名 / 工作表名上的「科目标签」——用**中文科目名称**。
   *  为什么需要：一个文件夹里放两份不同科目的结果，文件名恒为「序时账筛选结果」就分不出谁是谁
   *  （使用者原话：「我希望输出的名称和sheet名称能看出来我筛的是哪个科目」）。
   *  · **编码翻成中文名**：使用者常常直接填编码（6401）—— 文件名里要显示「主营业务成本」，
   *    所以先用标准科目表把 4 位一级编码反查成名称（查不到就留着原样，不猜）
   *  · 去重 → 排序 → 最多 3 个，超了写「等N个」
   *  · 去掉文件名/表名里的非法字符  \ / ? * [ ] : ; |
   *  · 空 → 返回 ''（调用方退回默认名「序时账筛选结果」）
   */
  function subjectLabelFromNames(names) {
    const clean = [];
    for (const n of (names || [])) {
      let t = String(n == null ? '' : n).replace(/[\\\/\?\*\[\]:;|]/g, '').replace(/\s+/g, '').trim();
      if (!t) continue;
      const m = t.match(/^(\d{4})/);                       // 一级编码（前 4 位）反查中文名
      if (m && STANDARD_ACCOUNTS[m[1]]) t = STANDARD_ACCOUNTS[m[1]];
      if (clean.indexOf(t) < 0) clean.push(t);
    }
    if (!clean.length) return '';
    clean.sort();
    const head = clean.slice(0, 3).join('+');
    return (clean.length > 3 ? `${head}等${clean.length}个` : head).slice(0, 48);
  }

  root.GLRules = {
    STANDARD_COLS, FIXED_COL_COUNT,
    PRESETS, COL_ALIASES, SUBJECT_DICT,
    normCol,                       // ★ 列名规范化（表头与指纹必须同一套）
    STANDARD_ACCOUNTS, NAME_TO_CODE, SUBJECT_FAMILY,
    familyOf, familyInfo, weakDetails, subjectLabelFromNames,
    registerPreset, unregisterPreset, clearCustomPresets, listCustomPresets, isCustom, makeCustomPreset,
    detectHeaderRow, headerNamesOf, detectFormat, guessColumns,
    PROJECT_ALIAS_EXTRA, aliasCandidates, aliasHints, aliasSuggestion,
    normCode, matchCode, normText,
    toNum, makeAmountFn, balanceOf, makeFlagChecker,
    baseName, companyFromFilename, resolveCompany,
    expandKeyword, subjectHit, subjectHits, makeMatcher,
    buildIndex, requiredCols, criticalCols, checkMapping,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
