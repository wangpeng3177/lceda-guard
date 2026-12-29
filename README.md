# LCEDA-Guard

基于嘉立创EDA专业版（v4.1.70+）内置 CLI 的原理图电气语义审查与自动修复工具。

参赛话题：`#嘉立创EDA AI生态热身赛`（AI Agent 赛道）

---

## 做什么的

平时用嘉立创EDA画原理图，自带的 DRC 主要查连通性问题（悬空脚、单端网络、位号冲突等），但打板回来真正让人返工的往往是电气参数和器件手册上的坑：

- Type-C 受电端 `CC1` / `CC2` 忘了接独立 `5.1kΩ` 下拉电阻，插 C-to-C 线不出 5V
- `I2C` 总线整网忘了加 `4.7kΩ` 上拉电阻
- `12V` 输入（哪怕中间串了磁珠或 `0Ω` 电阻）直接进了最大耐压 `6V` 的 LDO（如 `ME6211`），或者滤波电容耐压只选了 `6.3V`
- 线性稳压器压差裕量不足（如单节锂电 `VBAT`/`3.5V` 喂给 `AMS1117-3.3`，或 `5V` 喂给 `LM7805`），上电稳不住输出电压
- 可调 DC-DC / LDO（如 `SY8089`、`MP1584`、`LM2596`）的反馈分压电阻算错，实际输出电压和网络标称值对不上
- 串口 `TX-TX` / `RX-RX` 同名直连反接
- 无源晶振负载电容单位填错（把 `22pF` 填成 `22uF`）
- MCU 的 `BOOT0` / `NRST` 悬空，或者 `VDD` 网络漏放退耦电容
- MOS 管栅极直接接 MCU 的 GPIO 却没加下拉（P 管为上拉）电阻，MCU 复位时负载会被误打开；或者栅极干脆悬空
- DC 座、接线端子这类不防呆的外部输入，没做防反接或 TVS 保护（USB 口本身防呆，不在此列）
- MCU 模拟输入脚（`ADC*` / `AIN*` / `PA0~PA7` 等）所接电阻分压网络算错，采样电压超过 `VDDA + 0.3V` 击穿内部钳位二极管

`LCEDA-Guard` 通过 `lceda-pro` CLI 读取 `.eprj3` / `.esch2` 工程，先做电源树电压传播推导，再用「确定性规则引擎 + 大模型跨手册推理」查出上述隐患；对确定性问题直接调用 `SCH_Source*` 接口自动补阻容、改属性、对调网络标签并在画布上画标注框，最后跑 `SCH_Drc` 和 `lceda-pro format validate` 复核。

---

## 架构概览

```text
.eprj3 / .esch2 (+ 可选 Datasheet 摘录)
  ├─> src/eda/detector.ts     自动探测本地 lceda-pro (v4.1.70+) 路径、doctor 与运行模式
  ├─> src/eda/session.ts      独立 --headless true 会话封装，退出自动 --destroy，不碰用户窗口
  ├─> src/eda/extractor.ts    解析单页/多页 .esch2 源数据、合并跨页网络，配合 power-tree.ts 推导供电轨
  ├─> src/engine/rule-auditor.ts   12 类确定性电路拓扑与参数规则
  ├─> src/engine/llm-auditor.ts    多厂商 OpenAI 兼容接口 + Datasheet 证据门槛（缺资料不误报，列为待确认）
  ├─> src/eda/repairer.ts     调用 SCH_Source* 补件/改属性/改标签/画框，等待落盘与画布一致后过检 DRC
  └─> src/report/reporter.ts  导出 Markdown / HTML / JSON 报告及修复前后 PNG 截图
```

### 修复前后实测对比（Case-01）

| 修复前（CC1/CC2 悬空，6.3V 电容接 12V 滤波网络） | 修复与批注后（自动补 2 颗 5.1kΩ 下拉、电容升至 25V、框标超压 LDO） |
| :---: | :---: |
| ![Case-01 Before](./docs/evidence/case-01-before.png) | ![Case-01 After](./docs/evidence/case-01-after.png) |

