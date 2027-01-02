import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { detectEdaClient } from './eda/detector.js';
import { extractSchematicGraph } from './eda/extractor.js';
import { executeSchematicRepairs } from './eda/repairer.js';
import { runDeterministicAudit } from './engine/rule-auditor.js';
import { collectUnverifiedComponents, runLlmDatasheetAudit } from './engine/llm-auditor.js';
import { AuditFinding, AuditReport } from './engine/types.js';
import { renderHtmlReport, renderMarkdownReport } from './report/reporter.js';
import { TOOL_VERSION } from './version.js';

export { TOOL_VERSION };

function computeHealthScore(findings: AuditFinding[]): number {
  let score = 100;
  for (const f of findings) {
    if (f.severity === 'CRITICAL') score -= 28;
    else if (f.severity === 'ERROR') score -= 18;
    else if (f.severity === 'WARNING') score -= 8;
    else score -= 3;
  }
  return Math.max(0, score);
}

function mergeFindings(detFindings: AuditFinding[], llmFindings: AuditFinding[]): AuditFinding[] {
  const seenIds = new Set<string>();
  const seenBroad = new Set<string>();
  const out: AuditFinding[] = [];

  for (const f of detFindings) {
    if (seenIds.has(f.id)) continue;
    seenIds.add(f.id);
    seenBroad.add(`${f.category}:${f.designators.slice().sort().join(',')}:${f.nets.slice().sort().join(',')}`);
    out.push(f);
  }

  for (const f of llmFindings) {
    const broad = `${f.category}:${f.designators.slice().sort().join(',')}:${f.nets.slice().sort().join(',')}`;
    if (seenIds.has(f.id) || seenBroad.has(broad)) continue;
    seenIds.add(f.id);
    seenBroad.add(broad);
    out.push(f);
  }

  return out;
}

export async function runAuditWorkflow(options: {
  targetPath: string;
  outputDir?: string;
  datasheetPath?: string;
  provider?: string;
  preferLiveCli?: boolean;
  performFix?: boolean;
}): Promise<{
  report: AuditReport;
  markdownPath?: string;
  htmlPath?: string;
  jsonPath?: string;
  repairedEsch2Path?: string;
}> {
  const client = await detectEdaClient({ probeBridge: true });
  if (!client.ok) {
    throw new Error(client.error ?? '嘉立创EDA专业版 CLI 环境未就绪');
  }

  const datasheetText =
    options.datasheetPath && existsSync(options.datasheetPath)
      ? readFileSync(options.datasheetPath, 'utf8')
      : undefined;

  const { graph, esch2Path, epro2Path, esch2Content } = await extractSchematicGraph(options.targetPath, client, {
    preferLiveCli: options.preferLiveCli ?? true,
  });

  const detFindings = runDeterministicAudit(graph);
  const llmRes = await runLlmDatasheetAudit(graph, {
    provider: options.provider,
    datasheetText,
    existingFindings: detFindings,
  });

  const mergedFindings = mergeFindings(detFindings, llmRes.findings);
  const unverifiedComponents = collectUnverifiedComponents(graph, datasheetText);

  let repairSummary: AuditReport['repairSummary'];
  let repairedEsch2Path: string | undefined;

  const outDir = options.outputDir ? path.resolve(options.outputDir) : undefined;
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
  }

  if (options.performFix && outDir) {
    if (!client.doctor?.connected) {
      throw new Error('执行自动修复需要嘉立创EDA专业版桌面端处于打开运行状态 (doctor.connected == true)。');
    }
    const fixRes = await executeSchematicRepairs({
      client,
      originalTargetPath: options.targetPath,
      graph,
      esch2Path,
      epro2Path,
      esch2Content,
      findings: mergedFindings,
      outputDir: outDir,
    });
    repairSummary = fixRes.summary;
    repairedEsch2Path = fixRes.repairedEsch2Path;
  }

  const report: AuditReport = {
    toolVersion: TOOL_VERSION,
    timestamp: new Date().toISOString(),
    edaClientVersion: client.version,
    edaRunMode: client.runMode ?? 'UNKNOWN',
    llmProviderUsed: llmRes.providerUsed,
    llmModelUsed: llmRes.modelUsed,
    projectSummary: {
      projectName: graph.projectName,
      projectUuid: graph.projectUuid,
      schematicName: graph.schematicName,
      pageName: graph.pageName,
      componentCount: graph.components.length,
      netCount: Object.keys(graph.nets).length,
      inferredPowerRails: Object.values(graph.powerRails),
    },
    status: mergedFindings.some((f) => f.severity === 'CRITICAL' || f.severity === 'ERROR')
      ? 'FAIL_WITH_RISKS'
      : 'PASS',
    score: computeHealthScore(mergedFindings),
    findings: mergedFindings,
    ...(unverifiedComponents.length > 0 ? { unverifiedComponents } : {}),
    repairSummary,
  };

  let markdownPath: string | undefined;
  let htmlPath: string | undefined;
  let jsonPath: string | undefined;

  if (outDir) {
    jsonPath = path.join(outDir, 'audit-report.json');
    markdownPath = path.join(outDir, 'AUDIT_REPORT.md');
    htmlPath = path.join(outDir, 'audit-report.html');
    writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
    writeFileSync(markdownPath, renderMarkdownReport(report, outDir), 'utf8');
    writeFileSync(htmlPath, renderHtmlReport(report, outDir), 'utf8');
  }

  return { report, markdownPath, htmlPath, jsonPath, repairedEsch2Path };
}
