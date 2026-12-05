# 🛡️ LCEDA-Guard：嘉立创EDA 原理图跨手册语义避坑审查与自动修复 Agent

> **参赛话题**：`#嘉立创EDA AI生态热身赛`
>
> **赛道**：AI Agent 赛道（同时提供 CLI Agent、`SKILL.md` 技能包与原生 JSON-RPC `MCP Server`）

`LCEDA-Guard` 是一款深度接入 **嘉立创EDA专业版（v4.1.70+）内置 `lceda-pro` CLI 与 `SCH_Source*` 源数据接口** 的板级硬件首板防翻车审查与自动修复 Agent。它针对传统语法级 DRC 无法识别的**跨器件手册（Datasheet）电气隐患**，实现从**「电源树拓扑电压传导推导 → 双引擎跨手册语义审查 → 画布精确坐标高亮批注 → 确定性缺陷自动补件连线修复 → 原生 `SCH_Drc` 与 `format validate` 闭环核验」**的全自动工程工作流。

---

## 一、 解决什么真实硬件工程痛点？

嘉立创EDA内置的基础 DRC 仅能检查“未连接引脚、单端网络、位号重复”等**语法级连通性错误**，但电子工程师、高校电赛学生与硬件创客首板打样报废的 80% 事故来自**电气语义与手册参数越界**：

1. **接口协议漏件事故**：16P/24P USB Type-C 受电端（Sink）`CC1` / `CC2` 悬空或两脚共接同一颗电阻（漏接独立 `5.1kΩ` 下拉电阻），导致使用 C-to-C 线时无法诱骗 5V 供电；`I2C`（`SDA` / `SCL`）开漏总线整网漏接上拉电阻。
2. **电源树（Power Tree）耐压与降额越界**：`12V` / `24V` 输入网络（含经过磁珠 `FB`、电感 `L`、`0Ω` 跨接电阻传导后的滤波网络）接入最大耐压仅 `6.0V` 的低压 LDO（如 `ME6211` / `XC6206`），或滤波电容额定耐压（如 `6.3V`）低于供电轨安全降额标准。
3. **信号反接与谐振参数误填事故**：MCU 与串口芯片 `TX-TX / RX-RX` 同名直连顶牛冲突；无源晶振负载电容误填数量级（如将 `22pF` 误填为 `22uF` 导致停振）。
4. **跨芯片手册特定约束违规**：结合外挂芯片 Datasheet 规格，核查使能脚（`EN`）禁止悬空、引脚极限耐压越界等深层隐患。

---

## 二、 核心技术架构

```mermaid
flowchart LR
    In[".eprj3 / .esch2 硬件工程\n+ 可选芯片 Datasheet"] --> Detect["跨平台 CLI 探测器\n(注册表/多盘符自动定位 + doctor/mode)"]
    Detect --> Extract["拓扑与电源树提取引擎\n(无头隔离会话 + SCH_Source* + 电压传导图)"]
    Extract --> Det["确定性电气图论审查器\n(Type-C / I2C / 耐压降额 / UART / 晶振)"]
    Extract --> LLM["多厂商大模型跨手册推理器\n(DeepSeek / Codex / Gemini / 豆包 / 千问 / 智谱)"]
    Det & LLM --> Fix["SCH_Source* 自动修复与批注层\n(自动放阻容走线 / 改属性 / 对调网络标签 / 画高亮框)"]
    Fix --> Verify["双屏障与双校验闭环\n(waitForPersistReady + waitForAllDocsConsistent\n+ SCH_Drc + format validate)"]
    Verify --> Out["修复后 .eprj3 + 前后对比渲染 PNG\n+ HTML/Markdown/JSON 审查报告"]
```

- **绝对安全隔离**：全程通过 `lceda-pro open --headless true` 创建独立无头会话并在任务结束后调用 `session close --session <id> --destroy` 销毁，**绝不触碰或关闭用户正在打开的嘉立创EDA编辑窗口（`origin: "user"`）**，且支持客户端 `ONLINE`、`HALF_OFFLINE` 与 `OFFLINE` 全模式。
- **双链路同步屏障**：严格遵循 `v4.1.126` 源数据异步规范，写入后依次等待 `SCH_SourceDocument.waitForPersistReady`（磁盘落盘屏障）与 `SCH_Document.waitForAllDocsConsistent`（画布重建屏障），再执行 `SCH_Drc.check` 与 `lceda-pro format validate` 校验，校验不通过自动触发事务回滚。

### 实测自动修复前后渲染对比（`Case-01` 真实无头导出）

| 修复前（`CC1/CC2` 悬空、`6.3V` 电容接 `12V` 滤波网络） | 自动修复与画布批注后（自动补 2 颗 `5.1kΩ` 下拉接地、升格电容 `25V`、高亮标注超压 LDO） |
| :---: | :---: |
| ![Case-01 Before](./docs/evidence/case-01-before.png) | ![Case-01 After](./docs/evidence/case-01-after.png) |

> 完整审查报告样例见 [docs/evidence/CASE01_AUDIT_REPORT.md](./docs/evidence/CASE01_AUDIT_REPORT.md)，零缺陷黄金基准板（Type-C + `TP4056` + `NE555` 呼吸灯）预览见 [docs/evidence/case-05-golden-555.png](./docs/evidence/case-05-golden-555.png)。

---

## 三、 环境要求与快速安装

### 1. 前置要求
- **Node.js**：`v20.0.0` 及以上（推荐 `v22+`）
- **嘉立创EDA专业版桌面客户端**：`v4.1.70` 及以上（实测基准版本：`v4.1.126`，请保持桌面客户端处于打开登录状态以启用实时 Bridge 修复与渲染导出）