报告样本：[docs/evidence/CASE01_AUDIT_REPORT.md](./docs/evidence/CASE01_AUDIT_REPORT.md)

---

## 安装与运行

### 环境要求

- Node.js >= 20
- 嘉立创EDA专业版桌面端 >= v4.1.70（本机开发与实测版本：`v4.1.126`；执行实时自动修复与截图导出时需保持桌面客户端打开）

### 安装

```bash
git clone https://github.com/wangpeng3177/lceda-guard.git
cd lceda-guard
npm install
```

### 检查本地 CLI 环境

```bash
npm run detect
```

### 常用命令

```bash
# 1. 仅审查，不修改工程（支持加 --fast-source 跳过无头编辑器直接扫 .esch2）
npx tsx src/cli.ts audit examples/case-01-typec-ldo -o artifacts/case-01

# 2. 审查 + 自动修复 + 导出修复前后对比图与报告
npx tsx src/cli.ts fix examples/case-01-typec-ldo -o artifacts/case-01

# 3. 挂载外挂 Datasheet 文本做跨手册核查
npx tsx src/cli.ts fix examples/case-04-datasheet-margin \
  -d examples/case-04-datasheet-margin/SY8089_Datasheet_Excerpt.md \
  -o artifacts/case-04

# 4. 汇总验收、实测与多模型结果，生成立项目标完成情况简述草稿
npm run summary

# 5. 跑单元测试（不依赖打开 EDA 客户端）
npm test

# 6. 跑全量 11 组验收测试（需打开嘉立创EDA专业版）
npm run verify:acceptance

# 7. 运行一键演示脚本（环境检测 -> Case-01 审查/修复 -> 打开对比 HTML 报告 -> Case-07 负例）
npm run showcase
```

录屏分镜见 [docs/DEMO_SCRIPT.md](./docs/DEMO_SCRIPT.md)。

---

## 内置测试案例（`examples/`）

仓库自带 8 组由嘉立创EDA专业版 `v4.1.126` 导出的 `.eprj3` 工程，均已通过 `lceda-pro format validate`：

