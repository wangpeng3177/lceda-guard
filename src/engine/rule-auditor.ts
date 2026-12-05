import { KNOWN_REGULATORS } from './power-tree.js';
import { AuditFinding, RepairAction, SchematicComponentNode, SchematicGraph } from './types.js';

interface KnownChipMaxVoltage {
  pattern: RegExp;
  maxVcc: number;
  vccPinPattern: RegExp;
  datasheet: string;
}

const KNOWN_IC_LIMITS: KnownChipMaxVoltage[] = [
  {
    pattern: /CH32V003|STM32F103|STM32G0|STM32F4|GD32F103|ESP32/i,
    maxVcc: 3.6,
    vccPinPattern: /^(VDD|VCC|VDDA|VBAT)$/i,
    datasheet: 'MCU Datasheet Electrical Ratings: VDD Operating Range 2.0V~3.6V (Abs Max 4.0V)',
  },
  {
    pattern: /TP4056|TC4056/i,
    maxVcc: 8.0,
    vccPinPattern: /^(VCC|VIN|4)$/i,
    datasheet: 'TP4056 Lithium Charger Datasheet: Recommended Input Voltage 4.0V~8.0V',
  },
  {
    pattern: /NE555|LM555|TLC555/i,
    maxVcc: 16.0,
    vccPinPattern: /^(VCC|VDD|8)$/i,
    datasheet: 'NE555 Timer Datasheet: Supply Voltage 4.5V~16V (Abs Max 18V)',
  },
  {
    pattern: /SSD1306|AHT20|SHT30|BMP280|MPU6050/i,
    maxVcc: 3.6,
    vccPinPattern: /^(VDD|VCC)$/i,
    datasheet: 'Sensor/OLED Module IC Datasheet: Max Supply Voltage 3.6V',
  },
];

function parseCapacitanceFarads(raw: string): { farads: number; unit: string; numeric: number } | null {
  const m = raw.trim().match(/(\d+(?:\.\d+)?)\s*(pF|nF|uF|μF|mF)/i);
  if (!m) return null;
  const num = Number.parseFloat(m[1]);
  const unitRaw = m[2];
  const u = unitRaw.toLowerCase();
  if (u === 'pf') return { farads: num * 1e-12, unit: 'pF', numeric: num };
  if (u === 'nf') return { farads: num * 1e-9, unit: 'nF', numeric: num };
  if (u === 'uf' || u === 'μf') return { farads: num * 1e-6, unit: 'uF', numeric: num };
  if (u === 'mf') return { farads: num * 1e-3, unit: 'mF', numeric: num };
  return null;
}

function parseResistanceOhms(raw: string): number | null {
  const text = raw.trim().toUpperCase().replace(/Ω|OHM/g, '');
  const kMatch = text.match(/^(\d+(?:\.\d+)?)\s*K$/);
  if (kMatch) return Number.parseFloat(kMatch[1]) * 1000;
  const rkMatch = text.match(/^(\d+)K(\d+)$/);
  if (rkMatch) return Number.parseFloat(`${rkMatch[1]}.${rkMatch[2]}`) * 1000;
  const mMatch = text.match(/^(\d+(?:\.\d+)?)\s*M$/);
  if (mMatch) return Number.parseFloat(mMatch[1]) * 1e6;
  const rMatch = text.match(/^(\d+(?:\.\d+)?)\s*R?$/);
  if (rMatch) return Number.parseFloat(rMatch[1]);
  return null;
}

function parseRatedVoltage(comp: SchematicComponentNode): number | null {
  const candidates = [
    comp.properties['Rated Voltage'],
    comp.properties['Voltage Rating'],
    comp.properties['耐压'],
    comp.properties['额定电压'],
    comp.value,
    comp.name,
  ].filter(Boolean) as string[];

  for (const c of candidates) {
    const m = c.match(/(?:^|[\s/_,-])(\d+(?:\.\d+)?)\s*V(?:DC|\b)/i);
    if (m) {
      return Number.parseFloat(m[1]);
    }
  }
  return null;
}

function nextDesignator(existing: Set<string>, prefix: string): string {
  let idx = 1;
  while (existing.has(`${prefix}${idx}`)) {
    idx++;
  }
  const chosen = `${prefix}${idx}`;
  existing.add(chosen);
  return chosen;
}

