/* 通用 TB 合并 · 规则层（谁家哪一列叫什么、表头在第几行、怎么认公司名）
 * 引擎在 engine.cjs，不含任何项目专属规则。
 *
 * 2026-11-02：以样例 TB 为基线扩成**通用工具**（使用者定：一份、跨项目）。
 *   ① 样例 3 条（用友式两行表头 / 英文酒店 / 借款TB 几百家）—— 原有，逐字保留
 *   ② 样例 净额式 余额表（真实 sheet 名就叫「余额表」；第 1 个 sheet 是「帮助」页）
 *   ③ 样例 SAP 式（第二本位币 / 本位币 两版；公司名在列里，不在文件名里）
 *   ④ 认不出来的格式不再硬失败：engine 会按表头猜一份「通用映射」并在界面标出来
 *
 * ⚠️ companyRe 要**最长匹配到日期之前**，不能贪婪吃进日期。
 *    样例文件名：「某公司20251231_余额表.xlsm」
 */
'use strict';

const MAPS = [
  {
    id: 'cn_standard_2row',
    label: '中文标准双行表头（用友/金蝶式）',
    companyRe: /^[A-Za-z0-9]+(.+?)_(?:\d+-\d+)?TB_/,
    headerStart: 0, headerRows: 2, dataStart: 2,
    code: '科目代码', name: '科目名称', auxIdx: [2, 3],
    totalExactRe: null,
    groups: {
      年初余额: { borrow: '年初余额_借方', credit: '年初余额_贷方' },
      本期发生额: { borrow: '本期发生额_借方', credit: '本期发生额_贷方' },
      本年累计: { borrow: '本年累计_借方', credit: '本年累计_贷方' },
      期末余额: { borrow: '期末余额_借方', credit: '期末余额_贷方' },
    },
  },
  {
    id: 'en_net_only',
    label: '英文净额式（单行表头，只有净额）',
    companyRe: /^[A-Za-z0-9]+_(.+?)_TB_/,
    headerStart: 1, headerRows: 1, dataStart: 2,   // 第 1 行是标题 Local Trial Balance
    code: 'Account', name: null, nameIdx: 6, auxIdx: [0, 1, 2, 3, 4],
    totalExactRe: /^(total|subtotal|grand total)\b/i,
    groups: {
      本期发生额: { net: 'PD Activity' },
      期末余额: { net: 'LTD Balance' },
    },
  },
  {
    id: 'multi_entity_loan',
    label: '多主体借款明细式（单行表头，一表多主体）',
    companyRe: null,
    companyCol: '公司全名',
    headerStart: 0, headerRows: 1, dataStart: 1,
    code: '科目号', name: '总账科目长文本',
    auxNames: ['银行账号', '借据号', '借据名称', '所属合同编码', '所属合同名称', '借据版本', '合同编号', '原币'],
    totalExactRe: null,
    groups: {
      年初余额: { net: '年初余额(本币)' },
      本期发生额: { borrow: '本期借方发生额(本币)', credit: '本期贷方发生额(本币)' },
      本年累计: { borrow: '本年累计借方发生额(本币)', credit: '本年累计贷方发生额(本币)' },
      期末余额: { net: '本期期末余额(本币)' },
    },
  },

  /* ── ② 样例 · 净额式 余额表（2026-11-02 新增）─────────────────────────────
   * 实测表头（在名为「余额表」的 sheet 上；book 的第 1 个 sheet 是「帮助」）：
   *   科目编号 | 科目名称 | 期初借方(贷方余额为负) | 本期发生借方 | 本期发生贷方 |
   *   期末借方(贷方余额为负) | 余额表借贷差额 | 本期发生借方与序时账差额 | 本期发生贷方与序时账差额
   * 口径要点：
   *   · 期初 / 期末 都是「借正贷负」的**带符号净额**（用 net，不做借/贷分列）
   *   · 本期发生借/贷 是**两个非负列**（借+贷 并存 → engine 的 detectSign 判 minus，净额=借−贷）
   *   · 没有「年初余额」列：期初即视为年初（该账套导出即 1-1 至 12-31）
   *   · 科目名称里带编码前缀（`1002\银行存款`），保持原样：逐行可与源表对照
   *   · 源表自带「余额表借贷差额」列；本工具仍按行独立自洽复核一遍
   */
  {
    id: 'net_debit_positive',
    label: '借正贷负净额式（期初/期末为净额）',
    // 日期位数**不可靠**：18 份里有 1 份写成 `2025123`（7 位，源文件自己少一位）→ 用 6~8 位
    companyRe: /^(.+?)\s*\d{6,8}/,
    headerStart: 0, headerRows: 1, dataStart: 1,
    code: '科目编号', name: '科目名称',
    totalExactRe: null,
    groups: {
      年初余额: { net: '期初借方(贷方余额为负)' },
      本期发生额: { borrow: '本期发生借方', credit: '本期发生贷方' },
      期末余额: { net: '期末借方(贷方余额为负)' },
    },
  },

  /* ── ③ 样例 · SAP 式（2026-11-02 新增）──────────────────────────────
   * 实测表头（单行、单 sheet）：
   *   会计年度|期间从|期间|公司代码|公司名称|总账科目编码|总账科目长文本|第二本位币币种|
   *   期初余额(第二本位币)|本期借方(第二本位币)|本期贷方(第二本位币)|
   *   以第二本位币计的余额金额|以第二本位币计的累计余额金额
   * 口径要点（**拿数据反证过，不是按名字猜**）：
   *   · 「以…计的余额金额」= **本期净发生额**（借−贷）→ 归「本期发生额」的 net
   *     实测 R2：期初 18,887,407.83 + 借 1,816,051,122.19 − 贷 1,828,021,698.32 = 6,916,831.70
   *              而「余额金额」= −11,970,576.13 = 借−贷 ✓
   *   · 「以…计的累计余额金额」= **期末余额**（与上式之和相等）→ 归「期末余额」
   *   · 公司名在列里（公司名称）不在文件名里 → companyCol
   */
  {
    id: 'sap_second',
    label: 'SAP 式 · 第二本位币',
    companyRe: null,
    companyCol: '公司名称',
    headerStart: 0, headerRows: 1, dataStart: 1,
    code: '总账科目编码', name: '总账科目长文本',
    // 币种（第二本位币 / 本位币）**不放 auxNames**：它不是辅助明细，而是口径标识。
    // 放了会让「空行/合计行判据」把只有币种的合计行当成有效行（实测多 2 行、多出 2 个"公司"）。
    // 两版 TB 本身就是不同币种基准 —— 同一批不要混着合并。
    totalExactRe: /^(合计|总计|小计)$/,
    groups: {
      年初余额: { net: '期初余额(第二本位币)' },
      本期发生额: { borrow: '本期借方(第二本位币)', credit: '本期贷方(第二本位币)', net: '以第二本位币计的余额金额' },
      期末余额: { net: '以第二本位币计的累计余额金额' },
    },
  },
  {
    id: 'sap_local',
    label: 'SAP 式 · 本位币',
    companyRe: null,
    companyCol: '公司名称',
    headerStart: 0, headerRows: 1, dataStart: 1,
    code: '总账科目编码', name: '总账科目长文本',
    // 同上：币种不计入辅助明细
    totalExactRe: /^(合计|总计|小计)$/,
    groups: {
      年初余额: { net: '期初余额(本位币)' },
      本期发生额: { borrow: '本期借方(本位币)', credit: '本期贷方(本位币)', net: '以本币计的累计金额' },
      期末余额: { net: '以本币计的累计余额金额' },
    },
  },

  /* ── ④b 样例 · 金蝶「直接打印」科目余额表（2026-11-17 新增）──────────────
   * 实测表头（Excel 第 8、9 两行；sheet 名「新的工作表」；上面还有标题/期间/币种三行）：
   *   科目编码 | 科目名称 | 核算账簿名称 | 币种 | 方向 | 期初余额(原币/本币) |
   *   本期借方(原币/本币) | 本期贷方(原币/本币) | 借方累计(原币/本币) | 贷方累计(原币/本币) |
   *   方向 | 期末余额(原币/本币)
   * 与「金蝶科目辅助余额表」的区别：
   *   ① 有借方累计/贷方累计两列（所以本年累计能对上，不是"累计缺"）
   *   ② 没有「辅助核算」列；主体在「核算账簿名称」（带「-人民币账簿」后缀要剥掉）
   *   ③ 期初/期末是「正数 + 左边一列方向（借/贷）」⇒ dirLeftOf
   * 表尾还有「核算单位：…」「制单人：…」「打印时间：…」三行（科目编码为空，靠 codePattern 剔掉）
   */
  {
    id: 'kingdee_direction_2row',
    label: '金蝶「直接打印」式（两行表头；净额 + 方向列；含累计）',
    autoHeader: true, inlineHeaderRows: true,
    headerStart: 7, headerRows: 2,
    code: '科目编码', name: '科目名称',
    codePattern: '^\\d+$',
    companyCol: '核算账簿名称',
    companyStrip: ['-人民币账簿', '-基准账簿', '-基准帐簿', '-外币账簿', '-美元账簿'],
    dirLeftOf: ['年初余额', '期末余额'],
    totalExactRe: null,
    // ★ 2026-11-17：四个金额组**一律钉住「_原币」子列**。
    //   原因：本表有 76 行是多币种（原币≠本币，例如美元/港币户），不钉住子列时 findCol 会在
    //   「期初余额_原币 / 期初余额_本币」之间各自解析，混列取值会让恒等式出现假违反（实测 1 行）。
    //   要本币口径时，改这四个名字里的 _原币 → _本币 即可（方向列仍在左邻，dirLeftOf 照旧生效）。
    groups: {
      年初余额: { net: '期初余额_原币' },
      本期发生额: { borrow: '本期借方_原币', credit: '本期贷方_原币' },
      本年累计: { borrow: '借方累计_原币', credit: '贷方累计_原币' },
      期末余额: { net: '期末余额_原币' },
    },
  },

  /* ── ④ 金蝶 · 科目辅助余额表（2026-11-02 新增，样例带出来的）────────────────
   * 实测表头（第 4、5 两行；book 只有一个 sheet「新的工作表」）：
   *   科目编码 | 科目名称 | 辅助核算 | 核算账簿名称 | 方向 | 期初余额 | 本期借方 | 本期贷方 |
   *   借方累计 | 贷方累计 | 方向 | 期末余额
   * 三处与前面几种格式都不同的地方，各自需要一个开关：
   *   ① 表头不在固定行（第 1 行标题、第 2 行期间、第 3 行币种）→ autoHeader
   *   ② 期初/期末是「正数 + 左边一列方向（借/贷）」→ dirLeftOf（不乘符号，贷方科目必然算错）
   *   ③ 同一科目按辅助核算拆成多行，且**辅助行本身不平**（客商重分类只体现在期末）
   *      → 恒等式改在科目层验：identityAt:'code'
   * 汇总行有两种写法：「1002\银行存款科目合计」「核算账簿累计」→ 用 codePattern 一条剔干净
   */
  {
    id: 'kingdee_aux_balance',
    label: '金蝶科目辅助余额表（辅助行；方向列取符号）',
    autoHeader: true, inlineHeaderRows: true,
    headerStart: 3, headerRows: 2,     // 仅作提示，autoHeader 会重新定位
    code: '科目编码', name: '科目名称',
    codePattern: '^\\d+$',
    companyCol: '核算账簿名称',
    companyStrip: ['-基准账簿', '-基准帐簿'],
    auxNames: ['辅助核算'],
    dirLeftOf: ['年初余额', '期末余额'],
    identityAt: 'code',
    totalExactRe: null,
    groups: {
      年初余额: { net: '期初余额' },
      本期发生额: { borrow: '本期借方', credit: '本期贷方' },
      期末余额: { net: '期末余额' },
    },
  },
];