| 案例目录 | 场景说明 | 复现命令 | 预期结果 |
| :--- | :--- | :--- | :--- |
| `examples/case-01-typec-ldo` | Type-C `CC1/CC2` 悬空 + `12V` 经磁珠 `FB1` 接 `6V` 耐压 LDO (`ME6211`) 和 `6.3V` 电容 | `npx tsx src/cli.ts fix examples/case-01-typec-ldo -o artifacts/case-01` | 检出 3 项问题；自动补 2 颗 `5.1kΩ` 下拉电阻、将电容耐压改至 `25V`、框标超压 LDO；复审后可自动修复项归零 |
| `examples/case-02-mcu-uart-xtal` | 两颗串口芯片 `TXD-TXD`/`RXD-RXD` 同名直连 + `8MHz` 晶振负载电容误填 `22uF` | `npx tsx src/cli.ts fix examples/case-02-mcu-uart-xtal -o artifacts/case-02` | 检出 2 项问题；自动对调 `UART_TX`/`UART_RX` 标签并将电容改为 `22pF`；复审评分 `100/100` |
| `examples/case-03-i2c-open-drain` | `AHT20` 传感器 `I2C_SDA`/`I2C_SCL` 缺上拉电阻 | `npx tsx src/cli.ts fix examples/case-03-i2c-open-drain -o artifacts/case-03` | 检出 2 条总线缺上拉；自动补 2 颗 `4.7kΩ` 上拉至 `3V3`；复审评分 `100/100` |
| `examples/case-04-datasheet-margin` | `SY8089` 的 `IN` 脚接 `12V`（手册上限 `6.0V`）且 `EN` 脚悬空 | `npx tsx src/cli.ts fix examples/case-04-datasheet-margin -d examples/case-04-datasheet-margin/SY8089_Datasheet_Excerpt.md -o artifacts/case-04` | 检出 2 项跨手册违规，输出手册条款依据并在画布写标注框 |
| `examples/case-05-golden-555-typec` | 合规的 Type-C 锂电充电 555 呼吸灯板（正常基准，查防误报） | `npx tsx src/cli.ts audit examples/case-05-golden-555-typec -o artifacts/case-05` | 返回 `PASS`，`100/100`，检出问题数为 `0` |
| `examples/case-06-mcu-boot-fb-decap` | `SY8089` 分压算错（输出 `6.6V` 对标称 `3V3`）+ `STM32` 的 `NRST`/`BOOT0` 悬空 + `VDD` 缺退耦电容 | `npx tsx src/cli.ts fix examples/case-06-mcu-boot-fb-decap -o artifacts/case-06` | 检出 4 项问题；自动改反馈电阻至 `45.0kΩ`、补 `NRST` 上拉 / `BOOT0` 下拉及 `100nF` 退耦；复审评分 `100/100` |
| `examples/case-07-missing-datasheet-neg` | 未知型号 IC（`MYSTERY_ASIC_9000`）未挂载 Datasheet（资料缺失负例） | `npx tsx src/cli.ts audit examples/case-07-missing-datasheet-neg -o artifacts/case-07` | 不凭猜测报违规（误报数为 `0`），在报告 `unverifiedComponents` 中列出该器件待人工确认 |
| `examples/case-08-ldo-dropout-mosfet` | `AMS1117-3.3` 压差不足（`3.5V -> 3V3`）+ `STM32` GPIO 直驱 `AO3400A` 缺栅极下拉 + `DC-005` `12V` 输入缺防反接/TVS | `npx tsx src/cli.ts fix examples/case-08-ldo-dropout-mosfet -o artifacts/case-08` | 检出 3 项问题；自动为 `Q1` 补 `10kΩ` 下拉电阻、框标压差不足 LDO 与裸露 DC 输入；复审 MOS 栅极缺陷清零 |

详细验收记录见 [ACCEPTANCE_TABLE.md](./ACCEPTANCE_TABLE.md)。

---

## 模型配置与 MCP / Skill 接入

复制 `.env.example` 为 `.env`，填入对应厂商 API Key 后运行 `npm run bench:models` 可批量验证多厂商兼容性（目前代码已适配 DeepSeek、OpenAI、Google Gemini、字节豆包、通义千问、智谱 GLM 及本地 Ollama；不填 Key 时离线规则引擎照常工作）。

作为 stdio MCP Server 接入（Claude Code / Antigravity / Trae 等）：

```json
{
  "mcpServers": {
    "lceda-guard": {
      "command": "npx",
      "args": ["tsx", "src/cli.ts", "mcp"],
      "cwd": "/path/to/lceda-guard"
    }
  }
}
```

根目录同时提供了 [SKILL.md](./SKILL.md) 供支持 Skill 协议的 Agent 加载，各客户端配置步骤与 MCP 工具说明见 [docs/AGENT_USAGE.md](./docs/AGENT_USAGE.md)。

---

## 当前限制

1. 嘉立创EDA `v4.1.126` 中 `PCB_Source*` 与 `SCH_SourceDrc` 仍处于 `@alpha` 阶段，当前版本聚焦原理图源数据读写与画布级 `SCH_Drc`，暂未直接改动 PCB 走线。
2. 电容耐压升格和分压电阻调整目前通过 `SCH_SourcePrimitiveComponent.update` 修改 `Value`/`Rated Voltage` 属性，不会自动替换为新的立创商城料号（后续计划联动 BOM 选型替换）。
3. 多厂商大模型在线实测记录待补齐各家 API Key 后通过 `npm run bench:models` 生成并归档。

---

## License

[MIT](./LICENSE) · `#嘉立创EDA AI生态热身赛`
