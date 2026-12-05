import 'dotenv/config';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SUPPORTED_PROVIDERS, resolveProviderCredentials, runLlmDatasheetAudit } from '../src/engine/llm-auditor.js';
import { parseEsch2ToSchematicGraph } from '../src/eda/extractor.js';

async function main() {
  const case04Esch = path.resolve('examples/case-04-datasheet-margin/sch/Schematic1/P1.esch2');
  const case04Ds = path.resolve('examples/case-04-datasheet-margin/SY8089_Datasheet_Excerpt.md');

  const eschText = readFileSync(case04Esch, 'utf8');
  const dsText = readFileSync(case04Ds, 'utf8');
  const graph = parseEsch2ToSchematicGraph(eschText, {
    projectName: 'case-04-datasheet-margin',
    projectPath: case04Esch,
  });

  const rows: Array<{
    provider: string;
    displayName: string;
    model: string;
    configured: boolean;
    passed: boolean;
    findingsCount: number;
    latencyMs: number;
    note: string;
  }> = [];

  for (const [id, cfg] of Object.entries(SUPPORTED_PROVIDERS)) {
    const creds = resolveProviderCredentials(id);
    if (!creds) {
      rows.push({
        provider: id,
        displayName: cfg.displayName,
        model: cfg.defaultModel,
        configured: false,
        passed: false,
        findingsCount: 0,
        latencyMs: 0,
        note: `未配置 ${cfg.apiKeyEnv}`,
      });
      continue;
    }

    const t0 = Date.now();
    const res = await runLlmDatasheetAudit(graph, {
      provider: id,
      datasheetText: dsText,
      timeoutMs: 30000,
    });
    const elapsed = Date.now() - t0;
    const ok = res.findings.length > 0 && !res.degradedReason;
    rows.push({
      provider: id,
      displayName: cfg.displayName,
      model: creds.model,
      configured: true,
      passed: ok,
      findingsCount: res.findings.length,
      latencyMs: elapsed,
      note: res.degradedReason ?? '实测通过结构化 JSON 输出与跨手册违规检出',
    });
  }

  mkdirSync(path.resolve('artifacts'), { recursive: true });
  writeFileSync(path.resolve('artifacts/model-compatibility.json'), JSON.stringify(rows, null, 2), 'utf8');

  const md = [
    '# 多模型厂商兼容性验证记录 (#嘉立创EDA AI生态热身赛)',
    '',
    '- **统一测试工程**: `examples/case-04-datasheet-margin` (`SY8089` 12V 超压与 EN 悬空跨手册审查样例)',
    '- **复现命令**: `npm run bench:models`',
    '',
    '| 厂商标识 | 厂商名称 | 验证模型版本 | Key 状态 | 实测结果 | 检出隐患数 | 耗时 (ms) | 备注 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    ...rows.map(
      (r) =>
        `| \`${r.provider}\` | ${r.displayName} | \`${r.model}\` | ${r.configured ? '已配置' : '待填入'} | ${
          r.passed ? '✅ PASS' : r.configured ? '⚠️ 降级保护' : '⏸️ 跳过'
        } | ${r.findingsCount} | ${r.latencyMs} | ${r.note} |`
    ),
    '',
  ].join('\n');

  writeFileSync(path.resolve('artifacts/MODEL_COMPATIBILITY.md'), md, 'utf8');
  console.log(md);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
