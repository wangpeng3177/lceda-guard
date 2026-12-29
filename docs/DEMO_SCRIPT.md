# LCEDA-Guard 演示录屏分镜脚本（约 2 分 45 秒）

适用对象：`#嘉立创EDA AI生态热身赛` 参赛演示视频。脚本节奏按实操录屏设计，不依赖花哨剪辑，所有画面均对应真实命令与产物。

---

## 录屏前准备

1. 打开本地嘉立创EDA专业版（`>= v4.1.70`，本机实测 `v4.1.126`），确保 `npm run detect` 返回 `doctor.connected: true`。
2. 如需演示大模型跨手册推理，确认 `.env` 已配置有效 Key；离线也可直接运行，确定性规则引擎会照常工作。
3. 将终端字体调大（建议 16pt 以上），清理历史临时目录 `artifacts/showcase`，确保默认浏览器窗口可随时切到前台。

---

## 分镜脚本（7 个镜头，总计 165 秒）

| 镜头 | 时长 | 对应命令 / 操作 | 屏幕画面 | 口播 / 字幕要点 |
| :--- | :--- | :--- | :--- | :--- |
| 1. 痛点引入 | 20s | 打开 `examples/case-01-typec-ldo` 工程或 `README.md` | 左侧嘉立创EDA画布中的 `case-01` 原理图，右侧终端窗口 | 传统 EDA 自带 DRC 主要检查连通性，打板返工往往出在电气参数和器件手册上：比如 Type-C CC 引脚悬空、12V 经磁珠接 6V 耐压 LDO、滤波电容耐压选低。LCEDA-Guard 基于专业版 CLI 做跨手册电气语义审查与自动修复。 |
| 2. 环境探测与启动 | 20s | `npm run showcase`（第 1 步）或先展示 `npm run detect` | 终端打印客户端路径、版本号 `v4.1.126`、`runMode` 与 `doctor.connected: true` | 通过 `lceda-pro doctor` 自动探测本地 CLI 与 Bridge 连通状态。所有写入操作都在独立 `--headless` 沙箱工程中进行，不修改用户当前打开的工程原文件。 |
| 3. Case-01 跨手册审查 | 25s | `showcase` 第 2 步（对应 `npx tsx src/cli.ts audit examples/case-01-typec-ldo`） | 终端输出 `Case-01` 评分 `16/100`，列出 3 项问题：CC1/CC2 悬空、滤波电容 `C1` 耐压 `6.3V < 12V`、12V 经磁珠 `FB1` 越界进 `ME6211` | 工具先跨磁珠和稳压器推导电源树，再结合规则与手册约束检出这 3 类隐患，并区分哪些可以安全自动补齐、哪些需要画布标注交由人工拍板。 |
| 4. 自动修复与双屏障复核 | 35s | `showcase` 第 3 步（对应 `npx tsx src/cli.ts fix examples/case-01-typec-ldo`） | 终端执行 `SCH_Source*` 自动补 2 颗 `5.1kΩ` 下拉、修改 `C1` 耐压至 `25V`、在画布写 3 处标注框，等待 `waitForPersistReady` 与 `waitForAllDocsConsistent` 后输出 `format validate: PASS`，源码复审剩余 1 项（仅批注的超压 LDO） | 修复过程调用 `SCH_Source*` 接口直接操作原理图对象，等待落盘与画布一致性屏障后过检原生 `SCH_Drc` 与 `format validate`，最后复审确认可自动修复项全部清零。 |
| 5. 修复前后对比 HTML 报告 | 25s | `showcase` 第 4 步（自动在浏览器打开 `artifacts/showcase/case-01-fix/audit-report.html`） | 浏览器展示 HTML 报告：切换修复前后原理图对比图、按严重级别筛选、按位号或网络搜索 | 生成的 HTML 报告把修复前后截图、电源树、检出依据和执行流水放在同一页面，方便复核每一步改动。 |
| 6. 缺资料防误报与多场景 | 25s | `showcase` 第 5 步（对 `examples/case-07-missing-datasheet-neg` 执行审查） | 终端打印 Case-07 检出违规数为 `0`，同时在 `unverifiedComponents` 列出 `U1:MAX485ESA` | 遇到未挂载手册的芯片，宁可列为「待人工确认」也不凭猜测乱报红线。目前规则集还覆盖 I2C 上拉、UART 反接、晶振容值、反馈分压、LDO 压差、MOS 栅极偏置与 ADC 超量程等场景，并提供 MCP Server 接入主流编码 Agent。 |
| 7. 全量验收与收尾 | 15s | 终端展示 `npm test` 与 `npm run verify:acceptance`（或 `docs/evidence/acceptance-summary.json`） | 终端显示单元测试和 11 组验收（8 组硬件工程 + 3 组容错）汇总结果，切到仓库首页 | 11 组基准与容错用例及单元测试全部开源在仓库中，支持一行命令复现。 |

---

## 一键命令速查

```bash
# 完整演示（含自动修复与浏览器拉起对比 HTML 报告）
npm run showcase

# 仅终端演示、不自动弹窗（适合调试确认）
npx tsx scripts/showcase.ts --no-open

# 强制要求桌面端在线（未开客户端时直接报错退出）
npx tsx scripts/showcase.ts --require-live
```
