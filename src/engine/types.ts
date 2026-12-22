export type Severity = 'CRITICAL' | 'ERROR' | 'WARNING' | 'INFO';

export type RuleCategory =
  | 'TYPEC_CC_CONFIG'
  | 'OPEN_DRAIN_PULLUP'
  | 'POWER_TREE_OVER_VOLTAGE'
  | 'LDO_DROPOUT_UNDERVOLTAGE'
  | 'UART_TX_RX_CROSSOVER'
  | 'CRYSTAL_LOAD_CAP_INVALID'
  | 'IC_DECOUPLING_MISSING'
  | 'MCU_BOOT_RESET_FLOATING'
  | 'FEEDBACK_DIVIDER_MISMATCH'
  | 'MOSFET_GATE_BIAS'
  | 'INPUT_PROTECTION_MISSING'
  | 'ADC_INPUT_OVERVOLTAGE'
  | 'DATASHEET_SEMANTIC_VIOLATION';

export interface PinConnection {
  pinNumber: string;
  pinName: string;
  netName: string | null;
  x: number;
  y: number;
  side?: string;
  electricalType?: string;
}

export interface SchematicComponentNode {
  primitiveId: string;
  designator: string;
  name: string;
  value: string;
  footprint?: string;
  lcscId?: string;
  manufacturerPart?: string;
  libraryUuid?: string;
  x: number;
  y: number;
  rotation: number;
  mirror: boolean;
  bbox?: { x: number; y: number; width: number; height: number };
  pageName?: string;
  properties: Record<string, string>;
  pins: PinConnection[];
}

export interface NetLabelNode {
  primitiveId: string;
  net: string;
  x: number;
  y: number;
  rotation?: number;
  pageName?: string;
}

export interface PowerRailInfo {
  netName: string;
  nominalVoltage: number;
  minVoltage?: number;
  maxVoltage?: number;
  sourceDescription: string;
  propagatedVia?: string[];
}

export interface SchematicGraph {
  projectUuid: string;
  projectName: string;
  projectPath?: string;
  schematicName: string;
  pageName: string;
  pageNames?: string[];
  pageUuid?: string;
  extractedAt: string;
  extractionMode: 'cli-live' | 'eprj3-source';
  components: SchematicComponentNode[];
  netLabels: NetLabelNode[];
  nets: Record<string, Array<{ designator: string; primitiveId: string; pinNumber: string; pinName: string }>>;
  powerRails: Record<string, PowerRailInfo>;
  nativeDrcViolationCount?: number;
  nativeDrcViolations?: string[];
}

export type RepairAction =
  | {
      kind: 'ADD_PULL_RESISTOR';
      targetDesignator: string;
      targetPinNumber: string;
      netName: string;
      railNet: string;
      railType: 'GROUND' | 'POWER';
      resistanceValue: string;
      deviceName: string;
      newDesignator: string;
      anchorX: number;
      anchorY: number;
      pinX: number;
      pinY: number;
    }
  | {
      kind: 'UPDATE_COMPONENT_PROPERTY';
      primitiveId: string;
      designator: string;
      propertyKey: string;
      oldValue: string;
      newValue: string;
    }
  | {
      kind: 'SWAP_NET_LABELS';
      labelAId: string;
      labelANet: string;
      labelBId: string;
      labelBNet: string;
    }
  | {
      kind: 'ADD_DECOUPLING_CAP';
      targetDesignator: string;
      railNet: string;
      capacitanceValue: string;
      deviceName: string;
      newDesignator: string;
      anchorX: number;
      anchorY: number;
    }
  | {
      kind: 'ANNOTATE_ONLY';
      designator: string;
      boxX: number;
      boxY: number;
      boxWidth: number;
      boxHeight: number;
      labelText: string;
    };

export interface AuditFinding {
  id: string;
  category: RuleCategory;
  severity: Severity;
  title: string;
  designators: string[];
  nets: string[];
  evidence: string;
  datasheetReference: string;
  suggestion: string;
  detectedBy: 'deterministic-graph' | 'llm-datasheet' | 'hybrid';
  autoFixable: boolean;
  repairActions: RepairAction[];
  annotationBox?: {
    x: number;
    y: number;
    width: number;
    height: number;
    label: string;
  };
}

export interface RepairExecutionSummary {
  appliedCount: number;
  annotatedCount: number;
  actionsExecuted: string[];
  persistReady: boolean;
  canvasConsistent: boolean;
  postRepairDrcPassed: boolean;
  postRepairDrcViolationCount: number;
  formatValidateOk?: boolean;
  beforeScreenshotPath?: string;
  afterScreenshotPath?: string;
}

export interface AuditReport {
  toolVersion: string;
  timestamp: string;
  edaClientVersion: string;
  edaRunMode: string;
  llmProviderUsed: string | null;
  llmModelUsed: string | null;
  projectSummary: {
    projectName: string;
    projectUuid: string;
    schematicName: string;
    pageName: string;
    componentCount: number;
    netCount: number;
    inferredPowerRails: PowerRailInfo[];
  };
  status: 'PASS' | 'FAIL_WITH_RISKS';
  score: number;
  findings: AuditFinding[];
  unverifiedComponents?: Array<{
    designator: string;
    name: string;
    reason: string;
  }>;
  repairSummary?: RepairExecutionSummary;
}
