# LCEDA-Guard 目标验收表

参赛话题：`#嘉立创EDA AI生态热身赛`

核验命令：`npm run verify:acceptance`（输出结果保存至 `artifacts/acceptance-summary.json`，最近一次归档快照见 [docs/evidence/acceptance-summary.json](./docs/evidence/acceptance-summary.json)）

---

## 核心目标进度

| 编号 | 目标描述 | 对应代码 | 验收方式 | 当前状态 |
| :--- | :--- | :--- | :--- | :--- |
| G1 | 通过 `lceda-pro` CLI 读取 `.eprj3`/`.esch2`（含多页原理图跨页网络合并）器件引脚几何与网表，跨磁珠/0Ω电阻/LDO 推导电源树电压 | `src/eda/detector.ts`, `src/eda/extractor.ts`, `src/engine/power-tree.ts` | `npm test` (25/25) + `npm run verify:acceptance` | 已完成 |
| G2 | 确定性图论规则覆盖 Type-C CC、I2C 上拉、电源树耐压与 LDO 压差裕量、反馈分压电压、UART 同名反接、晶振容值、MCU BOOT/NRST 悬空与退耦电容、MOS 栅极偏置、DC 输入防反接/TVS、MCU ADC 输入超量程，并支持外挂 Datasheet 证据门槛 | `src/engine/rule-auditor.ts`, `src/engine/llm-auditor.ts` | `npm test` (25/25) + `verify:acceptance` (Case-01~08) | 已完成 |
| G3 | 调用 `SCH_Source*` 写入画布标注框并自动修复确定性缺陷，严格等待 `waitForPersistReady` 与 `waitForAllDocsConsistent`，复核 `SCH_Drc` 与 `format validate` | `src/eda/repairer.ts`, `src/eda/session.ts` | `npm run verify:acceptance` | 已完成 |
| G4 | 输出修复前后原理图 PNG 截图及 Markdown / 交互式 HTML（级别筛选、搜索、对比图切换、待确认分组） / JSON 审查报告 | `src/report/reporter.ts` | `npm test` (25/25) + `npx tsx src/cli.ts fix examples/case-01-typec-ldo -o artifacts/case-01` | 已完成 |
| G5 | 多厂商大模型统一适配与联网实测记录 | `src/engine/llm-auditor.ts`, `scripts/bench-models.ts` | `npm run bench:models` | 代码就绪，联网实测待 API Key |

---

## 验收案例清单

| 案例 | 类型 | 场景 | 实测结果 |
| :--- | :--- | :--- | :--- |
| Case-01 | 正常 | Type-C CC1/CC2 悬空 + 12V 经磁珠接入 6V LDO 与 6.3V 电容 | PASS（检出 3 项，自动修复 3 项，format validate 通过） |
| Case-02 | 正常 | 双串口芯片 TXD-TXD 反接 + 8MHz 晶振电容误填 22uF | PASS（修复后复审 100/100） |
| Case-03 | 正常 | AHT20 传感器 I2C_SDA / I2C_SCL 缺上拉电阻 | PASS（自动补 2 颗 4.7kΩ，复审 100/100） |
| Case-04 | 正常 | SY8089 外挂 Datasheet 核查 IN=12V 超压与 EN 悬空 | PASS（检出 2 项并生成 2 处画布批注） |
| Case-05 | 防误报 | 合规 Type-C + TP4056 + NE555 呼吸灯板 | PASS（100/100，0 误报） |
| Case-06 | 正常 | SY8089 分压算错（6.6V 对 3V3）+ STM32 NRST/BOOT0 悬空 + VDD 缺退耦 | PASS（检出 4 项，自动修复后复审 100/100） |
| Case-07 | 缺资料负例 | 未入内置库的 IC（MAX485ESA）且无 Datasheet 输入 | PASS（0 误报，列入待人工确认器件 1 个） |
| Case-08 | 正常 | AMS1117-3.3 压差不足 (3.5V->3V3) + GPIO 直驱 AO3400A 缺下拉 + DC-005 输入缺防反接/TVS | PASS（检出 3 项，自动补 Q1 下拉并框标其余 2 项，复审 MOS 栅极缺陷清零） |
| Edge-01 | 异常 | 路径不存在或非 `.eprj3`/`.esch2` 文件 | PASS（返回 `TARGET_NOT_FOUND` / `UNSUPPORTED_FILE_TYPE`） |
| Edge-02 | 环境 | 嘉立创EDA客户端探测与版本门禁 (`>=4.1.70`) | PASS（识别 `v4.1.126` 及运行模式） |
| Edge-03 | 降级 | 无模型 Key 离线降级与原工程文件 SHA-256 零改动 | PASS |
