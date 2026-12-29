import 'dotenv/config';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectEdaClient, type DetectedEdaClient } from '../src/eda/detector.js';
import { runAuditWorkflow } from '../src/index.js';

export interface ShowcaseOptions {
  outputDir?: string;
  openReport?: boolean;
  requireLive?: boolean;
}

export interface ShowcaseDeps {
  detectClient?: (opts: { probeBridge?: boolean }) => Promise<DetectedEdaClient>;
  runAudit?: typeof runAuditWorkflow;
  openHtml?: (htmlPath: string) => Promise<void>;
  log?: (line: string) => void;
}

export interface ShowcaseSummary {
  generatedAt: string;
  outputDir: string;
  client: {
    ok: boolean;
    version: string;
    runMode: string;
    connected: boolean;
  };
  case01Audit: {
    status: string;
    score: number;
    findingsCount: number;
    htmlPath?: string;
  };
  case01Fix: {
    executed: boolean;
    skippedReason?: string;
    appliedCount?: number;
    annotatedCount?: number;
    postRepairDrcViolationCount?: number;
    formatValidateOk?: boolean;
    remainingFindingsAfterFix?: number;
    htmlPath?: string;
  };
  openedHtmlPath?: string;
  case07Negative: {
    findingsCount: number;
    unverifiedCount: number;
    unverifiedDesignators: string[];
  };
}

/**
 * Open a local HTML report using the OS default browser without blocking Node exit.
 */
export async function openHtmlInBrowser(htmlPath: string): Promise<void> {
  const absPath = path.resolve(htmlPath);
  if (!existsSync(absPath)) {
    throw new Error(`找不到要打开的 HTML 报告: ${absPath}`);
  }

  let command: string;
  let args: string[];
  if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/c', 'start', '', absPath];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [absPath];
  } else {
    command = 'xdg-open';
    args = [absPath];
  }

  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

export function parseShowcaseArgs(argv: string[]): ShowcaseOptions {
  const opts: ShowcaseOptions = {
    outputDir: path.resolve('artifacts', 'showcase'),
    openReport: true,
    requireLive: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') {
      opts.openReport = false;
    } else if (arg === '--require-live') {
      opts.requireLive = true;
    } else if ((arg === '-o' || arg === '--out') && argv[i + 1]) {
      opts.outputDir = path.resolve(argv[++i]);
    }
  }
  return opts;
}

