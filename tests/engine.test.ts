import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeSchematicGraphs, resolveTargetFiles } from '../src/eda/extractor.js';
import { inferPowerTree } from '../src/engine/power-tree.js';
import { runDeterministicAudit } from '../src/engine/rule-auditor.js';
import { evaluateDatasheetConstraintsDeterministically } from '../src/engine/llm-auditor.js';
import { renderHtmlReport, renderMarkdownReport } from '../src/report/reporter.js';
import { AuditReport, SchematicGraph } from '../src/engine/types.js';

function makeGraph(partial: Partial<SchematicGraph>): SchematicGraph {
  const base: SchematicGraph = {
    projectUuid: 'proj-1',
    projectName: 'unit-test-board',
    schematicName: 'Schematic1',
    pageName: 'P1',
    extractedAt: new Date().toISOString(),
    extractionMode: 'eprj3-source',
    components: [],
    netLabels: [],
    nets: {},
    powerRails: {},
    ...partial,
  };
  base.powerRails = inferPowerTree(base);
  return base;
}

describe('LCEDA-Guard Core Hardware Semantic Engine', () => {
  it('propagates 12V rail across ferrite bead FB1 and catches ME6211 LDO + 6.3V capacitor over-voltage', () => {
    const graph = makeGraph({
      components: [
        {
          primitiveId: 'fb1',
          designator: 'FB1',
          name: 'FerriteBead_600R',
          value: '600R@100MHz',
          x: 200,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: '12V', x: 180, y: 500 },
            { pinNumber: '2', pinName: '2', netName: 'VIN_FILT', x: 220, y: 500 },
          ],
        },
        {
          primitiveId: 'u1',
          designator: 'U1',
          name: 'ME6211C33M5G-N',
          value: 'ME6211C33M5G-N',
          x: 350,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: 'VIN', netName: 'VIN_FILT', x: 320, y: 510 },
            { pinNumber: '2', pinName: 'VSS', netName: 'GND', x: 320, y: 490 },
            { pinNumber: '5', pinName: 'VOUT', netName: '3V3', x: 380, y: 510 },
          ],
        },
        {
          primitiveId: 'c1',
          designator: 'C1',
          name: '10uF',
          value: '10uF 6.3V',
          x: 270,
          y: 450,
          rotation: 90,
          mirror: false,
          properties: { 'Rated Voltage': '6.3V' },
          pins: [
            { pinNumber: '1', pinName: '1', netName: 'VIN_FILT', x: 270, y: 470 },
            { pinNumber: '2', pinName: '2', netName: 'GND', x: 270, y: 430 },
          ],
        },
      ],
      nets: {
        '12V': [{ designator: 'FB1', primitiveId: 'fb1', pinNumber: '1', pinName: '1' }],
        VIN_FILT: [
          { designator: 'FB1', primitiveId: 'fb1', pinNumber: '2', pinName: '2' },
          { designator: 'U1', primitiveId: 'u1', pinNumber: '1', pinName: 'VIN' },
          { designator: 'C1', primitiveId: 'c1', pinNumber: '1', pinName: '1' },
        ],
        GND: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '2', pinName: 'VSS' },
          { designator: 'C1', primitiveId: 'c1', pinNumber: '2', pinName: '2' },
        ],
        '3V3': [{ designator: 'U1', primitiveId: 'u1', pinNumber: '5', pinName: 'VOUT' }],
      },
    });

    expect(graph.powerRails['VIN_FILT']?.nominalVoltage).toBe(12);
    const findings = runDeterministicAudit(graph);
    expect(findings.some((f) => f.id === 'OV-REG-U1')).toBe(true);
    const capFinding = findings.find((f) => f.id === 'CAP-DERATE-C1');
    expect(capFinding).toBeDefined();
    expect(capFinding?.autoFixable).toBe(true);
  });

  it('detects missing Type-C CC1/CC2 5.1k pull-down resistors and generates ADD_PULL_RESISTOR actions', () => {
    const graph = makeGraph({
      components: [
        {
          primitiveId: 'usb1',
          designator: 'USB1',
          name: 'TYPE-C-31-M-12',
          value: 'TYPE-C-16P',
          x: 200,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: 'A4', pinName: 'VBUS', netName: 'VBUS', x: 240, y: 530 },
            { pinNumber: 'A5', pinName: 'CC1', netName: null, x: 240, y: 510 },
            { pinNumber: 'B5', pinName: 'CC2', netName: null, x: 240, y: 490 },
            { pinNumber: 'A1', pinName: 'GND', netName: 'GND', x: 240, y: 470 },
          ],
        },
      ],
      nets: {
        VBUS: [{ designator: 'USB1', primitiveId: 'usb1', pinNumber: 'A4', pinName: 'VBUS' }],
        GND: [{ designator: 'USB1', primitiveId: 'usb1', pinNumber: 'A1', pinName: 'GND' }],
      },
    });

    const findings = runDeterministicAudit(graph);
    const cc = findings.find((f) => f.category === 'TYPEC_CC_CONFIG');
    expect(cc).toBeDefined();
    expect(cc?.repairActions).toHaveLength(2);
    expect(cc?.repairActions[0].kind).toBe('ADD_PULL_RESISTOR');
  });

  it('detects UART TX-TX crossover and crystal 22uF typo, planning deterministic repairs', () => {
    const graph = makeGraph({
      components: [
        {
          primitiveId: 'u1',
          designator: 'U1',
          name: 'STM32F103C8T6',
          value: 'STM32F103C8T6',
          x: 300,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '30', pinName: 'USART1_TX', netName: 'UART_TX', x: 350, y: 520 },
            { pinNumber: '31', pinName: 'USART1_RX', netName: 'UART_RX', x: 350, y: 500 },
            { pinNumber: '5', pinName: 'OSC_IN', netName: 'XTAL_IN', x: 250, y: 480 },
          ],
        },
        {
          primitiveId: 'u2',
          designator: 'U2',
          name: 'CH340N',
          value: 'CH340N',
          x: 550,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '2', pinName: 'TXD', netName: 'UART_TX', x: 510, y: 520 },
            { pinNumber: '3', pinName: 'RXD', netName: 'UART_RX', x: 510, y: 500 },
          ],
        },
        {
          primitiveId: 'y1',
          designator: 'Y1',
          name: '8MHz_Crystal',
          value: '8MHz',
          x: 180,
          y: 480,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: 'XTAL_IN', x: 200, y: 480 },
            { pinNumber: '2', pinName: '2', netName: 'GND', x: 160, y: 480 },
          ],
        },
        {
          primitiveId: 'c3',
          designator: 'C3',
          name: 'Cap',
          value: '22uF',
          x: 210,
          y: 420,
          rotation: 90,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: 'XTAL_IN', x: 210, y: 440 },
            { pinNumber: '2', pinName: '2', netName: 'GND', x: 210, y: 400 },
          ],
        },
      ],
      netLabels: [
        { primitiveId: 'nl1', net: 'UART_TX', x: 360, y: 520 },
        { primitiveId: 'nl2', net: 'UART_TX', x: 500, y: 520 },
        { primitiveId: 'nl3', net: 'UART_RX', x: 360, y: 500 },
        { primitiveId: 'nl4', net: 'UART_RX', x: 500, y: 500 },
      ],
      nets: {
        UART_TX: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '30', pinName: 'USART1_TX' },
          { designator: 'U2', primitiveId: 'u2', pinNumber: '2', pinName: 'TXD' },
        ],
        UART_RX: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '31', pinName: 'USART1_RX' },
          { designator: 'U2', primitiveId: 'u2', pinNumber: '3', pinName: 'RXD' },
        ],
        XTAL_IN: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '5', pinName: 'OSC_IN' },
          { designator: 'Y1', primitiveId: 'y1', pinNumber: '1', pinName: '1' },
          { designator: 'C3', primitiveId: 'c3', pinNumber: '1', pinName: '1' },
        ],
        GND: [
          { designator: 'Y1', primitiveId: 'y1', pinNumber: '2', pinName: '2' },
          { designator: 'C3', primitiveId: 'c3', pinNumber: '2', pinName: '2' },
        ],
      },
    });

    const findings = runDeterministicAudit(graph);
    expect(findings.some((f) => f.category === 'UART_TX_RX_CROSSOVER' && f.autoFixable)).toBe(true);
    expect(findings.some((f) => f.category === 'CRYSTAL_LOAD_CAP_INVALID' && f.autoFixable)).toBe(true);
  });

  it('evaluates external datasheet pin limits with zero false positives on compliant designs', () => {
    const graph = makeGraph({
      components: [
        {
          primitiveId: 'u_buck',
          designator: 'U3',
          name: 'SY8089AAAC',
          value: 'SY8089AAAC',
          x: 400,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '4', pinName: 'IN', netName: '12V', x: 370, y: 520 },
            { pinNumber: '1', pinName: 'EN', netName: null, x: 370, y: 500 },
          ],
        },
      ],
      nets: {
        '12V': [{ designator: 'U3', primitiveId: 'u_buck', pinNumber: '4', pinName: 'IN' }],
      },
    });

    const dsFindings = evaluateDatasheetConstraintsDeterministically(
      graph,
      'PART: SY8089\nABSOLUTE MAX: IN <= 6.0V, LX <= 6.0V\nPIN_RULE: EN MUST_NOT_FLOAT'
    );
    expect(dsFindings.length).toBe(2);
  });

  it('catches feedback divider mismatch on adjustable buck (SY8089 Vref=0.6V)', () => {
    const graph = makeGraph({
      components: [
        {
          primitiveId: 'u1',
          designator: 'U1',
          name: 'SY8089AAAC',
          value: 'SY8089AAAC',
          x: 400,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '4', pinName: 'IN', netName: '5V', x: 370, y: 520 },
            { pinNumber: '5', pinName: 'FB', netName: 'FB_NET', x: 430, y: 500 },
          ],
        },
        {
          primitiveId: 'r1',
          designator: 'R1',
          name: 'Resistor',
          value: '100k',
          x: 500,
          y: 520,
          rotation: 90,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: '3V3', x: 500, y: 540 },
            { pinNumber: '2', pinName: '2', netName: 'FB_NET', x: 500, y: 500 },
          ],
        },
        {
          primitiveId: 'r2',
          designator: 'R2',
          name: 'Resistor',
          value: '10k',
          x: 500,
          y: 440,
          rotation: 90,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: 'FB_NET', x: 500, y: 460 },
            { pinNumber: '2', pinName: '2', netName: 'GND', x: 500, y: 420 },
          ],
        },
      ],
      nets: {
        '5V': [{ designator: 'U1', primitiveId: 'u1', pinNumber: '4', pinName: 'IN' }],
        '3V3': [{ designator: 'R1', primitiveId: 'r1', pinNumber: '1', pinName: '1' }],
        FB_NET: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '5', pinName: 'FB' },
          { designator: 'R1', primitiveId: 'r1', pinNumber: '2', pinName: '2' },
          { designator: 'R2', primitiveId: 'r2', pinNumber: '1', pinName: '1' },
        ],
        GND: [{ designator: 'R2', primitiveId: 'r2', pinNumber: '2', pinName: '2' }],
      },
    });

    // 0.6 * (1 + 100k / 10k) = 6.6V vs 3.3V net
    const findings = runDeterministicAudit(graph);
    const fb = findings.find((f) => f.category === 'FEEDBACK_DIVIDER_MISMATCH');
    expect(fb).toBeDefined();
    expect(fb?.autoFixable).toBe(true);
    expect(fb?.repairActions[0]?.kind).toBe('UPDATE_COMPONENT_PROPERTY');
  });

  it('catches floating BOOT0/NRST pins and missing VDD decoupling cap on STM32 MCU', () => {
    const graph = makeGraph({
      components: [
        {
          primitiveId: 'u1',
          designator: 'U1',
          name: 'STM32F103C8T6',
          value: 'STM32F103C8T6',
          x: 350,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '24', pinName: 'VDD', netName: '3V3', x: 350, y: 560 },
            { pinNumber: '23', pinName: 'VSS', netName: 'GND', x: 350, y: 440 },
            { pinNumber: '44', pinName: 'BOOT0', netName: null, x: 280, y: 480 },
            { pinNumber: '7', pinName: 'NRST', netName: null, x: 280, y: 500 },
          ],
        },
      ],
      nets: {
        '3V3': [{ designator: 'U1', primitiveId: 'u1', pinNumber: '24', pinName: 'VDD' }],
        GND: [{ designator: 'U1', primitiveId: 'u1', pinNumber: '23', pinName: 'VSS' }],
      },
    });

    const findings = runDeterministicAudit(graph);
    expect(findings.some((f) => f.id === 'MCU-PIN-U1-BOOT0')).toBe(true);
    expect(findings.some((f) => f.id === 'MCU-PIN-U1-NRST')).toBe(true);
    const decap = findings.find((f) => f.category === 'IC_DECOUPLING_MISSING');
    expect(decap).toBeDefined();
    expect(decap?.repairActions[0]?.kind).toBe('ADD_DECOUPLING_CAP');
  });

  it('enforces datasheet evidence gate and marks unknown ICs as unverified without CRITICAL false positives', async () => {
    const { filterLlmFindingsByEvidenceGate, collectUnverifiedComponents } = await import('../src/engine/llm-auditor.js');
    const graph = makeGraph({
      components: [
        {
          primitiveId: 'u_unk',
          designator: 'U1',
          name: 'CUSTOM_ASIC_9999',
          value: 'CUSTOM_ASIC_9999',
          x: 400,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: 'VCC', netName: '5V', x: 370, y: 510 },
            { pinNumber: '2', pinName: 'GND', netName: 'GND', x: 370, y: 490 },
          ],
        },
      ],
      nets: {
        '5V': [{ designator: 'U1', primitiveId: 'u_unk', pinNumber: '1', pinName: 'VCC' }],
        GND: [{ designator: 'U1', primitiveId: 'u_unk', pinNumber: '2', pinName: 'GND' }],
      },
    });

    expect(runDeterministicAudit(graph)).toHaveLength(0);
    const unverified = collectUnverifiedComponents(graph);
    expect(unverified).toHaveLength(1);
    expect(unverified[0].designator).toBe('U1');

    // Ungrounded CRITICAL LLM finding without datasheet must be filtered out
    const filtered = filterLlmFindingsByEvidenceGate(
      [
        {
          id: 'LLM-GUESS-1',
          category: 'DATASHEET_SEMANTIC_VIOLATION',
          severity: 'CRITICAL',
          title: '猜测耐压不足',
          designators: ['U1'],
          nets: ['5V'],
          evidence: '无明确手册依据',
          datasheetReference: '一般芯片耐压 3.3V',
          suggestion: '检查手册',
          detectedBy: 'llm-datasheet',
          autoFixable: false,
          repairActions: [],
        },
      ],
      undefined
    );
    expect(filtered).toHaveLength(0);
  });

  it('catches insufficient LDO dropout margin (3.5V/VBAT -> AMS1117-3.3, 5V -> LM7805) without false positives on 5V -> AMS1117-3.3', () => {
    const badGraph = makeGraph({
      components: [
        {
          primitiveId: 'u_ldo1',
          designator: 'U1',
          name: 'AMS1117-3.3',
          value: 'AMS1117-3.3',
          x: 300,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '3', pinName: 'VIN', netName: '3.5V', x: 260, y: 500 },
            { pinNumber: '2', pinName: 'VOUT', netName: '3V3', x: 340, y: 500 },
            { pinNumber: '1', pinName: 'GND', netName: 'GND', x: 300, y: 460 },
          ],
        },
        {
          primitiveId: 'u_ldo2',
          designator: 'U2',
          name: 'LM7805',
          value: 'LM7805',
          x: 500,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: 'IN', netName: '5V', x: 460, y: 500 },
            { pinNumber: '3', pinName: 'OUT', netName: 'VCC_5V', x: 540, y: 500 },
            { pinNumber: '2', pinName: 'GND', netName: 'GND', x: 500, y: 460 },
          ],
        },
      ],
      nets: {
        '3.5V': [{ designator: 'U1', primitiveId: 'u_ldo1', pinNumber: '3', pinName: 'VIN' }],
        '3V3': [{ designator: 'U1', primitiveId: 'u_ldo1', pinNumber: '2', pinName: 'VOUT' }],
        '5V': [{ designator: 'U2', primitiveId: 'u_ldo2', pinNumber: '1', pinName: 'IN' }],
        VCC_5V: [{ designator: 'U2', primitiveId: 'u_ldo2', pinNumber: '3', pinName: 'OUT' }],
        GND: [
          { designator: 'U1', primitiveId: 'u_ldo1', pinNumber: '1', pinName: 'GND' },
          { designator: 'U2', primitiveId: 'u_ldo2', pinNumber: '2', pinName: 'GND' },
        ],
      },
    });

    const badFindings = runDeterministicAudit(badGraph);
    const dropoutFindings = badFindings.filter((f) => f.category === 'LDO_DROPOUT_UNDERVOLTAGE');
    expect(dropoutFindings).toHaveLength(2);
    expect(dropoutFindings.every((f) => f.repairActions[0]?.kind === 'ANNOTATE_ONLY')).toBe(true);

    // 5V -> AMS1117-3.3 has 1.7V headroom (>= 1.1V dropout) and must not trigger
    const okGraph = makeGraph({
      components: [
        {
          primitiveId: 'u_ok',
          designator: 'U1',
          name: 'AMS1117-3.3',
          value: 'AMS1117-3.3',
          x: 300,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '3', pinName: 'VIN', netName: '5V', x: 260, y: 500 },
            { pinNumber: '2', pinName: 'VOUT', netName: '3V3', x: 340, y: 500 },
            { pinNumber: '1', pinName: 'GND', netName: 'GND', x: 300, y: 460 },
          ],
        },
      ],
      nets: {
        '5V': [{ designator: 'U1', primitiveId: 'u_ok', pinNumber: '3', pinName: 'VIN' }],
        '3V3': [{ designator: 'U1', primitiveId: 'u_ok', pinNumber: '2', pinName: 'VOUT' }],
        GND: [{ designator: 'U1', primitiveId: 'u_ok', pinNumber: '1', pinName: 'GND' }],
      },
    });
    expect(runDeterministicAudit(okGraph)).toHaveLength(0);
  });

  it('flags GPIO-driven MOSFET gate without bias resistor and floating gate, but accepts series R + pull-down', () => {
    const mos = (id: string, des: string, part: string, gateNet: string | null, srcNet: string, drnNet: string, x: number) => ({
      primitiveId: id,
      designator: des,
      name: part,
      value: part,
      x,
      y: 500,
      rotation: 0,
      mirror: false,
      properties: {},
      pins: [
        { pinNumber: '1', pinName: 'G', netName: gateNet, x: x - 30, y: 500 },
        { pinNumber: '2', pinName: 'S', netName: srcNet, x, y: 530 },
        { pinNumber: '3', pinName: 'D', netName: drnNet, x, y: 470 },
      ],
    });
    const res = (id: string, des: string, value: string, a: string, b: string, x: number) => ({
      primitiveId: id,
      designator: des,
      name: 'Resistor',
      value,
      x,
      y: 600,
      rotation: 0,
      mirror: false,
      properties: {},
      pins: [
        { pinNumber: '1', pinName: '1', netName: a, x, y: 590 },
        { pinNumber: '2', pinName: '2', netName: b, x, y: 610 },
      ],
    });

    const graph = makeGraph({
      components: [
        {
          primitiveId: 'u1',
          designator: 'U1',
          name: 'MCU_GENERIC',
          value: 'MCU_GENERIC',
          x: 100,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '10', pinName: 'PA5', netName: 'LED_EN', x: 130, y: 500 },
            { pinNumber: '11', pinName: 'PB1', netName: 'FAN_PWM', x: 130, y: 520 },
          ],
        },
        mos('q1', 'Q1', 'AO3400A', 'LED_EN', 'GND', 'LED_K', 300),
        mos('q2', 'Q2', 'AO3401A', null, '5V', 'LOAD_5V', 400),
        mos('q3', 'Q3', 'AO3400A', 'FAN_G', 'GND', 'FAN_N', 500),
        res('rs', 'R1', '100R', 'FAN_PWM', 'FAN_G', 450),
        res('rpd', 'R2', '10k', 'FAN_G', 'GND', 520),
      ],
      nets: {
        LED_EN: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '10', pinName: 'PA5' },
          { designator: 'Q1', primitiveId: 'q1', pinNumber: '1', pinName: 'G' },
        ],
        FAN_PWM: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '11', pinName: 'PB1' },
          { designator: 'R1', primitiveId: 'rs', pinNumber: '1', pinName: '1' },
        ],
        FAN_G: [
          { designator: 'R1', primitiveId: 'rs', pinNumber: '2', pinName: '2' },
          { designator: 'R2', primitiveId: 'rpd', pinNumber: '1', pinName: '1' },
          { designator: 'Q3', primitiveId: 'q3', pinNumber: '1', pinName: 'G' },
        ],
        GND: [
          { designator: 'Q1', primitiveId: 'q1', pinNumber: '2', pinName: 'S' },
          { designator: 'Q3', primitiveId: 'q3', pinNumber: '2', pinName: 'S' },
          { designator: 'R2', primitiveId: 'rpd', pinNumber: '2', pinName: '2' },
        ],
        '5V': [{ designator: 'Q2', primitiveId: 'q2', pinNumber: '2', pinName: 'S' }],
      },
    });

    const gateFindings = runDeterministicAudit(graph).filter((f) => f.category === 'MOSFET_GATE_BIAS');
    expect(gateFindings.map((f) => f.id).sort()).toEqual(['MOS-GATE-Q1', 'MOS-GATE-Q2']);

    const q1 = gateFindings.find((f) => f.id === 'MOS-GATE-Q1')!;
    expect(q1.severity).toBe('WARNING');
    expect(q1.autoFixable).toBe(true);
    const fix = q1.repairActions[0];
    expect(fix?.kind).toBe('ADD_PULL_RESISTOR');
    if (fix?.kind === 'ADD_PULL_RESISTOR') {
      expect(fix.railType).toBe('GROUND');
      expect(fix.netName).toBe('LED_EN');
    }

    const q2 = gateFindings.find((f) => f.id === 'MOS-GATE-Q2')!;
    expect(q2.severity).toBe('ERROR');
  });

  it('flags unprotected DC jack input and skips protected inputs and USB connectors', () => {
    const jack = {
      primitiveId: 'j1',
      designator: 'J1',
      name: 'DC-005',
      value: 'DC-005',
      x: 100,
      y: 500,
      rotation: 0,
      mirror: false,
      properties: {},
      pins: [
        { pinNumber: '1', pinName: '1', netName: '12V', x: 130, y: 500 },
        { pinNumber: '2', pinName: '2', netName: 'GND', x: 130, y: 520 },
      ],
    };

    const bare = makeGraph({
      components: [jack],
      nets: {
        '12V': [{ designator: 'J1', primitiveId: 'j1', pinNumber: '1', pinName: '1' }],
        GND: [{ designator: 'J1', primitiveId: 'j1', pinNumber: '2', pinName: '2' }],
      },
    });
    const bareFindings = runDeterministicAudit(bare).filter((f) => f.category === 'INPUT_PROTECTION_MISSING');
    expect(bareFindings).toHaveLength(1);
    expect(bareFindings[0].severity).toBe('WARNING');
    expect(bareFindings[0].repairActions[0]?.kind).toBe('ANNOTATE_ONLY');

    const diode = (id: string, des: string, part: string, a: string, k: string) => ({
      primitiveId: id,
      designator: des,
      name: part,
      value: part,
      x: 200,
      y: 500,
      rotation: 0,
      mirror: false,
      properties: {},
      pins: [
        { pinNumber: '1', pinName: 'A', netName: a, x: 190, y: 500 },
        { pinNumber: '2', pinName: 'K', netName: k, x: 210, y: 500 },
      ],
    });
    const usb = {
      primitiveId: 'j2',
      designator: 'J2',
      name: 'USB-TYPE-C-016 PWR_IN',
      value: 'TYPE-C',
      x: 100,
      y: 300,
      rotation: 0,
      mirror: false,
      properties: {},
      pins: [
        { pinNumber: 'A4', pinName: 'VBUS', netName: 'VBUS', x: 130, y: 300 },
        { pinNumber: 'A1', pinName: 'GND', netName: 'GND', x: 130, y: 320 },
      ],
    };

    const protectedGraph = makeGraph({
      components: [jack, diode('d1', 'D1', 'SS34', '12V', 'VIN_PROT'), diode('d2', 'D2', 'SMBJ15A', 'GND', '12V'), usb],
      nets: {
        '12V': [
          { designator: 'J1', primitiveId: 'j1', pinNumber: '1', pinName: '1' },
          { designator: 'D1', primitiveId: 'd1', pinNumber: '1', pinName: 'A' },
          { designator: 'D2', primitiveId: 'd2', pinNumber: '2', pinName: 'K' },
        ],
        VIN_PROT: [{ designator: 'D1', primitiveId: 'd1', pinNumber: '2', pinName: 'K' }],
        VBUS: [{ designator: 'J2', primitiveId: 'j2', pinNumber: 'A4', pinName: 'VBUS' }],
        GND: [
          { designator: 'J1', primitiveId: 'j1', pinNumber: '2', pinName: '2' },
          { designator: 'D2', primitiveId: 'd2', pinNumber: '1', pinName: 'A' },
          { designator: 'J2', primitiveId: 'j2', pinNumber: 'A1', pinName: 'GND' },
        ],
      },
    });
    expect(runDeterministicAudit(protectedGraph).filter((f) => f.category === 'INPUT_PROTECTION_MISSING')).toHaveLength(0);
  });

  it('merges multi-page schematics across named nets, propagates cross-page power rails, and isolates local auto-nets', () => {
    const page1 = makeGraph({
      pageName: 'Power',
      components: [
        {
          primitiveId: 'fb1',
          designator: 'FB1',
          name: 'FerriteBead_600R',
          value: '600R',
          x: 200,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: '12V', x: 180, y: 500 },
            { pinNumber: '2', pinName: '2', netName: 'VIN_FILT', x: 220, y: 500 },
          ],
        },
        {
          primitiveId: 'r_sda',
          designator: 'R1',
          name: 'Resistor',
          value: '4.7k',
          x: 300,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: '3V3', x: 280, y: 500 },
            { pinNumber: '2', pinName: '2', netName: 'I2C_SDA', x: 320, y: 500 },
          ],
        },
        {
          primitiveId: 'r_local1',
          designator: 'R2',
          name: 'Resistor',
          value: '10k',
          x: 400,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: '$AUTO_NET_1', x: 380, y: 500 },
            { pinNumber: '2', pinName: '2', netName: 'GND', x: 420, y: 500 },
          ],
        },
      ],
      nets: {
        '12V': [{ designator: 'FB1', primitiveId: 'fb1', pinNumber: '1', pinName: '1' }],
        VIN_FILT: [{ designator: 'FB1', primitiveId: 'fb1', pinNumber: '2', pinName: '2' }],
        '3V3': [{ designator: 'R1', primitiveId: 'r_sda', pinNumber: '1', pinName: '1' }],
        I2C_SDA: [{ designator: 'R1', primitiveId: 'r_sda', pinNumber: '2', pinName: '2' }],
        $AUTO_NET_1: [{ designator: 'R2', primitiveId: 'r_local1', pinNumber: '1', pinName: '1' }],
        GND: [{ designator: 'R2', primitiveId: 'r_local1', pinNumber: '2', pinName: '2' }],
      },
    });

    const page2 = makeGraph({
      pageName: 'Sensor',
      components: [
        {
          primitiveId: 'c_bad',
          designator: 'C1',
          name: '10uF 6.3V',
          value: '10uF 6.3V',
          x: 200,
          y: 400,
          rotation: 0,
          mirror: false,
          properties: { 'Rated Voltage': '6.3V' },
          pins: [
            { pinNumber: '1', pinName: '1', netName: 'VIN_FILT', x: 200, y: 420 },
            { pinNumber: '2', pinName: '2', netName: 'GND', x: 200, y: 380 },
          ],
        },
        {
          primitiveId: 'u_sens',
          designator: 'U2',
          name: 'AHT20',
          value: 'AHT20',
          x: 350,
          y: 400,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: 'VDD', netName: '3V3', x: 320, y: 420 },
            { pinNumber: '2', pinName: 'SDA', netName: 'I2C_SDA', x: 320, y: 400 },
            { pinNumber: '3', pinName: 'GND', netName: 'GND', x: 320, y: 380 },
          ],
        },
        {
          primitiveId: 'r_local2',
          designator: 'R3',
          name: 'Resistor',
          value: '10k',
          x: 450,
          y: 400,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '1', pinName: '1', netName: '$AUTO_NET_1', x: 430, y: 400 },
            { pinNumber: '2', pinName: '2', netName: 'GND', x: 470, y: 400 },
          ],
        },
      ],
      nets: {
        VIN_FILT: [{ designator: 'C1', primitiveId: 'c_bad', pinNumber: '1', pinName: '1' }],
        '3V3': [{ designator: 'U2', primitiveId: 'u_sens', pinNumber: '1', pinName: 'VDD' }],
        I2C_SDA: [{ designator: 'U2', primitiveId: 'u_sens', pinNumber: '2', pinName: 'SDA' }],
        $AUTO_NET_1: [{ designator: 'R3', primitiveId: 'r_local2', pinNumber: '1', pinName: '1' }],
        GND: [
          { designator: 'C1', primitiveId: 'c_bad', pinNumber: '2', pinName: '2' },
          { designator: 'U2', primitiveId: 'u_sens', pinNumber: '3', pinName: 'GND' },
          { designator: 'R3', primitiveId: 'r_local2', pinNumber: '2', pinName: '2' },
        ],
      },
    });

    const merged = mergeSchematicGraphs([page1, page2], { projectName: 'multi-page-test' });
    expect(merged.pageNames).toEqual(['Power', 'Sensor']);
    expect(merged.powerRails['VIN_FILT']?.nominalVoltage).toBe(12);
    // Unnamed local auto-nets on separate pages must stay isolated
    expect(merged.nets['$P1_AUTO_NET_1']).toHaveLength(1);
    expect(merged.nets['$P2_AUTO_NET_1']).toHaveLength(1);
    expect(merged.nets['$AUTO_NET_1']).toBeUndefined();

    const findings = runDeterministicAudit(merged);
    // Cross-page 12V -> VIN_FILT must catch C1 (6.3V) on Page 2
    expect(findings.some((f) => f.id === 'CAP-DERATE-C1')).toBe(true);
    // Cross-page I2C_SDA pull-up on Page 1 must prevent false positive on Page 2
    expect(findings.some((f) => f.category === 'OPEN_DRAIN_PULLUP')).toBe(false);
  });

  it('discovers all .esch2 pages in a multi-page .eprj3 project directory', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'lceda-guard-mp-'));
    try {
      const schDir = path.join(tmpRoot, 'sch', 'Schematic1');
      mkdirSync(schDir, { recursive: true });
      writeFileSync(path.join(tmpRoot, 'demo.eprj3'), '{}', 'utf8');
      writeFileSync(path.join(schDir, 'P2.esch2'), '', 'utf8');
      writeFileSync(path.join(schDir, 'P1.esch2'), '', 'utf8');

      const resolved = resolveTargetFiles(tmpRoot);
      expect(resolved.esch2Paths.map((p) => path.basename(p))).toEqual(['P1.esch2', 'P2.esch2']);
      expect(path.basename(resolved.esch2Path)).toBe('P1.esch2');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('renders interactive HTML report with severity filters, search, unverified group, and screenshot switcher', () => {
    const sampleReport: AuditReport = {
      toolVersion: '0.3.0',
      timestamp: '2026-12-16T14:30:00.000Z',
      edaClientVersion: '4.1.126.e878aa07',
      edaRunMode: 'ONLINE',
      llmProviderUsed: null,
      llmModelUsed: null,
      projectSummary: {
        projectName: 'demo-<board>',
        projectUuid: 'proj-demo',
        schematicName: 'Schematic1',
        pageName: 'P1, P2 (2 页)',
        componentCount: 8,
        netCount: 12,
        inferredPowerRails: [{ netName: '12V', nominalVoltage: 12, sourceDescription: '12V 输入' }],
      },
      status: 'FAIL_WITH_RISKS',
      score: 64,
      findings: [
        {
          id: 'OV-REG-U1',
          category: 'POWER_TREE_OVER_VOLTAGE',
          severity: 'CRITICAL',
          title: 'U1 超压',
          designators: ['U1'],
          nets: ['12V'],
          evidence: 'VIN=12V > 6V',
          datasheetReference: 'ME6211 Max 6V',
          suggestion: '换高压 LDO',
          detectedBy: 'deterministic-graph',
          autoFixable: false,
          repairActions: [],
        },
        {
          id: 'MOS-GATE-Q1',
          category: 'MOSFET_GATE_BIAS',
          severity: 'WARNING',
          title: 'Q1 栅极缺下拉',
          designators: ['Q1'],
          nets: ['LED_EN'],
          evidence: 'GPIO 直驱无下拉',
          datasheetReference: 'AN11158',
          suggestion: '补 10k 下拉',
          detectedBy: 'deterministic-graph',
          autoFixable: true,
          repairActions: [],
        },
      ],
      unverifiedComponents: [
        { designator: 'U9', name: 'MYSTERY_IC', reason: '未在内置库中且未挂载 Datasheet' },
      ],
      repairSummary: {
        appliedCount: 1,
        annotatedCount: 2,
        persistReady: true,
        canvasConsistent: true,
        postRepairDrcPassed: true,
        postRepairDrcViolationCount: 0,
        formatValidateOk: true,
        beforeScreenshotPath: '/tmp/out/before.png',
        afterScreenshotPath: '/tmp/out/after.png',
        actionsExecuted: ['补 Q1 栅极下拉电阻'],
      },
    };

    const html = renderHtmlReport(sampleReport, '/tmp/out');
    expect(html).toContain('demo-&lt;board&gt;');
    expect(html).toContain('data-sev="CRITICAL">CRITICAL (1)');
    expect(html).toContain('data-sev="WARNING">WARNING (1)');
    expect(html).toContain('id="finding-search"');
    expect(html).toContain('id="unverified-section"');
    expect(html).toContain('MYSTERY_IC');
    expect(html).toContain('id="shot-switcher"');
    expect(html).toContain('src="before.png"');
    expect(html).toContain('src="after.png"');

    const md = renderMarkdownReport(sampleReport, '/tmp/out');
    expect(md).toContain('## 3. 资料缺失待人工确认器件 (1 项)');
    expect(md).toContain('## 4. SCH_Source* 自动修复与复核结果');
  });

  it('catches MCU ADC input over-voltage via divider, RC-filtered divider, and direct rail while skipping safe dividers and 5V GPIO pull-ups', () => {
    const res = (id: string, des: string, value: string, a: string, b: string) => ({
      primitiveId: id,
      designator: des,
      name: 'Resistor',
      value,
      x: 200,
      y: 500,
      rotation: 0,
      mirror: false,
      properties: {},
      pins: [
        { pinNumber: '1', pinName: '1', netName: a, x: 190, y: 500 },
        { pinNumber: '2', pinName: '2', netName: b, x: 210, y: 500 },
      ],
    });

    const graph = makeGraph({
      components: [
        {
          primitiveId: 'u1',
          designator: 'U1',
          name: 'STM32F103C8T6',
          value: 'STM32F103C8T6',
          x: 400,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '9', pinName: 'VDDA', netName: '3V3', x: 350, y: 460 },
            { pinNumber: '24', pinName: 'VDD_1', netName: '3V3', x: 350, y: 480 },
            { pinNumber: '10', pinName: 'PA0', netName: 'ADC_12V_OV', x: 350, y: 500 },
            { pinNumber: '11', pinName: 'PA1', netName: 'ADC_12V_OK', x: 350, y: 520 },
            { pinNumber: '12', pinName: 'PA2/ADC_IN2', netName: 'ADC_FILT_OV', x: 350, y: 540 },
            { pinNumber: '13', pinName: 'ADC3', netName: '5V', x: 350, y: 560 },
            { pinNumber: '15', pinName: 'PA5', netName: 'KEY_5V_PU', x: 350, y: 580 },
          ],
        },
        // PA0: 12V -> 10k / 10k -> 6.0V (> 3.6V)
        res('r1', 'R1', '10k', '12V', 'ADC_12V_OV'),
        res('r2', 'R2', '10k', 'ADC_12V_OV', 'GND'),
        // PA1: 12V -> 33k / 10k -> 2.79V (<= 3.6V)
        res('r3', 'R3', '33k', '12V', 'ADC_12V_OK'),
        res('r4', 'R4', '10k', 'ADC_12V_OK', 'GND'),
        // PA2/ADC_IN2: 12V -> 20k / 10k (4.0V > 3.6V) -> 100R -> ADC_FILT_OV
        res('r5', 'R5', '20k', '12V', 'DIV_MID'),
        res('r6', 'R6', '10k', 'DIV_MID', 'GND'),
        res('r7', 'R7', '100R', 'DIV_MID', 'ADC_FILT_OV'),
        // PA5: digital GPIO with 10k pull-up to 5V (not a divider, not an ADC pin/net)
        res('r8', 'R8', '10k', '5V', 'KEY_5V_PU'),
      ],
      nets: {
        '3V3': [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '9', pinName: 'VDDA' },
          { designator: 'U1', primitiveId: 'u1', pinNumber: '24', pinName: 'VDD_1' },
        ],
        '12V': [
          { designator: 'R1', primitiveId: 'r1', pinNumber: '1', pinName: '1' },
          { designator: 'R3', primitiveId: 'r3', pinNumber: '1', pinName: '1' },
          { designator: 'R5', primitiveId: 'r5', pinNumber: '1', pinName: '1' },
        ],
        '5V': [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '13', pinName: 'ADC3' },
          { designator: 'R8', primitiveId: 'r8', pinNumber: '1', pinName: '1' },
        ],
        GND: [
          { designator: 'R2', primitiveId: 'r2', pinNumber: '2', pinName: '2' },
          { designator: 'R4', primitiveId: 'r4', pinNumber: '2', pinName: '2' },
          { designator: 'R6', primitiveId: 'r6', pinNumber: '2', pinName: '2' },
        ],
        ADC_12V_OV: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '10', pinName: 'PA0' },
          { designator: 'R1', primitiveId: 'r1', pinNumber: '2', pinName: '2' },
          { designator: 'R2', primitiveId: 'r2', pinNumber: '1', pinName: '1' },
        ],
        ADC_12V_OK: [
          { designator: 'U1', primitiveId: 'u1', pinNumber: '11', pinName: 'PA1' },
          { designator: 'R3', primitiveId: 'r3', pinNumber: '2', pinName: '2' },
          { designator: 'R4', primitiveId: 'r4', pinNumber: '1', pinName: '1' },
        ],
        DIV_MID: [
          { designator: 'R5', primitiveId: 'r5', pinNumber: '2', pinName: '2' },
          { designator: 'R6', primitiveId: 'r6', pinNumber: '1', pinName: '1' },
          { designator: 'R7', primitiveId: 'r7', pinNumber: '1', pinName: '1' },
        ],
        ADC_FILT_OV: [
          { designator: 'R7', primitiveId: 'r7', pinNumber: '2', pinName: '2' },
          { designator: 'U1', primitiveId: 'u1', pinNumber: '12', pinName: 'PA2/ADC_IN2' },
        ],
        KEY_5V_PU: [
          { designator: 'R8', primitiveId: 'r8', pinNumber: '2', pinName: '2' },
          { designator: 'U1', primitiveId: 'u1', pinNumber: '15', pinName: 'PA5' },
        ],
      },
    });

    const adcFindings = runDeterministicAudit(graph).filter((f) => f.category === 'ADC_INPUT_OVERVOLTAGE');
    expect(adcFindings.map((f) => f.id).sort()).toEqual([
      'ADC-OV-U1-ADC3',
      'ADC-OV-U1-PA0',
      'ADC-OV-U1-PA2/ADC_IN2',
    ]);
    const pa0 = adcFindings.find((f) => f.id === 'ADC-OV-U1-PA0')!;
    expect(pa0.severity).toBe('CRITICAL');
    expect(pa0.title).toContain('6.00V');
    expect(pa0.repairActions[0]?.kind).toBe('ANNOTATE_ONLY');

    // 5V MCU (AVCC = 5V): 4.8V divider on ADC0 is within VDDA + 0.3V (5.3V)
    const avrGraph = makeGraph({
      components: [
        {
          primitiveId: 'u2',
          designator: 'U2',
          name: 'ATMEGA328P',
          value: 'ATMEGA328P',
          x: 400,
          y: 500,
          rotation: 0,
          mirror: false,
          properties: {},
          pins: [
            { pinNumber: '20', pinName: 'AVCC', netName: '5V', x: 350, y: 460 },
            { pinNumber: '23', pinName: 'ADC0', netName: 'SENS_5V', x: 350, y: 500 },
          ],
        },
        res('r10', 'R10', '15k', '12V', 'SENS_5V'),
        res('r11', 'R11', '10k', 'SENS_5V', 'GND'),
      ],
      nets: {
        '5V': [{ designator: 'U2', primitiveId: 'u2', pinNumber: '20', pinName: 'AVCC' }],
        '12V': [{ designator: 'R10', primitiveId: 'r10', pinNumber: '1', pinName: '1' }],
        GND: [{ designator: 'R11', primitiveId: 'r11', pinNumber: '2', pinName: '2' }],
        SENS_5V: [
          { designator: 'U2', primitiveId: 'u2', pinNumber: '23', pinName: 'ADC0' },
          { designator: 'R10', primitiveId: 'r10', pinNumber: '2', pinName: '2' },
          { designator: 'R11', primitiveId: 'r11', pinNumber: '1', pinName: '1' },
        ],
      },
    });
    expect(runDeterministicAudit(avrGraph).filter((f) => f.category === 'ADC_INPUT_OVERVOLTAGE')).toHaveLength(0);
  });
});
