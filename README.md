# 审计账表工具箱 · audit-ledger-kit

[![offline](https://img.shields.io/badge/network-none-success.svg)](#它是什么)
[![browser-only](https://img.shields.io/badge/runs-in%20browser-blue.svg)](#怎么用)
[![license](https://img.shields.io/badge/license-MIT-lightgrey.svg)](#隐私与许可)

## 它解决什么

审计高频使用的离线小工具，主要解决两件事：

- **账簿太多、格式不统一？** ➡️ **批量合并且格式化**
- **账太多，但只想看我要的科目？** ➡️ **从 N 份序时账中筛出指定科目的完整分录**

兼容多种主流财务软件（用友、金蝶、SAP 等）的表头格式；遇到不兼容的，可以找 AI 帮你适配后再用。

## 它是什么

就一个 HTML 文件：`audit-ledger-kit.html`。拷到任何电脑上，双击用 Chrome 或 Edge 打开就能用，不用安装、不用联网，数据只在本地处理。

仓库里也附了源码：`engine/` 是可复用的 JS 引擎，`formats.json` 是格式定义，`examples/` 有 3 份虚构样例，`tests/` 可重跑 54 项测试（`node tests/run_engine_tests.cjs`）。想自己改映射、加格式，或者内嵌到别的单文件工具里，都可以。

## 怎么用

- **批量合并科目余额表（TB）**：打开 `audit-ledger-kit.html` → 切到「科目余额表合并」→ 拖入多份文件 → 「开始识别」→ 选输出方式 → 「开始合并」→ 「导出 xlsx」。
- **合并序时账（JE）**：切到「序时账筛选与合并」→ 拖入文件 → 选「全量合并」→ 「加载列名」→ 「开始合并」→ 导出。
- **只抽指定科目的凭证**：拖入序时账 → 选「指定科目合并」→ 「开始读取」→ 勾选科目 → 「按勾选重跑」→ 「开始抽取」→ 导出。

![批量合并 TB：导入、识别后选择输出方式](docs/images/tb-merge.webp)

*批量合并 TB：导入并识别后，核对每份文件被认成哪套，再选择输出方式。*

![序时账的两种方式：全量合并和指定科目合并](docs/images/je-modes.webp)

*序时账的两种方式：全量合并，或指定科目合并。*

![指定科目合并：读取科目后勾选要抽的科目](docs/images/je-subjects.webp)

*指定科目合并：读取科目后，在科目总览里勾选要抽的科目。*

## 兼容性

识别看表头，不看文件名；也支持常见英文导出模板。具体字段、表头与判定规则见 [`docs/compatibility.md`](docs/compatibility.md)。

如果遇到不兼容的导出：工具会提示「未识别」并跳过。可以把脱敏后的表头和 2–3 行样例交给 AI，按 [`docs/extend-compatibility.md`](docs/extend-compatibility.md) 的提示词新增一条映射；也可以带脱敏样例提 issue。不要发客户原件。AI 写的映射要拿自己的文件过自检线再用。

## 隐私与许可

数据只在浏览器本地处理：不上传、不联网、没有统计代码。MIT 许可，见 [`LICENSE`](LICENSE)。完整验收记录见 [`docs/validation.md`](docs/validation.md)。

## English

**What it solves**

An offline mini-tool for two frequent audit chores:

- **Too many ledgers, inconsistent formats?** ➡️ Batch-merge and standardise them.
- **Too many entries, only specific accounts matter?** ➡️ Extract complete entries for selected accounts from N journal exports.

Works with header formats from common accounting systems such as Yonyou, Kingdee and SAP. If a format isn't supported, an AI can help adapt it first.

**What it is**

A single HTML file (`audit-ledger-kit.html`): open it in Chrome or Edge on any machine, no installation or network needed; data stays local. Source, format definitions, samples and tests are included so you can adapt or embed it.

**How to use**

- TB merge: switch to 科目余额表合并 → drop files → 开始识别 → pick output mode → 开始合并 → 导出 xlsx.
- JE: switch to 序时账筛选与合并 → drop files → choose 全量合并 (merge all) or 指定科目合并 (read accounts → tick accounts → 按勾选重跑 → 开始抽取) → 导出 xlsx.

See [docs/compatibility.md](docs/compatibility.md) for format details and [docs/extend-compatibility.md](docs/extend-compatibility.md) if your export isn't recognised. MIT licensed.
