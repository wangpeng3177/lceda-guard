import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface AcceptanceCaseRecord {
  id: string;
  type?: string;
  description?: string;
  passed: boolean;
  details?: Record<string, unknown>;
}

export interface AcceptanceSummaryData {
  generatedAt?: string;
  totalCases: number;
  passedCases: number;
  weightedCompletionRatePercent?: number;
  meetsOfficial80PercentGate?: boolean;
  results: AcceptanceCaseRecord[];
}

export interface ModelBenchmarkRecord {
  provider: string;
  displayName?: string;
  model: string;
  configured: boolean;
  passed: boolean;
  findingsCount?: number;
  latencyMs?: number;
  note?: string;
}

export interface RealWorldSummaryInfo {
  present: boolean;
  boardCount: number;
  confirmedTotal: number | null;
  falsePositiveTotal: number | null;
  notes: string[];
}

export interface SubmissionSummaryInput {
  acceptance?: AcceptanceSummaryData | null;
  realWorldMarkdown?: string | null;
  modelResults?: ModelBenchmarkRecord[] | null;
  maxChars?: number;
}

export interface GenerateSummaryOptions {
  acceptancePath: string;
  realWorldPath: string;
  modelsPath: string;
  outputPath: string;
  maxChars?: number;
}

const DEFAULT_MAX_CHARS = 1500;

export function parseAcceptanceSummary(rawJson: string): AcceptanceSummaryData {
  const parsed = JSON.parse(rawJson) as Partial<AcceptanceSummaryData>;
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof parsed.totalCases !== 'number' ||
    typeof parsed.passedCases !== 'number' ||
    !Array.isArray(parsed.results)
  ) {
    throw new Error('验收汇总 JSON 缺少 totalCases / passedCases / results 字段');
  }
  return {
    generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : undefined,
    totalCases: parsed.totalCases,
    passedCases: parsed.passedCases,
    weightedCompletionRatePercent:
      typeof parsed.weightedCompletionRatePercent === 'number'
        ? parsed.weightedCompletionRatePercent
        : undefined,
    meetsOfficial80PercentGate:
      typeof parsed.meetsOfficial80PercentGate === 'boolean'
        ? parsed.meetsOfficial80PercentGate
        : undefined,
    results: parsed.results,
  };
}

export function parseModelBenchmarkResults(rawJson: string): ModelBenchmarkRecord[] {
  const parsed = JSON.parse(rawJson) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('多模型测试结果 JSON 必须为数组');
  }
  return parsed.filter(
    (item): item is ModelBenchmarkRecord =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as ModelBenchmarkRecord).provider === 'string' &&
      typeof (item as ModelBenchmarkRecord).model === 'string' &&
      typeof (item as ModelBenchmarkRecord).configured === 'boolean' &&
      typeof (item as ModelBenchmarkRecord).passed === 'boolean'
  );
}

function parseLeadingInt(cell: string): number | null {
  const m = cell.trim().match(/\d+/);
  return m ? Number(m[0]) : null;
}

function splitMarkdownTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

export function parseRealWorldResults(markdown: string): RealWorldSummaryInfo {
  const lines = markdown.split(/\r?\n/);
  const tableRows: string[][] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = splitMarkdownTableRow(trimmed);
    const isSeparator = cells.every((c) => /^:?-{2,}:?$/.test(c));
    if (!isSeparator && cells.length >= 2) {
      tableRows.push(cells);
    }
  }

  if (tableRows.length >= 2) {
    const header = tableRows[0];
    const dataRows = tableRows.slice(1);
    const confirmedIdx = header.findIndex((h) => /确认|成立/.test(h));
    const fpIdx = header.findIndex((h) => /误报/.test(h));
    const noteIdx = header.findIndex((h) => /修正|说明|备注/.test(h));

    let confirmedSum = 0;
    let hasConfirmed = false;
    let fpSum = 0;
    let hasFp = false;
    const notes: string[] = [];

    for (const row of dataRows) {
      if (confirmedIdx >= 0 && row[confirmedIdx] !== undefined) {
        const n = parseLeadingInt(row[confirmedIdx]);
        if (n !== null) {
          confirmedSum += n;
          hasConfirmed = true;
        }
      }
      if (fpIdx >= 0 && row[fpIdx] !== undefined) {
        const n = parseLeadingInt(row[fpIdx]);
        if (n !== null) {
          fpSum += n;
          hasFp = true;
        }
      }
      if (noteIdx >= 0 && row[noteIdx] && row[noteIdx] !== '-' && row[noteIdx] !== '无') {
        notes.push(row[noteIdx]);
      }
    }

    return {
      present: true,
      boardCount: dataRows.length,
      confirmedTotal: hasConfirmed ? confirmedSum : null,
      falsePositiveTotal: hasFp ? fpSum : null,
      notes,
    };
  }

  const bulletEntries = lines
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+/.test(l) && l.length > 4);

  return {
    present: true,
    boardCount: bulletEntries.length,
    confirmedTotal: null,
    falsePositiveTotal: null,
    notes: [],
  };
}