### 2. 安装步骤
```bash
git clone https://github.com/wangpeng3177/lceda-guard.git
cd lceda-guard
npm install
```

### 3. 验证嘉立创EDA专业版 CLI 连通性
```bash
npm run detect
```
预期输出包含 `"ok": true`、`"cliCapable": true` 以及 `"doctor": { "connected": true }`。

---

## 四、 内置 5 个可运行硬件工程测试案例与复现命令

本仓库 `examples/` 目录下内置了 **5 组由嘉立创EDA专业版 `v4.1.126` 实测生成的 `.eprj3` 真实硬件工程案例**（超额满足赛事 ≥ 3 个可运行案例要求）：

| 案例目录 | 硬件工程场景 | 运行命令 | 预期可核验结果 |
| :--- | :--- | :--- | :--- |
| **`examples/case-01-typec-ldo`** | Type-C 母座 `CC1/CC2` 悬空 + `12V` 经磁珠 `FB1` 接入 `6V` 耐压 LDO (`ME6211`) 及 `6.3V` 电容 | `npx tsx src/cli.ts fix examples/case-01-typec-ldo -o artifacts/case-01` | 检出 **3 项致命隐患**；自动补齐 2 颗独立 `5.1kΩ` CC 下拉电阻并接地、将电容升格至 `25V`、绘制高亮框；修复后 `SCH_Drc` 违规 = `0` 且 `format validate` = `PASS` |
| **`examples/case-02-mcu-uart-xtal`** | 双串口芯片 `TXD-TXD / RXD-RXD` 同名直连冲突 + `8MHz` 晶振匹配电容误填 `22uF` | `npx tsx src/cli.ts fix examples/case-02-mcu-uart-xtal -o artifacts/case-02` | 检出串口同名反接与晶振负载电容数量级错误；自动交叉对调 `UART_TX/UART_RX` 标签并将电容修正为 `22pF`；修复后复查隐患清零 |
| **`examples/case-03-i2c-open-drain`** | `AHT20` 温湿度传感器 `I2C_SDA / I2C_SCL` 总线漏接上拉电阻 | `npx tsx src/cli.ts fix examples/case-03-i2c-open-drain -o artifacts/case-03` | 检出 2 条开漏总线缺失上拉；自动放置 2 颗 `4.7kΩ` 电阻上拉至 `3V3` 并完成正交连线；`format validate` = `PASS` |
| **`examples/case-04-datasheet-margin`** | `SY8089` 降压芯片 `IN` 脚误接 `12V` 超出手册 `6.0V` 极限且 `EN` 使能脚悬空 | `npx tsx src/cli.ts fix examples/case-04-datasheet-margin -d examples/case-04-datasheet-margin/SY8089_Datasheet_Excerpt.md -o artifacts/case-04` | 结合外挂 Datasheet 检出 `IN` 超压与 `EN` 悬空 **2 项跨手册违规**，输出手册条款依据并在画布生成批注框 |
| **`examples/case-05-golden-555-typec`** | **零缺陷黄金基准板**：合规 Type-C + `TP4056` 锂电充电 + `NE555` 呼吸灯完整工程 | `npx tsx src/cli.ts audit examples/case-05-golden-555-typec -o artifacts/case-05` | 审查结论为 **`PASS`（健康分 `100/100`，`0` 误报）**，验证审查器严谨性 |

### 一键运行全量目标验收（5 组正常案例 + 3 组异常容错案例）
```bash
npm run verify:acceptance
```
运行完成后将在 `artifacts/acceptance-summary.json` 输出逐项核验结果，对应详情见 👉 **[ACCEPTANCE_TABLE.md](./ACCEPTANCE_TABLE.md)**。

---

## 五、 多模型厂商兼容性配置与验证

复制 `.env.example` 为 `.env`，填入任意一家或多家厂商 API Key（未配置 Key 时确定性图论引擎仍可 100% 离线运行）：

| 厂商标识 (`--provider`) | 模型厂商 | 环境变量名 | 默认验证模型版本 |
| :--- | :--- | :--- | :--- |
| `deepseek` | DeepSeek（深度求索） | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| `codex` | OpenAI / Codex | `OPENAI_API_KEY` | `gpt-4o-mini` |
| `google` | Google Gemini | `GEMINI_API_KEY` | `gemini-2.5-flash` |
| `doubao` | ByteDance 豆包（火山方舟） | `DOUBAO_API_KEY` | `doubao-1-5-pro-32k-250115` |
| `qwen` | 阿里云通义千问 | `DASHSCOPE_API_KEY` | `qwen-plus` |
| `glm` | 智谱清言 GLM | `ZHIPU_API_KEY` | `glm-4-flash` |
| `ollama` | Ollama 本地开源模型 | 无需 Key | `qwen2.5:7b` |

使用同一作品版本和同一测试样例批量生成多厂商兼容性矩阵：
```bash
npm run bench:models
```

---

## 六、 作为 MCP Server / Agent Skill 接入主流 AI 平台

- **MCP Server 接入**（支持 Claude Code、Google Antigravity、Trae、Codex、QoderWork）：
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
- **Agent Skill 接入**：仓库根目录已内置标准 `[SKILL.md](./SKILL.md)`，可直接挂载至个人或工作区 `skills/` 目录。

---

## 七、 开源协议

本项目基于 [MIT License](./LICENSE) 开源。`#嘉立创EDA AI生态热身赛`
