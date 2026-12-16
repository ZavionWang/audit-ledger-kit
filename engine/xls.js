/* xls.cjs — 最小 .xls（Excel 97-2003 / BIFF8）读取件
 * 为什么自己写：工具是「单文件离线 HTML」，不能引外部依赖；而 core.js 只认 OOXML（zip+XML）。
 * 范围：只取**单元格的值**（数字 / 文本 / 空），不解析公式、样式、合并区、图表 —— 对台账取数够用。
 * 结构：CFB(OLE2) 容器 → 找 Workbook 流 → 按 BOUNDSHEET 定位每个 sheet 的子流 → 逐记录取单元格。
 * 验证：与 Rust/calamine 逐格对照（见 tbmerge 的 README「.xls 支持」一节）。
 */
(function (root) {
  'use strict';

  const REC = {
    BOF: 0x0809, EOF: 0x000A, BOUNDSHEET: 0x0085, SST: 0x00FC, CONTINUE: 0x003C,
    LABELSST: 0x00FD, LABEL: 0x0204, RSTRING: 0x00D6, NUMBER: 0x0203, RK: 0x027E,
    MULRK: 0x00BD, FORMULA: 0x0006, STRING: 0x0207, BOOLERR: 0x0205,
    BLANK: 0x0201, MULBLANK: 0x00BE, DIMENSIONS: 0x0200,
  };

  /** 读 CFB 容器里的一个流（按名字） */
  function cfbReadStream(u8, want) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (u8.length < 512 || dv.getUint32(0, true) !== 0xE011CFD0 || dv.getUint32(4, true) !== 0xE11AB1A1) {
      throw new Error('不是 CFB 容器（可能不是 Excel 97-2003 的 .xls）');
    }
    const sectorShift = dv.getUint16(0x1E, true);
    const miniShift = dv.getUint16(0x20, true);
    const secSize = 1 << sectorShift;
    const miniSize = 1 << miniShift;
    const numFATSector = dv.getUint32(0x2C, true);
    const firstDirSector = dv.getUint32(0x30, true);
    const miniCutoff = dv.getUint32(0x38, true);
    const firstMiniFAT = dv.getUint32(0x3C, true);
    const numMiniFAT = dv.getUint32(0x40, true);
    const firstDIFAT = dv.getUint32(0x44, true);
    const numDIFAT = dv.getUint32(0x48, true);

    const sectorOffset = (sid) => (sid + 1) * secSize;
    const readSector = (sid) => u8.subarray(sectorOffset(sid), sectorOffset(sid) + secSize);

    // ── DIFAT → FAT 扇区号列表 ──
    const fatSectors = [];
    for (let i = 0; i < 109; i++) {
      const sid = dv.getUint32(0x4C + i * 4, true);
      if (sid === 0xFFFFFFFF) break;
      fatSectors.push(sid);
    }
    let difat = firstDIFAT;
    let guard = 0;
    while (difat !== 0xFFFFFFFF && difat !== 0xFFFFFFFE && guard++ < numDIFAT + 8) {
      const s = readSector(difat);
      const sdv = new DataView(s.buffer, s.byteOffset, s.byteLength);
      const per = secSize / 4 - 1;
      for (let i = 0; i < per; i++) {
        const sid = sdv.getUint32(i * 4, true);
        if (sid !== 0xFFFFFFFF) fatSectors.push(sid);
      }
      difat = sdv.getUint32(per * 4, true);
    }
    if (fatSectors.length < numFATSector) {
      /* 允许：有的写入器 numFATSector 记的是总数但我们已全部拿到 */
    }

    // ── FAT ──
    const fat = [];
    for (const sid of fatSectors) {
      const s = readSector(sid);
      const v = new DataView(s.buffer, s.byteOffset, s.byteLength);
      for (let i = 0; i < secSize / 4; i++) fat.push(v.getUint32(i * 4, true));
    }

    /** 顺着 FAT 链把一个流读全 */
    const readChain = (start, size) => {
      const out = new Uint8Array(size);
      let sid = start;
      let off = 0;
      let n = 0;
      while (sid !== 0xFFFFFFFE && sid !== 0xFFFFFFFF && off < size && n < fat.length + 8) {
        const s = readSector(sid);
        const take = Math.min(secSize, size - off);
        out.set(s.subarray(0, take), off);
        off += take;
        sid = fat[sid];
        n++;
      }
      return out.subarray(0, off);
    };

    // ── 目录 ──
    const dirBytes = (() => {
      const chunks = [];
      let sid = firstDirSector;
      let n = 0;
      while (sid !== 0xFFFFFFFE && sid !== 0xFFFFFFFF && n < fat.length + 8) {
        chunks.push(readSector(sid));
        sid = fat[sid];
        n++;
      }
      const total = chunks.reduce((a, c) => a + c.length, 0);
      const out = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.length; }
      return out;
    })();
    const entries = [];
    for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
      const dv2 = new DataView(dirBytes.buffer, dirBytes.byteOffset + off, 128);
      const nameLen = dv2.getUint16(0x40, true);
      let nm = '';
      for (let i = 0; i < Math.max(0, nameLen - 2); i += 2) nm += String.fromCharCode(dv2.getUint16(i, true));
      entries.push({
        name: nm,
        type: dv2.getUint8(0x42),
        start: dv2.getUint32(0x74, true),
        size: dv2.getUint32(0x78, true),
      });
    }

    // ── MiniFAT（小流）──
    const miniFAT = [];
    if (numMiniFAT > 0 && firstMiniFAT !== 0xFFFFFFFE) {
      const bytes = readChain(firstMiniFAT, numMiniFAT * secSize);
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i + 4 <= bytes.length; i += 4) miniFAT.push(v.getUint32(i, true));
    }
    const rootEntry = entries.find((e) => e.type === 5);
    const miniStream = rootEntry ? readChain(rootEntry.start, rootEntry.size) : new Uint8Array(0);
    const readMiniChain = (start, size) => {
      const out = new Uint8Array(size);
      let sid = start;
      let off = 0;
      let n = 0;
      while (sid !== 0xFFFFFFFE && sid !== 0xFFFFFFFF && off < size && n < miniFAT.length + 8) {
        const s = miniStream.subarray(sid * miniSize, sid * miniSize + miniSize);
        const take = Math.min(miniSize, size - off);
        out.set(s.subarray(0, take), off);
        off += take;
        sid = miniFAT[sid];
        n++;
      }
      return out.subarray(0, off);
    };

    const hit = entries.find((e) => e.name === want) || entries.find((e) => e.name.toLowerCase() === want.toLowerCase());
    if (!hit) {
      const names = entries.filter((e) => e.type === 2).map((e) => e.name).join(', ');
      throw new Error(`CFB 里找不到流 ${want}（只有：${names}）`);
    }
    return hit.size < miniCutoff ? readMiniChain(hit.start, hit.size) : readChain(hit.start, hit.size);
  }

  /** BIFF8 解析：字符串（含 CONTINUE 跨记录） */
  function makeStrReader(chunks) {
    // chunks: Uint8Array[]，chunks[0] 是 SST 本体，其余是 CONTINUE
    let ci = 0;
    let off = 0;
    const atEnd = () => off >= chunks[ci].length && ci < chunks.length - 1;
    // 当前恰好停在块尾（下一个字符要从下一块开始）= 字符串被 CONTINUE 截断了
    const boundary = () => off >= chunks[ci].length && ci < chunks.length - 1;
    const advance = () => { while (ci < chunks.length - 1 && off >= chunks[ci].length) { ci++; off = 0; } };
    const u8 = () => { advance(); return chunks[ci][off++]; };
    const u16 = () => u8() | (u8() << 8);
    const u32 = () => (u16() | (u16() << 16)) >>> 0;
    return { u8, u16, u32, atEnd, boundary, state: () => ({ ci, off }) };
  }

  /** 读一个 XLUnicodeString（BIFF8，长度前缀由调用方给或读 u16） */
  function readUnicodeString(rd, cch) {
    const flags = rd.u8();
    let highByte = !!(flags & 0x01);   // ⚠ 必须是 let：跨 CONTINUE 时要按新块的 grbit 改写
    const ext = !!(flags & 0x04);
    const rich = !!(flags & 0x08);
    let cRun = 0; let cbExt = 0;
    if (rich) cRun = rd.u16();
    if (ext) cbExt = rd.u32();
    let s = '';
    // ★ 跨 CONTINUE 时，新块的第 1 个字节是「剩余字符是否双字节」的 grbit 标志，
    //   不是字符数据。不处理它，SST 从断点起整段落错位（表现：文字变成乱码/错位）。
    for (let i = 0; i < cch; i++) {
      if (rd.boundary()) { highByte = !!(rd.u8() & 0x01); }
      s += String.fromCharCode(highByte ? rd.u16() : rd.u8());
    }
    for (let i = 0; i < cRun * 4; i++) rd.u8();
    for (let i = 0; i < cbExt; i++) rd.u8();
    return s;
  }

  /** 读 SST（共享字符串表） */
  function readSST(chunks) {
    const rd = makeStrReader(chunks);
    rd.u32();      // cstTotal
    const cstUnique = rd.u32();
    const out = [];
    for (let i = 0; i < cstUnique; i++) {
      const cch = rd.u16();
      out.push(readUnicodeString(rd, cch));
    }
    return out;
  }

  function rkToNumber(rk) {
    let v;
    if (rk & 0x02) {
      v = (rk >> 2) | 0;           // 有符号 30 位整数
    } else {
      const buf = new ArrayBuffer(8);
      const dv = new DataView(buf);
      dv.setUint32(0, 0, true);
      dv.setUint32(4, rk & 0xFFFFFFFC, true);
      v = dv.getFloat64(0, true);
    }
    return (rk & 0x01) ? v / 100 : v;
  }

  /** 解析整个 Workbook 流 */
  function readXls(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    // Workbook 流名：BIFF8 叫 Workbook，早期版本叫 Book
    let ws;
    try { ws = cfbReadStream(u8, 'Workbook'); } catch (e) { ws = cfbReadStream(u8, 'Book'); }
    if (!ws || !ws.length) throw new Error('.xls 里没有 Workbook/Book 流');
    const dv = new DataView(ws.buffer, ws.byteOffset, ws.byteLength);

    // ── 第一遍：全局记录（BOUNDSHEET / SST）──
    const sheets = [];
    let sst = [];
    let p = 0;
    let sstChunks = null;
    while (p + 4 <= ws.length) {
      const id = dv.getUint16(p, true);
      const len = dv.getUint16(p + 2, true);
      const data = ws.subarray(p + 4, p + 4 + len);
      if (id === REC.BOUNDSHEET) {
        const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const pos = d.getUint32(0, true);
        const kind = data[5];             // 0=工作表 2=图表
        const cch = data[6];
        const flags = data[7];
        let nm = '';
        if (!(flags & 0x01)) {
          for (let i = 0; i < cch; i++) nm += String.fromCharCode(data[8 + i]);
        } else {
          for (let i = 0; i < cch; i++) nm += String.fromCharCode(d.getUint16(8 + i * 2, true));
        }
        sheets.push({ name: nm, pos, kind });
      } else if (id === REC.SST) {
        sstChunks = [data];
        // 紧跟的 CONTINUE 归 SST
        let q = p + 4 + len;
        while (q + 4 <= ws.length) {
          const id2 = dv.getUint16(q, true);
          const len2 = dv.getUint16(q + 2, true);
          if (id2 !== REC.CONTINUE) break;
          sstChunks.push(ws.subarray(q + 4, q + 4 + len2));
          q += 4 + len2;
        }
      }
      if (id === REC.EOF && sheets.length && p > sheets[sheets.length - 1].pos) break;
      p += 4 + len;
    }
    if (sstChunks) { try { sst = readSST(sstChunks); } catch (e) { sst = []; } }

    // ── 第二遍：每个 sheet 的子流 ──
    const out = [];
    for (const sh of sheets) {
      if (sh.kind !== 0) continue;
      const rows = [];
      let maxCol = -1;
      const put = (r, c, v) => {
        if (!rows[r]) rows[r] = [];
        rows[r][c] = v;
        if (c > maxCol) maxCol = c;
      };
      let q = sh.pos;
      let guard = 0;
      while (q + 4 <= ws.length && guard++ < 2_000_000) {
        const id = dv.getUint16(q, true);
        const len = dv.getUint16(q + 2, true);
        const d = new DataView(ws.buffer, ws.byteOffset + q + 4, len);
        if (id === REC.EOF) break;
        switch (id) {
          case REC.LABELSST: {
            const r = d.getUint16(0, true), c = d.getUint16(2, true), isst = d.getUint32(6, true);
            put(r, c, sst[isst] !== undefined ? sst[isst] : null);
            break;
          }
          case REC.LABEL:
          case REC.RSTRING: {
            const r = d.getUint16(0, true), c = d.getUint16(2, true);
            const rd = makeStrReader([ws.subarray(q + 10, q + 4 + len)]);
            const cch = rd.u16();
            put(r, c, readUnicodeString(rd, cch));
            break;
          }
          case REC.NUMBER: {
            const r = d.getUint16(0, true), c = d.getUint16(2, true);
            put(r, c, d.getFloat64(6, true));
            break;
          }
          case REC.RK: {
            const r = d.getUint16(0, true), c = d.getUint16(2, true);
            put(r, c, rkToNumber(d.getUint32(6, true)));
            break;
          }
          case REC.MULRK: {
            const r = d.getUint16(0, true), cFirst = d.getUint16(2, true);
            const n = (len - 6) / 6;
            for (let i = 0; i < n; i++) put(r, cFirst + i, rkToNumber(d.getUint32(4 + i * 6 + 2, true)));
            break;
          }
          case REC.FORMULA: {
            const r = d.getUint16(0, true), c = d.getUint16(2, true);
            const b6 = d.getUint16(12, true);
            if (b6 === 0xFFFF) {
              const kind = d.getUint8(6);
              if (kind === 0x00) {                       // 字符串结果在后面的 STRING 记录
                let q2 = q + 4 + len;
                if (q2 + 4 <= ws.length && dv.getUint16(q2, true) === REC.STRING) {
                  const len2 = dv.getUint16(q2 + 2, true);
                  const rd = makeStrReader([ws.subarray(q2 + 4, q2 + 4 + len2)]);
                  const cch = rd.u16();
                  put(r, c, readUnicodeString(rd, cch));
                } else put(r, c, null);
              } else if (kind === 0x01) put(r, c, !!d.getUint8(8));
              else put(r, c, null);
            } else {
              put(r, c, d.getFloat64(6, true));
            }
            break;
          }
          case REC.BOOLERR: {
            const r = d.getUint16(0, true), c = d.getUint16(2, true);
            const isErr = d.getUint8(7);
            put(r, c, isErr ? null : !!d.getUint8(6));
            break;
          }
          default:
            break;
        }
        q += 4 + len;
      }
      // 补齐矩形
      const nRows = rows.length;
      const rect = [];
      for (let r = 0; r < nRows; r++) {
        const src = rows[r] || [];
        const row = new Array(maxCol + 1).fill(null);
        for (let c = 0; c <= maxCol; c++) if (src[c] !== undefined) row[c] = src[c];
        rect.push(row);
      }
      out.push({ name: sh.name, rows: rect });
    }
    return { sheets: out };
  }

  const API = { readXls, rkToNumber };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.TBXLS = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
