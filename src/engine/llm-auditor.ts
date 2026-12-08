import { z } from 'zod';
import { AuditFinding, SchematicGraph } from './types.js';

export interface ModelProviderConfig {
  id: string;
  displayName: string;
  apiKeyEnv: string;
  modelEnv: string;
  baseUrlEnv: string;
  defaultModel: string;
  defaultBaseUrl: string;
  requiresApiKey: boolean;
}

export const SUPPORTED_PROVIDERS: Record<string, ModelProviderConfig> = {
  deepseek: {
    id: 'deepseek',
    displayName: 'DeepSeek (深度求索)',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    modelEnv: 'DEEPSEEK_MODEL',
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    defaultModel: 'deepseek-chat',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    requiresApiKey: true,
  },
  openai: {
    id: 'openai',
    displayName: 'OpenAI',
    apiKeyEnv: 'OPENAI_API_KEY',
    modelEnv: 'OPENAI_MODEL',
    baseUrlEnv: 'OPENAI_BASE_URL',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
  },
  codex: {
    id: 'openai',
    displayName: 'OpenAI',
    apiKeyEnv: 'OPENAI_API_KEY',
    modelEnv: 'OPENAI_MODEL',
    baseUrlEnv: 'OPENAI_BASE_URL',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
  },
  google: {
    id: 'google',
    displayName: 'Google Gemini',
    apiKeyEnv: 'GEMINI_API_KEY',
    modelEnv: 'GEMINI_MODEL',
    baseUrlEnv: 'GEMINI_BASE_URL',
    defaultModel: 'gemini-2.5-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    requiresApiKey: true,
  },
  doubao: {
    id: 'doubao',
    displayName: 'ByteDance Doubao (字节豆包)',
    apiKeyEnv: 'DOUBAO_API_KEY',
    modelEnv: 'DOUBAO_MODEL',
    baseUrlEnv: 'DOUBAO_BASE_URL',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    requiresApiKey: true,
  },
  qwen: {
    id: 'qwen',
    displayName: 'Alibaba Qwen (通义千问)',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    modelEnv: 'QWEN_MODEL',
    baseUrlEnv: 'QWEN_BASE_URL',
    defaultModel: 'qwen-plus',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    requiresApiKey: true,
  },
  glm: {
    id: 'glm',
    displayName: 'Zhipu GLM (智谱清言)',
    apiKeyEnv: 'ZHIPU_API_KEY',
    modelEnv: 'GLM_MODEL',
    baseUrlEnv: 'GLM_BASE_URL',
    defaultModel: 'glm-4-flash',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    requiresApiKey: true,
  },
  ollama: {
    id: 'ollama',
    displayName: 'Ollama (本地开源大模型)',
    apiKeyEnv: 'OLLAMA_API_KEY',
    modelEnv: 'OLLAMA_MODEL',
    baseUrlEnv: 'OLLAMA_BASE_URL',
    defaultModel: 'qwen2.5:7b',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    requiresApiKey: false,
  },
};

const LlmFindingItemSchema = z.object({
  id: z.string(),
  severity: z.enum(['CRITICAL', 'ERROR', 'WARNING', 'INFO']),
  title: z.string(),
  designators: z.array(z.string()),
  nets: z.array(z.string()),
  evidence: z.string(),
  datasheetReference: z.string(),
  suggestion: z.string(),
});

const LlmAuditResponseSchema = z.object({
  findings: z.array(LlmFindingItemSchema),
});

export interface LlmAuditResult {
  providerUsed: string | null;
  modelUsed: string | null;
  findings: AuditFinding[];
  degradedReason?: string;
}

