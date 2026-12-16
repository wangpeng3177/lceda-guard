# Agent 与 MCP 接入指南

`LCEDA-Guard` 同时提供命令行（CLI）、stdio MCP Server 与 Skill 定义（根目录 `SKILL.md`），可直接接入支持 MCP 或 Skill 协议的编码 Agent。

## 前置准备

1. 本地已安装 Node.js >= 20，并完成依赖安装：
   ```bash
   git clone https://github.com/wangpeng3177/lceda-guard.git
   cd lceda-guard
   npm install
   ```
2. 仅做只读源码审查（`audit --fast-source`）不要求打开嘉立创EDA；如需执行画布自动修复（`fix`）与截图导出，需先安装并打开嘉立创EDA专业版桌面端（`>= v4.1.70`）。
3. 如需开启大模型跨手册推理，复制 `.env.example` 为 `.env` 并填入对应厂商 API Key；不填 Key 时工具自动以离线确定性规则引擎运行。

---

## 各客户端配置方式

将下文中的 `/path/to/lceda-guard` 替换为本机仓库绝对路径（Windows 建议使用正斜杠，例如 `C:/work/lceda-guard`）。

### 1. Claude Code

在项目根目录或用户目录的 `.mcp.json` 中添加：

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

也可直接用 CLI 命令注册：

```bash
claude mcp add lceda-guard -- npx tsx /path/to/lceda-guard/src/cli.ts mcp
```

### 2. Antigravity

- **MCP 接入**：在 MCP 配置文件（`mcp_config.json`）的 `mcpServers` 字段中加入与上方相同的 `lceda-guard` 条目。
- **Skill 接入**：将本仓库根目录的 `SKILL.md` 放到工作区 `.agents/skills/lceda-guard/SKILL.md` 或全局 `~/.gemini/config/skills/lceda-guard/SKILL.md`。

### 3. Trae

在 Trae 的 MCP 设置中选择「手动添加（JSON）」，粘贴以下配置：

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

---

## MCP 工具参数说明

| 工具名 | 用途 | 必填参数 | 可选参数 |
| :--- | :--- | :--- | :--- |
| `lceda_guard_detect` | 探测本地 `lceda-pro` 路径、版本号、Bridge 连通状态与运行模式 | 无 | 无 |
| `lceda_guard_audit` | 对单页或多页 `.eprj3`/`.esch2` 执行电源树推导与电气语义审查 | `targetPath` | `datasheetPath`, `provider` |
| `lceda_guard_fix` | 审查并在隔离沙箱中执行 `SCH_Source*` 自动修复、画布标注框、DRC 与 `format validate` | `targetPath` | `outputDir`, `datasheetPath`, `provider` |
| `lceda_guard_report_summary` | 读取已生成的 `audit-report.json`（或报告目录），返回精简统计与检出项摘要 | `reportPath` | 无 |

### 常见错误码

MCP Server 遵循 JSON-RPC 2.0 错误码约定：

- `-32700`：输入不是合法的 JSON 字符串。
- `-32601`：调用了未实现的 JSON-RPC 方法。
- `-32602`：缺少必填参数（如 `targetPath` / `reportPath`）或工具名不存在。
- `-32001`：输入文件/目录校验失败，错误消息带结构化前缀（如 `[TARGET_NOT_FOUND]`、`[UNSUPPORTED_FILE_TYPE]`、`[EMPTY_SCHEMATIC]`、`[REPORT_NOT_FOUND]`）。
- `-32000`：运行时异常（例如执行 `fix` 时嘉立创EDA桌面端未启动）。

---

## 推荐调用顺序

1. 先调 `lceda_guard_detect` 确认客户端状态。
2. 调 `lceda_guard_audit`（传入工程目录或 `.eprj3` 路径，有芯片手册时附带 `datasheetPath`）查看问题清单与待人工确认器件。
3. 确认需要写回画布时，再调 `lceda_guard_fix` 并指定 `outputDir`；生成产物后可用 `lceda_guard_report_summary` 快速读取精简结果，避免把完整大 JSON 直接塞进上下文。
