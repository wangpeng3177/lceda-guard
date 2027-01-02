import 'dotenv/config';
import crypto from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { detectEdaClient } from '../src/eda/detector.js';
import { GuardInputError, resolveTargetFiles } from '../src/eda/extractor.js';
import { runAuditWorkflow } from '../src/index.js';

interface CaseCheckResult {
  id: string;
  type: 'normal' | 'edge';
  description: string;
  passed: boolean;
  details: Record<string, unknown>;
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function main() {
  const results: CaseCheckResult[] = [];
  const artifactsRoot = path.resolve('artifacts', 'acceptance');
  mkdirSync(artifactsRoot, { recursive: true });

  console.log('=== LCEDA-Guard 全量验收 (8 组硬件工程 + 3 组异常容错) ===\n');

  // 1. Case-01: Type-C CC + 12V LDO/Cap Over-voltage -> Audit + Auto-Fix + Re-audit
  {
    const target = path.resolve('examples/case-01-typec-ldo');
    const outDir = path.join(artifactsRoot, 'case-01');
    const fixRun = await runAuditWorkflow({
      targetPath: target,
      outputDir: outDir,
      performFix: true,
    });
    const reAudit = await runAuditWorkflow({
      targetPath: fixResPath(fixRun.repairedEsch2Path!),
      preferLiveCli: false,
      performFix: false,
    });
    const detectedCc = fixRun.report.findings.some((f) => f.category === 'TYPEC_CC_CONFIG');
    const detectedOv = fixRun.report.findings.some((f) => f.category === 'POWER_TREE_OVER_VOLTAGE');
    const ccClearedAfterFix = !reAudit.report.findings.some((f) => f.category === 'TYPEC_CC_CONFIG');
    const capClearedAfterFix = !reAudit.report.findings.some((f) => f.id.startsWith('CAP-DERATE-'));
    const ok =
      detectedCc &&
      detectedOv &&
      (fixRun.report.repairSummary?.appliedCount ?? 0) >= 3 &&
      fixRun.report.repairSummary?.formatValidateOk === true &&
      ccClearedAfterFix &&
      capClearedAfterFix;

    results.push({
      id: 'Case-01',
      type: 'normal',
      description: 'Type-C CC1/CC2 悬空 + 12V 经磁珠接入 6V LDO 与 6.3V 电容自动修复与复审',
      passed: ok,
      details: {
        initialFindings: fixRun.report.findings.map((f) => f.id),
        appliedFixes: fixRun.report.repairSummary?.appliedCount,
        postRepairDrcViolations: fixRun.report.repairSummary?.postRepairDrcViolationCount,
        formatValidateOk: fixRun.report.repairSummary?.formatValidateOk,
        remainingFindingsAfterFix: reAudit.report.findings.map((f) => f.id),
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-01 | 初始检出 ${fixRun.report.findings.length} 项 -> 自动修复 ${fixRun.report.repairSummary?.appliedCount} 项 -> 复审剩余可自动修复项 0`);
  }

  // 2. Case-02: UART TX-TX Crossover + 22uF Crystal Cap -> Audit + Auto-Fix + Re-audit
  {
    const target = path.resolve('examples/case-02-mcu-uart-xtal');
    const outDir = path.join(artifactsRoot, 'case-02');
    const fixRun = await runAuditWorkflow({
      targetPath: target,
      outputDir: outDir,
      performFix: true,
    });
    const reAudit = await runAuditWorkflow({
      targetPath: fixResPath(fixRun.repairedEsch2Path!),
      preferLiveCli: false,
      performFix: false,
    });
    const detectedUart = fixRun.report.findings.some((f) => f.category === 'UART_TX_RX_CROSSOVER');
    const detectedXtal = fixRun.report.findings.some((f) => f.category === 'CRYSTAL_LOAD_CAP_INVALID');
    const ok =
      detectedUart &&
      detectedXtal &&
      fixRun.report.repairSummary?.formatValidateOk === true &&
      reAudit.report.findings.length === 0;

    results.push({
      id: 'Case-02',
      type: 'normal',
      description: 'UART TXD-TXD 同名直连冲突 + 8MHz 晶振电容 22uF 数量级误填自动修复',
      passed: ok,
      details: {
        initialFindings: fixRun.report.findings.map((f) => f.id),
        appliedFixes: fixRun.report.repairSummary?.appliedCount,
        postFixScore: reAudit.report.score,
        remainingFindingsAfterFix: reAudit.report.findings.map((f) => f.id),
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-02 | 初始检出 ${fixRun.report.findings.length} 项 -> 修复后健康分 ${reAudit.report.score}/100`);
  }

  // 3. Case-03: I2C SDA/SCL Open-Drain Missing Pull-Ups -> Audit + Auto-Fix + Re-audit
  {
    const target = path.resolve('examples/case-03-i2c-open-drain');
    const outDir = path.join(artifactsRoot, 'case-03');
    const fixRun = await runAuditWorkflow({
      targetPath: target,
      outputDir: outDir,
      performFix: true,
    });
    const reAudit = await runAuditWorkflow({
      targetPath: fixResPath(fixRun.repairedEsch2Path!),
      preferLiveCli: false,
      performFix: false,
    });
    const ok =
      fixRun.report.findings.filter((f) => f.category === 'OPEN_DRAIN_PULLUP').length >= 2 &&
      fixRun.report.repairSummary?.formatValidateOk === true &&
      reAudit.report.findings.length === 0;

    results.push({
      id: 'Case-03',
      type: 'normal',
      description: 'AHT20 温湿度传感器 I2C_SDA / I2C_SCL 总线缺失上拉电阻自动补齐',
      passed: ok,
      details: {
        initialFindings: fixRun.report.findings.map((f) => f.id),
        appliedFixes: fixRun.report.repairSummary?.appliedCount,
        postFixScore: reAudit.report.score,
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-03 | 初始检出 ${fixRun.report.findings.length} 项 -> 修复后健康分 ${reAudit.report.score}/100`);
  }

  // 4. Case-04: External Datasheet Cross-Check (SY8089 IN=12V>6V & EN floating)
  {
    const target = path.resolve('examples/case-04-datasheet-margin');
    const dsPath = path.resolve('examples/case-04-datasheet-margin/SY8089_Datasheet_Excerpt.md');
    const outDir = path.join(artifactsRoot, 'case-04');
    const fixRun = await runAuditWorkflow({
      targetPath: target,
      datasheetPath: dsPath,
      outputDir: outDir,
      performFix: true,
    });
    const dsFindings = fixRun.report.findings.filter((f) => f.category === 'DATASHEET_SEMANTIC_VIOLATION');
    const ok = dsFindings.length >= 2 && (fixRun.report.repairSummary?.annotatedCount ?? 0) >= 2;

    results.push({
      id: 'Case-04',
      type: 'normal',
      description: '外挂 SY8089 芯片 Datasheet 跨手册耐压越界与使能悬空审查及画布批注',
      passed: ok,
      details: {
        findings: fixRun.report.findings.map((f) => ({ id: f.id, title: f.title })),
        annotatedCount: fixRun.report.repairSummary?.annotatedCount,
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-04 | 跨手册违规检出 ${dsFindings.length} 项 -> 画布高亮批注 ${fixRun.report.repairSummary?.annotatedCount} 处`);
  }

  // 5. Case-05: Golden Compliant Type-C + TP4056 + NE555 Breathing LED (0 False Positives!)
  {
    const target = path.resolve('examples/case-05-golden-555-typec');
    const outDir = path.join(artifactsRoot, 'case-05');
    const auditRun = await runAuditWorkflow({
      targetPath: target,
      outputDir: outDir,
      performFix: false,
    });
    const ok = auditRun.report.status === 'PASS' && auditRun.report.score === 100 && auditRun.report.findings.length === 0;

    results.push({
      id: 'Case-05',
      type: 'normal',
      description: '合规基准板（Type-C 锂电充电 555 呼吸灯工程）零误报核验',
      passed: ok,
      details: {
        status: auditRun.report.status,
        score: auditRun.report.score,
        findingsCount: auditRun.report.findings.length,
        inferredRails: auditRun.report.projectSummary.inferredPowerRails,
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-05 | 合规基准板健康分 ${auditRun.report.score}/100 (误报数: ${auditRun.report.findings.length})`);
  }

  // 6. Case-06: Feedback Divider Mismatch + MCU BOOT0/NRST Floating + Missing Decoupling Cap
  {
    const target = path.resolve('examples/case-06-mcu-boot-fb-decap');
    const outDir = path.join(artifactsRoot, 'case-06');
    const fixRun = await runAuditWorkflow({
      targetPath: target,
      outputDir: outDir,
      performFix: true,
    });
    const reAudit = await runAuditWorkflow({
      targetPath: fixResPath(fixRun.repairedEsch2Path!),
      preferLiveCli: false,
      performFix: false,
    });
    const hasFb = fixRun.report.findings.some((f) => f.category === 'FEEDBACK_DIVIDER_MISMATCH');
    const hasBoot = fixRun.report.findings.some((f) => f.category === 'MCU_BOOT_RESET_FLOATING');
    const hasDecap = fixRun.report.findings.some((f) => f.category === 'IC_DECOUPLING_MISSING');
    const ok =
      hasFb &&
      hasBoot &&
      hasDecap &&
      fixRun.report.repairSummary?.formatValidateOk === true &&
      reAudit.report.findings.length === 0;

    results.push({
      id: 'Case-06',
      type: 'normal',
      description: 'SY8089 分压反馈算错 + STM32 BOOT0/NRST 悬空与缺退耦电容自动修复与复审',
      passed: ok,
      details: {
        initialFindings: fixRun.report.findings.map((f) => f.id),
        appliedFixes: fixRun.report.repairSummary?.appliedCount,
        postFixScore: reAudit.report.score,
        remainingFindingsAfterFix: reAudit.report.findings.map((f) => f.id),
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-06 | 初始检出 ${fixRun.report.findings.length} 项 -> 修复后健康分 ${reAudit.report.score}/100`);
  }

  // 7. Case-07: Missing Datasheet Negative Case (unfamiliar IC, no datasheet -> 0 CRITICAL false positives)
  {
    const target = path.resolve('examples/case-07-missing-datasheet-neg');
    const outDir = path.join(artifactsRoot, 'case-07');
    const auditRun = await runAuditWorkflow({
      targetPath: target,
      outputDir: outDir,
      performFix: false,
    });
    const criticalCount = auditRun.report.findings.filter((f) => f.severity === 'CRITICAL').length;
    const hasUnverified = (auditRun.report.unverifiedComponents?.length ?? 0) >= 1;
    const ok = criticalCount === 0 && auditRun.report.findings.length === 0 && hasUnverified;

    results.push({
      id: 'Case-07',
      type: 'edge',
      description: '资料缺失负例：未知型号 IC 且无外挂 Datasheet 不误报并输出待确认列表',
      passed: ok,
      details: {
        findingsCount: auditRun.report.findings.length,
        unverifiedComponents: auditRun.report.unverifiedComponents,
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-07 | 缺资料负例误报数 ${auditRun.report.findings.length}，待人工确认器件 ${auditRun.report.unverifiedComponents?.length ?? 0} 个`);
  }

  // 8. Case-08: LDO Dropout Margin + MOSFET Gate Bias + Unprotected DC Input
  {
    const target = path.resolve('examples/case-08-ldo-dropout-mosfet');
    const outDir = path.join(artifactsRoot, 'case-08');
    const fixRun = await runAuditWorkflow({
      targetPath: target,
      outputDir: outDir,
      performFix: true,
    });
    const reAudit = await runAuditWorkflow({
      targetPath: fixResPath(fixRun.repairedEsch2Path!),
      preferLiveCli: false,
      performFix: false,
    });
    const hasDropout = fixRun.report.findings.some((f) => f.category === 'LDO_DROPOUT_UNDERVOLTAGE');
    const hasMos = fixRun.report.findings.some((f) => f.category === 'MOSFET_GATE_BIAS');
    const hasInputProt = fixRun.report.findings.some((f) => f.category === 'INPUT_PROTECTION_MISSING');
    const mosCleared = !reAudit.report.findings.some((f) => f.category === 'MOSFET_GATE_BIAS');
    const ok =
      hasDropout &&
      hasMos &&
      hasInputProt &&
      (fixRun.report.repairSummary?.appliedCount ?? 0) >= 1 &&
      fixRun.report.repairSummary?.formatValidateOk === true &&
      mosCleared;

    results.push({
      id: 'Case-08',
      type: 'normal',
      description: 'AMS1117 压差不足 (3.5V->3V3) + GPIO 直驱 AO3400A 缺栅极下拉 + DC-005 输入缺保护',
      passed: ok,
      details: {
        initialFindings: fixRun.report.findings.map((f) => f.id),
        appliedFixes: fixRun.report.repairSummary?.appliedCount,
        formatValidateOk: fixRun.report.repairSummary?.formatValidateOk,
        remainingFindingsAfterFix: reAudit.report.findings.map((f) => f.id),
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Case-08 | 初始检出 ${fixRun.report.findings.length} 项 -> 自动修复 ${fixRun.report.repairSummary?.appliedCount} 项 -> MOS 栅极缺陷清零`);
  }

  // 9. Edge-01: Invalid / Missing File Intercept
  {
    let caughtMissing = false;
    let caughtExt = false;
    try {
      resolveTargetFiles('./non-existent-board-xyz.eprj3');
    } catch (e) {
      if (e instanceof GuardInputError && e.code === 'TARGET_NOT_FOUND') caughtMissing = true;
    }
    try {
      resolveTargetFiles(path.resolve('package.json'));
    } catch (e) {
      if (e instanceof GuardInputError && e.code === 'UNSUPPORTED_FILE_TYPE') caughtExt = true;
    }
    const ok = caughtMissing && caughtExt;
    results.push({
      id: 'Edge-01',
      type: 'edge',
      description: '非法路径与非 .eprj3/.esch2 文件前置安全拦截',
      passed: ok,
      details: { caughtMissing, caughtExt },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Edge-01 | 非法输入结构化错误码拦截核验`);
  }

  // 10. Edge-02: CLI Environment & Bridge Version Probe
  {
    const det = await detectEdaClient({ probeBridge: true });
    const ok = det.ok && det.cliCapable && Boolean(det.doctor?.connected);
    results.push({
      id: 'Edge-02',
      type: 'edge',
      description: '嘉立创EDA专业版 CLI 探测器、版本门禁与 Bridge 探针核验',
      passed: ok,
      details: { version: det.version, runMode: det.runMode, connected: det.doctor?.connected },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Edge-02 | 客户端探测 (${det.version}, mode=${det.runMode})`);
  }

  // 11. Edge-03: Source Immutability & LLM Offline Graceful Degradation
  {
    const origEsch = path.resolve('examples/case-01-typec-ldo/sch/Schematic1/P1.esch2');
    const hashBefore = sha256File(origEsch);
    const degradedAudit = await runAuditWorkflow({
      targetPath: origEsch,
      provider: 'non-configured-vendor',
      preferLiveCli: false,
      performFix: false,
    });
    const hashAfter = sha256File(origEsch);
    const ok = hashBefore === hashAfter && degradedAudit.report.findings.length >= 3;
    results.push({
      id: 'Edge-03',
      type: 'edge',
      description: '无云端模型 Key 安全降级运行与用户原始工程文件零篡改哈希校验',
      passed: ok,
      details: {
        sourceSha256Unchanged: hashBefore === hashAfter,
        offlineFindingsPreserved: degradedAudit.report.findings.length,
      },
    });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] Edge-03 | 离线安全降级与源工程 SHA-256 零篡改核验`);
  }

  const passedCount = results.filter((r) => r.passed).length;
  const completionRate = Math.round((passedCount / results.length) * 100);
  const summary = {
    generatedAt: new Date().toISOString(),
    totalCases: results.length,
    passedCases: passedCount,
    weightedCompletionRatePercent: completionRate,
    meetsOfficial80PercentGate: completionRate >= 80,
    results,
  };

  const summaryPath = path.resolve('artifacts', 'acceptance-summary.json');
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\n=== 验收汇总: ${passedCount}/${results.length} 通过 (完成度: ${completionRate}%) ===`);
  console.log(`证据文件已保存至: ${summaryPath}`);

  if (passedCount < results.length) {
    process.exit(1);
  }
}

function fixResPath(p: string): string {
  return path.resolve(p);
}

main().catch((err) => {
  console.error('[verify:acceptance 失败]', err);
  process.exit(1);
});
