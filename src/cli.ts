#!/usr/bin/env node
import 'dotenv/config';
import { Command } from 'commander';
import path from 'node:path';
import { detectEdaClient } from './eda/detector.js';
import { GuardInputError } from './eda/extractor.js';
import { runAuditWorkflow, TOOL_VERSION } from './index.js';
import { startMcpStdioServer } from './mcp/server.js';
import { generateSubmissionSummaryFromFiles } from './report/summary.js';

const program = new Command();

program
  .name('lceda-guard')
  .description('基于嘉立创EDA专业版 CLI 的原理图跨手册语义避坑审查与自动修复 Agent (#嘉立创EDA AI生态热身赛)')
  .version(TOOL_VERSION);

program
  .command('detect')
  .description('探测本地嘉立创EDA专业版 (v4.1.70+) CLI 安装路径、Bridge 状态与运行模式')
  .action(async () => {
    const res = await detectEdaClient({ probeBridge: true });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
  });

program
  .command('audit')
  .description('对指定 .eprj3 工程或 .esch2 原理图执行电源树推导与跨手册语义审查')
  .argument('<target>', '目标 .eprj3 工程目录/文件或 .esch2 原理图路径')
  .option('-o, --out <dir>', '报告输出目录', './artifacts/latest-audit')
  .option('-d, --datasheet <file>', '可选外挂芯片 Datasheet 规格文本/Markdown 路径')
  .option('-p, --provider <id>', '指定大模型厂商 (deepseek|codex|google|doubao|qwen|glm|ollama)')
  .option('--fast-source', '仅解析本地 .eprj3/.esch2 源码流，跳过启动无头编辑器会话', false)
  .action(async (target: string, opts: { out: string; datasheet?: string; provider?: string; fastSource?: boolean }) => {
    try {
      const { report, markdownPath, htmlPath } = await runAuditWorkflow({
        targetPath: target,
        outputDir: opts.out,
        datasheetPath: opts.datasheet,
        provider: opts.provider,
        preferLiveCli: !opts.fastSource,
        performFix: false,
      });
      console.log(
        `[LCEDA-Guard] 审查完成 | 工程: ${report.projectSummary.projectName} | 结论: ${report.status} | 评分: ${report.score}/100 | 检出隐患: ${report.findings.length} 项`
      );
      for (const f of report.findings) {
        console.log(`  - [${f.severity}] ${f.title} (${f.designators.join(', ')})`);
      }
      if (markdownPath) console.log(`  -> Markdown 报告: ${path.resolve(markdownPath)}`);
      if (htmlPath) console.log(`  -> HTML 可视报告: ${path.resolve(htmlPath)}`);
    } catch (err) {
      if (err instanceof GuardInputError) {
        console.error(`[输入拦截 ${err.code}] ${err.message}`);
        process.exit(2);
      }
      console.error(`[执行失败] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

program
  .command('fix')
  .description('执行跨手册语义审查，并调用嘉立创 SCH_Source* 接口自动补件/连线/改属性/画批注框及过检 DRC')
  .argument('<target>', '目标 .eprj3 工程目录/文件或 .esch2 原理图路径')
  .option('-o, --out <dir>', '修复后工程、前后对比截图与报告输出目录', './artifacts/latest-fix')
  .option('-d, --datasheet <file>', '可选外挂芯片 Datasheet 规格文本/Markdown 路径')
  .option('-p, --provider <id>', '指定大模型厂商 (deepseek|codex|google|doubao|qwen|glm|ollama)')
  .action(async (target: string, opts: { out: string; datasheet?: string; provider?: string }) => {
    try {
      const { report, markdownPath, htmlPath, repairedEsch2Path } = await runAuditWorkflow({
        targetPath: target,
        outputDir: opts.out,
        datasheetPath: opts.datasheet,
        provider: opts.provider,
        preferLiveCli: true,
        performFix: true,
      });
      console.log(
        `[LCEDA-Guard] 自动修复与核验完成 | 自动修复: ${report.repairSummary?.appliedCount ?? 0} 项 | 画布批注: ${report.repairSummary?.annotatedCount ?? 0} 处 | 修复后 DRC 违规: ${report.repairSummary?.postRepairDrcViolationCount ?? 0} | format validate: ${report.repairSummary?.formatValidateOk ? 'PASS' : 'FAIL'}`
      );
      if (repairedEsch2Path) console.log(`  -> 修复后原理图源码: ${path.resolve(repairedEsch2Path)}`);
      if (markdownPath) console.log(`  -> Markdown 报告: ${path.resolve(markdownPath)}`);
      if (htmlPath) console.log(`  -> HTML 可视对比报告: ${path.resolve(htmlPath)}`);
    } catch (err) {
      if (err instanceof GuardInputError) {
        console.error(`[输入拦截 ${err.code}] ${err.message}`);
        process.exit(2);
      }
      console.error(`[修复失败] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

program
  .command('mcp')
  .description('以 JSON-RPC stdio MCP Server 模式启动，供 Claude Code / Google Antigravity / Trae 等宿主调用')
  .action(() => {
    startMcpStdioServer({
      onAudit: async ({ targetPath, datasheetPath, provider }) => {
        const { report } = await runAuditWorkflow({
          targetPath,
          datasheetPath,
          provider,
          preferLiveCli: true,
          performFix: false,
        });
        return report;
      },
      onFix: async ({ targetPath, outputDir, datasheetPath, provider }) => {
        const { report, repairedEsch2Path } = await runAuditWorkflow({
          targetPath,
          outputDir: outputDir ?? './artifacts/mcp-fix',
          datasheetPath,
          provider,
          preferLiveCli: true,
          performFix: true,
        });
        return { report, repairedEsch2Path };
      },
    });
  });

program
  .command('summary')
  .description('汇总验收结果、真实工程实测与多模型测试记录，生成立项目标完成情况简述草稿')
  .option('-a, --acceptance <file>', '验收汇总 JSON 路径', 'docs/evidence/acceptance-summary.json')
  .option('-r, --real-world <file>', '真实工程实测记录路径', 'docs/REAL_WORLD_RESULTS.md')
  .option('-m, --models <file>', '多模型兼容性测试结果 JSON 路径', 'artifacts/model-compatibility.json')
  .option('-o, --out <file>', '输出 Markdown 简述路径', 'docs/SUBMISSION_SUMMARY.md')
  .action((opts: { acceptance: string; realWorld: string; models: string; out: string }) => {
    try {
      const res = generateSubmissionSummaryFromFiles({
        acceptancePath: opts.acceptance,
        realWorldPath: opts.realWorld,
        modelsPath: opts.models,
        outputPath: opts.out,
      });
      console.log(`[LCEDA-Guard] 已生成立项目标完成情况简述 (${res.charCount} 字) -> ${res.outputPath}`);
      console.log(
        `  数据源: acceptance=${res.sources.acceptance ? '已读取' : '缺失'}, realWorld=${res.sources.realWorld ? '已读取' : '未提供'}, models=${res.sources.models ? '已读取' : '未提供'}`
      );
    } catch (err) {
      console.error(`[生成简述失败] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

program.parseAsync(process.argv);
