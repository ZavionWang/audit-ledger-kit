# engine · 公开版兼容层（抽件）

> 从 `../audit-ledger-kit.html` 的内嵌脚本中**原样抽出**的引擎层（已脱敏；不含界面 / 皮肤 / 单文件壳）。
> 都是纯 JS，无 npm 依赖。浏览器里直接按顺序 `<script>` 内联；在 Node 里可用 `vm` 加载。

## 文件与加载顺序

**TB（科目余额表）链**

1. `core.js` — xlsx 读写（挂 `GLCore`；提供 `str/num/...`）
2. `xls.js` — `.xls` BIFF8 读取（挂 `TBXLS`）
3. `tb-maps.js` — 8 套 TB 映射 + `EXPECT`（挂 `TBMAPS`）
4. `tb-engine.js` — `detectMap` / `parseSheet` / `mergeInputs` 等（挂 `TBEngine`）
5. `import-kit.js` — 可选：拖放 / 多选 / 文件夹（挂 `ImportKit`）

**JE（序时账 / 分录）链**

1. `core.js`
2. `xls.js`
3. `column-alias.js` — 列别名（挂 `ColumnAlias`；必须先于 rules）
4. `rules.js` — 格式 / 标题行 / 金额解析（挂 `GLRules`）
5. `je-engine.js` — 抽取引擎（挂 `GLX`）
6. `je-export.js` — 导出层（挂 `GLXOut`）
7. `import-kit.js` — 可选

> 顺序不能变：`core.js` 必须先于一切；`column-alias.js` 必须先于 `rules.js`；`tb-maps.js` 在 `tb-engine.js` 前。

## 最小示例（Node vm，验证识别）

```js
const vm = require('vm'), fs = require('fs');
const ctx = vm.createContext({ console, TextEncoder, TextDecoder, Uint8Array, Uint16Array,
  Uint32Array, Int8Array, Int16Array, Int32Array, ArrayBuffer, DataView, atob, btoa, URL,
  Blob, crypto, DecompressionStream, setTimeout, clearTimeout });
for (const f of ['core.js','xls.js','tb-maps.js','tb-engine.js'])
  vm.runInContext(fs.readFileSync('engine/' + f, 'utf8'), ctx);

const rows = /* 读出来的二维数组（可来自 xlsx / openpyxl 导出的 JSON） */;
const hit = ctx.TBEngine.detectMap(rows, ctx.TBMAPS.MAPS).find(c => c.ok);
console.log(hit && hit.map.id);     // e.g. 'cn_standard_2row'
```

JE 识别：

```js
for (const f of ['core.js','xls.js','column-alias.js','rules.js']) vm.runInContext(...);
const r = ctx.GLRules.detectFormat(headerRow);   // r.format === 'A' ...
```

## 导出名（加载后）

| 全局 | 来自 |
|---|---|
| `GLCore` | `core.js` |
| `TBXLS` | `xls.js` |
| `ColumnAlias` | `column-alias.js` |
| `GLRules` | `rules.js` |
| `TBMAPS` | `tb-maps.js` |
| `TBEngine` | `tb-engine.js` |
| `GLX` | `je-engine.js` |
| `GLXOut` | `je-export.js` |
| `ImportKit` | `import-kit.js` |

## 已验证

- 9 个文件 `node --check` 全过
- 用抽出的引擎识别 `examples/data/` 的 3 份合成样例：
  - S01 → `TBEngine.detectMap` ``ok=true, cn_standard_2row``（10 个必需列命中）
  - S02 → `ok=true, en_net_only`（3 个命中）
  - S03 → `GLRules.detectFormat` → `format="A"`（4 个命中）

## 边界

- 只抽了引擎层；界面逻辑（`glx-app` / `glx-tb-app`）仍在单文件 HTML 内，不在 `engine/`。
- 这些脚本里的注释仍保留历史实测记录（已统一去掉客户名，改为「样例」）；数字是当时的真实件回归口径。
- 公开版与内部版的差异只在「命名/脱敏/展示」；不要用 `engine/` 反推内部版本的全部 UI 行为。