function formatAcceptanceSection(acceptance: AcceptanceSummaryData | null | undefined): string[] {
  if (!acceptance) {
    return [
      '- **基准验收集**：尚未生成 `docs/evidence/acceptance-summary.json`，待客户端在线时执行 `npm run verify:acceptance`。',
    ];
  }

  const datePart = acceptance.generatedAt ? acceptance.generatedAt.slice(0, 10) : '未知日期';
  const rate =
    acceptance.weightedCompletionRatePercent ??
    (acceptance.totalCases > 0 ? Math.round((acceptance.passedCases / acceptance.totalCases) * 100) : 0);

  const edge02 = acceptance.results.find((r) => r.id === 'Edge-02');
  const edaVersion = typeof edge02?.details?.version === 'string' ? edge02.details.version : undefined;
  const runMode = typeof edge02?.details?.runMode === 'string' ? edge02.details.runMode : undefined;
  const envDesc = edaVersion
    ? `实测嘉立创EDA ${edaVersion}${runMode ? `（${runMode}）` : ''}，`
    : '';

  const normalPassed = acceptance.results.filter((r) => r.type === 'normal' && r.passed).map((r) => r.id);
  const edgeCases = acceptance.results.filter((r) => r.type === 'edge');
  const edgePassed = edgeCases.filter((r) => r.passed).map((r) => r.id);
  const failed = acceptance.results.filter((r) => !r.passed).map((r) => r.id);

  const lines = [
    `- **基准验收集（\`docs/evidence/acceptance-summary.json\`，${datePart}）**：${envDesc}共 ${acceptance.totalCases} 项案例通过 ${acceptance.passedCases} 项（通过率 ${rate}%${acceptance.meetsOfficial80PercentGate ? '，达到 80% 验收门槛' : ''}）。`,
  ];

  if (normalPassed.length > 0) {
    lines.push(
      `  - 功能与防误报用例（${normalPassed.join('、')}）：覆盖 Type-C CC 与电容耐压修复、UART 反接与晶振容值修正、I2C 缺上拉补齐、SY8089 外挂手册审查画框、合规基准板 0 误报、分压电阻与 STM32 启动/退耦修复，以及 LDO 压差与 MOS 栅极偏置审查修复。`
    );
  }
  if (edgePassed.length > 0) {
    lines.push(
      `  - 负例与边界用例（${edgePassed.join('、')}）：未知 IC 缺手册 0 误报并列入待确认清单，非法路径拦截、版本探测及无 Key 离线降级（原工程 SHA-256 未改动）均通过。`
    );
  }
  if (failed.length > 0) {
    lines.push(`  - 未通过用例：${failed.join('、')}。`);
  }

  return lines;
}

function formatModelLine(modelResults: ModelBenchmarkRecord[] | null | undefined): string {
  if (!modelResults) {
    return '- **G5 多模型适配与实测**：已适配 DeepSeek、OpenAI、Google Gemini、豆包、通义千问、智谱 GLM 及 Ollama；暂未检测到多模型联网测试结果，待配置 API Key 后执行 `npm run bench:models`。';
  }

  const passed = modelResults.filter((m) => m.passed);
  const configured = modelResults.filter((m) => m.configured);

  if (passed.length > 0) {
    const summaryList = passed
      .map((m) => `${m.provider}(${m.model}${typeof m.latencyMs === 'number' ? `, ${m.latencyMs}ms` : ''})`)
      .join('、');
    return `- **G5 多模型适配与实测**：已通过 ${passed.length} 家模型联网测试（${summaryList}），共配置 ${configured.length}/${modelResults.length} 项。`;
  }

  if (configured.length > 0) {
    return `- **G5 多模型适配与实测**：已尝试测试 ${configured.length} 家已配置厂商，暂未通过结构化输出校验，待排查密钥或网络后重跑 \`npm run bench:models\`。`;
  }

  return '- **G5 多模型适配与实测**：已适配 7 类接口；测试记录中各厂商 API Key 均未配置，联网实测待填入 Key 后运行 `npm run bench:models`。';
}

