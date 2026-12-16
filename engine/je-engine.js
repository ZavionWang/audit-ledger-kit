/* ============================================================
 *  序时账筛选与合并·样例项目 —— 抽取引擎 engine.js
 *
 *  每份文件恒定两趟（设计文档 §4.1）：
 *    ① 摸底趟 probeFile()  —— 探表头 / 认格式 / 建列映射 / 收科目清单
 *                            / 收「命中凭证键」/ 统计键重访
 *    ② 吐行趟 emitFile()   —— 拿命中键集合再扫一遍，命中凭证的行全部吐出
 *
 *  依赖 core.js（scanSheet）与 rules.js。Node 与浏览器都能跑。
 *
 *  ⚠️ 两个必须做对的地方（阶段 1 踩出来的）：
 *    · headRows 必须传「表头行号 + 1」，否则标题行/表头行会被当成凭证
 *      （实测 B 类 809 → 811）
 *    · 凭证键的每个组成部分都为空的行是表尾空行，只计入自检线，不计入凭证
 *      （实测 A、C 各 1 行）
 * ============================================================ */
(function (root) {
  'use strict';

  const G = root.GLCore;
  const RL = root.GLRules;
  if (!G) throw new Error('engine.js 需要先加载 core.js');
  if (!RL) throw new Error('engine.js 需要先加载 rules.js');

  const S = (v) => G.cellStr(v);
  const N = (v) => { const n = G.cellNum(v); return Number.isFinite(n) ? n : 0; };

  /** 头部行数：标题行 + 表头行都要走 head，不能进数据流 */
  const headOf = (headerRow) => headerRow + 1;

  /** 把一行里几个名字对应的列拼成「名字 -> 槽位」映射（槽位是 cells 数组下标） */
  function slotMap(names, idx, cols) {
    const pos = new Map();
    cols.forEach((c, i) => pos.set(c, i));
    const m = {};
    for (const n of names) {
      const c = idx[n];
      if (c !== undefined && pos.has(c)) m[n] = pos.get(c);
    }
    return m;
  }

  function firstNonEmpty(cells, names, idx, slots) {
    for (const n of (names || [])) {
      const c = idx[n];
      if (c === undefined) continue;
      const v = S(cells[slots[n]]);
      if (v !== '') return v;
    }
    return '';
  }

  // ══════════════════════════════════════════════════════════
  //  ① 摸底趟
  // ══════════════════════════════════════════════════════════
  /**
   * @param {ArrayBuffer} buf
   * @param {Object} opts
   *   opts.fileName      文件名（公司标识与「来源文件」列都用它）
   *   opts.keywords      科目关键词数组
   *   opts.sheetName     指定工作表（省略则智能选表）
   *   opts.companyTable  { 文件名: 公司名 } 对照表，可覆盖文件名提取
   *   opts.headRows      扫描时读多少行做表头探测，默认 12
   */
  async function probeFile(buf, opts) {
    opts = opts || {};
    const t0 = Date.now();
    const out = {
      fileName: opts.fileName || '',
      company: '',
      sheetName: '', headerRow: -1, headerScore: 0, headers: [],
      format: null, formatHits: 0, unknown: true,
      idx: null, dup: {}, missing: [], missingCritical: [],
      head: [],                        // 原始前若干行（未识别格式时界面挑表头行要用）
      rows: 0, blankKeyRows: 0, positional: 0,
      subjects: [], subjectCount: 0,
      hitKeys: [], keyMeta: {}, hitRowCount: 0,
      revisit: 0, voucherCount: 0,
      error: null, ms: 0,
    };
    try {
      const keywords = (opts.keywords || []).map((x) => String(x).trim()).filter(Boolean);

      // ── 表头探测 ──
      const headProbe = await G.scanSheet(buf, {
        sheetName: opts.sheetName,
        headRows: opts.headRows || 12,
        cols: [],
      });
      out.sheetName = headProbe.sheetName;
      if (headProbe.positional > 0) out.positional = headProbe.positional;
      // 把原始前若干行带回去：未识别格式时界面要靠它让用户自己挑表头行
      out.head = headProbe.head;
      // ★ 2026-11-10：head 是**压缩数组**（只含 XML 里真实存在的 <row>），中间空行没有元素。
      //   样例实测 <row r> = [1,3,4,…]：表头在 head 下标 1、文件行号 3。
      //   ⇒ 两个口径都带出去，给人看的必须是**文件行号**，下标只进开发者日志。
      out.headNos = headProbe.headNos || [];
      const dh = RL.detectHeaderRow(headProbe.head);
      if (dh.row < 0) { out.error = '表头行探测失败：' + dh.reason; out.ms = Date.now() - t0; return out; }
      out.headerRow = dh.row;
      out.headerRowNo = (out.headNos[dh.row] !== undefined) ? out.headNos[dh.row] : (dh.row + 1);
      out.headerScore = dh.score;
      out.headers = RL.headerNamesOf(headProbe.head, dh.row);

      // ── 格式识别 ──
      // ★ opts.forcePreset：界面上**手工指定**的列映射，跳过自动识别。
      //   为什么必须有这条路：detectFormat 会先拿**内置**预设去比（命中 ≥3 个特征列就赢），
      //   所以对一个已经识别成 A/B/C 的文件，光注册一个自定义预设**覆盖不了**它 ——
      //   使用者明明把科目列改指到别的列了，工具还是按 A 类那套读。
      //   已识别的文件也要能改列，就得在这里直接采纳。
      let P;
      if (opts.forcePreset && opts.forcePreset.key && opts.forcePreset.subject) {
        P = opts.forcePreset;
        out.format = P.key;
        out.formatHits = 0;
        out.unknown = false;
        out.forced = true;
      } else {
        const df = RL.detectFormat(out.headers);
        out.format = df.format;
        out.formatHits = df.hits;
        out.unknown = df.unknown;
        if (df.unknown) {
          out.error = `未识别格式（最高只命中 ${df.hits} 个特征列，需要 ${3} 个）`;
          out.ms = Date.now() - t0;
          return out;
        }
        P = RL.PRESETS[out.format];
      }

      // ── 列映射 ──
      const m = RL.checkMapping(P, out.headers);
      out.idx = m.idx; out.dup = m.dup;
      out.missing = m.missing; out.missingCritical = m.missingCritical;
      if (!m.ok) {
        out.error = '关键列缺失：' + m.missingCritical.join('、');
        out.ms = Date.now() - t0;
        return out;
      }
      out.company = RL.resolveCompany(opts.fileName, null, P, m.idx, opts.companyTable || null, G.cellStr);
      // ★ 2026-11-10：账套里**没有公司列**的档案（如 gl_report_wide）→ 用文件名主体当实体名，
      //   别走 companyFromFilename 的旧启发式（它把「序时账样例202601」削成「202601」，实测）。
      if (!P.companyCol && !opts.companyTable) {
        const ent = entityFromFilename(opts.fileName || '');
        if (ent) out.company = ent;
      }

      // ── 逐行扫描 ──
      const names = [P.subject, P.subjectName].concat(P.voucherKey.filter(Boolean));
      const a = P.amount;
      if (a.kind === 'twoCols') names.push(a.dr, a.cr);
      else if (a.kind === 'signedOne') names.push(a.col);
      else if (a.kind === 'flagCols') names.push(a.dr, a.cr);
      // dim（职能范围这类维度列）也要读进来
      const dimName = P.dim || "";
      const dimCol = dimName && m.idx[dimName] !== undefined ? m.idx[dimName] : -1;
      if (dimCol >= 0) names.push(dimName);
      const cols = [...new Set(names.map((n) => m.idx[n]).filter((i) => i !== undefined))].sort((x, y) => x - y);
      const slots = slotMap(names, m.idx, cols);
      const dimSlot = (dimCol >= 0) ? slots[dimName] : -1;
      const dimWant = new Set((opts.dimInclude || []).map((x) => String(x)).filter((x) => x !== ""));
      const dimVals = new Map();

      // 金额函数要按槽位取值，另建一份
      const amountPos = {};
      if (a.kind === 'twoCols') { amountPos[a.dr] = slots[a.dr]; amountPos[a.cr] = slots[a.cr]; }
      else if (a.kind === 'signedOne') { amountPos[a.col] = slots[a.col]; }
      else if (a.kind === 'flagCols') { amountPos[a.dr] = slots[a.dr]; amountPos[a.cr] = slots[a.cr]; }
      const amountFn = RL.makeAmountFn(a, amountPos, G.cellNum);

      const subjMap = new Map();          // code\u0001name -> {code, name, count, hit, how, rows}
      const hitSet = new Set();
      const keyMeta = new Map();
      const seen = new Set();
      // ★ 为**所有**凭证记行数，而不只是命中凭证。
      //   因为「凭证完整性」自检线要拿「源表该凭证 N 行」和「输出 N 行」对照，
      //   而命中凭证是边扫边发现的，等发现时它前面的行已经过去了——只能一开始就数。
      const keyRowCount = new Map();
      let lastKey = null, revisit = 0, rows = 0, blankKeyRows = 0, hitRowCount = 0;
      // 预编译匹配器；includeSet/excludeSet 是界面上手工勾选/取消的科目编码
      const matcher = RL.makeMatcher(keywords, opts.useDict, opts.includeSet, opts.excludeSet);
      const HOW_RANK = { manual: 0, literal: 1, code: 2, alias: 3, detail: 4 };

      await G.scanSheet(buf, {
        sheetName: opts.sheetName,
        headRows: headOf(out.headerRow),
        cols: cols,
        onRow: (rowIdx, cells) => {
          rows++;
          const code = S(cells[slots[P.subject]]);
          const name = S(cells[slots[P.subjectName]]);
          // 科目清单（去重）+ 逐科目记录是否命中、以及命中方式
          let rec = null;
          if (code || name) {
            const k = code + '\u0001' + name;
            rec = subjMap.get(k);
            if (rec) rec.count++;
            else { rec = { code: code, name: name, count: 1, hit: false, how: '', rows: 0 }; subjMap.set(k, rec); }
          }

          // 凭证键
          const key = P.voucherKey.map((c) => S(cells[slots[c]])).join('|');
          if (key.replace(/\|/g, '') === '') { blankKeyRows++; return; }
          if (key !== lastKey) {
            if (seen.has(key)) revisit++; else seen.add(key);
            lastKey = key;
          }
          keyRowCount.set(key, (keyRowCount.get(key) || 0) + 1);

          // 维度（如职能范围）：只收取值，并按所选取值过滤命中
          let dimVal = "";
          if (dimSlot >= 0) {
            dimVal = S(cells[dimSlot]);
            if (dimVal) dimVals.set(dimVal, (dimVals.get(dimVal) || 0) + 1);
          }

          // 关键词命中
          const hits = matcher(code, name);
          if (!hits.length) return;
          if (dimWant.size && !dimWant.has(dimVal)) return;   // 维度不符 ⇒ 不算命中
          hitRowCount++;
          if (rec) {
            rec.hit = true;
            rec.rows++;
            if (!rec.how || HOW_RANK[hits[0].how] < HOW_RANK[rec.how]) rec.how = hits[0].how;
          }
          let meta = keyMeta.get(key);
          if (!meta) {
            meta = { rows: 0, kws: [], hows: {}, dr: 0, cr: 0 };
            keyMeta.set(key, meta);
            hitSet.add(key);
          }
          for (const h of hits) {
            if (meta.kws.indexOf(h.kw) < 0) meta.kws.push(h.kw);
            meta.hows[h.how] = (meta.hows[h.how] || 0) + 1;
          }
          const amt = amountFn(cells);
          meta.dr += amt.dr;
          meta.cr += amt.cr;
          meta.rows++;
        },
      });

      // 把「整张凭证的行数」补进 keyMeta：凭证完整性自检线与「凭证内行数」列都要它
      for (const [k, meta] of keyMeta) meta.totalRows = keyRowCount.get(k) || 0;

      out.dimName = dimName || "";
      out.dimValues = [...dimVals.entries()].sort((x, y) => y[1] - x[1]).slice(0, 500).map((e) => ({ v: e[0], n: e[1] }));
      out.hitKeys = [...hitSet];
      out.keyMeta = keyMeta;
      out.subjects = [...subjMap.values()].sort((x, y) => (x.code < y.code ? -1 : x.code > y.code ? 1 : 0));
      out.subjectCount = out.subjects.length;
      out.rows = rows;
      out.blankKeyRows = blankKeyRows;
      out.revisit = revisit;
      out.voucherCount = seen.size;
      out.hitRowCount = hitRowCount;
      out.ms = Date.now() - t0;
    } catch (e) {
      out.error = String((e && e.message) || e);
      out.ms = Date.now() - t0;
    }
    return out;
  }

  // ══════════════════════════════════════════════════════════
  //  ② 吐行趟
  // ══════════════════════════════════════════════════════════
  /**
   * 把命中凭证的**全部行**吐出来（命中行 + 对方行）。
   *
   * @param {ArrayBuffer} buf
   * @param {Object} probe   probeFile 的返回值（必须有 format / headerRow / idx / hitKeys）
   * @param {Object} opts
   *   opts.onRow(row)      每产出一行回调一次。不传则收集进返回值 rows（大结果别这么用）
   *   opts.collect         true 时顺便收集（默认 true；传 onRow 且想省内存可设 false）
   * @returns {{rows, stats, keyRows}}
   */
  async function emitFile(buf, probe, opts) {
    opts = opts || {};
    const t0 = Date.now();
    if (!probe || probe.error) {
      return { rows: [], stats: { error: probe ? probe.error : '未摸底', emitted: 0 }, keyRows: new Map(), ms: 0 };
    }
    // ★ 手工指定的映射（界面「只改这一家」）没注册进 RL.PRESETS，所以要从 opts 里拿。
    //   与 probeFile 的 forcePreset 是同一个对象，保证摸底和抽取用同一套列。
    const P = (opts.forcePreset && opts.forcePreset.key === probe.format)
      ? opts.forcePreset
      : RL.PRESETS[probe.format];
    if (!P) {
      return { rows: [], stats: { error: `找不到格式预设「${probe.format}」`, emitted: 0 }, keyRows: new Map(), ms: 0 };
    }
    const idx = probe.idx;
    const hitSet = new Set(probe.hitKeys);
    const ord = new Map();
    probe.hitKeys.forEach((k, i) => ord.set(k, i + 1));

    const firstNames = [P.subject, P.subjectName].concat(P.voucherKey.filter(Boolean));
    const firstCols = [...new Set(firstNames.map((n) => idx[n]).filter((i) => i !== undefined))].sort((x, y) => x - y);
    const firstSlots = slotMap(firstNames, idx, firstCols);

    const allCols = [];
    for (let i = 0; i < probe.headers.length; i++) allCols.push(i);

    const aRule = P.amount;
    const amountPos0 = {};
    // 全列解析时列号 == 数组下标，金额位置就是列号本身
    if (aRule.kind === 'twoCols') { amountPos0[aRule.dr] = idx[aRule.dr]; amountPos0[aRule.cr] = idx[aRule.cr]; }
    else if (aRule.kind === 'signedOne') { amountPos0[aRule.col] = idx[aRule.col]; }
    else if (aRule.kind === 'flagCols') { amountPos0[aRule.dr] = idx[aRule.dr]; amountPos0[aRule.cr] = idx[aRule.cr]; }
    const amountFn = RL.makeAmountFn(aRule, amountPos0, G.cellNum);

    const keywords = opts.keywords || [];
    const matcher = RL.makeMatcher(keywords, opts.useDict, opts.includeSet, opts.excludeSet);
    // 全列解析时「列名 -> 数组下标」就是列号本身，摘要候选位置预先算好
    const memoPos = {};
    for (const n of (P.memo || [])) if (idx[n] !== undefined) memoPos[n] = idx[n];
    const outRows = [];
    const collect = opts.collect !== false;
    const keyRows = new Map();
    const keyBal = new Map();
    const kwDr = {}, kwCr = {};
    let emitted = 0, hitRows = 0, otherRows = 0, drTotal = 0, crTotal = 0;

    // ★ 顺手记录「哪些原始列在本批输出里至少出现过一个非空值」。
    //   这一趟本来就把每个产出行的**全部列**解析出来了（full = api.parseRow(seg, allProbes)），
    //   所以判空几乎是白送的 —— 一个 Uint8Array 加一次取值判断，没有额外的 IO 或解析。
    //   （设计文档 v4 当初以为「判空要么重扫全部列、要么抽样」，那是因为没注意这里已有全列数据。）
    //   注意口径：数的是**输出行**（命中凭证的全部行），不是整张源表 —— 输出里全空的列对使用者
    //   才是真正的噪音。所以界面上的措辞是「本批全空」而不是「整列全空」。
    const seenCol = new Uint8Array(allCols.length);
    let seenColN = 0;

    let allProbes = null;
    const get = (cells, name) => {
      const c = idx[name];
      return c === undefined ? null : cells[c];
    };

    // 维度列（职能范围）：idx 来自 probe 的列映射；没这列就 dimSlot2 = -1
    const dimName2 = (RL.PRESETS[probe.format] || {}).dim || "";
    const dimIdx2 = (dimName2 && idx[dimName2] !== undefined) ? idx[dimName2] : -1;
    const dimSlot2 = dimIdx2;
    const dimWant = new Set((opts.dimInclude || []).map((x) => String(x)).filter((x) => x !== ""));

    await G.scanSheet(buf, {
      sheetName: probe.sheetName,
      headRows: headOf(probe.headerRow),
      cols: firstCols,
      onRow: (rowIdx, first, seg, api) => {
        const key = P.voucherKey.map((c) => S(first[firstSlots[c]])).join('|');
        if (!hitSet.has(key)) return;
        if (!allProbes) allProbes = api.buildProbes(allCols);
        const full = api.parseRow(seg, allProbes);

        const code = S(full[idx[P.subject]]);
        const name = S(full[idx[P.subjectName]]);
        const hitList = matcher(code, name);
        // 维度（职能范围）：命中行必须也在所选维度内；dimWant 为空 = 不限制
        let dimOk = true;
        if (dimWant.size && dimSlot2 >= 0) {
          dimOk = dimWant.has(S(full[dimIdx2]));
        }
        const isHit = hitList.length > 0 && dimOk;
        const amt = amountFn(full);
        const memo = firstNonEmpty(full, P.memo, idx, memoPos);

        const meta = probe.keyMeta.get(key);
        const kwText = meta ? meta.kws.join(';') : hitList.map((h) => h.kw).join(';');

        const std = [
          probe.fileName,                      // 1 来源文件
          probe.company,                       // 2 公司
          rowIdx,                              // 3 源表行号
          ord.get(key),                        // 4 凭证序号
          key,                                 // 5 凭证键
          S(get(full, P.date)),                // 6 记账日期
          S(get(full, P.period)),              // 7 会计期间
          S(get(full, P.voucherType)),         // 8 凭证类型
          S(get(full, P.voucherNo)),           // 9 凭证号
          memo,                                // 10 摘要
          RL.normCode(code),                   // 11 科目编码（归一化）
          name,                                // 12 科目名称
          amt.dr,                              // 13 借方金额
          amt.cr,                              // 14 贷方金额
          isHit ? '命中行' : '对方行',          // 15 行角色
          kwText,                              // 16 命中科目
          meta ? meta.totalRows : 0,           // 17 凭证内行数（摸底趟已数好）
        ];
        const row = std.concat(full);

        // 原始列的非空标记（全部列都出现过了就不再扫）
        if (seenColN < seenCol.length) {
          for (let c = 0; c < full.length; c++) {
            if (seenCol[c]) continue;
            const v = full[c];
            if (v !== null && v !== undefined && v !== '') { seenCol[c] = 1; seenColN++; }
          }
        }

        emitted++;
        if (isHit) hitRows++; else otherRows++;
        drTotal += amt.dr; crTotal += amt.cr;
        keyRows.set(key, (keyRows.get(key) || 0) + 1);
        keyBal.set(key, (keyBal.get(key) || 0) + amt.dr - amt.cr);
        // ── 命中科目借贷发生额 ──
        //   ★ 只统计**这一行自己的科目命中的关键词**，且只统计命中行（2026-09-23 修正）。
        //     原来的写法是「整张凭证的所有行 × 该凭证的全部关键词」，看着像汇总，
        //     其实算出来的是**整张凭证的借贷合计** —— 因为完整凭证必然借贷平衡，
        //     所以那两个数**永远完全相等**，是个没有意义的值。
        //     （A 类实测：报 145,199.93 / 145,199.93，而该科目真实发生额是 42,463.90 / 42,463.90。）
        //     没被测出来，是因为老测试只 print 这两个数、从没拿独立复算对过。
        if (isHit) {
          for (const h of hitList) {
            const k = h.kw;
            kwDr[k] = (kwDr[k] || 0) + amt.dr;
            kwCr[k] = (kwCr[k] || 0) + amt.cr;
          }
        }
        if (collect) outRows.push(row);
        if (opts.onRow) opts.onRow(row);
      },
    });

    // 「凭证内行数」已在摸底趟数好并写进 std[16]，这里不需要再回填。

    // ── 自检线 ──
    let unbalanced = 0, worst = 0, worstKey = '';
    // 界面要能指出"具体是哪几张不平"，但正常情况下一张都没有；
    // 每份文件最多带 20 条明细回来，别让几百家 × 全量明细把消息撑爆。
    const unbalancedKeys = [];
    for (const [k, v] of keyBal) {
      if (Math.abs(v) > 0.01) {
        unbalanced++;
        if (Math.abs(v) > worst) { worst = Math.abs(v); worstKey = k; }
        if (unbalancedKeys.length < 20) unbalancedKeys.push({ key: k, diff: v });
      }
    }
    // 凭证完整性：源表该凭证多少行 → 输出也多少行
    const incomplete = [];
    for (const k of probe.hitKeys) {
      const want = probe.keyMeta.get(k) ? probe.keyMeta.get(k).totalRows : undefined;
      const got = keyRows.get(k) || 0;
      if (want === undefined) incomplete.push({ key: k, got, want: null, why: '摸底趟未记录整张凭证行数' });
      else if (want !== got) incomplete.push({ key: k, got, want, why: '行数不符' });
    }

    return {
      rows: outRows,
      keyRows,
      stats: {
        emitted, hitRows, otherRows,
        drTotal, crTotal,
        balanceDiff: drTotal - crTotal,
        vouchers: keyRows.size,
        unbalancedVouchers: unbalanced,
        worstUnbalanced: worst,
        worstUnbalancedKey: worstKey,
        unbalancedKeys,
        kwDr, kwCr,
        incomplete,
        // 本批输出里出现过非空值的原始列（列号数组）。emitted === 0 时是空数组，
        // 调用方要靠 emitted > 0 判断「这份文件的数据能不能用来判空」。
        nonEmptyCols: (() => { const a = []; for (let c = 0; c < seenCol.length; c++) if (seenCol[c]) a.push(c); return a; })(),
        rawColCount: allCols.length,
        ms: Date.now() - t0,
      },
    };
  }

  // ══════════════════════════════════════════════════════════
  //  ②b 仅合并（不筛选）：全量直出，一行不删
  //
  //  与 emitFile 的区别（别混）：
  //    · emitFile：按关键词/科目**筛选**，产出 17 个标准列，还要按凭证分组
  //    · emitAllFile：**不筛**、不分组，只跳表头与整行全空，产出 14 列（13 标准 + 来源文件）
  //  列映射一律**按列名**（经 RL.normCol 规范化），绝不按位置 ——
  //    样例实测：202601 是 21 列、202602 起 22 列（科目代码后插了一个空列），按位置必整体错位一列。
  // ══════════════════════════════════════════════════════════

  /** 仅合并模式的 14 列（第 14 列是来源文件；前 13 列顺序与工单一致） */
  const MERGE_ALL_COLS = [
    '公司', '业务日期', '凭证号', '分录号', '摘要', '科目编码', '科目名称',
    '辅助项', '币种', '借方原币', '借方本币', '贷方原币', '贷方本币', '来源文件',
  ];

  /** 每个目标字段的候选列名（按优先级）。匹配一律走 RL.normCol，两边同一套规范化。 */
  const MERGE_ALL_ALIASES = {
    // 2026-11-16：**业务日期自己排最前**。原来「记账日期」排在它前面，金蝶扁平账同时有这两列，
    //   结果业务日期列取到了记账日期列（实测：合并导出 业务日期 整列为空）。
    业务日期: ['业务日期', '凭证日期', '过账日期', '入账日期', '记账日期', '日期'],
    凭证号: ['凭证号', '凭证编号', '凭证字号', '凭证编码', '控制号', 'Journal ID'],
    分录号: ['分录号', '行项目编号', '行项目号', '序号', '行号', '行项目'],
    摘要: ['摘要', '行项目摘要', '凭证摘要', '文本', '凭证抬头文本', 'Description', 'Line Description', 'Text'],
    // 2026-11-17：实测样例 SAP 件用的是「总账科目」，样例英文件是「G/L Account」——原来都对不上
    科目编码: ['科目编码', '科目代码', '会计科目', '总账科目', 'G/L Account', 'GL Account', 'Subject Code', 'Account'],
    科目名称: ['科目名称', '会计科目名称', '科目描述', 'Account Description'],
    辅助项: ['辅助项', '辅助核算', '核算项目', '单位码1名称', '成本中心名称', '供应商名称', '客户名称', '利润中心名称'],
    币种: ['币种', '货币', '本位币币别', '货币名称', 'Currency'],
    借方原币: ['借方金额', '借方', '借方原币金额', 'Debit', 'Base Amount'],
    借方本币: ['借方本币金额', '借方本币', '借方金额本币', '本位币借方', '借方金额 本币'],
    贷方原币: ['贷方金额', '贷方', '贷方原币金额', 'Credit'],
    贷方本币: ['贷方本币金额', '贷方本币', '贷方金额本币', '本位币贷方', '贷方金额 本币'],
  };

  /** 建「目标字段 -> 列号」映射；缺的记进 missing（不猜） */
  function buildMergeAllMap(headers) {
    const byNorm = {};
    for (let i = 0; i < headers.length; i++) {
      const k = RL.normCol(headers[i]);
      if (k && byNorm[k] === undefined) byNorm[k] = i;
    }
    const map = {}, missing = [], missingCritical = [];
    for (const field in MERGE_ALL_ALIASES) {
      let hit;
      for (const cand of MERGE_ALL_ALIASES[field]) {
        const c = byNorm[RL.normCol(cand)];
        if (c !== undefined) { hit = c; break; }
      }
      if (hit === undefined) missing.push(field); else map[field] = hit;
    }
    // 2026-11-16：金蝶扁平账的子表头是「原币/本币」，合并后列名成了「借方原币 / 借方」。
    //   于是 借方本币/贷方本币 一条别名都命中不了（missing），而 借方原币 又可能被「借方」抢走。
    //   规则：本币列缺、且表头里同时有「借方原币」和「借方」⇒ 借方本币 = 那个「借方」。
    const idxOf = (nm) => byNorm[RL.normCol(nm)];
    const fixLocal = (origName, localField, siblingField) => {
      if (map[localField] !== undefined) return;
      const li = idxOf(origName);
      const si = idxOf(siblingField);
      if (li !== undefined && si !== undefined && map[siblingField] === li) {
        map[localField] = li;
        const at = missing.indexOf(localField);
        if (at >= 0) missing.splice(at, 1);
      }
    };
    fixLocal('借方', '借方本币', '借方原币');
    fixLocal('贷方', '贷方本币', '贷方原币');
    if (map['借方原币'] !== undefined && idxOf('借方原币') !== undefined && map['借方原币'] === idxOf('借方')) map['借方原币'] = idxOf('借方原币');
    if (map['贷方原币'] !== undefined && idxOf('贷方原币') !== undefined && map['贷方原币'] === idxOf('贷方')) map['贷方原币'] = idxOf('贷方原币');

    // ── 单列带符号金额（2026-11-17 实测：样例 B 类「Base Amount」、样例 E 类「公司代码货币价值」）──
    //   这类表只有**一列**金额，正数=借、负数=贷。原来合并只认"借贷两列"，导致整份文件被判缺贷方而剔除。
    //   规则：借、贷两侧都没有列时，若找到一列"带符号金额"，就让借/贷**同指这一列**，
    //        并在行级按符号拆（正→借方、负→贷方取绝对值），signedSplit 记录这件事，产物「说明」里可查。
    let signedSplit;
    {
      const signedCands = ['公司代码货币价值', 'Base Amount', '金额', '本币金额', '原币金额', '金额(借正贷负)', 'Amount'];
      let si;
      for (const cand of signedCands) { const i2 = idxOf(cand); if (i2 !== undefined) { si = i2; break; } }
      if (si !== undefined) {
        const noDr = (map['借方原币'] === undefined && map['借方本币'] === undefined);
        const noCr = (map['贷方原币'] === undefined && map['贷方本币'] === undefined);
        if (noDr && noCr) {
          // 两侧都没有 ⇒ 该列同时当借、当贷
          map['借方原币'] = si;
          map['贷方原币'] = si;
          signedSplit = si;
        } else if (noDr !== noCr) {
          // 实测（2026-11-17 样例 B 类）：一侧被「Base Amount」占住、另一侧没有列 ——
          //   这正是"单列带符号"的典型形态（别名的 Credit 匹配不到），此时让缺的那侧同指该列并开启拆分。
          const occupied = noDr ? map['贷方原币'] : map['借方原币'];
          const occupiedLocal = noDr ? map['贷方本币'] : map['借方本币'];
          if (occupied === si || occupiedLocal === si) {
            if (noDr && map['借方原币'] === undefined) map['借方原币'] = si;
            if (noCr && map['贷方原币'] === undefined) map['贷方原币'] = si;
            signedSplit = si;
          }
        }
      }
    }

    // 只把「没有就取不到分录」的字段算关键列；本币缺了可以空着，但要报出来
    // 2026-11-16：原来硬要求「借方原币/贷方原币」。但 SAP 导出（如 示例文件_*-JE_*.XLSX）只有
    //   「借方本币金额/贷方本币金额」，或「原币金额+本币金额」+ 一个 借方/贷方 标识列 —— 没有两列式原币，
    //   于是整份被判定缺关键列、不参与合并。改成：科目编码必填 + 借贷两侧各至少有一列（原币或本币）。
    if (map['科目编码'] === undefined) missingCritical.push('科目编码');
    if (map['借方原币'] === undefined && map['借方本币'] === undefined) missingCritical.push('借方金额（原币或本币都行）');
    if (map['贷方原币'] === undefined && map['贷方本币'] === undefined) missingCritical.push('贷方金额（原币或本币都行）');
    // 2026-11-16：摘要类字段常有「凭证摘要 / 行项目摘要」两列，且常有一列整列为空。
    //   保留全部候选，让 emitAllFile 逐行取第一个非空（单值映射会稳定取到空的那列）。
    const memoCands = [];
    for (const cand of MERGE_ALL_ALIASES['摘要']) {
      const c = idxOf(cand);
      if (c !== undefined && memoCands.indexOf(c) < 0) memoCands.push(c);
    }
    return { map, missing, missingCritical, memoCands, signedSplit };
  }

  /** 从文件名取「实体名」：序时账样例202601 → 样例；序时账样例202601~09 → 样例。
   *  ⚠️ 这是**文件名启发式**，不是账套里的核算账簿 —— 取法必须在产物里可查（见 emitAllFile 的 companySource），
   *     取不到就返回空串，由调用方写「未知」并标出来，绝不编一个看着像真的名字。 */
  function entityFromFilename(fileName) {
    let s = String(fileName || '').replace(/\.(xlsx|xlsm|xls)$/i, '');
    s = s.replace(/[（(][^)）]*[)）]/g, '');          // 去掉括号里的批次说明
    s = s.replace(/^(序时账|序时帐|明细账|明细帐|JE|GL|TB)[\s_\-]*/i, '');
    s = s.replace(/\d{4,}[\s\S]*$/, '');             // 从 4 位以上数字（年/年月）起全部砍掉
    s = s.replace(/[\s_\-—·]+$/g, '').trim();
    // 太短的结果（如 E2393… → "E"）没有信息量，宁可返回空让调用方写「未知」，也不要一个看着像名字的单字母
    return s.length >= 2 ? s : '';
  }

  /**
   * 仅合并：把整张表逐行吐成 14 列。
   * @param {ArrayBuffer} buf
   * @param {Object} probe  probeFile 的返回值（用 headerRow / headers / sheetName / idx）
   * @param {Object} opts   { fileName, onRow, companyLabel }
   * @returns {{stats}}
   */
  async function emitAllFile(buf, probe, opts) {
    opts = opts || {};
    const t0 = Date.now();
    if (!probe || probe.error) {
      return { stats: { error: probe ? probe.error : '未摸底', emitted: 0, skippedEmpty: 0, ms: 0 } };
    }
    const m = buildMergeAllMap(probe.headers || []);
    if (m.missingCritical.length) {
      return { stats: { error: '仅合并缺关键列：' + m.missingCritical.join('、'), emitted: 0, skippedEmpty: 0, ms: 0 } };
    }
    const map = m.map;
    GLX.__lastMergeMissing = (m.missing || []).slice();   // 仅供产物「说明」sheet 记录缺列
    const srcFile = opts.fileName || probe.fileName || '';

    // ── 公司（实体）列的取法，三档，且**取法要可查** ──
    //   ① 界面显式设置的公司标识 > ② 账套里真有「公司/公司代码」列（A/B/C 预设的 companyCol）>
    //   ③ 文件名主体（序时账样例202601 → 样例）。③ 是启发式，所以 companySource 会写明是不是猜的。
    const P = RL.PRESETS[probe.format] || {};
    const companyColIdx = (P.companyCol && probe.idx) ? probe.idx[P.companyCol] : undefined;
    let companySource, companyFixed = '';
    if (opts.companyLabel) { companySource = '界面指定'; companyFixed = opts.companyLabel; }
    else if (companyColIdx !== undefined) { companySource = '账套列「' + P.companyCol + '」'; }
    else {
      companyFixed = entityFromFilename(srcFile);
      companySource = companyFixed ? '文件名主体（源表无公司列）' : '未知（取不到实体名）';
      if (!companyFixed) companyFixed = '未知';
    }

    // 需要读的列（按列号升序，去重）——只有这些列会被解析，其余整列不碰
    const needSet = new Set(Object.keys(map).map((k) => map[k]));
    // 摘要的候选列也要读进来（它们不一定是 map 选中的那列；不加入就读不到，产物「摘要」会整列空）
    (m.memoCands || []).forEach((c) => needSet.add(c));
    if (companyColIdx !== undefined) needSet.add(companyColIdx);
    // 2026-11-16：全量合并要输出「原生列」⇒ 把原表所有列都读进来（否则取不到原生值）
    const nHead = (probe.headers || []).length;
    if (opts.rawAll) for (let i0 = 0; i0 < nHead; i0++) needSet.add(i0);
    const cols = [...needSet].sort((a, b) => a - b);
    const posOfIdx = {};
    cols.forEach((c, i) => { posOfIdx[c] = i; });
    const posOf = {};                    // 目标字段 -> 在 cols 数组里的下标
    cols.forEach((c, i) => { for (const f in map) if (map[f] === c) posOf[f] = i; });
    const companyPos = (companyColIdx !== undefined) ? cols.indexOf(companyColIdx) : -1;
    // 摘要候选列（可能多列）→ 投影下标；逐行取第一个非空
    const memoPos2 = (m.memoCands || []).map((c) => cols.indexOf(c)).filter((i) => i >= 0);
    const memoOf2 = (cells) => {
      for (let i = 0; i < memoPos2.length; i++) {
        const v = cells[memoPos2[i]];
        if (v !== null && v !== undefined && String(v).trim() !== "") return v;
      }
      return null;
    };

    const headRows = headOf(probe.headerRow);   // 表头（含）之前的行数
    // 2026-11-16：SAP 导出件的日期是 {__date:45688} 的内部结构，直接写进产物会变成对象。
    //   统一转成 YYYY-MM-DD 文本（与 .xls 扁平账那边一致，审计师拿去筛/排序都正常）。
    const p2 = (x) => (x < 10 ? "0" : "") + x;
    const asDateStr = (v) => {
      if (v && typeof v === "object" && typeof v.__date === "number") {
        const dd = new Date(Date.UTC(1899, 11, 30) + Math.round(v.__date) * 86400000);
        return dd.getUTCFullYear() + "-" + p2(dd.getUTCMonth() + 1) + "-" + p2(dd.getUTCDate());
      }
      return v;
    };
    let emitted = 0, skippedEmpty = 0, scanned = 0;
    const skippedEmptyRows = [];                // 被跳过的全空行：记录**文件行号**，报告里要能点名

    await G.scanSheet(buf, {
      sheetName: probe.sheetName || '',
      headRows,
      cols,
      onRow: (n, cells, seg) => {
        scanned++;
        // 整行全空 ⇒ 跳过（不构成数据行）。注意：只跳这一种，别的一律不跳 —— 一行不删是硬要求。
        let any = false;
        for (let i = 0; i < cells.length; i++) {
          const v = cells[i];
          if (v !== null && v !== undefined && v !== '') { any = true; break; }
        }
        if (!any) {
          skippedEmpty++;
          const rm = /<row[^>]*\br="(\d+)"/.exec(seg || '');
          if (skippedEmptyRows.length < 50) skippedEmptyRows.push(rm ? +rm[1] : null);
          return;
        }
        const g = (f) => (posOf[f] === undefined ? null : cells[posOf[f]]);
        // 单列带符号：同一列既当借方又当贷方 ⇒ 行级按符号拆（正=借、负=贷，负数取绝对值）
        let signedDr = null, signedCr = null;
        if (m.signedSplit !== undefined) {
          const sv = G.cellNum(cells[posOfIdx[m.signedSplit]]);
          if (Number.isFinite(sv)) { if (sv > 0) signedDr = sv; else if (sv < 0) signedCr = -sv; else { signedDr = 0; signedCr = 0; } }
        }
        const amt = (f) => {
          if (posOf[f] === undefined) return null;
          const v = cells[posOf[f]];
          const num = G.cellNum(v);
          return Number.isFinite(num) ? num : null;   // 金额写数值，不写文本
        };
        const company = (companyPos >= 0) ? G.cellStr(cells[companyPos]) : companyFixed;
        emitted++;
        if (opts.onRow) {
          opts.onRow([
            company,
            asDateStr(g('业务日期')),
            g('凭证号'),
            g('分录号'),
            memoOf2(cells),
            g('科目编码'),
            g('科目名称'),
            g('辅助项'),
            g('币种'),
            (signedDr !== null ? signedDr : amt('借方原币')), amt('借方本币'),
            (signedCr !== null ? signedCr : amt('贷方原币')), amt('贷方本币'),
            srcFile,
          ]);
        }
        // 全量合并：交出一行「原生值」（长度 = 原表列数；日期统一成 YYYY-MM-DD 文本）
        if (opts.onRowRaw) {
          const raw = new Array(nHead);
          for (let h = 0; h < nHead; h++) {
            const pi = posOfIdx[h];
            raw[h] = (pi === undefined) ? null : asDateStr(cells[pi]);
          }
          opts.onRowRaw(raw, probe.headers || []);
        }

        // 供验收/复核用：把「这条输出行对应原件哪一行、原格值是什么」也交出去
        if (opts.onRowMeta) {
          const rm = /<row[^>]*\br="(\d+)"/.exec(seg || '');
          opts.onRowMeta({ fileRowNo: rm ? +rm[1] : null, emittedOrdinal: emitted, cells: cells.slice() });
        }
      },
    });

    return {
      stats: {
        error: null, emitted, skippedEmpty, scanned,
        skippedEmptyRows,               // 被跳过的全空行（文件行号），报告里要能点名
        companySource,                  // 公司列取法（必须可查）
        columns: MERGE_ALL_COLS.slice(),
        missing: m.missing,
        ms: Date.now() - t0,
      },
    };
  }

  // ══════════════════════════════════════════════════════════
  //  ③ 三张清单
  // ══════════════════════════════════════════════════════════
  function summarize(probes) {
    const byFormat = { A: 0, B: 0, C: 0 };
    const bad = [];
    const noHit = [];
    for (const p of probes) {
      if (p.error) { bad.push({ fileName: p.fileName, company: p.company, reason: p.error }); continue; }
      if (byFormat[p.format] !== undefined) byFormat[p.format]++;
      if (!p.hitKeys.length) {
        // 未命中的原因分三类
        let reason = '该公司没有匹配到指定科目';
        const subs = p.subjects || [];
        if (subs.length === 0) reason = '文件里没有读到任何科目';
        else {
          let ascii = 0;
          for (const s of subs) if (/^[\x00-\x7F]*$/.test(s.name || '')) ascii++;
          if (ascii > subs.length * 0.8) reason = '科目名称基本是英文，词典可能没覆盖';
        }
        noHit.push({ fileName: p.fileName, company: p.company, format: p.format, subjectCount: p.subjectCount, reason });
      }
    }
    const ok = probes.filter((p) => !p.error);
    return {
      files: probes.length,
      recognized: ok.length,
      byFormat,
      unknown: bad.length,
      badFiles: bad,
      noHitCompanies: noHit,
      totals: {
        rows: ok.reduce((a, p) => a + p.rows, 0),
        vouchers: ok.reduce((a, p) => a + p.voucherCount, 0),
        hitVouchers: ok.reduce((a, p) => a + p.hitKeys.length, 0),
        hitRows: ok.reduce((a, p) => a + p.hitRowCount, 0),
        blankKeyRows: ok.reduce((a, p) => a + p.blankKeyRows, 0),
        revisit: ok.reduce((a, p) => a + p.revisit, 0),
      },
    };
  }

  // ══════════════════════════════════════════════════════════
  //  ④ 汇总表列并集（阶段 3 用，先放这里，逻辑与格式无关）
  // ══════════════════════════════════════════════════════════
  /**
   * 把若干份文件的表头合成一套输出列。
   *   · 标准列固定 17 列在最前
   *   · 原始列带格式前缀 A_ / B_ / C_，避免跨类撞名
   *   · 同类内的重名列加 _2 后缀（实测 C 类有 3 组：分配 / 公司代码 / 开户行名称）
   *
   * ⚠️ 整列全空的列**默认保留**，只打 `empty` 标记，由界面默认不勾选、用户可勾回来。
   *    原因：判断「整列到底空不空」除非另有数据来源，否则要么多扫一遍全部列（很贵），要么靠抽样（可能漏判）。
   *    为了省 21 列宽度而冒「静默藏掉数据」的风险，对审计工具不划算。
   *    真要按老口径剔除，传 opts.dropEmpty = true。
   *
   * ★ emptyByFormat[f] 支持两种写法，两种都会认：
   *     字符串 → 按**原始表头名**判空（老写法，同名重复列会被一起标记）
   *     数字   → 按**列号**判空（推荐；C 类有 3 组重名列 —— 分配 / 公司代码 / 开户行名称 —— 只有按列号才分得开）
   *   运行期走的就是列号那一路，数据来自 emitFile 的 stats.nonEmptyCols。
   *
   * @returns {{std:[], raw:[{out,name,format,colIdx,empty}], columns:[]}}
   */
  function buildColumnPlan(headersByFormat, emptyByFormat, opts) {
    opts = opts || {};
    const dropEmpty = !!opts.dropEmpty;
    const std = RL.STANDARD_COLS.slice();
    const raw = [];
    const seen = new Set();
    const formats = Object.keys(headersByFormat).sort();
    for (const f of formats) {
      const headers = headersByFormat[f] || [];
      const empty = new Set((emptyByFormat && emptyByFormat[f]) || []);
      const local = new Map();
      for (let i = 0; i < headers.length; i++) {
        const base = String(headers[i] || '').trim() || `未命名列${i + 1}`;
        const isEmpty = empty.has(base) || empty.has(i);
        if (isEmpty && dropEmpty) continue;              // 只有显式要求才剔除
        let nm = f + '_' + base;
        if (local.has(nm)) { local.set(nm, local.get(nm) + 1); nm = nm + '_' + local.get(nm); }
        else local.set(nm, 1);
        if (seen.has(nm)) { let n = 2; while (seen.has(nm + '_' + n)) n++; nm = nm + '_' + n; }
        seen.add(nm);
        raw.push({ out: nm, name: base, format: f, colIdx: i, empty: isEmpty });
      }
    }
    return { std, raw, columns: std.concat(raw.map((r) => r.out)) };
  }

  root.GLX = {
    probeFile, emitFile, summarize, buildColumnPlan,
    emitAllFile, MERGE_ALL_COLS, MERGE_ALL_ALIASES, buildMergeAllMap, entityFromFilename,
    headOf, slotMap, firstNonEmpty,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