export async function runShowcase(
  options: ShowcaseOptions = {},
  deps: ShowcaseDeps = {}
): Promise<ShowcaseSummary> {
  const outputDir = path.resolve(options.outputDir ?? path.join('artifacts', 'showcase'));
  const openReport = options.openReport ?? true;
  const requireLive = options.requireLive ?? false;

  const detectClient = deps.detectClient ?? detectEdaClient;
  const runAudit = deps.runAudit ?? runAuditWorkflow;
  const openHtml = deps.openHtml ?? openHtmlInBrowser;
  const log = deps.log ?? console.log;

  mkdirSync(outputDir, { recursive: true });

  log('=== LCEDA-Guard 一键演示 (Showcase) ===');

  // 1. Environment detection
  log('\n[1/5] 检测本地嘉立创EDA专业版 CLI 与 Bridge 状态...');
  const client = await detectClient({ probeBridge: true });
  const connected = Boolean(client.doctor?.connected);
  log(
    `  -> 客户端: ${client.product || 'unknown'} | 版本: ${client.version || 'N/A'} | 模式: ${client.runMode ?? 'UNKNOWN'} | Bridge 在线: ${connected}`
  );
  if (!client.ok) {
    throw new Error(client.error ?? '未检测到可用的嘉立创EDA专业版 CLI 环境');
  }

  // 2. Case-01 audit (fast source)
  const case01Target = path.resolve('examples', 'case-01-typec-ldo');
  const case01AuditDir = path.join(outputDir, 'case-01-audit');
  log('\n[2/5] 审查 Case-01 (examples/case-01-typec-ldo)...');
  const auditRun = await runAudit({
    targetPath: case01Target,
    outputDir: case01AuditDir,
    preferLiveCli: false,
    performFix: false,
  });
  log(
    `  -> 结论: ${auditRun.report.status} | 评分: ${auditRun.report.score}/100 | 检出隐患: ${auditRun.report.findings.length} 项`
  );
  for (const f of auditRun.report.findings) {
    log(`     - [${f.severity}] ${f.title} (${f.designators.join(', ')})`);
  }

  // 3. Case-01 auto-fix + post-fix re-audit (requires live EDA desktop)
  const case01FixDir = path.join(outputDir, 'case-01-fix');
  let case01FixSummary: ShowcaseSummary['case01Fix'];
  if (connected) {
    log('\n[3/5] 执行 Case-01 自动修复、画布批注与 DRC/format 复核...');
    const fixRun = await runAudit({
      targetPath: case01Target,
      outputDir: case01FixDir,
      preferLiveCli: true,
      performFix: true,
    });
    let remainingAfterFix: number | undefined;
    if (fixRun.repairedEsch2Path) {
      const reAudit = await runAudit({
        targetPath: path.resolve(fixRun.repairedEsch2Path),
        preferLiveCli: false,
        performFix: false,
      });
      remainingAfterFix = reAudit.report.findings.length;
    }

    const rs = fixRun.report.repairSummary;
    case01FixSummary = {
      executed: true,
      appliedCount: rs?.appliedCount ?? 0,
      annotatedCount: rs?.annotatedCount ?? 0,
      postRepairDrcViolationCount: rs?.postRepairDrcViolationCount ?? 0,
      formatValidateOk: rs?.formatValidateOk,
      remainingFindingsAfterFix: remainingAfterFix,
      htmlPath: fixRun.htmlPath,
    };
    log(
      `  -> 自动修复: ${case01FixSummary.appliedCount} 项 | 画布批注: ${case01FixSummary.annotatedCount} 处 | DRC 违规: ${case01FixSummary.postRepairDrcViolationCount} | format validate: ${rs?.formatValidateOk ? 'PASS' : 'FAIL'}`
    );
    if (remainingAfterFix !== undefined) {
      log(`  -> 修复后源码复审剩余问题数: ${remainingAfterFix}`);
    }
  } else {
    if (requireLive) {
      throw new Error('执行实时自动修复需要本地嘉立创EDA专业版处于打开状态 (doctor.connected == true)。');
    }
    const reason = '本地嘉立创EDA专业版未在线 (doctor.connected = false)，跳过实时自动修复与对比截图';
    log(`\n[3/5] [SKIP] ${reason}`);
    case01FixSummary = {
      executed: false,
      skippedReason: reason,
    };
  }

  // 4. Open before/after HTML report (fallback to Case-01 audit HTML if live fix was skipped)
  const targetHtmlPath = case01FixSummary.htmlPath ?? auditRun.htmlPath;
  log('\n[4/5] 准备打开交互式 HTML 审查报告...');
  if (targetHtmlPath && openReport) {
    await openHtml(targetHtmlPath);
    log(`  -> 已在默认浏览器打开: ${path.resolve(targetHtmlPath)}`);
  } else if (targetHtmlPath) {
    log(`  -> 已跳过自动拉起浏览器 (--no-open)，报告路径: ${path.resolve(targetHtmlPath)}`);
  } else {
    log('  -> 未生成 HTML 报告路径');
  }

  // 5. Case-07 missing-datasheet negative check
  const case07Target = path.resolve('examples', 'case-07-missing-datasheet-neg');
  const case07Dir = path.join(outputDir, 'case-07-neg');
  log('\n[5/5] 核验 Case-07 资料缺失负例 (examples/case-07-missing-datasheet-neg)...');
  const negRun = await runAudit({
    targetPath: case07Target,
    outputDir: case07Dir,
    preferLiveCli: false,
    performFix: false,
  });
  const unverified = negRun.report.unverifiedComponents ?? [];
  log(
    `  -> 检出违规数: ${negRun.report.findings.length} (预期 0 误报) | 待人工确认器件: ${unverified.length} 个 (${unverified.map((u) => `${u.designator}:${u.name}`).join(', ') || '无'})`
  );

  const summary: ShowcaseSummary = {
    generatedAt: new Date().toISOString(),
    outputDir,
    client: {
      ok: client.ok,
      version: client.version,
      runMode: client.runMode ?? 'UNKNOWN',
      connected,
    },
    case01Audit: {
      status: auditRun.report.status,
      score: auditRun.report.score,
      findingsCount: auditRun.report.findings.length,
      htmlPath: auditRun.htmlPath,
    },
    case01Fix: case01FixSummary,
    openedHtmlPath: targetHtmlPath && openReport ? targetHtmlPath : undefined,
    case07Negative: {
      findingsCount: negRun.report.findings.length,
      unverifiedCount: unverified.length,
      unverifiedDesignators: unverified.map((u) => u.designator),
    },
  };

  const summaryPath = path.join(outputDir, 'showcase-summary.json');
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  log(`\n=== 演示完成 | 汇总文件: ${summaryPath} ===`);
  return summary;
}

const isEntrypoint =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const opts = parseShowcaseArgs(process.argv.slice(2));
  runShowcase(opts).catch((err) => {
    console.error(`[showcase 失败] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
