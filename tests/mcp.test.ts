import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { startMcpStdioServer } from '../src/mcp/server.js';
import { AuditReport } from '../src/engine/types.js';
import { TOOL_VERSION } from '../src/version.js';

function createMcpHarness() {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      lines.push(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
      idx = buf.indexOf('\n');
    }
  });

  const rl = startMcpStdioServer(
    {
      onDetect: async () => ({ ok: true, version: '4.1.126', runMode: 'ONLINE' }),
      onAudit: async (args) => ({ audited: args.targetPath, score: 100 }),
      onFix: async (args) => ({ fixed: args.targetPath, appliedCount: 2 }),
    },
    { input, output }
  );

  async function sendAndWait(rawLine: string, expectReply = true): Promise<Record<string, any> | null> {
    const prevCount = lines.length;
    input.write(`${rawLine}\n`);
    if (!expectReply) {
      await new Promise((r) => setTimeout(r, 20));
      return null;
    }
    for (let i = 0; i < 50; i++) {
      if (lines.length > prevCount) {
        return JSON.parse(lines[lines.length - 1]);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for MCP JSON-RPC response');
  }

  return {
    send: (obj: Record<string, unknown>, expectReply = true) => sendAndWait(JSON.stringify(obj), expectReply),
    sendRaw: (raw: string) => sendAndWait(raw, true),
    close: () => {
      rl.close();
      input.end();
      output.end();
    },
  };
}

describe('LCEDA-Guard MCP JSON-RPC stdio protocol', () => {
  it('handles initialize, tools/list, notifications/initialized, and error codes over stdio', async () => {
    const mcp = createMcpHarness();
    try {
      const init = await mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      expect(init?.result?.serverInfo?.name).toBe('lceda-guard-mcp');
      expect(init?.result?.serverInfo?.version).toBe(TOOL_VERSION);

      const notif = await mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
      expect(notif).toBeNull();

      const list = await mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const toolNames = (list?.result?.tools as Array<{ name: string }>).map((t) => t.name);
      expect(toolNames).toEqual([
        'lceda_guard_detect',
        'lceda_guard_audit',
        'lceda_guard_fix',
        'lceda_guard_report_summary',
      ]);

      const missingParam = await mcp.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'lceda_guard_audit', arguments: {} },
      });
      expect(missingParam?.error?.code).toBe(-32602);
      expect(missingParam?.error?.message).toContain('targetPath');

      const unknownTool = await mcp.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'no_such_tool', arguments: {} },
      });
      expect(unknownTool?.error?.code).toBe(-32602);

      const unknownMethod = await mcp.send({ jsonrpc: '2.0', id: 5, method: 'resources/unknown' });
      expect(unknownMethod?.error?.code).toBe(-32601);

      const badJson = await mcp.sendRaw('{not valid json');
      expect(badJson?.error?.code).toBe(-32700);
    } finally {
      mcp.close();
    }
  });

  it('summarizes an audit-report.json directory via lceda_guard_report_summary and reports missing files cleanly', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lceda-mcp-'));
    const mcp = createMcpHarness();
    try {
      const report: AuditReport = {
        toolVersion: TOOL_VERSION,
        timestamp: '2026-12-16T14:35:00.000Z',
        edaClientVersion: '4.1.126.e878aa07',
        edaRunMode: 'ONLINE',
        llmProviderUsed: null,
        llmModelUsed: null,
        projectSummary: {
          projectName: 'mcp-test-board',
          projectUuid: 'p1',
          schematicName: 'Schematic1',
          pageName: 'P1',
          componentCount: 5,
          netCount: 7,
          inferredPowerRails: [],
        },
        status: 'FAIL_WITH_RISKS',
        score: 72,
        findings: [
          {
            id: 'TYPEC-CC-J1',
            category: 'TYPEC_CC_CONFIG',
            severity: 'CRITICAL',
            title: 'J1 缺 5.1k 下拉',
            designators: ['J1'],
            nets: ['UNCONNECTED'],
            evidence: 'CC1/CC2 悬空',
            datasheetReference: 'USB-C Spec',
            suggestion: '补 5.1kΩ',
            detectedBy: 'deterministic-graph',
            autoFixable: true,
            repairActions: [],
          },
        ],
        unverifiedComponents: [{ designator: 'U9', name: 'UNKNOWN_IC', reason: '无手册' }],
      };
      writeFileSync(path.join(tmpDir, 'audit-report.json'), JSON.stringify(report), 'utf8');

      const res = await mcp.send({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'lceda_guard_report_summary', arguments: { reportPath: tmpDir } },
      });
      const payload = JSON.parse(res?.result?.content?.[0]?.text);
      expect(payload.projectName).toBe('mcp-test-board');
      expect(payload.score).toBe(72);
      expect(payload.severityCounts.CRITICAL).toBe(1);
      expect(payload.unverifiedComponents).toHaveLength(1);

      const missing = await mcp.send({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'lceda_guard_report_summary',
          arguments: { reportPath: path.join(tmpDir, 'does-not-exist') },
        },
      });
      expect(missing?.error?.code).toBe(-32001);
      expect(missing?.error?.message).toContain('REPORT_NOT_FOUND');
    } finally {
      mcp.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps TOOL_VERSION, package.json version, and MCP serverInfo version in sync at 1.0.0', async () => {
    const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')) as { version: string };
    expect(TOOL_VERSION).toBe('1.0.0');
    expect(pkg.version).toBe(TOOL_VERSION);

    const mcp = createMcpHarness();
    try {
      const init = await mcp.send({ jsonrpc: '2.0', id: 20, method: 'initialize', params: {} });
      expect(init?.result?.serverInfo?.version).toBe(TOOL_VERSION);
    } finally {
      mcp.close();
    }
  });
});
