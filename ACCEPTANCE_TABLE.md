# 📋 LCEDA-Guard 目标验收表 (ACCEPTANCE_TABLE)

> **参赛话题**：`#嘉立创EDA AI生态热身赛`
> **一键自动化核验命令**：`npm run verify:acceptance`（核验原始证据输出至 `artifacts/acceptance-summary.json`）

---

## 一、 核心立项目标完成度对照表

| 目标编号 | 立项核心目标说明 | 对应实现模块 | 自动化验收命令 | 量化达标判据 | 当前状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **G1** | 基于 `lceda-pro` CLI 提取 `.eprj3` / `.esch2` 器件引脚几何与拓扑，自动跨磁珠/0Ω电阻/LDO 推导电源树电压 | `src/eda/detector.ts`<br>`src/eda/extractor.ts`<br>`src/engine/power-tree.ts` | `npm test` & `npm run verify:acceptance` | 成功识别 `12V -> FB1 -> VIN_FILT (12V)` 等传导路径，拓扑提取准确率 100% | ✅ 已达成 |
| **G2** | 双引擎检出 5 大类首板翻车隐患（Type-C CC 5.1kΩ、I2C 上拉、电源树耐压降额、UART 同名反接、晶振容值异常 + 外挂手册约束），黄金板 0 误报 | `src/engine/rule-auditor.ts`<br>`src/engine/llm-auditor.ts` | `npm run verify:acceptance` | `Case-01 ~ Case-04` 预设隐患 100% 检出；`Case-05` 黄金基准板 `0` 误报 (`100/100` 分) | ✅ 已达成 |
| **G3** | 调用 `SCH_Source*` 接口写入画布高亮批注框，并对确定性缺陷自动放置电阻连线、修改容值/耐压属性、交叉对调网络标签，过检 `SCH_Drc` 与 `format validate` | `src/eda/repairer.ts`<br>`src/eda/session.ts` | `npm run verify:acceptance` | 修复后复测自检隐患消除、`waitForPersistReady` & `waitForAllDocsConsistent` 通过、`format validate` 零错误 | ✅ 已达成 |
| **G4** | 自动导出修复前后原理图渲染对比 PNG 及结构化中文 Markdown / HTML / JSON 审查报告 | `src/report/reporter.ts` | `npx tsx src/cli.ts fix examples/case-01-typec-ldo -o artifacts/case-01` | 生成 `AUDIT_REPORT.md`、`audit-report.html`、`schematic-before.png`、`schematic-after.png` | ✅ 已达成 |
| **G5** | 支持多模型厂商统一接入验证及 MCP / Skill 生态集成 | `src/engine/llm-auditor.ts`<br>`src/mcp/server.ts`<br>`SKILL.md` | `npm run bench:models` | 原生内置 DeepSeek、OpenAI/Codex、Google Gemini、豆包、通义千问、智谱 GLM、Ollama 7 家适配器及断网安全降级（适配器与降级逻辑已实现；**各厂商真实联网实测结果待 API Key 配置后由 `npm run bench:models` 生成 `artifacts/MODEL_COMPATIBILITY.md`，当前尚未实测**） | 🟡 代码就绪，实测待完成 |

---

## 二、 正常与异常边界样例逐项验收记录

| 样例编号 | 类别 | 输入场景 | 核验断言项 | 验收结果 |
| :--- | :--- | :--- | :--- | :--- |
| **Case-01** | 正常闭环 | Type-C `CC1/CC2` 悬空 + `12V` 经磁珠烧 `6V` LDO 与 `6.3V` 电容 | 检出 3 项隐患 → 自动补 2 颗 `5.1kΩ` 下拉接地 + 升格电容 `25V` → `format validate` 通过 | ✅ PASS |
| **Case-02** | 正常闭环 | 双串口芯片 `TXD-TXD` 同名直连 + `8MHz` 晶振电容误填 `22uF` | 检出串口冲突与晶振电容错误 → 自动交叉对调网络标签并改回 `22pF` → 复审通过 | ✅ PASS |
| **Case-03** | 正常闭环 | `AHT20` 传感器 `I2C_SDA / I2C_SCL` 漏接上拉电阻 | 检出 2 条总线缺上拉 → 自动补 2 颗 `4.7kΩ` 接 `3V3` → 复审 0 隐患 | ✅ PASS |
| **Case-04** | 正常闭环 | `SY8089` 结合外挂 Datasheet 核查 `IN=12V>6V` 与 `EN` 悬空 | 准确输出 2 项跨手册违规及 Datasheet 依据并写入画布批注框 | ✅ PASS |
| **Case-05** | 黄金防误报 | 合规 Type-C + `TP4056` 锂电充电 + `NE555` 呼吸灯完整工程 | `status === "PASS"`，`score === 100`，`findings.length === 0` | ✅ PASS |
| **Edge-01** | 异常拦截 | 输入不存在路径或非 `.eprj3/.esch2` 非法文件 | 返回 `TARGET_NOT_FOUND` / `UNSUPPORTED_FILE_TYPE` 结构化拦截码，无残留无头会话 | ✅ PASS |
| **Edge-02** | 环境探针 | 客户端路径探测、版本门禁 (`v4.1.70+`) 与 `doctor` 状态核验 | 准确识别本地 `v4.1.126` 发行版、Bridge 连通与运行模式 | ✅ PASS |
| **Edge-03** | 降级与回滚 | 大模型超时/无 Key 离线运行及不修改用户源工程安全隔离 | 自动平滑降级至确定性图论+手册规则引擎，原工程哈希 100% 保持不变 | ✅ PASS |