export function resolveProviderCredentials(preferredProvider?: string): {
  config: ModelProviderConfig;
  apiKey: string;
  model: string;
  baseUrl: string;
} | null {
  const candidates = preferredProvider
    ? [preferredProvider.toLowerCase()]
    : [
        (process.env.LCEDA_GUARD_PROVIDER ?? '').toLowerCase(),
        'deepseek',
        'codex',
        'google',
        'doubao',
        'qwen',
        'glm',
      ].filter(Boolean);

  for (const id of candidates) {
    const cfg = SUPPORTED_PROVIDERS[id];
    if (!cfg) continue;
    const key = (process.env[cfg.apiKeyEnv] ?? '').trim();
    if (cfg.requiresApiKey && !key) continue;
    return {
      config: cfg,
      apiKey: key || 'ollama-local',
      model: (process.env[cfg.modelEnv] ?? cfg.defaultModel).trim(),
      baseUrl: (process.env[cfg.baseUrlEnv] ?? cfg.defaultBaseUrl).trim().replace(/\/+$/, ''),
    };
  }
  return null;
}

/**
 * Performs cross-datasheet semantic schematic review via an OpenAI-compatible Chat Completions endpoint.
 * Includes timeout + retry + graceful degradation (Edge-03 compliance) so offline runs never crash.
 */
