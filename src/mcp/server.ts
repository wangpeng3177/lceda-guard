import readline from 'node:readline';
import { detectEdaClient } from '../eda/detector.js';
import { SUPPORTED_PROVIDERS } from '../engine/llm-auditor.js';

export interface McpToolHandlers {
  onAudit: (args: { targetPath: string; datasheetPath?: string; provider?: string }) => Promise<unknown>;
  onFix: (args: { targetPath: string; outputDir?: string; datasheetPath?: string; provider?: string }) => Promise<unknown>;
}

/**
 * Lightweight zero-dependency JSON-RPC 2.0 stdio MCP Server for LCEDA-Guard.
 * Allows Claude Code, Google Antigravity, Codex, Trae, QoderWork, and DSH to invoke LCEDA-Guard directly.
 */
export function startMcpStdioServer(handlers: McpToolHandlers): void {
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
  });

  const send = (payload: unknown) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }

    const { id, method, params } = req;

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'lceda-guard-mcp', version: '0.2.0' },
          },
        });
        return;
      }

      if (method === 'notifications/initialized') {
        return;
      }

      if (method === 'tools/list') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: 'lceda_guard_detect',
                description: '探测本地嘉立创EDA专业版 (v4.1.70+) CLI 路径、Bridge 连通状态与运行模式',
                inputSchema: { type: 'object', properties: {} },
              },
              {
                name: 'lceda_guard_audit',
                description: '对嘉立创EDA原理图工程 (.eprj3 / .esch2) 执行电源树推导与跨手册语义避坑审查',
                inputSchema: {
                  type: 'object',
                  properties: {
                    targetPath: { type: 'string', description: '目标 .eprj3 工程路径或 .esch2 原理图源码路径' },
                    datasheetPath: { type: 'string', description: '可选芯片手册规格文本路径' },
                    provider: {
                      type: 'string',
                      description: `可选大模型厂商 (${Object.keys(SUPPORTED_PROVIDERS).join('|')})`,
                    },
                  },
                  required: ['targetPath'],
                },
              },
              {
                name: 'lceda_guard_fix',
                description: '对嘉立创EDA原理图执行跨手册隐患审查，并调用 SCH_Source* API 自动补齐阻容/修正参数/绘制批注框并过 DRC',
                inputSchema: {
                  type: 'object',
                  properties: {
                    targetPath: { type: 'string', description: '目标 .eprj3 工程路径或 .esch2 原理图源码路径' },
                    outputDir: { type: 'string', description: '修复产物与报告输出目录' },
                    datasheetPath: { type: 'string', description: '可选芯片手册规格文本路径' },
                    provider: { type: 'string', description: '可选大模型厂商标识' },
                  },
                  required: ['targetPath'],
                },
              },
            ],
          },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = String(params?.name ?? '');
        const toolArgs = (params?.arguments ?? {}) as Record<string, string>;

        if (toolName === 'lceda_guard_detect') {
          const client = await detectEdaClient({ probeBridge: true });
          send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(client, null, 2) }] },
          });
          return;
        }

        if (toolName === 'lceda_guard_audit') {
          const res = await handlers.onAudit({
            targetPath: toolArgs.targetPath,
            datasheetPath: toolArgs.datasheetPath,
            provider: toolArgs.provider,
          });
          send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] },
          });
          return;
        }

        if (toolName === 'lceda_guard_fix') {
          const res = await handlers.onFix({
            targetPath: toolArgs.targetPath,
            outputDir: toolArgs.outputDir,
            datasheetPath: toolArgs.datasheetPath,
            provider: toolArgs.provider,
          });
          send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] },
          });
          return;
        }

        throw new Error(`未知 MCP 工具: ${toolName}`);
      }

      if (id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${String(method)}` },
        });
      }
    } catch (err) {
      if (id !== undefined) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  });
}
