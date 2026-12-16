/* ============================================================================
 * import-kit.js —— 导入件 v1.0.3（序时账工具家族的共享件，2026-10-09 抽）
 *
 * 为什么存在：样例 JE 2026-10-09 报「拖入后提示自相矛盾：加入 3 个，3 个没进来」。
 *   根因 = 样例抄样例时**漏了一层兜底**（只留目录项），判定又换成中间计数 found === 0。
 *   样例那份是验过正确的 —— 这个件把那段验过的逻辑抽出来，所有项目内联同一份。
 *
 * v1.0.1（2026-10-10，样例接线时发现）：**重复拖**要单独说 —— 旧版只按「有没有东西进来」选标题，
 *   同一批文件再拖一次（全是重复）会写「收到 3 项，但一个都没读进来」，而明细行自己写着
 *   「已经在列表里了」→ 又是那句自相矛盾的话。重复**不是失败**，一句说明即可。
 * v1.0.2（同日，样例 TB 接线时指出 v1.0.1 只修了一档）：**整族修掉** —— 「全是类型不对」「全是
 *   文件夹里没 Excel」各自成句，混合档把分类数拼进标题；**补救语也按理由给**，不再用
 *   「是不是快捷方式 / 压缩包」去猜（那对"类型不对"是指错方向的）。规矩一句话：
 *   **标题与补救一律由"理由分类"决定，任何一处都不许只看一个计数。**
 * v1.0.3（同日，样例把文案表做成可执行契约探针后指出最后一处漏档）：**有新增的那一支**也一样 ——
 *   旧句「加入 1 个，2 个没进来」把「已经在列表里了」算成「没进来」；现在同样按分类拼：
 *   「已加入 1 个；另有 2 个没加进来：1 个已经在列表里了、1 个不是 Excel 文件」。
 *
 * 三条铁律（改这个件之前先读）：
 *   ① 同步快照必须在**第一个 await 之前**：await 之后浏览器立刻清空 dt.items / dt.files
 *      （CDP 真拖放实测 3 → 0），晚一步那一级兜底就变成**死代码**。
 *   ② 判定「进没进来」看**结果集**（该条目实际贡献了几个**已加入**的文件；快照兜底也算成功），
 *      **不许**用 found === 0 这类中间计数 —— 容器条目 + 幽灵条目会让它误报"没进来"。
 *   ③ 提示按**结果**说话：全都进来了就一句话；有没进来的才展开且只列没进来的；过程细节只进控制台。
 *
 * 用法见同目录《导入件-设计.md》；自测：node import-kit.test.cjs
 * ============================================================================ */
