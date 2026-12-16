/* ============================================================================
 * column-alias.js —— 列别名件 v1.0.0（序时账工具家族的共享件，2026-10-10 抽）
 *
 * 为什么存在：样例 R-08 把「未知格式靠指纹」改成「指纹 → 语义槽 → 人工指定」三层，
 *   中间那层的**词条表**是通用资产（科目/凭证号/金额/借贷标识/摘要…这些叫法各家系统都差不多），
 *   但**项目专有叫法不许进件** —— 否则就变成"借件 = 借规则"（这条是车道铁律）。
 *   所以分工：**件里只放通用词汇与匹配机制；项目用 `merge(extra)` 把自己的叫法并进来。**
 *
 * 三条铁律（改这个件之前先读）：
 *   ① **exact 优先于 contains，且列不重复占用**（同一列不许被两个槽抢走 —— 样例原实现的
 *      `used` 集合就是这个作用，抽件时逐字保留，A/B/C 三类样本的 11/8/12 个槽才能一字不变）。
 *   ② **宁可少认一个，也不误认**：contains 词条不许宽到会命中邻列 ——
 *      `单据` 会命中「单据日期」「单据类型」，所以**不写**；代价是 `单据号` 认不出（看得见），
 *      收益是不会把日期列当凭证号（看不见的静默错）。
 *   ③ **多候选必须摊开给人挑**（`hints().low`）：`原币借项` 与 `本币借项` 会同时命中金额槽，
 *      这就是"币种歧义"。**件只负责标出来，绝不替使用者挑**（挑错的后果是金额静默算错）。
 *
 * 用法：
 *   const CA = globalThis.ColumnAlias;                       // IIFE，与 core.js / import-kit.js 同规矩
 *   const alias = CA.merge(PROJECT_ALIAS_EXTRA);             // 项目扩展 → 新表（不改 CORE）
 *   const g = CA.guess(headers, alias);                      // { 槽: {col, name, how} }
 *   const h = CA.hints(headers, alias);                      // { cands, low }
 *   const s = CA.suggest(headers, {aliases: alias});         // { ok, slots, missing, map, low, cands, conf, source }
 *
 * 自测：node column-alias.test.cjs
 * ============================================================================ */