function buildAnnotationBox(comp: SchematicComponentNode, label: string) {
  const w = comp.bbox?.width ? Math.max(comp.bbox.width + 40, 90) : 110;
  const h = comp.bbox?.height ? Math.max(comp.bbox.height + 40, 80) : 90;
  const bx = comp.bbox?.x !== undefined ? comp.bbox.x - 20 : comp.x - Math.round(w / 2);
  const by = comp.bbox?.y !== undefined ? comp.bbox.y - 20 : comp.y - Math.round(h / 2);
  return { x: bx, y: by, width: w, height: h, label };
}

/**
 * Runs deterministic semantic electrical rules across the SchematicGraph
 * and emits concrete `SCH_Source*` auto-repair plans.
 */
export function runDeterministicAudit(graph: SchematicGraph): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const existingDesignators = new Set(graph.components.map((c) => c.designator.toUpperCase()));
  const compById = new Map(graph.components.map((c) => [c.primitiveId, c]));

  // -------------------------------------------------------------------------
  // 1. USB Type-C Sink CC1 / CC2 Independent 5.1kΩ Pull-Down Check
  // -------------------------------------------------------------------------
  for (const comp of graph.components) {
    const desc = `${comp.name} ${comp.value} ${comp.manufacturerPart ?? ''}`.toUpperCase();
    const isTypeC = /TYPE-?C|USB-?C|C2765186|C165948|HRO-TYPE-C/.test(desc);
    if (!isTypeC) continue;

    const ccPins = comp.pins.filter((p) => /^CC[12]$/i.test(p.pinName) || /^(A5|B5)$/i.test(p.pinNumber));
    if (ccPins.length === 0) continue;

    const missingPullDownPins: typeof ccPins = [];
    const sharedNetCheck = new Set<string>();
    let hasSharedResistorBug = false;

    for (const ccPin of ccPins) {
      if (!ccPin.netName || /^\$?UNCONNECTED/i.test(ccPin.netName)) {
        missingPullDownPins.push(ccPin);
        continue;
      }
      if (sharedNetCheck.has(ccPin.netName)) {
        hasSharedResistorBug = true;
      }
      sharedNetCheck.add(ccPin.netName);

      const peers = graph.nets[ccPin.netName] ?? [];
      const hasValid5k1ToGnd = peers.some((peer) => {
        if (peer.primitiveId === comp.primitiveId) return false;
        const peerComp = compById.get(peer.primitiveId);
        if (!peerComp || !/^R/i.test(peerComp.designator)) return false;
        const ohms = parseResistanceOhms(peerComp.value || peerComp.name);
        if (ohms !== null && (ohms < 4500 || ohms > 5700)) return false;
        const otherPin = peerComp.pins.find((p) => p.pinNumber !== peer.pinNumber);
        const otherRail = otherPin?.netName ? graph.powerRails[otherPin.netName] : undefined;
        return otherRail?.nominalVoltage === 0 || /^(GND|AGND|PGND)$/i.test(otherPin?.netName ?? '');
      });

      const hasDedicatedPdController = peers.some((peer) => {
        if (peer.primitiveId === comp.primitiveId) return false;
        const peerComp = compById.get(peer.primitiveId);
        return peerComp && /^U/i.test(peerComp.designator);
      });

      if (!hasValid5k1ToGnd && !hasDedicatedPdController) {
        missingPullDownPins.push(ccPin);
      }
    }

    if (missingPullDownPins.length > 0 || hasSharedResistorBug) {
      const repairActions: RepairAction[] = [];
      let offsetIdx = 0;
      for (const ccPin of missingPullDownPins) {
        const newRef = nextDesignator(existingDesignators, 'R');
        const netLabel = ccPin.netName || `${comp.designator}_${ccPin.pinName || ccPin.pinNumber}`;
        repairActions.push({
          kind: 'ADD_PULL_RESISTOR',
          targetDesignator: comp.designator,
          targetPinNumber: ccPin.pinNumber,
          netName: netLabel,
          railNet: 'GND',
          railType: 'GROUND',
          resistanceValue: '5.1kΩ',
          deviceName: '0603WAF5101T5E',
          newDesignator: newRef,
          anchorX: ccPin.x + 90 + offsetIdx * 70,
          anchorY: ccPin.y - 60,
          pinX: ccPin.x,
          pinY: ccPin.y,
        });
        offsetIdx++;
      }

      findings.push({
        id: `TYPEC-CC-${comp.designator}`,
        category: 'TYPEC_CC_CONFIG',
        severity: 'CRITICAL',
        title: `${comp.designator} USB Type-C 受电端 CC1/CC2 缺失独立 5.1kΩ 下拉电阻`,
        designators: [comp.designator],
        nets: ccPins.map((p) => p.netName ?? 'UNCONNECTED'),
        evidence: hasSharedResistorBug
          ? `${comp.designator} 的 CC1 与 CC2 短接共用同一网络，违反 USB Type-C Rd 独立下拉规范。`
          : `${comp.designator} 引脚 ${missingPullDownPins.map((p) => p.pinName || p.pinNumber).join(', ')} 未检测到对 GND 的 5.1kΩ 下拉电阻（且无独立 PD 诱骗芯片连接）。`,
        datasheetReference:
          'USB Type-C Cable and Connector Specification R2.1 Table 4-25: Sink (UFP) must terminate CC1 and CC2 independently to GND via Rd = 5.1kΩ ±10%, otherwise C-to-C DFP sources remain at 0V.',
        suggestion: '为 CC1 和 CC2 引脚分别串联一颗独立的 5.1kΩ 电阻（如立创 C23186 / 0603WAF5101T5E）连接至 GND。',
        detectedBy: 'deterministic-graph',
        autoFixable: repairActions.length > 0,
        repairActions,
        annotationBox: buildAnnotationBox(comp, `[CRITICAL] ${comp.designator}: 补 CC1/CC2 5.1kΩ 下拉`),
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. I2C / Open-Drain Missing Pull-Up Resistor Check
  // -------------------------------------------------------------------------
  const defaultLogicRail =
    Object.values(graph.powerRails).find((r) => Math.abs(r.nominalVoltage - 3.3) < 0.2)?.netName ??
    Object.values(graph.powerRails).find((r) => r.nominalVoltage > 1.5 && r.nominalVoltage <= 5.5)?.netName ??
    '3V3';

  let i2cOffset = 0;
  for (const [netName, members] of Object.entries(graph.nets)) {
    const isI2cNet =
      /(?:^|_)(SDA|SCL)(?:$|\d|_)/i.test(netName) ||
      members.some((m) => /^(SDA|SCL|I2C\d*_(?:SDA|SCL))$/i.test(m.pinName));
    if (!isI2cNet) continue;

    const hasPullUp = members.some((m) => {
      const c = compById.get(m.primitiveId);
      if (!c || !/^R/i.test(c.designator)) return false;
      const otherPin = c.pins.find((p) => p.pinNumber !== m.pinNumber);
      const rail = otherPin?.netName ? graph.powerRails[otherPin.netName] : undefined;
      return Boolean(rail && rail.nominalVoltage >= 1.8 && rail.nominalVoltage <= 5.5);
    });

    if (!hasPullUp && members.length > 0) {
      const anchorComp = compById.get(members[0].primitiveId);
      const anchorPin = anchorComp?.pins.find((p) => p.pinNumber === members[0].pinNumber);
      const newRef = nextDesignator(existingDesignators, 'R');
      const px = anchorPin?.x ?? anchorComp?.x ?? 500;
      const py = anchorPin?.y ?? anchorComp?.y ?? 500;

      const repairActions: RepairAction[] = [
        {
          kind: 'ADD_PULL_RESISTOR',
          targetDesignator: members[0].designator,
          targetPinNumber: members[0].pinNumber,
          netName,
          railNet: defaultLogicRail,
          railType: 'POWER',
          resistanceValue: '4.7kΩ',
          deviceName: '0603WAF4701T5E',
          newDesignator: newRef,
          anchorX: px + 80 + i2cOffset * 70,
          anchorY: py + 70,
          pinX: px,
          pinY: py,
        },
      ];
      i2cOffset++;

      findings.push({
        id: `I2C-PULLUP-${netName}`,
        category: 'OPEN_DRAIN_PULLUP',
        severity: 'ERROR',
        title: `开漏总线网络 ${netName} 整网缺失上拉电阻`,
        designators: Array.from(new Set(members.map((m) => m.designator))),
        nets: [netName],
        evidence: `网络 ${netName} 连接了 ${members.map((m) => `${m.designator}.${m.pinName || m.pinNumber}`).join(', ')}，但整条网络未找到任何上拉至逻辑电源轨 (${defaultLogicRail}) 的电阻。`,
        datasheetReference:
          'NXP UM10204 I2C-bus Specification Section 7.1: SDA and SCL are open-drain lines; external pull-up resistors (typically 2.2kΩ~4.7kΩ to VDD) are mandatory for logic HIGH transition.',
        suggestion: `在网络 ${netName} 与 ${defaultLogicRail} 之间添加 4.7kΩ 上拉电阻。`,
        detectedBy: 'deterministic-graph',
        autoFixable: true,
        repairActions,
        annotationBox: anchorComp
          ? buildAnnotationBox(anchorComp, `[ERROR] ${netName}: 缺 4.7kΩ 上拉`)
          : undefined,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 3. Power-Tree Regulator / IC Over-Voltage & Capacitor Derating Check
  // -------------------------------------------------------------------------
  for (const comp of graph.components) {
    const fullLabel = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;

    // 3A. Regulator Max VIN & Dropout check
    const regSpec = KNOWN_REGULATORS.find((r) => r.pattern.test(fullLabel));
    if (regSpec) {
      const vinPin = comp.pins.find((p) => regSpec.vinPins.test(p.pinName) || regSpec.vinPins.test(p.pinNumber));
      const voutPin = comp.pins.find((p) => regSpec.voutPins.test(p.pinName) || regSpec.voutPins.test(p.pinNumber));
      const vinRail = vinPin?.netName ? graph.powerRails[vinPin.netName] : undefined;

      if (vinRail && vinRail.nominalVoltage > regSpec.maxVin) {
        findings.push({
          id: `OV-REG-${comp.designator}`,
          category: 'POWER_TREE_OVER_VOLTAGE',
          severity: 'CRITICAL',
          title: `${comp.designator} (${comp.value || comp.name}) 输入电压 ${vinRail.nominalVoltage}V 超过器件最大额定耐压 ${regSpec.maxVin}V`,
          designators: [comp.designator],
          nets: [vinRail.netName],
          evidence: `电源树推导显示引脚 ${vinPin?.pinName || vinPin?.pinNumber} 所在网络 ${vinRail.netName} 标称电压为 ${vinRail.nominalVoltage}V (${vinRail.sourceDescription})，高于 ${comp.value || comp.name} 的安全上限 ${regSpec.maxVin}V，上电将直接击穿烧毁！`,
          datasheetReference: regSpec.datasheet,
          suggestion: `将 ${comp.designator} 替换为耐压 ≥ ${Math.ceil(vinRail.nominalVoltage * 1.5)}V 的高压 LDO/DC-DC（如 HT7533 / AMS1117-3.3 / MP1584）。`,
          detectedBy: 'deterministic-graph',
          autoFixable: false,
          repairActions: [
            {
              kind: 'ANNOTATE_ONLY',
              designator: comp.designator,
              ...(() => {
                const b = buildAnnotationBox(comp, `[CRITICAL] ${comp.designator} 超压! VIN=${vinRail.nominalVoltage}V > ${regSpec.maxVin}V`);
                return { boxX: b.x, boxY: b.y, boxWidth: b.width, boxHeight: b.height, labelText: b.label };
              })(),
            },
          ],
          annotationBox: buildAnnotationBox(
            comp,
            `[CRITICAL] ${comp.designator} 超压 (${vinRail.nominalVoltage}V>${regSpec.maxVin}V)`
          ),
        });
      } else if (
        vinRail &&
        regSpec.fixedVout !== undefined &&
        vinRail.nominalVoltage > 0 &&
        vinRail.nominalVoltage < regSpec.fixedVout + regSpec.minDropout
      ) {
        findings.push({
          id: `DROPOUT-${comp.designator}`,
          category: 'LDO_DROPOUT_UNDERVOLTAGE',
          severity: 'ERROR',
          title: `${comp.designator} 输入压差不足 (VIN=${vinRail.nominalVoltage}V, 需求 ≥ ${(regSpec.fixedVout + regSpec.minDropout).toFixed(2)}V)`,
          designators: [comp.designator],
          nets: [vinRail.netName, voutPin?.netName ?? ''].filter(Boolean),
          evidence: `${comp.designator} 标称输出 ${regSpec.fixedVout}V 且最小压差约 ${regSpec.minDropout}V，但当前输入轨 ${vinRail.netName} 仅为 ${vinRail.nominalVoltage}V，无法正常稳压输出。`,
          datasheetReference: regSpec.datasheet,
          suggestion: '改用低压差 LDO 或提高前级供电电压。',
          detectedBy: 'deterministic-graph',
          autoFixable: false,
          repairActions: [],
          annotationBox: buildAnnotationBox(comp, `[ERROR] ${comp.designator} 压差不足`),
        });
      }
    }

    // 3B. General IC Max VCC check (including custom MaxVoltage property)
    if (/^U/i.test(comp.designator) && !regSpec) {
      const customMaxStr = comp.properties['MaxVoltage'] ?? comp.properties['MaxVin'];
      const customMax = customMaxStr ? Number.parseFloat(customMaxStr) : null;
      const icLimit = KNOWN_IC_LIMITS.find((l) => l.pattern.test(fullLabel));
      const maxAllowed = customMax ?? icLimit?.maxVcc ?? null;

      if (maxAllowed !== null) {
        for (const pin of comp.pins) {
          const isPowerPin = icLimit
            ? icLimit.vccPinPattern.test(pin.pinName) || icLimit.vccPinPattern.test(pin.pinNumber)
            : /^(VCC|VDD|VIN|AVDD)$/i.test(pin.pinName);
          if (!isPowerPin || !pin.netName) continue;
          const rail = graph.powerRails[pin.netName];
          if (rail && rail.nominalVoltage > maxAllowed) {
            findings.push({
              id: `OV-IC-${comp.designator}-${pin.pinNumber}`,
              category: 'POWER_TREE_OVER_VOLTAGE',
              severity: 'CRITICAL',
              title: `芯片 ${comp.designator} 电源脚 ${pin.pinName} 接入 ${rail.nominalVoltage}V 超出最大耐压 ${maxAllowed}V`,
              designators: [comp.designator],
              nets: [pin.netName],
              evidence: `${comp.designator} (${comp.value || comp.name}) 的 ${pin.pinName} 引脚连接在 ${pin.netName} (${rail.nominalVoltage}V)，高于手册额定上限 ${maxAllowed}V。`,
              datasheetReference: icLimit?.datasheet ?? `${comp.name} Electrical Characteristics: Max Supply ${maxAllowed}V`,
              suggestion: `将 ${comp.designator} 的供电网络切换至合规低压轨（如 3V3），或增加前级降压转换电路。`,
              detectedBy: 'deterministic-graph',
              autoFixable: false,
              repairActions: [],
              annotationBox: buildAnnotationBox(comp, `[CRITICAL] ${comp.designator} 超压 ${rail.nominalVoltage}V>${maxAllowed}V`),
            });
          }
        }
      }
    }

    // 3C. Capacitor Rated Voltage Derating Check
    if (/^C\d+$/i.test(comp.designator)) {
      const ratedV = parseRatedVoltage(comp);
      if (ratedV !== null) {
        let maxRailOnCap = 0;
        let hotNet = '';
        for (const p of comp.pins) {
          const rail = p.netName ? graph.powerRails[p.netName] : undefined;
          if (rail && rail.nominalVoltage > maxRailOnCap) {
            maxRailOnCap = rail.nominalVoltage;
            hotNet = rail.netName;
          }
        }
        // Require ratedV >= maxRailOnCap * 1.25 (standard MLCC/electrolytic derating)
        if (maxRailOnCap > 0 && ratedV < maxRailOnCap * 1.25) {
          const recommendedV = maxRailOnCap <= 5.5 ? 16 : maxRailOnCap <= 12.5 ? 25 : 50;
          const capValMatch = comp.value.match(/\d+(?:\.\d+)?\s*(?:pF|nF|uF|μF)/i);
          const baseCapStr = capValMatch ? capValMatch[0] : comp.value.replace(/\d+(?:\.\d+)?\s*V/i, '').trim();
          const newVal = `${baseCapStr} ${recommendedV}V`.trim();

          findings.push({
            id: `CAP-DERATE-${comp.designator}`,
            category: 'POWER_TREE_OVER_VOLTAGE',
            severity: ratedV <= maxRailOnCap ? 'CRITICAL' : 'WARNING',
            title: `滤波电容 ${comp.designator} 额定耐压 (${ratedV}V) 低于 ${hotNet} (${maxRailOnCap}V) 安全降额标准`,
            designators: [comp.designator],
            nets: [hotNet],
            evidence: `${comp.designator} 当前规格为 "${comp.value}"（耐压 ${ratedV}V），但所在网络 ${hotNet} 电压达 ${maxRailOnCap}V，不满足 ≥1.25 倍工程降额规范（MLCC 高偏置下容量剧烈衰减甚至击穿短路）。`,
            datasheetReference:
              'IPC-9592B Power Conversion Component Derating Guidelines: Ceramic/Electrolytic capacitors require ≥20%~50% voltage margin above nominal rail.',
            suggestion: `将 ${comp.designator} 规格提升至 ${newVal} 及以上耐压等级。`,
            detectedBy: 'deterministic-graph',
            autoFixable: true,
            repairActions: [
              {
                kind: 'UPDATE_COMPONENT_PROPERTY',
                primitiveId: comp.primitiveId,
                designator: comp.designator,
                propertyKey: 'Value',
                oldValue: comp.value,
                newValue: newVal,
              },
            ],
            annotationBox: buildAnnotationBox(comp, `[FIX] ${comp.designator}: ${ratedV}V->${recommendedV}V`),
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. UART TX-TX / RX-RX Same-Direction Crossover Detection & Auto-Swap
  // -------------------------------------------------------------------------
  const txConflictNets: Array<{ netName: string; members: SchematicGraph['nets'][string] }> = [];
  const rxConflictNets: Array<{ netName: string; members: SchematicGraph['nets'][string] }> = [];

  for (const [netName, members] of Object.entries(graph.nets)) {
    const activeMembers = members.filter((m) => {
      const c = compById.get(m.primitiveId);
      return c && /^(U|J|CN|P|MOD)/i.test(c.designator);
    });
    if (activeMembers.length < 2) continue;

    const allTx = activeMembers.every(
      (m) =>
        /(?:^|_)(TX|TXD|UART\d*_TX|USART\d*_TX)\d*$/i.test(m.pinName) ||
        (/STM32F103/i.test(compById.get(m.primitiveId)?.name ?? '') && m.pinName === 'PA9')
    );
    const allRx = activeMembers.every(
      (m) =>
        /(?:^|_)(RX|RXD|UART\d*_RX|USART\d*_RX)\d*$/i.test(m.pinName) ||
        (/STM32F103/i.test(compById.get(m.primitiveId)?.name ?? '') && m.pinName === 'PA10')
    );
    if (allTx) txConflictNets.push({ netName, members: activeMembers });
    if (allRx) rxConflictNets.push({ netName, members: activeMembers });
  }

  if (txConflictNets.length > 0) {
    for (const txNet of txConflictNets) {
      const pairedRx = rxConflictNets[0];
      const txLabels = graph.netLabels.filter((l) => l.net === txNet.netName);
      const rxLabels = pairedRx ? graph.netLabels.filter((l) => l.net === pairedRx.netName) : [];

      const repairActions: RepairAction[] = [];
      if (txLabels.length >= 2 && rxLabels.length >= 2) {
        // Swap the second endpoint's TX and RX net labels to cross-wire TX<->RX
        repairActions.push({
          kind: 'SWAP_NET_LABELS',
          labelAId: txLabels[txLabels.length - 1].primitiveId,
          labelANet: txNet.netName,
          labelBId: rxLabels[rxLabels.length - 1].primitiveId,
          labelBNet: pairedRx.netName,
        });
      }

      const targetComp = compById.get(txNet.members[0].primitiveId);
      findings.push({
        id: `UART-CROSS-${txNet.netName}`,
        category: 'UART_TX_RX_CROSSOVER',
        severity: 'CRITICAL',
        title: `串口信号同名直连冲突 (${txNet.members.map((m) => `${m.designator}.${m.pinName}`).join(' ↔ ')})`,
        designators: Array.from(new Set(txNet.members.map((m) => m.designator))),
        nets: [txNet.netName, ...(pairedRx ? [pairedRx.netName] : [])],
        evidence: `网络 ${txNet.netName} 同时连接了两个发送输出端 (${txNet.members.map((m) => `${m.designator}.${m.pinName}`).join(' 与 ')})，会导致驱动器输出级顶牛短路且串口完全无法通信！`,
        datasheetReference:
          'EIA/TIA-232 & CMOS UART Interconnect Standard: DTE TXD (Output) must cross-connect to DCE/Peer RXD (Input).',
        suggestion: '将其中一端器件的 UART_TX 与 UART_RX 网络标签交叉对调，实现 TX→RX、RX→TX 交叉连接。',
        detectedBy: 'deterministic-graph',
        autoFixable: repairActions.length > 0,
        repairActions,
        annotationBox: targetComp
          ? buildAnnotationBox(targetComp, `[CRITICAL] UART TX-TX 同名反接`)
          : undefined,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 5. Crystal Oscillator Load Capacitor Order-of-Magnitude Sanity Check
  // -------------------------------------------------------------------------
  for (const comp of graph.components) {
    const isCrystal =
      /^(Y|X|XTAL)\d+$/i.test(comp.designator) ||
      /MHZ|32\.768\s*KHZ|CRYSTAL|XTAL/i.test(`${comp.value} ${comp.name}`);
    if (!isCrystal) continue;

    for (const pin of comp.pins) {
      if (!pin.netName || /^(GND|AGND)$/i.test(pin.netName)) continue;
      const peers = graph.nets[pin.netName] ?? [];
      for (const peer of peers) {
        const peerComp = compById.get(peer.primitiveId);
        if (!peerComp || !/^C\d+$/i.test(peerComp.designator)) continue;
        const otherPin = peerComp.pins.find((p) => p.pinNumber !== peer.pinNumber);
        if (!otherPin?.netName || !/^(GND|AGND|VSS)$/i.test(otherPin.netName)) continue;

        const parsedCap = parseCapacitanceFarads(peerComp.value || peerComp.name);
        // Valid crystal load capacitor range: 4pF ~ 68pF
        if (parsedCap && (parsedCap.farads > 100e-12 || parsedCap.farads < 2e-12)) {
          const correctedNumeric = parsedCap.numeric >= 6 && parsedCap.numeric <= 47 ? parsedCap.numeric : 20;
          const correctedValue = `${correctedNumeric}pF`;

          findings.push({
            id: `XTAL-CAP-${peerComp.designator}`,
            category: 'CRYSTAL_LOAD_CAP_INVALID',
            severity: 'CRITICAL',
            title: `晶振 ${comp.designator} 匹配负载电容 ${peerComp.designator} 容值数量级异常 (${peerComp.value})`,
            designators: [comp.designator, peerComp.designator],
            nets: [pin.netName],
            evidence: `无源晶振 ${comp.designator} (${comp.value || comp.name}) 引脚网络 ${pin.netName} 上的谐振负载电容 ${peerComp.designator} 被设置为 "${peerComp.value}"，远超石英晶振起振所需的 6pF~33pF 范围，将直接导致晶振停振、MCU 无法跑起主时钟！`,
            datasheetReference:
              'ST AN2867 Oscillator Design Guide for STM8/STM32 MCUs: Typical external load capacitors CL1/CL2 range from 10pF to 25pF.',
            suggestion: `将 ${peerComp.designator} 的容值修正为 ${correctedValue}（C0G/NP0 材质）。`,
            detectedBy: 'deterministic-graph',
            autoFixable: true,
            repairActions: [
              {
                kind: 'UPDATE_COMPONENT_PROPERTY',
                primitiveId: peerComp.primitiveId,
                designator: peerComp.designator,
                propertyKey: 'Value',
                oldValue: peerComp.value,
                newValue: correctedValue,
              },
            ],
            annotationBox: buildAnnotationBox(peerComp, `[FIX] ${peerComp.designator}: ${peerComp.value}->${correctedValue}`),
          });
        }
      }
    }
  }

  return findings;
}