/* 表头同义词（engine 的 findCol 用）：
 *   同一语义在不同账套里叫法不同 —— 有这张表，**不必**为每个客户再写一条映射。
 *   数组第一个是规范名（映射里就写它），后几个是别名。匹配时对大小写、空白、
 *   全角半角、括号里的币种/口径后缀都不敏感。 */
const SYN = {
  科目编号: ['科目代码', '科目编码', '科目号', '总账科目编码', '科目代码(新)', '代码', 'account', 'acct', 'gl account', 'account code', 'account no', '科目'],
  科目名称: ['总账科目长文本', '账户名称', '科目全称', '名称', 'account name', 'description', 'descr', 'name'],
  公司名称: ['公司全名', '主体', '单位名称', '公司', 'entity', 'company', 'company name', '单位'],
};

/** 期望值 —— 改映射/改引擎时这些数字必须仍然成立（回归脚本逐条断言） */
const EXPECT = {
  cn_standard_2row: { src: 245, kept: 230, total: 1, dup: 14 },
  en_net_only: { src: 794, kept: 794, total: 0, dup: 0 },
  multi_entity_loan: { src: 136644, kept: 136644, total: 0, dup: 0 },
  merged: 137668,   // 样例那三份合并后的总行数（通用工具必须仍然给这个数）
};

/* ★ 一份源、两个宿主：Node 的 CLI/回归 require 它，build.cjs 也把它原样内联进单文件 HTML。 */
if (typeof module !== 'undefined' && module.exports) module.exports = { MAPS, SYN, EXPECT };
if (typeof globalThis !== 'undefined') globalThis.TBMAPS = { MAPS, SYN, EXPECT };