(function (root) {
  'use strict';

  var VERSION = '1.0.3';
  var OK_EXT = /\.(xlsx|xlsm)$/i;

  /* ── ① 同步快照：把一次拖放能同步拿到的东西全部抓下来 ────────────────────
   * 必须在任何 await 之前调用。不用 for...of 遍历 DataTransferItemList（可迭代性靠不住）。 */
  function snapshotDrop(items, preFiles) {
    var files = (preFiles && preFiles.length) ? preFiles.slice()
      : (items && items.files) ? Array.prototype.slice.call(items.files) : [];
    var list = [];
    var n = items ? items.length : 0;
    for (var i = 0; i < n; i++) {
      var it = items[i];
      var entry = null, file = null, err = '';
      try { entry = it && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null; } catch (e) { err = String((e && e.message) || e); }
      var kerr = '';
      try { file = it && it.getAsFile ? it.getAsFile() : null; } catch (e) { kerr = String((e && e.message) || e); }
      list.push({
        kind: (it && it.kind) || '',
        name: (entry && entry.name) || (file && file.name) || (files[i] && files[i].name) || '(无名)',
        isDir: !!(entry && entry.isDirectory),
        entry: entry, file: file, err: err || kerr, found: -1,
      });
    }
    // items 为空 / 浏览器没有 webkitGetAsEntry（Firefox 就没有）时，用 dt.files 补出条目清单
    if (!list.length) {
      for (var j = 0; j < files.length; j++) {
        var f = files[j];
        list.push({ kind: 'file', name: f.name || '(无名)', isDir: false, entry: null, file: f, err: '', found: -1 });
      }
    }
    return { files: files, items: list, nItems: n, nFiles: files.length };
  }

  /* ── ② 递归读一个目录项：单项失败只记不抛（一个坏条目不该让整批"没反应"）── */
  function walkEntry(entry, out, failed, pathName) {
    return Promise.resolve().then(function () {
      if (!entry) return null;
      if (entry.isFile) {
        return new Promise(function (res, rej) { entry.file(res, rej); }).then(function (f) { out.push(f); });
      }
      if (entry.isDirectory) {
        var rd = entry.createReader();
        var loop = function () {
          return new Promise(function (res, rej) { rd.readEntries(res, rej); }).then(function (batch) {
            if (!batch || !batch.length) return null;
            return batch.reduce(function (p, e) {
              return p.then(function () { return walkEntry(e, out, failed, pathName ? pathName + '/' + e.name : e.name); });
            }, Promise.resolve()).then(loop);
          });
        };
        return loop();
      }
      return null;
    }).catch(function (err) {
      failed.push('"' + ((entry && entry.name) || pathName || '?') + '"：' + ((err && err.message) || err));
    });
  }

  /* ── ③ 收集：含「这个条目实际收上来哪些文件名」（判定要用它，不是用文件夹名）── */
  function collectEntries(items, preFiles) {
    var snap = snapshotDrop(items, preFiles);        // ★ 同步段：第一个 await 之前
    var out = [], failed = [];
    var chain = Promise.resolve();
    snap.items.forEach(function (it) {
      chain = chain.then(function () {
        if (!it.entry) return null;
        var before = out.length;
        return walkEntry(it.entry, out, failed, it.name).then(function () {
          it.found = out.length - before;
          it.names = out.slice(before).map(function (f) { return f.name; });
        });
      });
    });
    return chain.then(function () {
      return { files: out, failed: failed, snap: snap, via: out.length ? '目录项' : '' };
    });
  }

  /* ── ④ 三段兜底：目录项 → dt.files 同步快照 → 逐项 getAsFile() ────────── */
  function pickFiles(got, preFiles) {
    var files = got.files, via = got.via;
    if (!files.length && preFiles && preFiles.length) { files = preFiles; via = 'dt.files 快照'; }
    if (!files.length) {
      var alt = got.snap.items.map(function (x) { return x.file; }).filter(Boolean);
      if (alt.length) { files = alt; via = 'getAsFile()'; }
    }
    return { files: files, via: via };
  }

  /* ── ⑤ 入库：扩展名过滤 / 去重（同名同大小算重复）/ 按名排序 ────────────── */
  function addFiles(list, store, opts) {
    var okExt = (opts && opts.okExt) || OK_EXT;
    var seen = {};
    for (var i = 0; i < store.length; i++) seen[store[i].name + '|' + store[i].size] = 1;
    var addedNames = [], skippedNames = [], dupNames = [], addedBytes = 0;
    for (var k = 0; k < list.length; k++) {
      var f = list[k];
      if (!f) continue;
      if (!okExt.test(f.name || '')) { skippedNames.push(f.name || '(无名)'); continue; }
      var key = f.name + '|' + f.size;
      if (seen[key]) { dupNames.push(f.name); continue; }
      seen[key] = 1;
      store.push({ file: f, name: f.name, size: f.size });
      addedNames.push(f.name);
      addedBytes += (f.size || 0);
    }
    store.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
    return {
      added: addedNames.length,
      skipped: skippedNames.length + dupNames.length,
      addedNames: addedNames, addedBytes: addedBytes,
      skippedNames: skippedNames, dupNames: dupNames,
    };
  }

  /* ── ⑥ 结果集判据：把"过程"变成"按结果说话"的提示 ────────────────────────
   * 返回 {ok, title, lines, warn}。ok=true 表示"没有需要解释的东西"。 */
  function judgeIncoming(snap, preFiles, got, r, opts) {
    opts = opts || {};
    var fmtInt = opts.fmtInt || function (n) { return String(n); };
    var fmtSize = opts.fmtSize || function (n) { return String(n) + ' B'; };
    var dnd = opts.dnd || {};
    var addedNames = r.addedNames || [];
    var failedOf = function (nm) {
      var hit = (got.failed || []).filter(function (f) { return f.indexOf('"' + nm + '"') === 0; })[0];
      return hit ? String(hit).replace(/^"[^"]*"：/, '') : '';
    };
    var notIn = [];
    snap.items.forEach(function (it) {
      var nm = String(it.name || '(无名)');
      var mine = it.names || [];
      var gotIn = mine.filter(function (n) { return addedNames.indexOf(n) >= 0; }).length;
      if (gotIn > 0) return;                                        // ★ 有东西进来 → 一个字都不提
      if (!it.isDir && addedNames.indexOf(nm) >= 0) return;         // ★ 快照兜底那条路也算成功
      if (it.isDir) {
        if (it.found > 0) notIn.push([nm + '（文件夹）', '里面没有 Excel 文件']);
        else if (failedOf(nm)) notIn.push([nm + '（文件夹）', '目录读不出来']);
        else notIn.push([nm + '（文件夹）', '里面没读到文件']);
        return;
      }
      if ((r.dupNames || []).indexOf(nm) >= 0) { notIn.push([nm, '已经在列表里了']); return; }
      if ((r.skippedNames || []).indexOf(nm) >= 0) { notIn.push([nm, '不是 Excel 文件（只收 .xlsx / .xlsm）']); return; }
      var why = failedOf(nm);
      notIn.push([nm, why ? ('读不出来：' + why) : '没能读进来']);
    });
    /* ── 分类：把「没进来」的**理由**归类 —— 标题与补救都从分类拼出来 ──────────
     * ★ v1.0.2（2026-10-10，样例 TB 接线时指出）：v1.0.1 只修了「全是重复」一档，
     *   **同形状的「全是类型不对」没修** —— 拖 3 个 .txt 仍写「收到 3 项，但一个都没读进来」，
     *   还配一句指错方向的补救（明细行自己写着"不是 Excel 文件"）。
     *   规矩升级成一条：**标题与补救一律由"理由分类"决定，任何一处都不许只看一个计数。** */
    var kindOf = function (reason) {
      if (reason === '已经在列表里了') return 'dup';
      if (reason.indexOf('不是 Excel 文件') === 0) return 'type';
      if (reason === '里面没有 Excel 文件') return 'dirNoXlsx';
      if (reason === '目录读不出来') return 'dirFail';
      if (reason === '里面没读到文件') return 'dirNothing';
      return 'unread';
    };
    var cnt = { dup: 0, type: 0, dirNoXlsx: 0, dirFail: 0, dirNothing: 0, unread: 0 };
    notIn.forEach(function (p) { cnt[kindOf(p[1])]++; });
    var nDup = cnt.dup;
    var nBad = cnt.dirFail + cnt.dirNothing + cnt.unread;   // 「真的读不出来」那一档
    // ★ 诊断计数永远带上：区分「我的 JS 处理错了」和「事件根本没到页面」（Windows UIPI / DLP 拦拖放）
    var diag = '（拖放诊断：dragenter ' + (dnd.enter || 0) + ' · dragover ' + (dnd.over || 0)
      + ' · drop ' + (dnd.drop || 0) + '）';
    if (!notIn.length && r.added) {
      return { ok: true, title: '已加入 ' + r.added + ' 个文件（' + fmtSize(r.addedBytes) + '）', lines: [], warn: false };
    }
    /* ★ v1.0.1：**重复拖**单独说 —— 旧版只按 r.added 选标题，同一批文件再拖一次（全是重复）
     * 会写出「收到 3 项，但一个都没读进来」，而明细行写着「已经在列表里了」→ 自相矛盾。
     * 重复**不是失败**：ok = false（确实有事要说明）、warn = false（不报警），一句说明就够，不展开明细。 */
    if (notIn.length && nDup === notIn.length) {
      return r.added
        ? { ok: false, warn: false, lines: [], title: '已加入 ' + r.added + ' 个；另有 ' + fmtInt(nDup) + ' 个已经在列表里了' }
        : { ok: false, warn: false, lines: [], title: '这 ' + fmtInt(nDup) + ' 个已经在列表里了（没重复加）' };
    }
    var lines = notIn.slice(0, 8).map(function (p) { return '　' + p[0] + ' —— ' + p[1]; });
    if (notIn.length > 8) lines.push('　…… 还有 ' + (notIn.length - 8) + ' 项');
    if (!r.added) {
      var nItems = snap.nItems || snap.nFiles || 0;
      var nIn = notIn.length;
      var title;
      if (nIn && cnt.type === nIn) title = '这 ' + fmtInt(cnt.type) + ' 个都不是 Excel 文件（只收 .xlsx / .xlsm）';
      else if (nIn && cnt.dirNoXlsx === nIn) title = '拖进来的是文件夹，里面没有 Excel 文件';
      else if (nIn && nBad === nIn) title = '收到 ' + fmtInt(nItems) + ' 项，但一个都没读进来';
      else {
        var bits = [];
        if (cnt.dup) bits.push(fmtInt(cnt.dup) + ' 个已经在列表里了');
        if (cnt.type) bits.push(fmtInt(cnt.type) + ' 个不是 Excel 文件');
        if (cnt.dirNoXlsx) bits.push(fmtInt(cnt.dirNoXlsx) + ' 个文件夹里没有 Excel 文件');
        if (nBad) bits.push(fmtInt(nBad) + ' 个读不出来');
        title = '收到 ' + fmtInt(nItems) + ' 项，都没加进来' + (bits.length ? '：' + bits.join('、') : '');
      }
      // 补救语同样按理由给 —— 不再用「是不是快捷方式 / 压缩包」去猜（那对"类型不对"是指错方向的）
      var nDirAll = snap.items.filter(function (x) { return x.isDir; }).length;
      var allDirsEmpty = nDirAll && nDirAll === snap.items.length
        && snap.items.every(function (x) { return x.found === 0; });
      if (nBad) lines.push('读不出来的那些，请改用「选择文件夹」或「选择文件」按钮（它们不走拖放，永远可用）');
      if (cnt.type) lines.push('只收 .xlsx / .xlsm 文件');
      if (cnt.dirNoXlsx) lines.push('文件夹里要放 Excel 文件');
      if (allDirsEmpty) lines.push('拖进来的全是文件夹，里面的内容一个都没读出来 —— 请改用「选择文件夹」按钮（它不经过拖放，永远可用）');
      if (!snap.nItems && !snap.nFiles) lines.push('这次拖放没带文件数据 —— 请改用「选择文件夹」或「选择文件」');
      // 兜底（理论上到不了：能到这里就至少有一条明细行）—— 留着是为了"永远给一个下一步"
      if (!lines.length) lines.push('请改用「选择文件夹」或「选择文件」按钮（它们不走拖放，永远可用）');
      lines.push(diag);
      return { ok: false, title: title, lines: lines, warn: true };
    }
    lines.push(diag);
    /* ★ v1.0.3（2026-10-10，样例契约探针指出的一处漏档）：**有新增**的那一支同样不能只看一个计数 ——
     * 旧句「加入 1 个，2 个没进来」把「已经在列表里了」也算成「没进来」（与 v1.0.1 修的是同一个病，
     * 只是发生在 r.added > 0 这条分支上）。现在也按理由分类拼。 */
    var bits2 = [];
    if (nDup) bits2.push(fmtInt(nDup) + ' 个已经在列表里了');
    if (cnt.type) bits2.push(fmtInt(cnt.type) + ' 个不是 Excel 文件');
    if (cnt.dirNoXlsx) bits2.push(fmtInt(cnt.dirNoXlsx) + ' 个文件夹里没有 Excel 文件');
    if (nBad) bits2.push(fmtInt(nBad) + ' 个读不出来');
    return {
      ok: false, warn: true, lines: lines,
      title: '已加入 ' + r.added + ' 个；另有 ' + fmtInt(notIn.length) + ' 个没加进来'
        + (bits2.length ? '：' + bits2.join('、') : ''),
    };
  }

  /* ── ⑦ 拖放诊断计数 ───────────────────────────────────────────────────── */
  function makeDnd() { return { first: '', enter: 0, over: 0, leave: 0, drop: 0 }; }

  /* ── ⑧ 薄绑定：事件 → 三段兜底 → 入库 → 判据 → 回调（元素与渲染由项目给）──
   * cfg = { drop, win, fileInput, dirInput, pickFileBtn, pickDirBtn, clearBtn,
   *         okExt, dnd, fmtInt, fmtSize,
   *         onAddFiles(files) -> r,     // 项目做入库（可调 ImportKit.addFiles）
   *         onMsg(msg),                 // 项目渲染提示（title/lines/warn）
   *         renderFiles(), clearFiles() }
   */
  function bindImport(cfg) {
    var win = cfg.win || root;
    var dnd = cfg.dnd || makeDnd();
    var dragDepth = 0;
    var drop = cfg.drop;

    if (drop) drop.addEventListener('click', function () { if (cfg.fileInput) cfg.fileInput.click(); });
    if (cfg.pickFileBtn) cfg.pickFileBtn.addEventListener('click', function (e) { e.stopPropagation(); if (cfg.fileInput) cfg.fileInput.click(); });
    if (cfg.pickDirBtn) cfg.pickDirBtn.addEventListener('click', function (e) { e.stopPropagation(); if (cfg.dirInput) cfg.dirInput.click(); });
    if (cfg.fileInput) cfg.fileInput.addEventListener('change', function () {
      var r = cfg.onAddFiles(cfg.fileInput.files); cfg.fileInput.value = '';
      if (r.skipped) cfg.onMsg({ ok: false, warn: false, title: '跳过 ' + r.skipped + ' 个：',
        lines: [(r.skippedNames.concat(r.dupNames)).slice(0, 5).join('、') + '（不是 xlsx/xlsm 或已在列表里）'] });
    });
    if (cfg.dirInput) cfg.dirInput.addEventListener('change', function () {
      var scanned = cfg.dirInput.files ? cfg.dirInput.files.length : 0;
      var r = cfg.onAddFiles(cfg.dirInput.files); cfg.dirInput.value = '';
      cfg.onMsg({ ok: true, warn: false,
        title: r.added ? ('从文件夹加入 ' + r.added + ' 个' + (r.skipped ? '（另有 ' + r.skipped + ' 个不是 xlsx/xlsm 或已在列表里）' : ''))
                       : ('这个文件夹里没找到 xlsx/xlsm（共扫到 ' + scanned + ' 个文件）'),
        lines: [] });
    });
    if (cfg.clearBtn) cfg.clearBtn.addEventListener('click', function () { cfg.clearFiles(); cfg.onMsg(null); });

    win.addEventListener('dragenter', function (e) {
      e.preventDefault();
      if (!dnd.first) dnd.first = 'dragenter 到达页面';
    });
    win.addEventListener('dragover', function (e) {
      e.preventDefault(); e.stopPropagation();
      dnd.over++;
      if (dragDepth === 0) dnd.enter++;
      dragDepth++;
      if (drop) drop.classList.add('over');
      if (dragDepth === 1 && cfg.onDragHint) cfg.onDragHint();
    });
    win.addEventListener('dragleave', function (e) {
      e.preventDefault();
      dnd.leave++;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth && drop) drop.classList.remove('over');
    });
    win.addEventListener('drop', function (e) {
      e.preventDefault(); e.stopPropagation();
      dnd.drop++;
      dragDepth = 0; if (drop) drop.classList.remove('over');
      var dt = e.dataTransfer;
      if (!dt) { cfg.onMsg({ ok: false, warn: true, title: '这次拖放没带数据（dataTransfer 为空）', lines: ['请改用「选择文件夹」或「选择文件」'] }); return; }
      // ★★ 同步快照 —— 必须在任何 await 之前
      var preFiles = dt.files ? Array.prototype.slice.call(dt.files) : [];
      collectEntries(dt.items, preFiles).then(function (got) {
        var picked = pickFiles(got, preFiles);
        var r = cfg.onAddFiles(picked.files);
        try {
          console.log('拖入：items=' + got.snap.nItems + ' files=' + got.snap.nFiles
            + ' 收集到 ' + picked.files.length + '（' + (picked.via || '一级都没走通') + '）'
            + ' 加入 ' + r.added + ' 跳过 ' + r.skipped + ' 读失败 ' + got.failed.length);
          if (got.failed.length) console.warn('这些条目读不出来：', got.failed);
        } catch (err) {}
        cfg.onMsg(judgeIncoming(got.snap, preFiles, got, r,
          { fmtInt: cfg.fmtInt, fmtSize: cfg.fmtSize, dnd: dnd }));
      }).catch(function (err) {
        cfg.onMsg({ ok: false, warn: true, title: '拖入处理出错', lines: [String((err && err.message) || err)] });
      });
    });
    return dnd;
  }

  root.ImportKit = {
    VERSION: VERSION, OK_EXT: OK_EXT,
    snapshotDrop: snapshotDrop, walkEntry: walkEntry, collectEntries: collectEntries,
    pickFiles: pickFiles, addFiles: addFiles, judgeIncoming: judgeIncoming,
    makeDnd: makeDnd, bindImport: bindImport,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
