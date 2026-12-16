/* ============================================================
 *  序时账筛选与合并·样例项目 —— 导出层 export.js
 *
 *  干的活：
 *    ① 把「每份文件各自 17+N 列」的产出，映射进「全公司统一的 158 列」
 *    ② 按**格数**分片（行数 × 列数 ≤ 阈值），而不是固定行数
 *       —— 158 列时约 5 万行/片；只导 17 标准列时可到 40 万行/片。
 *          固定 20 万行在 158 列下会把内存撑爆（3,160 万格）
 *    ③ 三种导出组织：合并一个 sheet / 每科目一个 sheet / 每科目一个文件
 *
 *  依赖 core.js（writeXlsx）与 engine.js（buildColumnPlan）。Node 与浏览器都能跑。
 * ============================================================ */
(function (root) {
  'use strict';

  const G = root.GLCore;
  if (!G) throw new Error('export.js 需要先加载 core.js');

  /** 默认分片阈值：行数 × 列数 不超过这么多格 */
  const DEFAULT_SHARD_CELLS = 8000000;

  /** 每张 sheet 最多多少行（Excel 硬上限 1,048,576，留余量） */
  const EXCEL_MAX_ROWS = 1000000;

  /** 仅合并模式的默认单片行数（工单口径：≤90 万行/片）。
   *  与「按格数」并行：真实每片行数 = min(格数预算算出来的, rowsPerShard, 硬上限)。 */
  const DEFAULT_ROWS_PER_SHARD = 900000;

  /**
   * 按**格数**算每片多少行。
   *
   * ⚠️ 界面提示与真实分片**必须调这一个函数**，否则迟早对不上 ——
   *    2026-09-22 就踩过：界面按「8,000,000 ÷ 列数」算，而多科目模式下
   *    真实预算还要再均分给每个科目的池子，两边算法分叉，提示比实际大一倍多。
   *
   * @param shardCells  每片格数上限（默认 8,000,000）
   * @param nCols       输出列数
   * @param pools       有几个池子在用这份预算（多科目模式 = 科目数，否则 1）
   */
  function shardRowsFor(shardCells, nCols, pools, maxRowsCap) {
    const cells = (shardCells || DEFAULT_SHARD_CELLS) / Math.max(1, pools || 1);
    const cap = maxRowsCap || EXCEL_MAX_ROWS;
    return Math.max(1, Math.min(cap, Math.floor(cells / Math.max(1, nCols))));
  }

  // ══════════════════════════════════════════════════════════
  //  ① 列映射
  // ══════════════════════════════════════════════════════════
  /**
   * 依据列计划与用户勾选，造出「源行下标 -> 并集列位置」的映射。
   *
   * emitFile 产出的行是 `[17 个标准列, ...该格式自己的原始列]`，行宽随格式而变
   * （A 42 / B 55 / C 116）。这里为每种格式各造一张映射表：
   *   formats['C'][i] = 该行里第 i 个并集原始列对应的源下标（17 + colIdx），没有则 -1
   *
   * @param {Object} plan              engine.buildColumnPlan 的返回值
   * @param {Array<string>} selectedRaw 勾选保留的原始列（列计划里的 out 名）；省略=全要
   */
  function buildRawMap(plan, selectedRaw) {
    const sel = selectedRaw
      ? plan.raw.filter((r) => selectedRaw.indexOf(r.out) >= 0)
      : plan.raw.slice();
    const stdCount = plan.std.length;
    const columns = plan.std.concat(sel.map((r) => r.out));
    const formats = {};
    const fmtSet = new Set(plan.raw.map((r) => r.format));
    for (const f of fmtSet) {
      const arr = new Int32Array(sel.length);
      for (let i = 0; i < sel.length; i++) {
        arr[i] = (sel[i].format === f) ? (stdCount + sel[i].colIdx) : -1;
      }
      formats[f] = arr;
    }
    return { columns, selected: sel, formats, stdCount, dropped: plan.raw.length - sel.length };
  }

  /**
   * 把一行 emitFile 产出映射成并集布局。
   * @param {Array} emitted  [17 标准列, ...原始列]
   * @param {string} format  'A' | 'B' | 'C' | 自定义预设名
   */
  function unionRow(emitted, map, format) {
    const arr = map.formats[format];
    const n = map.columns.length;
    const out = new Array(n);
    for (let i = 0; i < map.stdCount; i++) out[i] = emitted[i];
    if (arr) {
      for (let i = 0; i < arr.length; i++) {
        const s = arr[i];
        out[map.stdCount + i] = s < 0 ? null : emitted[s];
      }
    } else {
      for (let i = map.stdCount; i < n; i++) out[i] = null;
    }
    return out;
  }

  // ══════════════════════════════════════════════════════════
  //  ①b 列子集压缩
  //
  //  场景：行是按「跑之前那套列」（宽）unionRow 出来的，跑完才知道哪些原始列本批全空，
  //  默认勾选于是变窄。导出时要把宽行压成窄行 —— 但**不能**因此整跑一遍。
  //
  //  前提：新列必须全部出现在原宽里，且顺序一致 → keep 严格递增。
  //  （两套列都是同一份 plan 的子序列，标准列在前、原始列按 plan 顺序，所以天然满足。）
  // ══════════════════════════════════════════════════════════
  /**
   * 算「新列 i → 原行里的下标」映射。
   * @returns {Int32Array|Array<number>|null} null = 有新列不在原宽里（那列的数据没攒下来，只能重跑）
   */
  function keepMap(oldColumns, newColumns) {
    const keep = new Array(newColumns.length);
    for (let i = 0; i < newColumns.length; i++) {
      const j = oldColumns.indexOf(newColumns[i]);
      if (j < 0) return null;
      keep[i] = j;
    }
    return keep;
  }

  /** keep 是不是恒等映射（是的话不用压缩，省一遍全表遍历） */
  function keepIsIdentity(keep, oldLen) {
    if (keep.length !== oldLen) return false;
    for (let i = 0; i < keep.length; i++) if (keep[i] !== i) return false;
    return true;
  }

  /**
   * **就地**把宽行压成窄行。
   * keep 严格递增 → 写 row[i] 时，要读的 row[keep[i]] 满足 keep[i] >= i 且之后只会更大，
   * 也就是读的位置永远在还没被写过的区域，不会互相踩。
   * 就地做是为了不额外分配一份 rows（大分片一份拷贝就是几百 MB）。
   */
  function compactRows(rows, keep) {
    const kn = keep.length;
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri];
      if (!r) continue;
      for (let ci = 0; ci < kn; ci++) r[ci] = r[keep[ci]];
      r.length = kn;
    }
    return rows;
  }

  /** 压缩的纯函数版（不动原件）：给「分片就是内存原件」的主线程兜底路径用 */
  function projectRows(rows, keep) {
   return rows.map((r) => {
      if (!r) return r;
      const o = new Array(keep.length);
      for (let c = 0; c < keep.length; c++) { const j = keep[c]; o[c] = j < 0 ? null : r[j]; }
      return o;
    });
  }

  // ══════════════════════════════════════════════════════════
  //  ② 分片落盘
  // ══════════════════════════════════════════════════════════
  function sheetNameOk(name) {
    return String(name || 'Sheet').replace(/[\\\/\?\*\[\]:]/g, '_').slice(0, 31) || 'Sheet';
  }

  /**
   * 一个「接收并集行、攒够就分片」的池子。
   *
   * @param {Object} opts
   *   opts.columns      输出列名数组（决定分片按多少列算）
   *   opts.sheetName    基础表名，分片会加 _2 / _3
   *   opts.shardCells   分片阈值（格数），默认 800 万
   *   opts.maxRowsCap   单表行数硬上限，默认 100 万
   *   opts.onShard      async (shard) => void，shard = {index, sheetName, columns, rows}
   */
  function makeSink(opts) {
    opts = opts || {};
    const columns = opts.columns || [];
    const nCols = Math.max(1, columns.length);
    const cap = opts.maxRowsCap || EXCEL_MAX_ROWS;
    const byCells = shardRowsFor(opts.shardCells, nCols, 1, cap);
    const byRows = opts.rowsPerShard ? Math.max(1, Math.min(cap, opts.rowsPerShard)) : byCells;
    const maxRows = Math.max(1, Math.min(cap, byCells, byRows));
    let rows = [];
    let index = 0;
    let total = 0;
    const shards = [];

    async function flush() {
      if (!rows.length) return;
      const i = index++;
      const sheetName = sheetNameOk(opts.sheetName || 'Sheet') + (i ? '_' + (i + 1) : '');
      // ⚠️ 属性名用 cols（不是 columns）—— writeSheets() 认的是 cols。
      //    也不用 columns 当列名数组，免得和 finish() 里的列数混淆。
      const shard = { index: i, sheetName: sheetName, cols: columns, rows: rows };
      shards.push({ index: i, sheetName: sheetName, rows: rows.length });
      rows = [];                       // 交出所有权，池子重新开始攒
      if (opts.onShard) await opts.onShard(shard);
    }

    return {
      async push(row) {
        rows.push(row);
        total++;
        if (rows.length >= maxRows) await flush();
      },
      async finish() {
        await flush();
        return { shards, total, maxRows, cellsPerShard: maxRows * nCols, colCount: nCols };
      },
      get pending() { return rows.length; },
      get total() { return total; },
      maxRows,
    };
  }

  // ══════════════════════════════════════════════════════════
  //  ③ 三种导出组织
  // ══════════════════════════════════════════════════════════
  /**
   * @param {Object} opts
   *   opts.plan          列计划
   *   opts.mode          'merge' | 'sheetPerKeyword' | 'filePerKeyword'
   *   opts.keywords      关键词数组（后两种模式用）
   *   opts.selectedRaw   勾选的原始列 out 名；省略=全要
   *   opts.shardCells    全局格数预算（多池时会均分）
   *   opts.baseName      文件名前缀
   *   opts.records       [{ format, rows:[并集行] }]，已经是并集布局
   *   opts.onSheet       async ({sheetName, columns, rows}) => void
   *   opts.onFile        async ({fileName, sheets}) => void   —— sheets 会被 writeXlsx 用
   */
  async function runExport(opts) {
    opts = opts || {};
    const map = buildRawMap(opts.plan, opts.selectedRaw);
    const mode = opts.mode || 'merge';
    const records = opts.records || [];
    const baseName = opts.baseName || '序时账筛选结果';

    const files = [];

    if (mode === 'merge') {
      const sheets = [];
      const sink = makeSink({
        columns: map.columns,
        sheetName: '完整分录',
        shardCells: opts.shardCells,
        onShard: async (sh) => { sheets.push({ name: sh.sheetName, cols: map.columns, rows: sh.rows }); },
      });
      for (const rec of records) for (const r of rec.rows) await sink.push(r);
      const info = await sink.finish();
      for (let i = 0; i < sheets.length; i++) {
        files.push({ fileName: shardFileName(baseName, sheets.length, i), sheets: [sheets[i]] });
      }
      return { mode, map, files, sinkInfo: info, shards: sheets.length };
    }

    // 按关键词分组：一行可以同时命中多个关键词，所以会被投进多个池子
    const kws = (opts.keywords || []).filter(Boolean);
    const nPools = Math.max(1, kws.length);
    const perPoolCells = Math.floor((opts.shardCells || DEFAULT_SHARD_CELLS) / nPools);
    const pools = {};
    for (const kw of kws) {
      pools[kw] = { sheets: [], sink: null };
    }
    for (const kw of kws) {
      const p = pools[kw];
      p.sink = makeSink({
        columns: map.columns,
        sheetName: sheetNameOk(kw),
        shardCells: perPoolCells,
        onShard: async (sh) => { p.sheets.push({ name: sh.sheetName, cols: map.columns, rows: sh.rows }); },
      });
    }

    let routed = 0, skipped = 0;
    for (const rec of records) {
      for (const r of rec.rows) {
        const kwText = String(r[15] == null ? '' : r[15]);
        const hitKws = kwText ? kwText.split(';') : [];
        let any = false;
        for (const k of hitKws) {
          const p = pools[k];
          if (p) { await p.sink.push(r); routed++; any = true; }
        }
        if (!any) skipped++;
      }
    }

    const info = {};
    for (const kw of kws) {
      info[kw] = await pools[kw].sink.finish();
    }

    if (mode === 'sheetPerKeyword') {
      // 一个工作簿里每个关键词一个 sheet；若某关键词分了多片，则该片单独成文件
      const maxShards = Math.max(...kws.map((k) => pools[k].sheets.length), 0);
      for (let i = 0; i < maxShards; i++) {
        const sheets = [];
        for (const kw of kws) if (pools[kw].sheets[i]) sheets.push(pools[kw].sheets[i]);
        if (!sheets.length) continue;
        files.push({ fileName: shardFileName(baseName, maxShards, i), sheets: sheets });
      }
    } else {
      // 每个关键词一个文件（各自可能再分片）
      for (const kw of kws) {
        const sh = pools[kw].sheets;
        for (let i = 0; i < sh.length; i++) {
          files.push({ fileName: shardFileName(safeName(kw) + '_' + baseName, sh.length, i), sheets: [sh[i]] });
        }
      }
    }

    return { mode, map, files, sinkInfo: info, routed, skipped, pools: kws.map((k) => ({ kw: k, shards: pools[k].sheets.length })) };
  }

  function safeName(s) {
    return String(s || '').replace(/[\\\/\?\*\[\]:;|]/g, '_').replace(/\s+/g, '').slice(0, 20);
  }

  function shardFileName(base, total, i) {
    return total <= 1 ? base + '.xlsx' : `${base}_第${i + 1}片共${total}片.xlsx`;
  }

  /** 把一批 sheet 用 core.js 写成 xlsx 字节 */
  async function writeSheets(sheets) {
    return G.writeXlsx(sheets.map((s) => ({
      name: sheetNameOk(s.name),
      cols: inferKinds(s.cols, s.rows).map((k, i) => ({ name: s.cols[i], kind: k })),
      rows: s.rows,
    })));
  }

  // ══════════════════════════════════════════════════════════
  //  ④ 列类型推断
  //
  //  为什么必须做：整表都写成文本的话，Excel 里金额没法求和、行号没法排序。
  //  但也不能瞎猜 —— core.js 的 kind:'date' 遇到写不出序列号的值会**静默丢单元格**，
  //  所以日期一律按 ISO 文本写（宁可当文本，也不能丢数据）。
  //  kind:'number' 是安全的：值不是数字时 core.js 会自动退回 inlineStr。
  // ══════════════════════════════════════════════════════════
  // R-04 后半：**整数列别套金额格式**。
  //   `#,##0.00` 套在「源表行号 / 凭证序号 / 凭证内行数」上，Excel 里会显示成 `3.00`；
  //   引擎支持 kind:'int'（写出用第 4 个样式 numFmtId=3 = `#,##0`）。
  //   2026-09-30 修：原先这五列在同一个 number 名单里，整数列跟着金额一起显示成 3.00。
  const NUMERIC_STD = { '源表行号': 'int', '凭证序号': 'int', '借方金额': 'number', '贷方金额': 'number', '凭证内行数': 'int' };

  function inferKinds(columns, rows, sample) {
    const n = columns.length;
    const kinds = new Array(n).fill('text');
    const lim = Math.min(rows ? rows.length : 0, sample || 200);
    for (let c = 0; c < n; c++) {
      if (NUMERIC_STD[columns[c]]) { kinds[c] = NUMERIC_STD[columns[c]]; continue; }
      let seen = 0, allNum = true;
      for (let r = 0; r < lim; r++) {
        const row = rows[r];
        if (!row) continue;
        const v = row[c];
        if (v === null || v === undefined || v === '') continue;
        seen++;
        if (typeof v !== 'number' || !Number.isFinite(v)) { allNum = false; break; }
      }
      kinds[c] = (seen > 0 && allNum) ? 'number' : 'text';
    }
    return kinds;
  }

  root.GLXOut = {
    DEFAULT_SHARD_CELLS, EXCEL_MAX_ROWS, DEFAULT_ROWS_PER_SHARD,
    buildRawMap, unionRow, makeSink, runExport, writeSheets,
    inferKinds, sheetNameOk, shardFileName, shardRowsFor,
    keepMap, keepIsIdentity, compactRows, projectRows,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
