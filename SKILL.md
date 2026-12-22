---
name: lceda-guard
description: >-
  基于嘉立创EDA专业版 (v4.1.70+) 内置 CLI 与 SCH_Source* 接口的原理图电气语义审查与自动修复 Skill。
  适用于投板前检查本地 .eprj3 / .esch2 工程（含多页原理图）的 Type-C CC 下拉、I2C 上拉、电源树耐压与 LDO 压差、
  反馈分压、UART 同名反接、晶振负载电容、MCU BOOT/NRST 悬空与退耦、MOS 栅极偏置、DC 输入保护、ADC 输入超量程及外挂 Datasheet 约束，
  并按需自动补件改参、画布批注及复核 DRC。
---

# LCEDA-Guard Skill

参赛话题：`#嘉立创EDA AI生态热身赛`

本 Skill 封装了 `LCEDA-Guard` 的 CLI 与 stdio MCP 接口，用于对嘉立创EDA专业版原理图执行只读审查或隔离沙箱自动修复。

## 执行原则

1. **先探测再写回**：执行 `fix` 前先跑 `detect`，确认本地 `lceda-pro` 版本 `>= 4.1.70` 且桌面端在线（`doctor.connected == true`）。如果桌面端未打开，改用 `--fast-source` 做只读审查。
2. **不碰用户窗口与原文件**：无头会话全程使用 `--headless true` 并在结束后 `--destroy`；修复产物写入 `--out` 目录，不直接覆写原 `.eprj3` 工程。
3. **缺资料不乱报**：遇到不在内置库且未挂载 Datasheet 的未知型号 IC，只列入报告的 `unverifiedComponents` 交由人工核对，不输出无依据的 `CRITICAL` 违规。

## 常用 CLI 命令

```bash
# 1. 探测本地嘉立创EDA专业版 CLI 与 Bridge 状态
npm run detect

# 2. 只读审查（不改原图；可加 --fast-source 跳过无头编辑器直接扫单页/多页 .esch2）
npx tsx src/cli.ts audit <path/to/project> -o artifacts/audit --fast-source

# 3. 挂载 Datasheet 文本摘录做跨手册核查
npx tsx src/cli.ts audit <path/to/project> -d <path/to/datasheet.md> -o artifacts/audit

# 4. 自动修复 + 画布标注框 + DRC/format validate 复核 + 修复前后 PNG
npx tsx src/cli.ts fix <path/to/project> -o artifacts/fixed

# 5. 汇总验收/实测/多模型结果，生成立项目标完成情况简述草稿
npm run summary

# 6. 运行全量验收（8 组硬件工程 + 3 组异常容错，需打开嘉立创EDA桌面端）
npm run verify:acceptance
```

## MCP 工具列表（`npx tsx src/cli.ts mcp`）

- `lceda_guard_detect`：检测本地 `lceda-pro` 路径、版本与运行模式。
- `lceda_guard_audit`：审查 `.eprj3`/`.esch2`，参数 `targetPath`（必填）、`datasheetPath`、`provider`。
- `lceda_guard_fix`：审查并自动修复，参数 `targetPath`（必填）、`outputDir`、`datasheetPath`、`provider`。
- `lceda_guard_report_summary`：读取已生成的 `audit-report.json` 或输出目录，返回精简 JSON 摘要，参数 `reportPath`（必填）。

详细配置方法见 [docs/AGENT_USAGE.md](./docs/AGENT_USAGE.md)。