function formatRealWorldLine(realWorldMarkdown: string | null | undefined): string {
  if (!realWorldMarkdown || !realWorldMarkdown.trim()) {
    return '- **外部真实工程实测（`docs/REAL_WORLD_RESULTS.md`）**：当前暂无外部工程实测记录，待放入第三方 `.eprj3`/`.epro2` 工程后补充核验。';
  }

  const info = parseRealWorldResults(realWorldMarkdown);
  const parts: string[] = [`已实测 ${info.boardCount} 个外部工程`];
  if (info.confirmedTotal !== null) {
    parts.push(`确认成立 ${info.confirmedTotal} 项`);
  }
  if (info.falsePositiveTotal !== null) {
    parts.push(`误报 ${info.falsePositiveTotal} 项`);
  }
  if (info.notes.length > 0) {
    parts.push(`修正说明：${info.notes.slice(0, 2).join('；')}`);
  }
  return `- **外部真实工程实测（\`docs/REAL_WORLD_RESULTS.md\`）**：${parts.join('，')}。`;
}

export function renderSubmissionSummary(input: SubmissionSummaryInput): string {
  const maxChars = input.maxChars ?? DEFAULT_MAX_CHARS;

  const doc = [
    '# LCEDA-Guard 立项目标完成情况简述（草稿）',
    '',
    '## 1. 项目概述',
    'LCEDA-Guard 基于嘉立创EDA专业版（v4.1.70+）内置 `lceda-pro` CLI，在原理图投板前执行电源树电压推导、确定性电气规则检查、可选 Datasheet 跨手册核对及基于 `SCH_Source*` 的画布批注与自动修复，并输出 Markdown/HTML/JSON 报告和修复前后对比图。',
    '',
    '## 2. 立项目标完成情况',
    '- **G1 工程解析与电源树推导**：已完成。支持单页及多页 `.eprj3`/`.esch2` 跨页网络合并，可沿 0Ω 电阻、磁珠、电感、保险丝及已知稳压器推导下游电压。',
    '- **G2 语义审查与防误报机制**：已完成。覆盖 Type-C CC 下拉、I2C 上拉、器件/电容耐压、LDO 压差裕量、反馈分压、UART 反接、晶振容值、MCU 启动/复位与退耦、MOS 栅极偏置、DC 输入保护及 MCU ADC 输入超量程规则；未知器件缺手册时仅列待确认清单，不无依据报错。',
    '- **G3 画布批注与自动修复**：已完成。在 `--headless true` 独立会话中调用 `SCH_Source*` 写入修复与批注，并等待 `waitForPersistReady`、`waitForAllDocsConsistent` 及 `SCH_Drc`、`format validate` 核验。',
    '- **G4 报告与对比图交付**：已完成。支持导出修复前后原理图 PNG、Markdown/JSON 报告与交互式 HTML 报告（筛选、搜索、对比图切换、待确认分组），并提供 stdio MCP Server 与 Skill 文档。',
    formatModelLine(input.modelResults),
    '',
    '## 3. 已验证实测结果',
    ...formatAcceptanceSection(input.acceptance),
    formatRealWorldLine(input.realWorldMarkdown),
    '',
  ].join('\n');

  if (doc.length <= maxChars) {
    return doc;
  }

  const suffix = '\n…（已按字数上限截断）\n';
  const budget = Math.max(0, maxChars - suffix.length);
  return doc.slice(0, budget).trimEnd() + suffix;
}

export function generateSubmissionSummaryFromFiles(options: GenerateSummaryOptions): {
  outputPath: string;
  content: string;
  charCount: number;
  sources: { acceptance: boolean; realWorld: boolean; models: boolean };
} {
  let acceptance: AcceptanceSummaryData | null = null;
  if (existsSync(options.acceptancePath)) {
    acceptance = parseAcceptanceSummary(readFileSync(options.acceptancePath, 'utf8'));
  }

  let realWorldMarkdown: string | null = null;
  if (existsSync(options.realWorldPath)) {
    realWorldMarkdown = readFileSync(options.realWorldPath, 'utf8');
  }

  let modelResults: ModelBenchmarkRecord[] | null = null;
  if (existsSync(options.modelsPath)) {
    modelResults = parseModelBenchmarkResults(readFileSync(options.modelsPath, 'utf8'));
  }

  const content = renderSubmissionSummary({
    acceptance,
    realWorldMarkdown,
    modelResults,
    maxChars: options.maxChars,
  });

  const resolvedOut = path.resolve(options.outputPath);
  mkdirSync(path.dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, content, 'utf8');

  return {
    outputPath: resolvedOut,
    content,
    charCount: content.length,
    sources: {
      acceptance: acceptance !== null,
      realWorld: realWorldMarkdown !== null,
      models: modelResults !== null,
    },
  };
}
