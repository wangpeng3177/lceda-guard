---
name: lceda-guard
description: >-
  基于嘉立创EDA专业版 (v4.1.70+) 内置 CLI 与 SCH_Source* 接口的原理图跨手册语义避坑审查与一键自动修复 Agent Skill。
  当用户需要检查嘉立创EDA (.eprj3 / .esch2) 原理图中的首板翻车隐患（Type-C CC 5.1kΩ 漏接、I2C 漏上拉、电源树 LDO/电容耐压越界、
  UART TX-TX 同名反接、晶振负载电容数量级错误、芯片手册电气裕量违规）并自动写回修复与过检 DRC 时触发。
---

# LCEDA-Guard Skill (#嘉立创EDA AI生态热身赛)

本技能驱动 `LCEDA-Guard` 双引擎对嘉立创EDA专业版工程执行**电源树推导 + 跨 Datasheet 语义审查 + `SCH_Source*` 画布批注与自动修复 + DRC / `format validate` 闭环验证**。

## 快速命令

1. **探测本地嘉立创EDA专业版 CLI 与运行模式**：
   ```bash
   npm run detect
   ```
2. **仅执行深度语义审查并导出报告（只读不改原图）**：
   ```bash
   npx tsx src/cli.ts audit <path/to/project.eprj3> --out ./artifacts/audit
   ```
3. **执行自动修复 + 画布高亮批注 + 前后对比渲染图导出**：
   ```bash
   npx tsx src/cli.ts fix <path/to/project.eprj3> --out ./artifacts/fixed
   ```
4. **一键运行全部 5 组正常验收工程 + 3 组异常容错验收**：
   ```bash
   npm run verify:acceptance
   ```
