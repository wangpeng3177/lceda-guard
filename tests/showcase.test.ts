import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DetectedEdaClient } from '../src/eda/detector.js';
import type { AuditReport } from '../src/engine/types.js';
import { parseShowcaseArgs, runShowcase } from '../scripts/showcase.js';

function makeMockClient(connected: boolean): DetectedEdaClient {
  return {
    ok: true,
    distribution: 'lceda-pro',
    product: '嘉立创EDA专业版 (JLCEDA Pro)',
    executable: 'C:/lceda-pro/lceda-pro.exe',
    installDir: 'C:/lceda-pro',
    version: '4.1.126',
    buildId: 'test-build',
    cliCapable: true,
    doctor: {
      connected,
      endpoint: connected ? 'http://127.0.0.1:19888' : null,
      bridgeVersion: connected ? '4.1.126' : null,
      versionMatch: connected ? true : null,
    },
    runMode: 'ONLINE',
  };
}

function makeMockReport(overrides: Partial<AuditReport> = {}): AuditReport {
  return {
    toolVersion: '0.3.0',
    timestamp: '2026-12-29T12:00:00.000Z',
    edaClientVersion: '4.1.126',
    edaRunMode: 'ONLINE',
    llmProviderUsed: null,
    llmModelUsed: null,
    projectSummary: {
      projectName: 'mock-project',
      projectUuid: 'mock-uuid',
      schematicName: 'Schematic1',
      pageName: 'P1',
      componentCount: 5,
      netCount: 6,
      inferredPowerRails: [],
    },
    status: 'PASS',
    score: 100,
    findings: [],
    ...overrides,
  };
}