(function (root) {
  'use strict';

  var VERSION = '1.0.0';

  /* 「币种」这一类前缀：只有币种不同的多个候选 = 币种歧义（金额槽最危险的那一种） */
  var CUR_RE = /(原币|本币|本位币|报告币|折算币|外币|交易币)/;

  var LABELS = {
    subject: '科目编码 / 科目代码',
    subjectName: '科目名称',
    voucherNo: '凭证号 / 凭证编号',
    date: '日期（记账/过账）',
    period: '会计期间',
    amountDr: '借方金额',
    amountCr: '贷方金额',
    amountOne: '金额（单列带符号）',
    flag: '借贷标识',
    memo: '摘要',
    company: '公司 / 账套',
    voucherType: '凭证类型',
  };

  /* ── 通用词条表（12 槽；自上而下即匹配顺序）──────────────────────────────
   * ⚠️ 这张表是**通用**的：换一家客户、换一套系统都可能遇到。项目专有的叫法请走 merge()。 */
  var CORE = {
    subject: {
      exact: ['科目编码', '会计科目', '科目代码', '科目编号', 'Account', 'Subject Code', '科目'],
      contains: ['科目编码', '科目代码', '会计科目', 'account', 'subject'],
    },
    subjectName: {
      exact: ['科目名称', '会计科目名称', '科目描述', 'Account Description', 'Subject Name'],
      contains: ['科目名称', '科目描述', 'account desc', 'subject name'],
    },
    voucherNo: {
      exact: ['凭证号', '凭证编号', '会计凭证号码', '凭证编码', 'Journal ID', 'Voucher No', '单号'],
      contains: ['凭证号', '凭证编', 'journal id', 'voucher', 'document no'],
    },
    date: {
      // ⚠️ 「入账日期」是 2026-10-10 从样例那份 SAP 导出（45/43 列）**实测补进来**的通用词条：
      //    第一版件里没有它，于是那两份新格式的 date 槽全是空的。它属于非常常见的国内叫法，
      //    留在通用表里，免得每个项目各自当"项目专有叫法"再补一遍（那正是抽件要消灭的重复）。
      //    与「记账日期」同时在时按 exact 顺序取前者（两者语义相同，不算歧义，不必让人挑）。
      exact: ['记账日期', '过账日期', '凭证日期', '入账日期', '业务日期', 'Journal Date', 'Posting Date', 'Date'],
      contains: ['记账日期', '过账日期', '凭证日期', '入账日期', 'journal date', 'posting date'],
    },
    period: {
      exact: ['期间', '会计期间', 'Accounting Period', 'Period'],
      contains: ['会计期间', '期间', 'period'],
    },
    amountDr: {
      exact: ['借方', '借方金额', '借方本币金额', '本位币借方', '报告币借方', 'Debit'],
      contains: ['借方', 'debit'],
    },
    amountCr: {
      exact: ['贷方', '贷方金额', '贷方本币金额', '本位币贷方', '报告币贷方', 'Credit'],
      contains: ['贷方', 'credit'],
    },
    amountOne: {
      exact: ['金额', '本币金额', '原币金额', 'Base Amount', 'Trxn Amount', 'Amount'],
      contains: ['金额', 'amount'],
    },
    flag: {
      exact: ['借方/贷方', '借贷标识', '借贷方向', 'Debit/Credit', 'Dr/Cr'],
      contains: ['借方/贷方', '借贷标', '借贷方向', 'dr/cr'],
    },
    memo: {
      exact: ['摘要', '凭证摘要', '行项目摘要', 'Description', 'Line Description', '摘要描述'],
      contains: ['摘要', 'description', 'memo', 'narrative'],
    },
    company: {
      exact: ['公司', '公司代码', '公司名称', '账套', 'GL BU', 'Company', 'Entity'],
      contains: ['公司', '账套', 'company', 'entity', 'gl bu'],
    },
    voucherType: {
      exact: ['凭证类型', '凭证类别', 'Journal Type', 'Voucher Type'],
      contains: ['凭证类型', '凭证类别', 'voucher type'],
    },
  };

  var SLOTS = Object.keys(LABELS);

  function clone(aliases) {
    var out = {};
    SLOTS.forEach(function (r) {
      var a = (aliases || CORE)[r] || {};
      out[r] = { label: LABELS[r], exact: (a.exact || []).slice(), contains: (a.contains || []).slice() };
    });
    return out;
  }

  /** 项目扩展并进通用表 → **新表**（绝不改 CORE：两个项目同时用这个件，改 CORE 就是跨项目串味）。
   *  extra 形状：{ 槽: {exact:[…], contains:[…]} } —— 项目只写自己那份，别抄通用词条。 */
  function merge(extra, base) {
    var out = clone(base || CORE);
    Object.keys(extra || {}).forEach(function (role) {
      var dst = out[role];
      if (!dst) return;                       // 不认识的槽：忽略（别把错别字槽带进表）
      ['exact', 'contains'].forEach(function (k) {
        ((extra[role] || {})[k] || []).forEach(function (t) {
          if (dst[k].indexOf(t) < 0) dst[k].push(t);
        });
      });
    });
    return out;
  }

  function namesOf(headers) {
    return (headers || []).map(function (h) { return String(h == null ? '' : h).trim(); });
  }

  /** 给一批列名，猜「每个槽对应哪一列」。→ { 槽: {col, name, how} }（exact 优先，列不重复占用） */
  function guess(headers, aliases) {
    var table = aliases || CORE;
    var names = namesOf(headers);
    var out = {}, used = {};
    SLOTS.forEach(function (role) {
      var al = table[role] || {};
      var hit = -1, how = '';
      (al.exact || []).forEach(function (e) {
        if (hit >= 0) return;
        for (var i = 0; i < names.length; i++) {
          if (!used[i] && names[i] === e) { hit = i; how = 'exact'; return; }
        }
      });
      if (hit < 0) {
        (al.contains || []).forEach(function (c) {
          if (hit >= 0) return;
          var lc = String(c).toLowerCase();
          for (var i = 0; i < names.length; i++) {
            if (!used[i] && names[i].toLowerCase().indexOf(lc) >= 0) { hit = i; how = 'contains'; return; }
          }
        });
      }
      if (hit >= 0) { used[hit] = 1; out[role] = { col: hit, name: names[hit], how: how }; }
    });
    return out;
  }

  /** 某个槽在一批表头里的**全部**候选下标（先 exact 后 contains，去重）—— 用于把多候选摊开 */
  function candidates(role, headers, aliases) {
    var table = aliases || CORE;
    var al = table[role];
    if (!al) return [];
    var names = namesOf(headers), out = [];
    (al.exact || []).forEach(function (e) {
      names.forEach(function (n, i) { if (n === e && out.indexOf(i) < 0) out.push(i); });
    });
    (al.contains || []).forEach(function (c) {
      var lc = String(c).toLowerCase();
      names.forEach(function (n, i) { if (n.toLowerCase().indexOf(lc) >= 0 && out.indexOf(i) < 0) out.push(i); });
    });
    return out;
  }

  /** 多候选 / 低置信 → { cands: {槽:[列名…]}, low: [{role,label,cands,why}] }
   *  `low` 只收**币种歧义**（金额槽最危险的那一类）：原币/本币同时在 → 必须让人自己选。 */
  function hints(headers, aliases) {
    var table = aliases || CORE;
    var names = namesOf(headers), cands = {}, low = [];
    SLOTS.forEach(function (role) {
      var idxs = candidates(role, headers, table);
      if (!idxs.length) return;
      var list = idxs.map(function (i) { return names[i]; });
      if (idxs.length > 1) cands[role] = list;
      var cur = list.filter(function (n) { return CUR_RE.test(n); });
      if (cur.length > 1) low.push({ role: role, label: LABELS[role], cands: list, why: '币种多候选' });
    });
    return { cands: cands, low: low };
  }

  /* ── 语义建议「成不成立」：**最要紧的反向闸门** ─────────────────────────────
   * 垃圾表头（A/B/C/D…）**不许瞎给建议**。判据只有一条、能对人解释：
   *   科目 + 凭证号 + 至少一个金额槽，缺一即「建议不可用」——
   *   缺凭证号成不了凭证、缺科目没法筛、缺金额判不出借贷，这种建议拿去跑也跑不出结果。
   * ⚠️ **漏认看得见**（人一看"没建议"就去手工配），**误认看不见**（给了建议人就信了）→ 默认宁可不给。
   * required 可由调用方覆盖（口径归项目），默认就是本车道这条规矩。 */
  var REQUIRED_DEFAULT = [
    { key: 'subject', need: 'subject', label: '科目' },
    { key: 'voucherNo', need: 'voucherNo', label: '凭证号' },
    { key: 'amount', need: 'amountAny', label: '金额' },
  ];

  function suggest(headers, opts) {
    opts = opts || {};
    var table = opts.aliases || CORE;
    var req = opts.required || REQUIRED_DEFAULT;
    var g = guess(headers, table);
    var h = hints(headers, table);
    var missing = [];
    req.forEach(function (r) {
      if (r.need === 'amountAny') { if (!(g.amountDr || g.amountCr || g.amountOne)) missing.push(r.label); return; }
      if (!g[r.need]) missing.push(r.label);
    });
    var ok = missing.length === 0;
    return {
      ok: ok,
      slots: Object.keys(g).length,
      missing: missing,
      map: g,
      low: h.low,                 // 币种多候选 —— 有它就必须让人自己选，不许一键生效
      cands: h.cands,
      conf: ok ? (h.low.length ? 'low-multi' : 'low') : 'none',
      source: '语义槽（按列名匹配 12 个语义槽，不看指纹）',
    };
  }

  root.ColumnAlias = {
    VERSION: VERSION,
    SLOTS: SLOTS,
    LABELS: LABELS,
    CUR_RE: CUR_RE,
    core: CORE,
    base: function () { return clone(CORE); },
    merge: merge,
    guess: guess,
    candidates: candidates,
    hints: hints,
    suggest: suggest,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