export async function runLlmDatasheetAudit(
  graph: SchematicGraph,
  options: {
    provider?: string;
    datasheetText?: string;
    existingFindings?: AuditFinding[];
    timeoutMs?: number;
  } = {}
): Promise<LlmAuditResult> {
  const resolved = resolveProviderCredentials(options.provider);
  if (!resolved) {
    // Offline fallback check: if datasheet text contains explicit pin/voltage rules, parse structured constraints locally
    const localDatasheetFindings = options.datasheetText
      ? evaluateDatasheetConstraintsDeterministically(graph, options.datasheetText)
      : [];
    return {
      providerUsed: null,
      modelUsed: null,
      findings: localDatasheetFindings,
      degradedReason: '未配置云端大模型 API Key，已自动降级为本地确定性拓扑 + 手册约束解析引擎。',
    };
  }

  const compactTopology = {
    project: graph.projectName,
    powerRails: graph.powerRails,
    components: graph.components.map((c) => ({
      designator: c.designator,
      name: c.name,
      value: c.value,
      pins: c.pins.map((p) => ({ num: p.pinNumber, name: p.pinName, net: p.netName })),
    })),
    alreadyDetectedIds: (options.existingFindings ?? []).map((f) => f.title),
  };

  const systemPrompt = [
    '你是一名资深板级硬件审查专家（LCEDA-Guard 语义审查核心）。',
    '请结合给定的嘉立创EDA原理图拓扑 JSON 与器件手册（Datasheet）参数，排查传统语法 DRC 无法发现的电气语义隐患（如使能脚 EN 极性错误、分压反馈电阻算错输出电压、引脚耐压超限、典型外围缺失）。',
    '严禁对完全合规的电路强行挑刺误报！如果未发现新的确定性隐患，返回 {"findings":[]}。',
    '必须严格只输出合法 JSON 对象，格式为: {"findings":[{"id":"...","severity":"CRITICAL|ERROR|WARNING|INFO","title":"...","designators":["U1"],"nets":["..."],"evidence":"...","datasheetReference":"...","suggestion":"..."}]}',
  ].join('\n');

  const userPrompt = [
    '=== 原理图拓扑与电源树 ===',
    JSON.stringify(compactTopology),
    options.datasheetText ? `\n=== 附加器件 Datasheet 规格摘录 ===\n${options.datasheetText.slice(0, 6000)}` : '',
  ].join('\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25000);

  try {
    const resp = await fetch(`${resolved.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resolved.apiKey}`,
      },
      body: JSON.stringify({
        model: resolved.model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content ?? '';
    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('模型输出中未找到有效 JSON 结构');
    }

    const parsed = LlmAuditResponseSchema.parse(JSON.parse(jsonMatch[0]));
    const compMap = new Map(graph.components.map((c) => [c.designator, c]));

    const mapped = filterLlmFindingsByEvidenceGate(
      parsed.findings.map((f) => {
        const firstComp = compMap.get(f.designators[0] ?? '');
        return {
          id: f.id,
          category: 'DATASHEET_SEMANTIC_VIOLATION' as const,
          severity: f.severity,
          title: f.title,
          designators: f.designators,
          nets: f.nets,
          evidence: f.evidence,
          datasheetReference: f.datasheetReference,
          suggestion: f.suggestion,
          detectedBy: 'llm-datasheet' as const,
          autoFixable: false,
          repairActions: [],
          annotationBox: firstComp
            ? {
                x: firstComp.x - 55,
                y: firstComp.y - 45,
                width: 110,
                height: 90,
                label: `[${f.severity}] ${f.designators.join(',')}: 手册约束告警`,
              }
            : undefined,
        };
      }),
      options.datasheetText
    );

    return {
      providerUsed: resolved.config.id,
      modelUsed: resolved.model,
      findings: mapped,
    };
  } catch (err) {
    const fallback = options.datasheetText
      ? evaluateDatasheetConstraintsDeterministically(graph, options.datasheetText)
      : [];
    return {
      providerUsed: resolved.config.id,
      modelUsed: resolved.model,
      findings: fallback,
      degradedReason: `模型调用异常已触发安全降级保护 (${err instanceof Error ? err.message : String(err)})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extracts explicit structured pin/voltage constraints from attached Markdown/text datasheet snippets
 * so Case-04 works deterministically even in air-gapped CI environments.
 */
export function evaluateDatasheetConstraintsDeterministically(
  graph: SchematicGraph,
  datasheetText: string
): AuditFinding[] {
  const out: AuditFinding[] = [];
  // Match lines like: PART: SY8089 | PIN_MAX_VOLTAGE: IN=5.5V, EN=5.5V | EN_ACTIVE_HIGH_REQUIRES_PULLUP: true
  const partMatch = datasheetText.match(/PART[*`\s]*:[*`\s]*([A-Za-z0-9_-]+)/i);
  const targetPart = partMatch?.[1]?.toUpperCase();
  if (!targetPart) return out;

  const pinLimitRegex = /`?([A-Z0-9_]+)`?\s*<=\s*`?(\d+(?:\.\d+)?)\s*V`?/gi;
  const pinLimits: Array<{ pin: string; maxV: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = pinLimitRegex.exec(datasheetText)) !== null) {
    pinLimits.push({ pin: m[1].toUpperCase(), maxV: Number.parseFloat(m[2]) });
  }

  const requireEnTie = /EN[*`\s]*(?:MUST_NOT_FLOAT|REQUIRES_PULLUP|ACTIVE_HIGH)/i.test(datasheetText);

  for (const comp of graph.components) {
    const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`.toUpperCase();
    if (!label.includes(targetPart)) continue;

    for (const lim of pinLimits) {
      const p = comp.pins.find((pin) => pin.pinName.toUpperCase() === lim.pin || pin.pinNumber.toUpperCase() === lim.pin);
      const rail = p?.netName ? graph.powerRails[p.netName] : undefined;
      if (p && rail && rail.nominalVoltage > lim.maxV) {
        out.push({
          id: `DS-MAXV-${comp.designator}-${lim.pin}`,
          category: 'DATASHEET_SEMANTIC_VIOLATION',
          severity: 'CRITICAL',
          title: `跨手册审查：${comp.designator} (${targetPart}) 引脚 ${lim.pin} 接入 ${rail.nominalVoltage}V 超出手册极限 ${lim.maxV}V`,
          designators: [comp.designator],
          nets: [rail.netName],
          evidence: `根据附带的 ${targetPart} 手册电气特性表，引脚 ${lim.pin} 最大耐压为 ${lim.maxV}V，但当前电路将其接到了 ${rail.netName} (${rail.nominalVoltage}V)。`,
          datasheetReference: `${targetPart} Datasheet Absolute Maximum Ratings: ${lim.pin} <= ${lim.maxV}V`,
          suggestion: `通过分压电阻或低压逻辑轨驱动 ${comp.designator}.${lim.pin}，严禁直接连接高压输入轨。`,
          detectedBy: 'hybrid',
          autoFixable: false,
          repairActions: [],
          annotationBox: {
            x: comp.x - 60,
            y: comp.y - 45,
            width: 120,
            height: 90,
            label: `[CRITICAL] ${comp.designator}.${lim.pin} 违反手册耐压 (${rail.nominalVoltage}V>${lim.maxV}V)`,
          },
        });
      }
    }

    if (requireEnTie) {
      const enPin = comp.pins.find((pin) => /^EN|SHDN|CE$/i.test(pin.pinName));
      if (enPin && (!enPin.netName || /^\$?UNCONNECTED/i.test(enPin.netName))) {
        out.push({
          id: `DS-EN-FLOAT-${comp.designator}`,
          category: 'DATASHEET_SEMANTIC_VIOLATION',
          severity: 'ERROR',
          title: `跨手册审查：${comp.designator} (${targetPart}) 使能引脚 ${enPin.pinName} 悬空`,
          designators: [comp.designator],
          nets: ['UNCONNECTED'],
          evidence: `${targetPart} 手册规定 ${enPin.pinName} 无内部默认上拉，悬空会导致芯片关断或受噪声误触发震荡。`,
          datasheetReference: `${targetPart} Datasheet Pin Functions: EN pin must not be left floating.`,
          suggestion: `将 ${comp.designator}.${enPin.pinName} 通过上拉电阻接至使能电平。`,
          detectedBy: 'hybrid',
          autoFixable: false,
          repairActions: [],
          annotationBox: {
            x: comp.x - 60,
            y: comp.y - 45,
            width: 120,
            height: 90,
            label: `[ERROR] ${comp.designator}.${enPin.pinName} 禁止悬空`,
          },
        });
      }
    }
  }

  return out;
}

const KNOWN_VERIFIED_IC_PATTERNS = [
  /ME6211|XC6206|RT9013|AMS1117|HT7333/i,
  /CH32|STM32|GD32|ESP32|RP2040|NRF52|ATMEGA/i,
  /TP4056|TC4056|NE555|LM555|TLC555/i,
  /SSD1306|AHT20|SHT30|BMP280|MPU6050|CH340|CP2102/i,
  /SY8089|MT3608|TLV62569|MP1584|MP2359|TPS5430|LM2596|XL4015|LM317/i,
];

/**
 * Enforces the datasheet evidence threshold on LLM findings:
 * rejects findings without concrete datasheet/limit citations or ungrounded CRITICAL claims when no datasheet is supplied.
 */
export function filterLlmFindingsByEvidenceGate(
  findings: AuditFinding[],
  datasheetText?: string
): AuditFinding[] {
  const hasExternalDs = Boolean(datasheetText && datasheetText.trim().length >= 20);
  return findings.filter((f) => {
    const ref = (f.datasheetReference ?? '').trim();
    if (ref.length < 12) return false;
    const hasConcreteEvidence = /\d+(?:\.\d+)?\s*(?:V|mV|mA|A|kΩ|Ω|pF|nF|uF)|EN|BOOT|RST|SDA|SCL|CC1|CC2/i.test(ref);
    if (!hasConcreteEvidence) return false;
    if (!hasExternalDs && f.severity === 'CRITICAL') return false;
    return true;
  });
}

/**
 * Lists active ICs that lack both built-in verified specs and external datasheet coverage,
 * preventing silent hallucination and informing the engineer which parts still need manual review.
 */
export function collectUnverifiedComponents(
  graph: SchematicGraph,
  datasheetText?: string
): Array<{ designator: string; name: string; reason: string }> {
  const dsUpper = (datasheetText ?? '').toUpperCase();
  const out: Array<{ designator: string; name: string; reason: string }> = [];

  for (const comp of graph.components) {
    if (!/^U\d+$/i.test(comp.designator)) continue;
    const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;
    const inBuiltIn = KNOWN_VERIFIED_IC_PATTERNS.some((p) => p.test(label));
    const hasExplicitProp = Boolean(comp.properties['MaxVoltage'] || comp.properties['MaxVin']);
    const partToken = (comp.manufacturerPart || comp.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const inExternalDs = Boolean(partToken.length >= 4 && dsUpper.includes(partToken.slice(0, 6)));

    if (!inBuiltIn && !hasExplicitProp && !inExternalDs) {
      out.push({
        designator: comp.designator,
        name: comp.manufacturerPart || comp.name || comp.value,
        reason: '未命中内置核对参数表且未挂载对应 Datasheet，已跳过耐压与电气极限推断，待人工确认。',
      });
    }
  }
  return out;
}