describe('Showcase script', () => {
  it('parses CLI options for outputDir, --no-open, and --require-live', () => {
    const opts = parseShowcaseArgs(['--no-open', '--require-live', '-o', 'artifacts/custom-show']);
    expect(opts.openReport).toBe(false);
    expect(opts.requireLive).toBe(true);
    expect(opts.outputDir).toBe(path.resolve('artifacts/custom-show'));
  });

  it('runs all 5 showcase steps in order when EDA client is online', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lceda-showcase-online-'));
    try {
      const steps: string[] = [];
      const openedPaths: string[] = [];

      const summary = await runShowcase(
        { outputDir: tmpDir, openReport: true },
        {
          detectClient: async () => {
            steps.push('detect');
            return makeMockClient(true);
          },
          runAudit: async (opts) => {
            if (opts.targetPath.endsWith('repaired.esch2')) {
              steps.push('case-01-reaudit');
              return { report: makeMockReport({ status: 'PASS', score: 100, findings: [] }) };
            }
            if (opts.targetPath.includes('case-01') && !opts.performFix) {
              steps.push('case-01-audit');
              return {
                report: makeMockReport({
                  status: 'FAIL_WITH_RISKS',
                  score: 36,
                  findings: [
                    {
                      id: 'CC-1',
                      category: 'TYPEC_CC_CONFIG',
                      severity: 'CRITICAL',
                      title: 'Type-C CC1 悬空',
                      designators: ['J1'],
                      nets: ['CC1'],
                      evidence: 'missing 5.1k',
                      datasheetReference: 'USB Type-C',
                      suggestion: 'add 5.1k',
                      detectedBy: 'deterministic-graph',
                      autoFixable: true,
                      repairActions: [],
                    },
                  ],
                }),
                htmlPath: path.join(tmpDir, 'case-01-audit', 'audit-report.html'),
              };
            }
            if (opts.targetPath.includes('case-01') && opts.performFix) {
              steps.push('case-01-fix');
              return {
                report: makeMockReport({
                  status: 'FAIL_WITH_RISKS',
                  score: 36,
                  repairSummary: {
                    appliedCount: 3,
                    annotatedCount: 1,
                    actionsExecuted: ['ADD_PULL_RESISTOR'],
                    persistReady: true,
                    canvasConsistent: true,
                    postRepairDrcPassed: true,
                    postRepairDrcViolationCount: 0,
                    formatValidateOk: true,
                  },
                }),
                htmlPath: path.join(tmpDir, 'case-01-fix', 'audit-report.html'),
                repairedEsch2Path: path.join(tmpDir, 'case-01-fix', 'repaired.esch2'),
              };
            }
            if (opts.targetPath.endsWith('repaired.esch2')) {
              steps.push('case-01-reaudit');
              return { report: makeMockReport({ status: 'PASS', score: 100, findings: [] }) };
            }
            steps.push('case-07-neg');
            return {
              report: makeMockReport({
                status: 'PASS',
                score: 100,
                findings: [],
                unverifiedComponents: [{ designator: 'U1', name: 'MYSTERY_ASIC_9000', reason: '无 Datasheet' }],
              }),
            };
          },
          openHtml: async (p) => {
            steps.push('open-html');
            openedPaths.push(p);
          },
          log: () => {},
        }
      );

      expect(steps).toEqual(['detect', 'case-01-audit', 'case-01-fix', 'case-01-reaudit', 'open-html', 'case-07-neg']);
      expect(summary.case01Fix.executed).toBe(true);
      expect(summary.case01Fix.appliedCount).toBe(3);
      expect(summary.case01Fix.remainingFindingsAfterFix).toBe(0);
      expect(openedPaths).toEqual([path.join(tmpDir, 'case-01-fix', 'audit-report.html')]);
      expect(summary.case07Negative).toEqual({
        findingsCount: 0,
        unverifiedCount: 1,
        unverifiedDesignators: ['U1'],
      });
      const written = JSON.parse(readFileSync(path.join(tmpDir, 'showcase-summary.json'), 'utf8'));
      expect(written.case01Fix.executed).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips live fix gracefully when EDA desktop is offline and falls back to Case-01 audit HTML', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lceda-showcase-offline-'));
    try {
      const openedPaths: string[] = [];
      const summary = await runShowcase(
        { outputDir: tmpDir, openReport: true },
        {
          detectClient: async () => makeMockClient(false),
          runAudit: async (opts) => {
            if (opts.targetPath.includes('case-01')) {
              return {
                report: makeMockReport({
                  status: 'FAIL_WITH_RISKS',
                  score: 36,
                  findings: [
                    {
                      id: 'CC-1',
                      category: 'TYPEC_CC_CONFIG',
                      severity: 'CRITICAL',
                      title: 'Type-C CC1 悬空',
                      designators: ['J1'],
                      nets: ['CC1'],
                      evidence: 'missing 5.1k',
                      datasheetReference: 'USB Type-C',
                      suggestion: 'add 5.1k',
                      detectedBy: 'deterministic-graph',
                      autoFixable: true,
                      repairActions: [],
                    },
                    {
                      id: 'CC-2',
                      category: 'TYPEC_CC_CONFIG',
                      severity: 'CRITICAL',
                      title: 'Type-C CC2 悬空',
                      designators: ['J1'],
                      nets: ['CC2'],
                      evidence: 'missing 5.1k',
                      datasheetReference: 'USB Type-C',
                      suggestion: 'add 5.1k',
                      detectedBy: 'deterministic-graph',
                      autoFixable: true,
                      repairActions: [],
                    },
                    {
                      id: 'OV-1',
                      category: 'POWER_TREE_OVER_VOLTAGE',
                      severity: 'CRITICAL',
                      title: '12V 超压',
                      designators: ['U1'],
                      nets: ['VIN_FILT'],
                      evidence: '12V > 6V',
                      datasheetReference: 'ME6211',
                      suggestion: 'replace LDO',
                      detectedBy: 'deterministic-graph',
                      autoFixable: false,
                      repairActions: [],
                    },
                  ],
                }),
                htmlPath: path.join(tmpDir, 'case-01-audit', 'audit-report.html'),
              };
            }
            return {
              report: makeMockReport({
                status: 'PASS',
                score: 100,
                findings: [],
                unverifiedComponents: [{ designator: 'U1', name: 'MYSTERY_ASIC_9000', reason: '无 Datasheet' }],
              }),
            };
          },
          openHtml: async (p) => {
            openedPaths.push(p);
          },
          log: () => {},
        }
      );

      expect(summary.client.connected).toBe(false);
      expect(summary.case01Audit.findingsCount).toBe(3);
      expect(summary.case01Fix.executed).toBe(false);
      expect(summary.case01Fix.skippedReason).toContain('doctor.connected = false');
      expect(openedPaths).toEqual([summary.case01Audit.htmlPath]);
      expect(summary.case07Negative.findingsCount).toBe(0);
      expect(summary.case07Negative.unverifiedCount).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('respects --no-open and throws when --require-live is set offline', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lceda-showcase-strict-'));
    try {
      let openCalled = false;
      const offlineRun = await runShowcase(
        { outputDir: tmpDir, openReport: false, requireLive: false },
        {
          detectClient: async () => makeMockClient(false),
          runAudit: async () => ({
            report: makeMockReport(),
            htmlPath: path.join(tmpDir, 'case-01-audit', 'audit-report.html'),
          }),
          openHtml: async () => {
            openCalled = true;
          },
          log: () => {},
        }
      );
      expect(openCalled).toBe(false);
      expect(offlineRun.openedHtmlPath).toBeUndefined();

      await expect(
        runShowcase(
          { outputDir: tmpDir, openReport: false, requireLive: true },
          {
            detectClient: async () => makeMockClient(false),
            runAudit: async () => ({ report: makeMockReport() }),
            log: () => {},
          }
        )
      ).rejects.toThrow(/doctor\.connected == true/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
