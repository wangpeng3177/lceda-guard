import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateSubmissionSummaryFromFiles,
  parseAcceptanceSummary,
  parseRealWorldResults,
  renderSubmissionSummary,
} from '../src/report/summary.js';

describe('Submission summary generator', () => {
  it('generates a <=1500-char factual draft from repo acceptance-summary.json without fabricating optional results', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lceda-summary-'));
    try {
      const outPath = path.join(tmpDir, 'SUBMISSION_SUMMARY.md');
      const acceptancePath = path.resolve('docs/evidence/acceptance-summary.json');
      const acc = parseAcceptanceSummary(readFileSync(acceptancePath, 'utf8'));
      const res = generateSubmissionSummaryFromFiles({
        acceptancePath,
        realWorldPath: path.join(tmpDir, 'MISSING_REAL_WORLD.md'),
        modelsPath: path.join(tmpDir, 'missing-models.json'),
        outputPath: outPath,
      });

      expect(res.sources).toEqual({ acceptance: true, realWorld: false, models: false });
      expect(res.charCount).toBeLessThanOrEqual(1500);
      expect(res.content).toContain(`共 ${acc.totalCases} 项案例通过 ${acc.passedCases} 项`);
      expect(res.content).toContain('4.1.126');
      expect(res.content).toContain('暂未检测到多模型联网测试结果');
      expect(res.content).toContain('当前暂无外部工程实测记录');
      expect(res.content).not.toMatch(/[✅⚠️⏸️🚀]/u);
      expect(res.content).not.toMatch(/赋能|降维|黄金板|全链路闭环/);
      expect(readFileSync(outPath, 'utf8')).toBe(res.content);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses REAL_WORLD_RESULTS.md tables and passed model benchmarks accurately', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lceda-summary-full-'));
    try {
      const acceptancePath = path.join(tmpDir, 'acceptance.json');
      const realWorldPath = path.join(tmpDir, 'REAL_WORLD_RESULTS.md');
      const modelsPath = path.join(tmpDir, 'models.json');
      const outPath = path.join(tmpDir, 'SUBMISSION_SUMMARY.md');

      writeFileSync(
        acceptancePath,
        JSON.stringify({
          generatedAt: '2026-12-18T10:00:00.000Z',
          totalCases: 10,
          passedCases: 10,
          weightedCompletionRatePercent: 100,
          meetsOfficial80PercentGate: true,
          results: [{ id: 'Case-01', type: 'normal', passed: true }],
        }),
        'utf8'
      );

      writeFileSync(
        realWorldPath,
        [
          '# 真实工程实测记录',
          '',
          '| 工程名 / 来源 | 检出项 | 确认成立数 | 误报数 | 修正说明 |',
          '| :--- | :--- | :--- | :--- | :--- |',
          '| esp32-sensor-node | 4 | 3 | 1 | 过滤外接排针的误报 |',
          '| usb-pd-sink | 2 | 2 | 0 | 无 |',
        ].join('\n'),
        'utf8'
      );

      writeFileSync(
        modelsPath,
        JSON.stringify([
          { provider: 'deepseek', model: 'deepseek-chat', configured: true, passed: true, latencyMs: 920 },
          { provider: 'qwen', model: 'qwen-plus', configured: true, passed: true, latencyMs: 1140 },
          { provider: 'google', model: 'gemini-2.5-flash', configured: false, passed: false, latencyMs: 0 },
        ]),
        'utf8'
      );

      const res = generateSubmissionSummaryFromFiles({
        acceptancePath,
        realWorldPath,
        modelsPath,
        outputPath: outPath,
      });

      expect(res.sources).toEqual({ acceptance: true, realWorld: true, models: true });
      expect(res.charCount).toBeLessThanOrEqual(1500);
      expect(res.content).toContain('已通过 2 家模型联网测试（deepseek(deepseek-chat, 920ms)、qwen(qwen-plus, 1140ms)）');
      expect(res.content).not.toContain('gemini-2.5-flash');
      expect(res.content).toContain('已实测 2 个外部工程，确认成立 5 项，误报 1 项，修正说明：过滤外接排针的误报');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not claim pass when configured models fail and enforces maxChars ceiling', () => {
    const rw = parseRealWorldResults('- board-a: 2 findings\n- board-b: 1 finding');
    expect(rw.boardCount).toBe(2);
    expect(rw.confirmedTotal).toBeNull();

    const text = renderSubmissionSummary({
      acceptance: null,
      realWorldMarkdown: '| 工程 | 确认成立数 | 误报数 | 修正说明 |\n| :--- | :--- | :--- | :--- |\n| b1 | 1 | 0 | ' + 'x'.repeat(2000) + ' |',
      modelResults: [
        { provider: 'deepseek', model: 'deepseek-chat', configured: true, passed: false },
      ],
      maxChars: 1500,
    });

    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text).toContain('暂未通过结构化输出校验');
    expect(text).toContain('尚未生成 `docs/evidence/acceptance-summary.json`');
  });

  it('rejects malformed acceptance JSON clearly', () => {
    expect(() => parseAcceptanceSummary('{"foo": 1}')).toThrow(/totalCases/);
  });
});
