/* ============================================================
 *  管理费用序时账清洗 —— 核心库（无任何第三方依赖）
 *
 *  设计要点：
 *   1. 读 xlsx 走「流式解压 + 分块解析」，不把 157MB 的 sheet XML 整块转成字符串，
 *      浏览器与 Node 都能跑（依赖 DecompressionStream / CompressionStream）。
 *   2. 写 xlsx 自己拼 zip：文本用 inlineStr，日期按序列号 + 日期格式写回，
 *      这样不需要共享字符串表，也不丢日期类型。
 *   3. 日期识别依赖 styles.xml 的 numFmtId，不是靠猜。
 * ============================================================ */
(function (root) {
  'use strict';

  // ── CRC32（zip 需要）──────────────────────────────────────
  let CRC_TABLE = null;
  function crcTable() {
    if (CRC_TABLE) return CRC_TABLE;
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    CRC_TABLE = t;
    return t;
  }
  function crc32(u8) {
    const t = crcTable();
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = t[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // ── 小工具 ────────────────────────────────────────────────
  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8');

  function xmlUnescape(s) {
    if (s.indexOf('&') < 0) return s;
    return s
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&amp;/g, '&');
  }
  function xmlEscape(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      // 控制字符会让 Excel 打不开
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  }
  function colToIdx(ref) {
    // "AB12" -> 27（0 基）
    let n = 0;
    for (let i = 0; i < ref.length; i++) {
      const c = ref.charCodeAt(i);
      if (c < 65 || c > 90) break;
      n = n * 26 + (c - 64);
    }
    return n - 1;
  }
  function idxToCol(i) {
    let s = '', n = i + 1;
    while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
    return s;
  }

  // ── zip 读取 ──────────────────────────────────────────────
  function u16(dv, o) { return dv.getUint16(o, true); }
  function u32(dv, o) { return dv.getUint32(o, true); }

  /** 解析 zip 中央目录，返回 { 文件名: {method, offset, csize, usize} } */
  function readZipEntries(buf) {
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    // 从尾部找 EOCD
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65536); i--) {
      if (u32(dv, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip/xlsx：找不到中央目录');
    const count = u16(dv, eocd + 10);
    let p = u32(dv, eocd + 16);
    const out = {};
    for (let i = 0; i < count; i++) {
      if (u32(dv, p) !== 0x02014b50) break;
      const method = u16(dv, p + 10);
      const csize = u32(dv, p + 20);
      const usize = u32(dv, p + 24);
      const nlen = u16(dv, p + 28);
      const elen = u16(dv, p + 30);
      const clen = u16(dv, p + 32);
      const lho = u32(dv, p + 42);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      out[name] = { method, csize, usize, lho };
      p += 46 + nlen + elen + clen;
    }
    return out;
  }

  function rawEntryBytes(buf, e) {
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    const nlen = u16(dv, e.lho + 26);
    const elen = u16(dv, e.lho + 28);
    const start = e.lho + 30 + nlen + elen;
    return u8.subarray(start, start + e.csize);
  }

  async function inflateRaw(u8) {
    if (typeof DecompressionStream === 'undefined') throw new Error('当前环境不支持 DecompressionStream');
    // 零拷贝：直接把 subarray 塞进流，别过 Blob（Blob 会把上百 MB 的压缩数据再复制一份）
    const src = new ReadableStream({ start(c) { c.enqueue(u8); c.close(); } });
    const stream = src.pipeThrough(new DecompressionStream('deflate-raw'));
    const chunks = [];
    const r = stream.getReader();
    for (;;) { const { done, value } = await r.read(); if (done) break; chunks.push(value); }
    let len = 0; for (const c of chunks) len += c.length;
    const out = new Uint8Array(len);
    let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  async function readEntryText(buf, entries, name) {
    const e = entries[name];
    if (!e) return null;
    const raw = rawEntryBytes(buf, e);
    const bytes = e.method === 0 ? raw : await inflateRaw(raw);
    return dec.decode(bytes);
  }

  /** 流式：把某个入口解压后按块喂给回调（避免一次性持有几百 MB 字符串） */
  async function streamEntryText(buf, entries, name, onChunk) {
    const e = entries[name];
    if (!e) return;
    const raw = rawEntryBytes(buf, e);      // subarray，零拷贝
    const src = new ReadableStream({ start(c) { c.enqueue(raw); c.close(); } });
    const stream = e.method === 0 ? src : src.pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const td = new TextDecoder('utf-8');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk(td.decode(value, { stream: true }));
    }
    const tail = td.decode();
    if (tail) onChunk(tail);
  }

  // ── styles.xml：哪些样式是日期 ────────────────────────────
  const BUILTIN_DATE_FMT = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  function parseStyles(xml) {
    const custom = {};       // numFmtId -> formatCode
    const m = xml.match(/<numFmts[\s\S]*?<\/numFmts>/);
    if (m) {
      const re = /<numFmt[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g;
      let r;
      while ((r = re.exec(m[0]))) custom[+r[1]] = xmlUnescape(r[2]);
    }
    const xf = [];
    const cx = xml.match(/<cellXfs[\s\S]*?<\/cellXfs>/);
    if (cx) {
      const re = /<xf\b[^>]*>/g;
      let r;
      while ((r = re.exec(cx[0]))) {
        const nf = /numFmtId="(\d+)"/.exec(r[0]);
        xf.push(nf ? +nf[1] : 0);
      }
    }
    const isDateStyle = xf.map((id) => {
      if (BUILTIN_DATE_FMT.has(id)) return true;
      const code = custom[id];
      if (!code) return false;
      const c = code.replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '');
      return /[yYdD]/.test(c) || /h{1,2}:|mm?:/.test(c);
    });
    return { isDateStyle };
  }

  // ── sharedStrings.xml ─────────────────────────────────────
  function parseSharedStrings(xml) {
    const out = [];
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g;
    let m;
    while ((m = re.exec(xml))) {
      const body = m[1] || '';
      const parts = body.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g);
      if (!parts) { out.push(''); continue; }
      let s = '';
      for (const p of parts) s += xmlUnescape(p.replace(/<[^>]+>/g, ''));
      out.push(s);
    }
    return out;
  }

  // ── 流式解析 sheet ────────────────────────────────────────
  /** 逐行回调：onRow(rowIdx, cells[]) —— cells 里是 number / string / null */
  function makeSheetParser(shared, styles, onRow) {
    let carry = '';
    let rowCount = 0;
    let maxCol = 0;

    function flushRows(text, isFinal) {
      let pos = 0;
      for (;;) {
        const end = text.indexOf('</row>', pos);
        if (end < 0) break;
        const seg = text.slice(pos, end);
        pos = end + 6;
        rowCount++;
        const cells = parseRow(seg, rowCount);
        if (cells.length > maxCol) maxCol = cells.length;
        // ⚠️ 第 3 个参数是**表格真实行号**（`<row r="N">` 的 N）。第 1 个参数仍是"第几条被读到的行"
        //    （顺序计数，向后兼容）。两者只有在**中间有空行**时才不同，而空行不写 `<row>` 元素
        //    ——用顺序计数当行号会让后面所有行**整体上移**（2026-09-29 尚阳「说明」表实测：
        //     openpyxl 读 151 行、core.js 读 136 行，第 41 行起的内容整整错位 7 行）。
        const rm = /<row[^>]*\br="(\d+)"/.exec(seg);
        onRow(rowCount, cells, rm ? +rm[1] : rowCount);
      }
      carry = isFinal ? '' : text.slice(pos);
    }

    function parseRow(seg, rowIdx) {
      const cells = [];
      // 该行的列范围，用于给空单元格占位
      let spanStart = 0, spanEnd = -1;
      const spans = /<row[^>]*\bspans="(\d+):(\d+)"/.exec(seg);
      if (spans) { spanStart = +spans[1] - 1; spanEnd = +spans[2] - 1; }
      const re = /<c\b([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g;
      let m;
      while ((m = re.exec(seg))) {
        const attrs = m[1];
        const inner = m[3] || '';
        const refM = /\br="([A-Z]+)\d+"/.exec(attrs);
        const col = refM ? colToIdx(refM[1]) : cells.length;
        const tM = /\bt="([^"]+)"/.exec(attrs);
        const sM = /\bs="(\d+)"/.exec(attrs);
        const type = tM ? tM[1] : 'n';
        const styleIdx = sM ? +sM[1] : 0;

        let val = null;
        if (type === 'inlineStr') {
          const parts = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g);
          if (parts) {
            let s = '';
            for (const p of parts) s += xmlUnescape(p.replace(/<[^>]+>/g, ''));
            val = s;
          } else val = '';
        } else {
          const vM = /<v>([\s\S]*?)<\/v>/.exec(inner);
          if (vM) {
            const raw = xmlUnescape(vM[1]);
            if (type === 's') val = shared[+raw] !== undefined ? shared[+raw] : '';
            else if (type === 'str') val = raw;
            else if (type === 'b') val = raw === '1';
            else if (type === 'e') val = raw;
            else {
              const n = +raw;
              if (Number.isFinite(n)) {
                val = (styles.isDateStyle[styleIdx] && n > 0) ? { __date: n } : n;
              } else val = raw;
            }
          }
        }
        cells[col] = val;
      }
      // 补齐空洞
      const end = spanEnd >= 0 ? spanEnd : cells.length - 1;
      for (let i = spanStart; i <= end; i++) if (cells[i] === undefined) cells[i] = null;
      for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = null;
      return cells;
    }

    return {
      push(chunk) { flushRows(carry + chunk, false); },
      end() { flushRows(carry, true); },
      get rows() { return rowCount; },
      get maxCol() { return maxCol; },
    };
  }

  // ── 日期序列号 <-> 日期字符串 ─────────────────────────────
  function serialToDate(n) {
    // Excel 纪元 1899-12-30（含 1900 闰年 bug 的惯用修正）
    const ms = Math.round((n - 25569) * 86400000);
    const d = new Date(ms);
    return d;
  }
  function pad(n, w) { return String(n).padStart(w, '0'); }
  function fmtDate(serial) {
    const d = serialToDate(serial);
    if (isNaN(d.getTime())) return String(serial);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
  }
  function fmtDateTime(serial) {
    const d = serialToDate(serial);
    if (isNaN(d.getTime())) return String(serial);
    return fmtDate(serial) + ` ${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`;
  }
  /** 任意单元格值 -> 用于规则判断的字符串 */
  function cellStr(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return String(v);
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (v.__date !== undefined) return v.__date % 1 === 0 ? fmtDate(v.__date) : fmtDateTime(v.__date);
    return String(v);
  }
  function cellNum(v) {
    if (typeof v === 'number') return v;
    if (v && v.__date !== undefined) return v.__date;
    if (typeof v === 'string') { const n = parseFloat(v.replace(/,/g, '')); return Number.isFinite(n) ? n : NaN; }
    return NaN;
  }

  // ── 工作表清单与选表策略 ──────────────────────────────────
  /**
   * 解析工作簿里的工作表清单。
   * ⚠️ 一个工作簿里常有多个表、而且前面几张是隐藏的「原始数据」。直接拿第一张会读错表。
   */
  async function parseSheetList(buf, entries, wbXml) {
    if (!wbXml) return { sheets: [], activeTab: 0 };
    const relsXml = await readEntryText(buf, entries, 'xl/_rels/workbook.xml.rels');
    const rels = {};
    if (relsXml) {
      // ⚠️ 属性顺序不固定：Excel 写 Id 在前，openpyxl 写 Id 在最后（Type/Target/Id）。
      //    所以逐个 <Relationship> 标签独立取属性，不能用一个「Id 必须早于 Target」的组合正则
      //    ——否则 openpyxl 生成的工作簿 rels 全空 → 一张表都读不出来（2026 实测）。
      const re = /<Relationship\b[^>]*>/g;
      let m;
      while ((m = re.exec(relsXml))) {
        const tag = m[0];
        if (/TargetMode="External"/i.test(tag)) continue;   // 外链（超链接）不是部件
        const id = /\bId="([^"]+)"/.exec(tag);
        const tg = /\bTarget="([^"]+)"/.exec(tag);
        if (id && tg) rels[id[1]] = tg[1];
      }
    }
    const atM = /<workbookView[^>]*\bactiveTab="(\d+)"/.exec(wbXml);
    const activeTab = atM ? +atM[1] : 0;
    const sheets = [];
    const sre = /<sheet\b[^>]*\/?>/g;      // \b 避免误吃 <sheets> / <sheetPr>
    let sm;
    while ((sm = sre.exec(wbXml))) {
      const nm = /name="([^"]*)"/.exec(sm[0]);
      const id = /r:id="([^"]+)"/.exec(sm[0]);
      const st = /state="([^"]*)"/.exec(sm[0]);
      if (!id || !rels[id[1]]) continue;
      const t = rels[id[1]];
      const path = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '');
      // ⚠️ state 有三种取值：visible / hidden / veryHidden，而且 Excel 对可见表**不写** state，
      //    openpyxl 却会显式写 state="visible"。不能把原值直接当真值用（'visible' 也是真），
      //    否则可见表被全部标成隐藏、选表策略失效。
      const hidden = st && /hidden/i.test(st[1]) ? 'hidden' : '';
      sheets.push({ name: nm ? xmlUnescape(nm[1]) : '', hidden, path });
    }
    return { sheets, activeTab };
  }

  /** 选表策略：指定名字优先 → 可见表里优先 activeTab 那张 → 退到第一张可见表 → 最后才退到第一张 */
  function pickSheetIndex(sheets, activeTab, wantName) {
    if (!sheets.length) return -1;
    if (wantName) { const i = sheets.findIndex((s) => s.name === wantName); if (i >= 0) return i; }
    const at = sheets[activeTab];
    if (at && !at.hidden) return activeTab;
    const firstVisible = sheets.findIndex((s) => !s.hidden);
    if (firstVisible >= 0) return firstVisible;
    return 0;
  }

  /** 只列工作表清单、不解析数据（很快）。UI 用它在大表读完之前先让用户确认读哪一张。 */
  async function listSheets(buf) {
    const entries = readZipEntries(buf);
    const wbXml = await readEntryText(buf, entries, 'xl/workbook.xml');
    const r = await parseSheetList(buf, entries, wbXml);
    return {
      activeTab: r.activeTab,
      sheets: r.sheets.map((s, i) => ({ index: i, name: s.name, hidden: !!s.hidden, path: s.path })),
      defaultIndex: pickSheetIndex(r.sheets, r.activeTab, ''),
    };
  }

  // ── 读整张表 ──────────────────────────────────────────────
  /**
   * 读取 xlsx 的指定工作表（不指定则按 pickSheetIndex 智能选）。
   * 返回 { rows: [[...]], headers: [...], sheetName, sheetIndex, sheetCount, sheetHidden, isDateStyle }
   * rows[0] 是表头。
   */
  async function readWorkbook(buf, opts) {
    opts = opts || {};
    const entries = readZipEntries(buf);
    const wbXml = await readEntryText(buf, entries, 'xl/workbook.xml');
    let target = 'xl/worksheets/sheet1.xml';
    let sheetTitle = '';
    let sheetIndex = -1, sheetCount = 0, sheetHidden = false;
    const sheetList = await parseSheetList(buf, entries, wbXml);
    if (sheetList.sheets.length) {
      sheetCount = sheetList.sheets.length;
      const idx = pickSheetIndex(sheetList.sheets, sheetList.activeTab, opts.sheetName || '');
      if (idx >= 0) {
        target = sheetList.sheets[idx].path;
        sheetTitle = sheetList.sheets[idx].name;
        sheetHidden = !!sheetList.sheets[idx].hidden;
        sheetIndex = idx;
      }
    }
    const stylesXml = await readEntryText(buf, entries, 'xl/styles.xml');
    const styles = stylesXml ? parseStyles(stylesXml) : { isDateStyle: [] };
    const ssXml = await readEntryText(buf, entries, 'xl/sharedStrings.xml');
    const shared = ssXml ? parseSharedStrings(ssXml) : [];

    const rows = [];
    // ⚠️ 按**真实行号**落位并补空行：rows[i] 就是表格第 i+1 行。
    //    否则中间有空行时，行号会整体上移，而审计师是按行号定位的（也影响「说明」表按行切分）。
    const parser = makeSheetParser(shared, styles, (idx, cells, rowNo) => {
      const r = (rowNo || idx) - 1;
      while (rows.length < r) rows.push([]);
      rows[r] = cells;
    });
    await streamEntryText(buf, entries, target, (chunk) => parser.push(chunk));
    parser.end();

    const headers = (rows[0] || []).map(cellStr);
    return { rows, headers, sheetName: sheetTitle || target.replace(/^.*\//, '').replace(/\.xml$/, ''),
      sheetPath: target, sheetIndex, sheetCount, sheetHidden, isDateStyle: styles.isDateStyle };
  }

  // ── 写 xlsx（自建 zip）────────────────────────────────────
  /**
   * 边编码边压缩边算 CRC，避免把 150MB 的 sheet XML 整块 join 成字符串再转字节
   * （那样峰值内存会飙到 2GB 以上，浏览器受不了）。
   * @param {Iterable<string>} chunks 迭代器，逐块吐 XML 文本
   */
  async function deflateChunks(chunks) {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const parts = [];
    const pump = (async () => {
      for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); }
    })();
    const t = crcTable();
    let usize = 0, crc = 0xffffffff;
    for (const s of chunks) {
      const b = enc.encode(s);
      usize += b.length;
      for (let i = 0; i < b.length; i++) crc = t[(crc ^ b[i]) & 0xff] ^ (crc >>> 8);
      await writer.write(b);
    }
    await writer.close();
    await pump;
    let len = 0; for (const c of parts) len += c.length;
    const data = new Uint8Array(len);
    let o = 0; for (const c of parts) { data.set(c, o); o += c.length; }
    return { data, usize, crc: (crc ^ 0xffffffff) >>> 0 };
  }

  /** 把一串小片段攒到 ~512KB 再交给压缩流，避免百万次 await */
  function makeBatcher() {
    let buf = [];
    let len = 0;
    const LIMIT = 512 * 1024;
    return {
      push(s) { buf.push(s); len += s.length; return len >= LIMIT ? this.flush() : null; },
      flush() { if (!len) return null; const s = buf.join(''); buf = []; len = 0; return s; },
    };
  }

  function zipStore(files) {
    // files: [{name, data:Uint8Array, usize, crc}]  （已压缩）
    const parts = [];
    const central = [];
    let offset = 0;
    const dt = new Date();
    const dosTime = ((dt.getHours() << 11) | (dt.getMinutes() << 5) | (dt.getSeconds() / 2)) & 0xffff;
    const dosDate = (((dt.getFullYear() - 1980) << 9) | ((dt.getMonth() + 1) << 5) | dt.getDate()) & 0xffff;
    for (const f of files) {
      const nameBytes = enc.encode(f.name);
      const lh = new Uint8Array(30 + nameBytes.length);
      const dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 0x0800, true);   // UTF-8 文件名
      dv.setUint16(8, 8, true);        // deflate
      dv.setUint16(10, dosTime, true);
      dv.setUint16(12, dosDate, true);
      dv.setUint32(14, f.crc, true);
      dv.setUint32(18, f.data.length, true);
      dv.setUint32(22, f.usize, true);
      dv.setUint16(26, nameBytes.length, true);
      lh.set(nameBytes, 30);
      parts.push(lh, f.data);
      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 8, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, f.crc, true);
      cv.setUint32(20, f.data.length, true);
      cv.setUint32(24, f.usize, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      central.push(ch);
      offset += lh.length + f.data.length;
    }
    let csize = 0; for (const c of central) csize += c.length;
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, csize, true);
    ev.setUint32(16, offset, true);
    const total = offset + csize + 22;
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    for (const c of central) { out.set(c, o); o += c.length; }
    out.set(eocd, o);
    return out;
  }

  /**
   * 把二维数组写成 xlsx。
   * sheets: [{ name, cols:[{name,kind}], rows:[[...]] }]
   */
  async function writeXlsx(sheets) {
    // —— 先把小的固定部件写好 ——
    const small = [];
    let overrides = '';
    sheets.forEach((s, i) => {
      overrides += `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
    });
    small.push({
      name: '[Content_Types].xml',
      text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${overrides}</Types>`,
    });
    small.push({
      name: '_rels/.rels',
      text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    });
    let sheetTags = '';
    sheets.forEach((s, i) => { sheetTags += `<sheet name="${xmlEscape(s.name || 'Sheet' + (i + 1))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`; });
    small.push({
      name: 'xl/workbook.xml',
      text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags}</sheets></workbook>`,
    });
    small.push({
      name: 'xl/_rels/workbook.xml.rels',
      text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    });
    // styles：0=常规 1=千分位小数(#,##0.00) 2=日期(mm-dd-yy) 3=整数千分位(#,##0)
    //   3 是 2026-09-29 加的：原先所有数值列都用样式 1，于是「总账行」「凭证内行数」这种
    //   整数在 Excel 里显示成 `3.00` —— 样例使用者实测报的就是这一类（会计科目被写成数值同理）。
    small.push({
      name: 'xl/styles.xml',
      text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="10"/><name val="Arial"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    });

    const zipped = [];
    for (const f of small) {
      const r = await deflateChunks([f.text]);
      zipped.push({ name: f.name, ...r });
    }

    // —— 大表逐块生成 + 流式压缩 ——
    for (let si = 0; si < sheets.length; si++) {
      const s = sheets[si];
      const nb = s.cols.length;
      const chunks = (function* () {
        const b = makeBatcher();
        yield `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`;
        const hdrRows = s.noHeader ? 0 : 1;   // 「说明」这类表没有表头行，第 1 行就是内容
        let f = null;
        if (!s.noHeader) {
          const hdr = ['<row r="1">'];
          for (let ci = 0; ci < nb; ci++) {
            hdr.push(`<c r="${idxToCol(ci)}1" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(s.cols[ci].name)}</t></is></c>`);
          }
          hdr.push('</row>');
          f = b.push(hdr.join(''));
          if (f) yield f;
        }
        for (let r = 0; r < s.rows.length; r++) {
          const row = s.rows[r];
          const rn = r + 1 + hdrRows;
          const seg = [`<row r="${rn}">`];
          for (let ci = 0; ci < nb; ci++) {
            const v = row[ci];
            if (v === null || v === undefined || v === '') continue;
            const ref = idxToCol(ci) + rn;
            const kind = s.cols[ci].kind;
            if (kind === 'date') {
              const serial = (v && typeof v === 'object' && v.__date !== undefined) ? v.__date
                : (typeof v === 'number' ? v : NaN);
              if (!Number.isFinite(serial)) continue;
              seg.push(`<c r="${ref}" s="2"><v>${serial}</v></c>`);
            } else if (kind === 'number' || kind === 'int') {
              const n = (v && typeof v === 'object' && v.__date !== undefined) ? v.__date
                : (typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, '')));
              // 'int' 用样式 3（#,##0，不带小数）—— 总账行 / 凭证内行数这类整数，
              // 用样式 1 会在 Excel 里显示成 `3.00`（2026-09-29 加）
              const st = kind === 'int' ? 3 : 1;
              if (Number.isFinite(n)) seg.push(`<c r="${ref}" s="${st}"><v>${n}</v></c>`);
              else seg.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(String(v))}</t></is></c>`);
            } else {
              // ★ 文本列也要认得 {__date} —— scanSheet 读出来的日期单元格就是这个形状，
              //   直接 String(v) 会写出字面量 "[object Object]"，而且**不报任何错**
              //   （2026-09-28 实测：样例 4 个日期列、样例 C_凭证日期/C_过账日期 全中招）。
              const txt = (v && typeof v === 'object' && v.__date !== undefined)
                ? (v.__date % 1 === 0 ? fmtDate(v.__date) : fmtDateTime(v.__date))
                : String(v);
              seg.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(txt)}</t></is></c>`);
            }
          }
          seg.push('</row>');
          f = b.push(seg.join(''));
          if (f) yield f;
        }
        f = b.flush();
        if (f) yield f;
        yield '</sheetData></worksheet>';
      })();
      const r = await deflateChunks(chunks);
      zipped.push({ name: `xl/worksheets/sheet${si + 1}.xml`, ...r });
    }
    return zipStore(zipped);
  }

  // ══════════════════════════════════════════════════════════
  //  流式按列扫描 —— 2026-09-22 样例项目新增
  //
  //  【只增不改】以上 readWorkbook / makeSheetParser / writeXlsx 等一个字节没动。
  //
  //  为什么需要它：
  //    readWorkbook 把整张表建成二维数组（27 万行 × 16 列约 550MB），而且每行按
  //    spans 补齐空单元格。样例 C 类是 99 列，光补齐就硬造出 1,050 万个数组元素。
  //
  //  为什么快：
  //    不遍历整行的每个 <c>，而是用 indexOf('<c r="U') 直接跳到目标列。
  //    实测「样例 示例文件，106,361 行 × 99 列」：
  //        摸底 4 列 5.93s   vs   readWorkbook 全量 19.75s
  //    数字来源与完整对比见项目的历史实测记录
  //
  //  ⚠️ 依赖单元格带 r="XX" 属性（Excel / WPS 都写）。整行都没有 r= 时自动退化为
  //     按出现顺序定位，并计入返回值的 misses / positional 计数，调用方可据此判断。
  // ══════════════════════════════════════════════════════════

  /** 该行出现过的最大列号：优先读 spans，否则扫 r= 取最大 */
  function maxColOfRow(seg) {
    const sp = /<row[^>]*\bspans="\d+:(\d+)"/.exec(seg);
    if (sp) return +sp[1] - 1;
    let max = -1;
    const re = /<c\b[^>]*\br="([A-Z]+)\d+"/g;
    let m;
    while ((m = re.exec(seg))) { const c = colToIdx(m[1]); if (c > max) max = c; }
    return max < 0 ? 0 : max;
  }

  /** 找下一个 <c 标签的位置（<c 后面必须是空格 / '>' / '/'，避免匹配 <cols 之类） */
  function nextCellTag(seg, from) {
    let i = from;
    for (;;) {
      i = seg.indexOf('<c', i);
      if (i < 0) return -1;
      const ch = seg.charCodeAt(i + 2);
      if (ch === 32 || ch === 62 || ch === 47) return i;
      i += 2;
    }
  }

  /**
   * 按列定位的行解析器。
   * 与 makeSheetParser 的区别：只解析指定的列，且绝不补齐空单元格。
   */
  function makeTargetedRowParser(shared, isDateStyle) {
    /** cols -> [{pat:'<c r="U', slot:0}, ...] */
    function buildProbes(cols) {
      const out = new Array(cols.length);
      for (let i = 0; i < cols.length; i++) out[i] = { pat: '<c r="' + idxToCol(cols[i]), slot: i };
      return out;
    }

    function parseCell(seg, tagStart, gt, close) {
      const inner = seg.slice(gt + 1, close);
      let type = 'n';
      const tq = seg.indexOf('t="', tagStart);
      if (tq >= 0 && tq < gt) type = seg.slice(tq + 3, seg.indexOf('"', tq + 3));
      if (type === 'inlineStr') {
        const t1 = inner.indexOf('<t');
        if (t1 < 0) return '';
        const tgt = inner.indexOf('>', t1);
        const t2 = inner.indexOf('</t>', tgt);
        return xmlUnescape(inner.slice(tgt + 1, t2));
      }
      const v1 = inner.indexOf('<v>');
      if (v1 < 0) return null;
      const v2 = inner.indexOf('</v>', v1);
      const raw = xmlUnescape(inner.slice(v1 + 3, v2));
      if (type === 's') return shared[+raw] !== undefined ? shared[+raw] : '';
      if (type === 'str') return raw;
      if (type === 'b') return raw === '1';
      if (type === 'e') return raw;
      const n = +raw;
      if (!Number.isFinite(n)) return raw;
      let si = 0;
      const sq = seg.indexOf('s="', tagStart);
      if (sq >= 0 && sq < gt) si = +seg.slice(sq + 3, seg.indexOf('"', sq + 3));
      return (isDateStyle[si] && n > 0) ? { __date: n } : n;
    }

    /**
     * 用 probes 解析一行。返回数组长度 = probes.length，out[i] 对应 probes[i] 那一列。
     * 值为 null 表示该列在本行不存在（空单元格被 Excel 省略，属正常）。
     */
    function parseRow(seg, probes) {
      const out = new Array(probes.length).fill(null);
      for (let i = 0; i < probes.length; i++) {
        const pr = probes[i];
        let from = 0;
        for (;;) {
          const q = seg.indexOf(pr.pat, from);
          if (q < 0) break;
          const after = q + pr.pat.length;
          const ch = seg.charCodeAt(after);
          if (ch >= 48 && ch <= 57) {          // ★ 后面必须是数字：排除 r="C 误命中 r="CU2"
            const gt = seg.indexOf('>', after);
            if (gt < 0) break;
            if (seg.charCodeAt(gt - 1) !== 47) {   // 非自闭合
              const close = seg.indexOf('</c>', gt);
              if (close >= 0) out[pr.slot] = parseCell(seg, q, gt, close);
            }
            break;
          }
          from = after;                         // 被后面的字母挡住，继续往后找
        }
      }
      return out;
    }

    /** 兜底：整行没有 r= 时，按单元格出现顺序定位（下标即列号） */
    function parseRowPositional(seg) {
      const cells = [];
      let p = 0, seq = 0;
      for (;;) {
        const c = nextCellTag(seg, p);
        if (c < 0) break;
        const gt = seg.indexOf('>', c);
        if (gt < 0) break;
        if (seg.charCodeAt(gt - 1) === 47) { cells[seq++] = null; p = gt + 1; continue; }
        const close = seg.indexOf('</c>', gt);
        if (close < 0) break;
        cells[seq++] = parseCell(seg, c, gt, close);
        p = close + 4;
      }
      return cells;
    }

    /** 把整行解出来（用于前几行探表头）：列号 0..maxCol 全给 */
    function parseRowAll(seg) {
      if (seg.indexOf('<c r="') < 0) return parseRowPositional(seg);
      const cols = [];
      const max = maxColOfRow(seg);
      for (let i = 0; i <= max; i++) cols.push(i);
      return parseRow(seg, buildProbes(cols));
    }

    return { buildProbes, parseRow, parseRowAll, parseRowPositional };
  }

  /**
   * 流式扫描工作表：逐行回调，只解析 cols 指定的列，不建全表数组。
   *
   * @param {ArrayBuffer} buf
   * @param {Object} opts
   *   opts.sheetName  指定工作表名（省略则按 pickSheetIndex 智能选表）
   *   opts.headRows   前 N 行完整解析并回调给 head 解析（默认 10），用于探表头
   *   opts.cols       要解析的列索引数组（0 基）；也可传函数 (head) => cols，
   *                   在读完 headRows 后调用——这样一次扫描就能先看表头再决定列
   *   opts.onRow      (rowIndex, cells, seg, api) => void
   *                   cells[i] 对应 cols[i]；seg 是该行 XML 原文；
   *                   api = { buildProbes, parseRow, parseWith } —— 扫描期间就能用来做二阶解析
   *                   （吐行趟要在扫描过程中解命中行的全部列，等不到 scanSheet 返回）
   * @returns {Promise<Object>} { rows, head, headers, sheetName, sheetIndex, sheetCount,
   *                              sheetHidden, isDateStyle, positional, parseRowWith }
   *          parseRowWith(seg, cols) 可对同一行做二阶解析（换一组列再解一次）
   */
  async function scanSheet(buf, opts) {
    opts = opts || {};
    const headRows = opts.headRows === undefined ? 10 : opts.headRows;
    const entries = readZipEntries(buf);
    const wbXml = await readEntryText(buf, entries, 'xl/workbook.xml');
    let target = 'xl/worksheets/sheet1.xml';
    let sheetTitle = '', sheetIndex = -1, sheetCount = 0, sheetHidden = false;
    const sheetList = await parseSheetList(buf, entries, wbXml);
    if (sheetList.sheets.length) {
      sheetCount = sheetList.sheets.length;
      const idx = pickSheetIndex(sheetList.sheets, sheetList.activeTab, opts.sheetName || '');
      if (idx >= 0) {
        target = sheetList.sheets[idx].path;
        sheetTitle = sheetList.sheets[idx].name;
        sheetHidden = !!sheetList.sheets[idx].hidden;
        sheetIndex = idx;
      }
    }
    const stylesXml = await readEntryText(buf, entries, 'xl/styles.xml');
    const styles = stylesXml ? parseStyles(stylesXml) : { isDateStyle: [] };
    const ssXml = await readEntryText(buf, entries, 'xl/sharedStrings.xml');
    const shared = ssXml ? parseSharedStrings(ssXml) : [];

    const rp = makeTargetedRowParser(shared, styles.isDateStyle);
    // 扫描期间就要交给调用方用：吐行趟需要对「命中的行」做二阶解析，
    // 而那时候 scanSheet 还没返回，等不到返回值里的方法。
    const api = {
      buildProbes(c) { return rp.buildProbes(c); },
      parseRow(seg, probes) { return rp.parseRow(seg, probes); },
      parseWith(seg, c) { return rp.parseRow(seg, rp.buildProbes(c)); },
      isDateStyle: styles.isDateStyle,
    };
    const head = [];
    const headNos = [];   // ★ 2026-11-10：head 是"压缩数组"（只含 XML 里真实存在的 <row>），
                          //   中间的空行在 XML 里没有元素 ⇒ head 下标 ≠ 文件行号。
                          //   样例序时账实测 <row r> 序列是 [1,3,4,5,…]（R2 不存在），
                          //   表头在 head 下标 1、文件行号 3。凡向人显示"第 N 行"必须写清是哪种。
    let cols = null, probes = null, rowCount = 0, dataRows = 0, positional = 0;

    function resolveCols() {
      if (probes || !opts.cols) return;
      let c = opts.cols;
      if (typeof c === 'function') c = c(head);
      if (c && c.length) { cols = c.slice(); probes = rp.buildProbes(cols); }
    }

    function realRowNo(seg) {
      const m = /<row[^>]*\br="(\d+)"/.exec(seg);
      return m ? +m[1] : rowCount;
    }

    function handleRow(seg) {
      rowCount++;
      if (head.length < headRows) { head.push(rp.parseRowAll(seg)); headNos.push(realRowNo(seg)); return; }
      if (!probes) {
        if (head.length === headRows) resolveCols();
        if (!probes) return;                       // 没指定列，那就只收 head
      }
      if (seg.indexOf('<c r="') < 0) positional++;
      dataRows++;
      if (opts.onRow) opts.onRow(rowCount, rp.parseRow(seg, probes), seg, api);
    }

    let carry = '';
    await streamEntryText(buf, entries, target, (chunk) => {
      const text = carry + chunk;
      let pos = 0;
      for (;;) {
        const end = text.indexOf('</row>', pos);
        if (end < 0) break;
        const seg = text.slice(pos, end);
        pos = end + 6;
        handleRow(seg);
      }
      carry = text.slice(pos);
    });
    if (carry) {
      let pos = 0;
      for (;;) {
        const end = carry.indexOf('</row>', pos);
        if (end < 0) break;
        handleRow(carry.slice(pos, end));
        pos = end + 6;
      }
    }
    if (head.length === headRows) resolveCols();
    if (head.length < headRows) resolveCols();

    const headers = (head[0] || []).map(cellStr);
    return {
      rows: rowCount, head, headNos, headers,
      sheetName: sheetTitle || target.replace(/^.*\//, '').replace(/\.xml$/, ''),
      sheetPath: target, sheetIndex, sheetCount, sheetHidden,
      isDateStyle: styles.isDateStyle,
      dataRows, positional,
      api,       // { buildProbes, parseRow, parseWith, isDateStyle }
      parseRowWith(seg, c) { return rp.parseRow(seg, rp.buildProbes(c)); },  // 便捷写法：每次都重建 probes，循环里请改用 api
    };
  }

  root.GLCore = {
    readZipEntries, readWorkbook, writeXlsx, listSheets, pickSheetIndex,
    parseStyles, parseSharedStrings, makeSheetParser, scanSheet, makeTargetedRowParser,
    cellStr, cellNum, fmtDate, fmtDateTime, xmlEscape, xmlUnescape,
    colToIdx, idxToCol, crc32, maxColOfRow,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
