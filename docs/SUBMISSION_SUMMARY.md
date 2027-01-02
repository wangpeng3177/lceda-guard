# LCEDA-Guard 立项目标完成情况简述（草稿）

## 1. 项目概述
LCEDA-Guard 基于嘉立创EDA专业版（v4.1.70+）内置 `lceda-pro` CLI，在原理图投板前执行电源树电压推导、确定性电气规则检查、可选 Datasheet 跨手册核对及基于 `SCH_Source*` 的画布批注与自动修复，并输出 Markdown/HTML/JSON 报告和修复前后对比图。

## 2. 立项目标完成情况
- **G1 工程解析与电源树推导**：已完成。支持单页及多页 `.eprj3`/`.esch2` 跨页网络合并，可沿 0Ω 电阻、磁珠、电感、保险丝及已知稳压器推导下游电压。
- **G2 语义审查与防误报机制**：已完成。覆盖 Type-C CC 下拉、I2C 上拉、器件/电容耐压、LDO 压差裕量、反馈分压、UART 反接、晶振容值、MCU 启动/复位与退耦、MOS 栅极偏置、DC 输入保护及 MCU ADC 输入超量程规则；未知器件缺手册时仅列待确认清单，不无依据报错。
- **G3 画布批注与自动修复**：已完成。在 `--headless true` 独立会话中调用 `SCH_Source*` 写入修复与批注，并等待 `waitForPersistReady`、`waitForAllDocsConsistent` 及 `SCH_Drc`、`format validate` 核验。
- **G4 报告与对比图交付**：已完成。支持导出修复前后原理图 PNG、Markdown/JSON 报告与交互式 HTML 报告（筛选、搜索、对比图切换、待确认分组），并提供 stdio MCP Server 与 Skill 文档。
- **G5 多模型适配与实测**：已适配 DeepSeek、OpenAI、Google Gemini、豆包、通义千问、智谱 GLM 及 Ollama；暂未检测到多模型联网测试结果，待配置 API Key 后执行 `npm run bench:models`。

## 3. 已验证实测结果
- **基准验收集（`docs/evidence/acceptance-summary.json`，2026-12-29）**：实测嘉立创EDA 4.1.126.e878aa07（ONLINE），共 11 项案例通过 11 项（通过率 100%，达到 80% 验收门槛）。
  - 功能与防误报用例（Case-01、Case-02、Case-03、Case-04、Case-05、Case-06、Case-08）：覆盖 Type-C CC 与电容耐压修复、UART 反接与晶振容值修正、I2C 缺上拉补齐、SY8089 外挂手册审查画框、合规基准板 0 误报、分压电阻与 STM32 启动/退耦修复，以及 LDO 压差与 MOS 栅极偏置审查修复。
  - 负例与边界用例（Case-07、Edge-01、Edge-02、Edge-03）：未知 IC 缺手册 0 误报并列入待确认清单，非法路径拦截、版本探测及无 Key 离线降级（原工程 SHA-256 未改动）均通过。
- **外部真实工程实测（`docs/REAL_WORLD_RESULTS.md`）**：当前暂无外部工程实测记录，待放入第三方 `.eprj3`/`.epro2` 工程后补充核验。
