import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { detectEdaClient } from '../eda/detector.js';
import { GuardInputError } from '../eda/extractor.js';
import { SUPPORTED_PROVIDERS } from '../engine/llm-auditor.js';
import { AuditReport } from '../engine/types.js';
import { TOOL_VERSION } from '../version.js';

export interface McpToolHandlers {
  onDetect?: () => Promise<unknown>;
  onAudit: (args: { targetPath: string; datasheetPath?: string; provider?: string }) => Promise<unknown>;
  onFix: (args: { targetPath: string; outputDir?: string; datasheetPath?: string; provider?: string }) => Promise<unknown>;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export function summarizeAuditReportFile(reportPath: string): Record<string, unknown> {
  if (!reportPath || !existsSync(reportPath)) {
    throw new GuardInputError('REPORT_NOT_FOUND', `审查报告路径不存在: ${reportPath}`);
  }
  const resolved = path.resolve(reportPath);
  const jsonFile = statSync(resolved).isDirectory() ? path.join(resolved, 'audit-report.json') : resolved;
  if (!existsSync(jsonFile)) {
    throw new GuardInputError('REPORT_NOT_FOUND', `目录中未找到 audit-report.json: ${resolved}`);
  }

  let report: AuditReport;
  try {
    report = JSON.parse(readFileSync(jsonFile, 'utf8')) as AuditReport;
  } catch (err) {
    throw new GuardInputError(
      'INVALID_REPORT_JSON',
      `无法解析审查报告 JSON (${jsonFile}): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const severityCounts: Record<string, number> = { CRITICAL: 0, ERROR: 0, WARNING: 0, INFO: 0 };
  for (const f of report.findings ?? []) {
    severityCounts[f.severity] = (severityCounts[f.severity] ?? 0) + 1;
  }

  return {
    reportFile: jsonFile,
    projectName: report.projectSummary?.projectName,
    pageName: report.projectSummary?.pageName,
    status: report.status,
    score: report.score,
    componentCount: report.projectSummary?.componentCount,
    netCount: report.projectSummary?.netCount,
    severityCounts,
    findings: (report.findings ?? []).map((f) => ({
      id: f.id,
      severity: f.severity,
      category: f.category,
      title: f.title,
      designators: f.designators,
      nets: f.nets,
      autoFixable: f.autoFixable,
    })),
    unverifiedComponents: report.unverifiedComponents ?? [],
    repairSummary: report.repairSummary
      ? {
          appliedCount: report.repairSummary.appliedCount,
          annotatedCount: report.repairSummary.annotatedCount,
          postRepairDrcPassed: report.repairSummary.postRepairDrcPassed,
          postRepairDrcViolationCount: report.repairSummary.postRepairDrcViolationCount,
          formatValidateOk: report.repairSummary.formatValidateOk,
        }
      : undefined,
  };
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  handlers: McpToolHandlers
): Promise<JsonRpcResponse | null> {
  const { id, method, params } = req;
  const replyId = id ?? null;

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: replyId,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'lceda-guard-mcp', version: TOOL_VERSION },
        },
      };
    }

    if (method === 'notifications/initialized') {
      return null;
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: replyId,
        result: {
          tools: [
            {
              name: 'lceda_guard_detect',
              description: '探测本地嘉立创EDA专业版 (v4.1.70+) CLI 路径、Bridge 连通状态与运行模式',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'lceda_guard_audit',
              description: '对嘉立创EDA原理图工程 (.eprj3 / .esch2，支持多页合并) 执行电源树推导与电气语义审查',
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
              description: '审查原理图并调用 SCH_Source* API 自动补件/改属性/对调标签/画批注框，随后跑 DRC 与 format validate 复核',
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
            {
              name: 'lceda_guard_report_summary',
              description: '读取已生成的 audit-report.json（或报告目录），返回精简结构化摘要（分数、分级别统计、检出项与待人工确认器件）',
              inputSchema: {
                type: 'object',
                properties: {
                  reportPath: { type: 'string', description: 'audit-report.json 文件路径或包含该文件的输出目录' },
                },
                required: ['reportPath'],
              },
            },
          ],
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name ?? '');
      const toolArgs = (params?.arguments ?? {}) as Record<string, string | undefined>;

      if (toolName === 'lceda_guard_detect') {
        const client = handlers.onDetect
          ? await handlers.onDetect()
          : await detectEdaClient({ probeBridge: true });
        return {
          jsonrpc: '2.0',
          id: replyId,
          result: { content: [{ type: 'text', text: JSON.stringify(client, null, 2) }] },
        };
      }

      if (toolName === 'lceda_guard_audit') {
        if (!toolArgs.targetPath) {
          return {
            jsonrpc: '2.0',
            id: replyId,
            error: { code: -32602, message: 'INVALID_PARAMS: lceda_guard_audit 缺少必填参数 targetPath' },
          };
        }
        const res = await handlers.onAudit({
          targetPath: toolArgs.targetPath,
          datasheetPath: toolArgs.datasheetPath,
          provider: toolArgs.provider,
        });
        return {
          jsonrpc: '2.0',
          id: replyId,
          result: { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] },
        };
      }

      if (toolName === 'lceda_guard_fix') {
        if (!toolArgs.targetPath) {
          return {
            jsonrpc: '2.0',
            id: replyId,
            error: { code: -32602, message: 'INVALID_PARAMS: lceda_guard_fix 缺少必填参数 targetPath' },
          };
        }
        const res = await handlers.onFix({
          targetPath: toolArgs.targetPath,
          outputDir: toolArgs.outputDir,
          datasheetPath: toolArgs.datasheetPath,
          provider: toolArgs.provider,
        });
        return {
          jsonrpc: '2.0',
          id: replyId,
          result: { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] },
        };
      }

      if (toolName === 'lceda_guard_report_summary') {
        if (!toolArgs.reportPath) {
          return {
            jsonrpc: '2.0',
            id: replyId,
            error: { code: -32602, message: 'INVALID_PARAMS: lceda_guard_report_summary 缺少必填参数 reportPath' },
          };
        }
        const summary = summarizeAuditReportFile(toolArgs.reportPath);
        return {
          jsonrpc: '2.0',
          id: replyId,
          result: { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] },
        };
      }

      return {
        jsonrpc: '2.0',
        id: replyId,
        error: { code: -32602, message: `UNKNOWN_TOOL: 未知 MCP 工具 "${toolName}"` },
      };
    }

    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id: replyId,
        error: { code: -32601, message: `Method not found: ${String(method)}` },
      };
    }
    return null;
  } catch (err) {
    if (id === undefined) return null;
    if (err instanceof GuardInputError) {
      return {
        jsonrpc: '2.0',
        id: replyId,
        error: { code: -32001, message: `[${err.code}] ${err.message}` },
      };
    }
    return {
      jsonrpc: '2.0',
      id: replyId,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * Lightweight zero-dependency JSON-RPC 2.0 stdio MCP Server for LCEDA-Guard.
 */
export function startMcpStdioServer(
  handlers: McpToolHandlers,
  io?: { input?: Readable; output?: Writable }
): readline.Interface {
  const input = io?.input ?? process.stdin;
  const output = io?.output ?? process.stdout;

  const rl = readline.createInterface({
    input,
    terminal: false,
  });

  const send = (payload: JsonRpcResponse) => {
    output.write(`${JSON.stringify(payload)}\n`);
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON-RPC payload' },
      });
      return;
    }

    const res = await handleMcpRequest(req, handlers);
    if (res) send(res);
  });

  return rl;
}
