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
        const minReq = regSpec.fixedVout + regSpec.minDropout;
        const box = buildAnnotationBox(
          comp,
          `[ERROR] ${comp.designator} 压差不足 (${vinRail.nominalVoltage}V<${minReq.toFixed(1)}V)`
        );
        findings.push({
          id: `DROPOUT-${comp.designator}`,
          category: 'LDO_DROPOUT_UNDERVOLTAGE',
          severity: 'ERROR',
          title: `${comp.designator} (${comp.value || comp.name}) 输入压差不足 (VIN=${vinRail.nominalVoltage}V, 需 ≥ ${minReq.toFixed(2)}V)`,
          designators: [comp.designator],
          nets: [vinRail.netName, voutPin?.netName ?? ''].filter(Boolean),
          evidence: `${comp.designator} 标称输出 ${regSpec.fixedVout}V、典型最小压差 ${regSpec.minDropout}V，但输入网络 ${vinRail.netName} 仅 ${vinRail.nominalVoltage}V (${vinRail.sourceDescription})，无法维持稳压输出。`,
          datasheetReference: regSpec.datasheet,
          suggestion: `将前级供电提高至 ≥ ${minReq.toFixed(1)}V，或换用低压差 LDO（如 ME6211 / AP2112K / HT7333，压差 0.15~0.25V）。`,
          detectedBy: 'deterministic-graph',
          autoFixable: false,
          repairActions: [
            {
              kind: 'ANNOTATE_ONLY',
              designator: comp.designator,
              boxX: box.x,
              boxY: box.y,
              boxWidth: box.width,
              boxHeight: box.height,
              labelText: box.label,
            },
          ],
          annotationBox: box,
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

  // -------------------------------------------------------------------------
  // 6. Adjustable Regulator Feedback Divider Output Voltage Verification
  // -------------------------------------------------------------------------
  const ADJUSTABLE_VREF_SPECS: Array<{ pattern: RegExp; vref: number; datasheet: string }> = [
    { pattern: /SY8089|MT3608|TLV62569|RY8310/i, vref: 0.6, datasheet: 'Datasheet Reference Voltage V_REF = 0.6V, VOUT = 0.6 * (1 + R_top / R_bot)' },
    { pattern: /MP1584|MP2359|MP2315/i, vref: 0.8, datasheet: 'MPS Buck Datasheet: V_REF = 0.8V, VOUT = 0.8 * (1 + R_top / R_bot)' },
    { pattern: /TPS5430|TPS54331/i, vref: 1.221, datasheet: 'TI TPS5430 Datasheet: V_REF = 1.221V, VOUT = 1.221 * (1 + R_top / R_bot)' },
    { pattern: /LM2596|XL4015|AMS1117-ADJ|LM317/i, vref: 1.25, datasheet: 'Datasheet Reference Voltage V_REF = 1.25V, VOUT = 1.25 * (1 + R_top / R_bot)' },
  ];

  for (const comp of graph.components) {
    const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;
    const fbSpec = ADJUSTABLE_VREF_SPECS.find((s) => s.pattern.test(label));
    if (!fbSpec) continue;

    const fbPin = comp.pins.find((p) => /^(FB|VFB|ADJ)$/i.test(p.pinName));
    if (!fbPin?.netName) continue;

    const fbPeers = graph.nets[fbPin.netName] ?? [];
    let rTop: { comp: SchematicComponentNode; ohms: number; outNet: string; targetV: number } | null = null;
    let rBot: { comp: SchematicComponentNode; ohms: number } | null = null;

    for (const peer of fbPeers) {
      if (peer.primitiveId === comp.primitiveId) continue;
      const rc = compById.get(peer.primitiveId);
      if (!rc || !/^R\d+$/i.test(rc.designator)) continue;
      const ohms = parseResistanceOhms(rc.value || rc.name);
      if (!ohms || ohms <= 0) continue;
      const otherPin = rc.pins.find((p) => p.pinNumber !== peer.pinNumber);
      if (!otherPin?.netName) continue;

      if (/^(GND|AGND|PGND|VSS)$/i.test(otherPin.netName) || graph.powerRails[otherPin.netName]?.nominalVoltage === 0) {
        rBot = { comp: rc, ohms };
      } else {
        const outRail = graph.powerRails[otherPin.netName];
        if (outRail && outRail.nominalVoltage > 0) {
          rTop = { comp: rc, ohms, outNet: otherPin.netName, targetV: outRail.nominalVoltage };
        }
      }
    }

    if (rTop && rBot) {
      const calcV = fbSpec.vref * (1 + rTop.ohms / rBot.ohms);
      const relErr = Math.abs(calcV - rTop.targetV) / rTop.targetV;
      if (relErr > 0.08) {
        const idealRtopOhms = rBot.ohms * (rTop.targetV / fbSpec.vref - 1);
        const idealRtopStr =
          idealRtopOhms >= 1000 ? `${(idealRtopOhms / 1000).toFixed(1)}kΩ` : `${Math.round(idealRtopOhms)}Ω`;

        findings.push({
          id: `FB-DIV-${comp.designator}`,
          category: 'FEEDBACK_DIVIDER_MISMATCH',
          severity: 'CRITICAL',
          title: `${comp.designator} 反馈分压计算输出 ${calcV.toFixed(2)}V，与网络 ${rTop.outNet} (${rTop.targetV}V) 不符`,
          designators: [comp.designator, rTop.comp.designator, rBot.comp.designator],
          nets: [fbPin.netName, rTop.outNet],
          evidence: `按基准电压 Vref=${fbSpec.vref}V 与分压电阻 ${rTop.comp.designator} (${rTop.comp.value}) / ${rBot.comp.designator} (${rBot.comp.value}) 核算，实际输出电压为 ${calcV.toFixed(2)}V，相对目标轨 ${rTop.outNet} (${rTop.targetV}V) 偏差 ${(relErr * 100).toFixed(1)}%。`,
          datasheetReference: fbSpec.datasheet,
          suggestion: `保持下分压 ${rBot.comp.designator} 不变时，需将上分压电阻 ${rTop.comp.designator} 调整至约 ${idealRtopStr}。`,
          detectedBy: 'deterministic-graph',
          autoFixable: true,
          repairActions: [
            {
              kind: 'UPDATE_COMPONENT_PROPERTY',
              primitiveId: rTop.comp.primitiveId,
              designator: rTop.comp.designator,
              propertyKey: 'Value',
              oldValue: rTop.comp.value,
              newValue: idealRtopStr,
            },
          ],
          annotationBox: buildAnnotationBox(
            comp,
            `[CRITICAL] ${comp.designator} 输出=${calcV.toFixed(2)}V (目标 ${rTop.targetV}V)`
          ),
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7. MCU BOOT0 / NRST Floating Pin Check & Decoupling Capacitor Check
  // -------------------------------------------------------------------------
  const MCU_PATTERN = /STM32|GD32|CH32|ESP32|RP2040|NRF52|ATMEGA/i;
  let mcuFixOffset = 0;

  for (const comp of graph.components) {
    const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;
    if (!MCU_PATTERN.test(label)) continue;

    // 7A. BOOT0 / NRST floating check
    for (const pin of comp.pins) {
      const isBoot = /^BOOT0?$/i.test(pin.pinName);
      const isReset = /^(NRST|RESET|RST|NRESET)$/i.test(pin.pinName);
      if (!isBoot && !isReset) continue;

      const isFloating = !pin.netName || /^\$?UNCONNECTED/i.test(pin.netName);
      if (!isFloating) continue;

      const newRef = nextDesignator(existingDesignators, 'R');
      const netName = `${comp.designator}_${pin.pinName}`;
      const railType = isBoot ? 'GROUND' : 'POWER';
      const railNet = isBoot ? 'GND' : defaultLogicRail;

      findings.push({
        id: `MCU-PIN-${comp.designator}-${pin.pinName}`,
        category: 'MCU_BOOT_RESET_FLOATING',
        severity: isBoot ? 'ERROR' : 'WARNING',
        title: `MCU ${comp.designator} 引脚 ${pin.pinName} 悬空，存在启动/复位异常风险`,
        designators: [comp.designator],
        nets: ['UNCONNECTED'],
        evidence: isBoot
          ? `${comp.designator} 的 ${pin.pinName} 引脚未接任何下拉电阻或确定电平，上电采样可能进入随机 Bootloader 模式导致程序不运行。`
          : `${comp.designator} 的复位引脚 ${pin.pinName} 悬空，受干扰易发生误复位。`,
        datasheetReference: isBoot
          ? 'MCU Hardware Getting Started (AN2586/AN4488): BOOT0 must be pulled low to GND (e.g. 10kΩ) for normal Flash boot.'
          : 'MCU Hardware Design Guide: NRST should be pulled up to VDD (10kΩ) with a 100nF capacitor to GND.',
        suggestion: isBoot
          ? `为 ${comp.designator}.${pin.pinName} 添加 10kΩ 下拉电阻至 GND。`
          : `为 ${comp.designator}.${pin.pinName} 添加 10kΩ 上拉电阻至 ${defaultLogicRail}。`,
        detectedBy: 'deterministic-graph',
        autoFixable: true,
        repairActions: [
          {
            kind: 'ADD_PULL_RESISTOR',
            targetDesignator: comp.designator,
            targetPinNumber: pin.pinNumber,
            netName,
            railNet,
            railType,
            resistanceValue: '10kΩ',
            deviceName: '0603WAF1002T5E',
            newDesignator: newRef,
            anchorX: pin.x + 80 + mcuFixOffset * 60,
            anchorY: pin.y - 40,
            pinX: pin.x,
            pinY: pin.y,
          },
        ],
        annotationBox: buildAnnotationBox(comp, `[${isBoot ? 'ERROR' : 'WARNING'}] ${comp.designator}.${pin.pinName} 悬空`),
      });
      mcuFixOffset++;
    }

    // 7B. MCU Supply Rail Decoupling Capacitor Check (10nF ~ 10uF to GND)
    const checkedSupplyNets = new Set<string>();
    for (const pin of comp.pins) {
      if (!/^(VDD(?:_\d+)?|VCC|VDDA)$/i.test(pin.pinName) || !pin.netName) continue;
      if (checkedSupplyNets.has(pin.netName)) continue;
      checkedSupplyNets.add(pin.netName);

      const rail = graph.powerRails[pin.netName];
      if (rail && rail.nominalVoltage === 0) continue;

      const netMembers = graph.nets[pin.netName] ?? [];
      const hasDecouplingCap = netMembers.some((m) => {
        const c = compById.get(m.primitiveId);
        if (!c || !/^C\d+$/i.test(c.designator)) return false;
        const other = c.pins.find((p) => p.pinNumber !== m.pinNumber);
        if (!other?.netName || !/^(GND|AGND|VSS)$/i.test(other.netName)) return false;
        const cap = parseCapacitanceFarads(c.value || c.name);
        return !cap || (cap.farads >= 10e-9 && cap.farads <= 22e-6);
      });

      if (!hasDecouplingCap) {
        const newCapRef = nextDesignator(existingDesignators, 'C');
        findings.push({
          id: `DECAP-${comp.designator}-${pin.netName}`,
          category: 'IC_DECOUPLING_MISSING',
          severity: 'WARNING',
          title: `MCU ${comp.designator} 供电网络 ${pin.netName} 缺少退耦电容`,
          designators: [comp.designator],
          nets: [pin.netName],
          evidence: `${comp.designator} 的电源脚 ${pin.pinName} 连接在 ${pin.netName}，但该供电网络上未检出对 GND 的 100nF 退耦电容。`,
          datasheetReference:
            'MCU Power Supply Scheme: Place at least one 100nF ceramic decoupling capacitor close to each VDD/VSS pair.',
          suggestion: `在 ${pin.netName} 与 GND 之间补充 100nF (0603, X7R) 退耦电容。`,
          detectedBy: 'deterministic-graph',
          autoFixable: true,
          repairActions: [
            {
              kind: 'ADD_DECOUPLING_CAP',
              targetDesignator: comp.designator,
              railNet: pin.netName,
              capacitanceValue: '100nF',
              deviceName: 'CC0603KRX7R9BB104',
              newDesignator: newCapRef,
              anchorX: comp.x + 110 + mcuFixOffset * 60,
              anchorY: comp.y + 60,
            },
          ],
          annotationBox: buildAnnotationBox(comp, `[WARNING] ${comp.designator}: ${pin.netName} 缺退耦电容`),
        });
        mcuFixOffset++;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 8. MOSFET Gate Bias Check
  //    A gate driven straight from an MCU GPIO floats while the MCU is in reset
  //    (GPIO = high-Z), so the load can glitch on at power-up. Require a gate-source
  //    bias resistor (N-ch: pull-down to source/GND, P-ch: pull-up to source rail).
  // -------------------------------------------------------------------------
  const MOSFET_PATTERN =
    /MOSFET|NMOS|PMOS|N-?CH|P-?CH|AO34\d\d|AO44\d\d|SI23\d\d|2N7002|BSS138|BSS84|DMG\d+|IRF\w*|IRLZ\w*|IRLML\w*|NCE\d+|CJ23\d\d|WST\d+/i;
  const PMOS_PATTERN = /PMOS|P-?CH|AO3401|AO3407|AO4407|SI2301|SI2305|BSS84|DMG2305|IRF9\w*|IRLML6402|CJ2301/i;
  const GPIO_PIN_PATTERN = /^(P[A-K]\d{1,2}|GPIO\d+|IO\d+|D\d{1,2}|PB\d|PD\d|P\d_\d)$/i;
  const isGroundNet = (net?: string | null) =>
    Boolean(net) && (/^(GND|AGND|DGND|PGND|VSS|0V)$/i.test(net!) || graph.powerRails[net!]?.nominalVoltage === 0);
  let mosFixOffset = 0;

  for (const comp of graph.components) {
    if (!/^Q\d+$/i.test(comp.designator)) continue;
    const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;
    const gatePin = comp.pins.find((p) => /^(G|GATE)$/i.test(p.pinName));
    const sourcePin = comp.pins.find((p) => /^(S|SOURCE)$/i.test(p.pinName));
    if (!gatePin || !sourcePin || !MOSFET_PATTERN.test(label)) continue;

    const isPmos = PMOS_PATTERN.test(label);
    const gateFloating = !gatePin.netName || /^\$?UNCONNECTED/i.test(gatePin.netName);
    const gateMembers = gatePin.netName ? graph.nets[gatePin.netName] ?? [] : [];

    const isGpioMember = (m: { primitiveId: string; pinName: string }) => {
      const c = compById.get(m.primitiveId);
      return Boolean(c && /^U\d+$/i.test(c.designator) && GPIO_PIN_PATTERN.test(m.pinName));
    };
    const gpioDrivers = gateMembers.filter(isGpioMember);
    // Also follow one series resistor (GPIO -> Rs -> gate), which is the usual layout
    for (const m of gateMembers) {
      const c = compById.get(m.primitiveId);
      if (!c || !/^R\d+$/i.test(c.designator)) continue;
      const otherNet = c.pins.find((p) => p.pinNumber !== m.pinNumber)?.netName;
      if (!otherNet || isGroundNet(otherNet) || graph.powerRails[otherNet]) continue;
      gpioDrivers.push(...(graph.nets[otherNet] ?? []).filter(isGpioMember));
    }

    const hasBiasResistor = gateMembers.some((m) => {
      const c = compById.get(m.primitiveId);
      if (!c || !/^R\d+$/i.test(c.designator)) return false;
      const other = c.pins.find((p) => p.pinNumber !== m.pinNumber);
      if (!other?.netName) return false;
      if (other.netName === sourcePin.netName) return true;
      return isPmos ? Boolean(graph.powerRails[other.netName]?.nominalVoltage) : isGroundNet(other.netName);
    });

    if (!gateFloating && (gpioDrivers.length === 0 || hasBiasResistor)) continue;

    const biasRailNet = isPmos ? sourcePin.netName ?? defaultLogicRail : isGroundNet(sourcePin.netName) ? sourcePin.netName! : 'GND';
    const driverText = gpioDrivers.map((m) => `${m.designator}.${m.pinName}`).join(', ');
    const severity = gateFloating ? 'ERROR' : 'WARNING';
    const repairActions: RepairAction[] = [];
    if (gatePin.netName && !gateFloating) {
      repairActions.push({
        kind: 'ADD_PULL_RESISTOR',
        targetDesignator: comp.designator,
        targetPinNumber: gatePin.pinNumber,
        netName: gatePin.netName,
        railNet: biasRailNet,
        railType: isPmos ? 'POWER' : 'GROUND',
        resistanceValue: '10kΩ',
        deviceName: '0603WAF1002T5E',
        newDesignator: nextDesignator(existingDesignators, 'R'),
        anchorX: gatePin.x - 70 - mosFixOffset * 60,
        anchorY: gatePin.y + (isPmos ? -60 : 60),
        pinX: gatePin.x,
        pinY: gatePin.y,
      });
      mosFixOffset++;
    }

    findings.push({
      id: `MOS-GATE-${comp.designator}`,
      category: 'MOSFET_GATE_BIAS',
      severity,
      title: gateFloating
        ? `MOS 管 ${comp.designator} 栅极悬空`
        : `MOS 管 ${comp.designator} 栅极由 GPIO 直驱且缺少${isPmos ? '上拉' : '下拉'}电阻`,
      designators: [comp.designator, ...gpioDrivers.map((m) => m.designator)],
      nets: [gatePin.netName ?? 'UNCONNECTED'],
      evidence: gateFloating
        ? `${comp.designator} (${comp.value || comp.name}) 的栅极未连接任何网络，栅极电容上的感应电荷会让管子处于半导通状态。`
        : `${comp.designator} (${isPmos ? 'P' : 'N'} 沟道) 栅极网络 ${gatePin.netName} 由 ${driverText} 直接驱动，但未找到栅-源偏置电阻。MCU 复位期间 GPIO 为高阻态，栅极电平不确定，负载可能在上电瞬间误导通。`,
      datasheetReference:
        'Infineon AN_201702_PL52_002 / Nexperia AN11158: MOSFET gate must not be left floating; use a gate-source resistor (typ. 10k~100k) to define the off state while the driver is high-impedance.',
      suggestion: `在 ${comp.designator} 栅极与 ${isPmos ? `源极电源 (${biasRailNet})` : `源极/地 (${biasRailNet})`} 之间加 10kΩ 偏置电阻；若为功率 MOS 或驱动走线较长，建议在 GPIO 与栅极之间串 22~100Ω 抑制振铃。`,
      detectedBy: 'deterministic-graph',
      autoFixable: repairActions.length > 0,
      repairActions,
      annotationBox: buildAnnotationBox(comp, `[${severity}] ${comp.designator} 栅极${gateFloating ? '悬空' : '缺偏置电阻'}`),
    });
  }

  // -------------------------------------------------------------------------
  // 9. External DC Input Reverse-Polarity / TVS Protection Check
  //    Only applies to non-keyed external inputs (DC jack, screw terminal, 2-pin
  //    header labelled as power). USB connectors are keyed and skipped here.
  // -------------------------------------------------------------------------
  const DC_INPUT_PATTERN =
    /DC-?0\d\d|DC[_-]?JACK|DCJACK|BARREL|KF301|KF128|KF2EDG|DG301|TERMINAL|SCREW|接线端子|PWR[_-]?IN|POWER[_-]?IN|XH-?2P|VH-?2P/i;
  const REVERSE_PROT_PATTERN = /SS\d{2}|SS\d{3}|1N58\d\d|1N400\d|B5819|SK\d{2}|MBR\w*|SCHOTTKY|LM74610|LM74700|IDEAL[_ -]?DIODE/i;
  const TVS_PATTERN = /SMBJ\w*|SMAJ\w*|SMCJ\w*|P6KE\w*|SMF\d\w*|TVS|ESD\w*|PESD\w*/i;

  for (const comp of graph.components) {
    if (!/^(J|CN|P|DC|X)\d+$/i.test(comp.designator)) continue;
    const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;
    if (!DC_INPUT_PATTERN.test(label) || /USB|TYPE-?C/i.test(label)) continue;

    const inputPin = comp.pins.find((p) => {
      if (!p.netName || isGroundNet(p.netName)) return false;
      const rail = graph.powerRails[p.netName];
      return Boolean(rail && rail.nominalVoltage >= 5);
    });
    if (!inputPin?.netName) continue;
    const inNet = inputPin.netName;
    const inRail = graph.powerRails[inNet];
    const inMembers = graph.nets[inNet] ?? [];

    let hasReverseProtection = false;
    let hasTvs = false;
    for (const m of inMembers) {
      const c = compById.get(m.primitiveId);
      if (!c || c.primitiveId === comp.primitiveId) continue;
      const cLabel = `${c.value} ${c.name} ${c.manufacturerPart ?? ''}`;
      const other = c.pins.find((p) => p.pinNumber !== m.pinNumber);
      if (/^D\d+$/i.test(c.designator)) {
        if (TVS_PATTERN.test(cLabel) && isGroundNet(other?.netName)) hasTvs = true;
        else if (REVERSE_PROT_PATTERN.test(cLabel) && other?.netName && !isGroundNet(other.netName)) hasReverseProtection = true;
        else if (REVERSE_PROT_PATTERN.test(cLabel) && isGroundNet(other?.netName)) hasReverseProtection = true; // shunt diode + fuse scheme
      }
      if (/^Q\d+$/i.test(c.designator) && PMOS_PATTERN.test(cLabel)) hasReverseProtection = true;
      if (/^U\d+$/i.test(c.designator) && /LM7461|LM747|IDEAL[_ -]?DIODE|TPS2595|TPS2660/i.test(cLabel)) hasReverseProtection = true;
      if (/^(F|FUSE|PTC)\d+$/i.test(c.designator)) {
        // Input goes through a fuse first: look one hop further for the protection parts
        const fuseOut = c.pins.find((p) => p.pinNumber !== m.pinNumber)?.netName;
        for (const fm of fuseOut ? graph.nets[fuseOut] ?? [] : []) {
          const fc = compById.get(fm.primitiveId);
          if (!fc || !/^(D|Q|U)\d+$/i.test(fc.designator)) continue;
          const fLabel = `${fc.value} ${fc.name} ${fc.manufacturerPart ?? ''}`;
          if (TVS_PATTERN.test(fLabel)) hasTvs = true;
          if (REVERSE_PROT_PATTERN.test(fLabel) || PMOS_PATTERN.test(fLabel)) hasReverseProtection = true;
        }
      }
    }

    if (hasReverseProtection && hasTvs) continue;
    const missing = [!hasReverseProtection ? '防反接' : '', !hasTvs ? 'TVS 浪涌钳位' : ''].filter(Boolean);
    const severity = !hasReverseProtection ? 'WARNING' : 'INFO';
    const box = buildAnnotationBox(comp, `[${severity}] ${comp.designator} 输入缺${missing.join('/')}`);

    findings.push({
      id: `INPUT-PROT-${comp.designator}`,
      category: 'INPUT_PROTECTION_MISSING',
      severity,
      title: `外部电源输入 ${comp.designator} (${inNet}) 缺少${missing.join('、')}保护`,
      designators: [comp.designator],
      nets: [inNet],
      evidence: `${comp.designator} (${comp.value || comp.name}) 为无防呆或易接反的外部输入，输入网络 ${inNet} 标称 ${inRail?.nominalVoltage ?? '?'}V；在该网络（含经保险丝后一级）未找到${missing.join('、')}器件。`,
      datasheetReference:
        'TI SLVA139 Reverse Current/Battery Protection Circuits; Littelfuse TVS Diode Application Note: external DC inputs should have series diode / P-MOSFET reverse protection and a TVS clamp to GND sized above the max operating voltage.',
      suggestion: !hasReverseProtection
        ? `在 ${inNet} 后串入肖特基二极管（如 SS34，压降约 0.4V）或 P-MOS 防反接电路（如 AO3401），并在输入端对地加 TVS（如 SMBJ${Math.ceil((inRail?.nominalVoltage ?? 12) * 1.2)}A）。`
        : `在 ${inNet} 对地增加 TVS（如 SMBJ${Math.ceil((inRail?.nominalVoltage ?? 12) * 1.2)}A），用于吸收热插拔浪涌。`,
      detectedBy: 'deterministic-graph',
      autoFixable: false,
      repairActions: [
        {
          kind: 'ANNOTATE_ONLY',
          designator: comp.designator,
          boxX: box.x,
          boxY: box.y,
          boxWidth: box.width,
          boxHeight: box.height,
          labelText: box.label,
        },
      ],
      annotationBox: box,
    });
  }

  // -------------------------------------------------------------------------
  // 10. MCU Analog / ADC Input Over-Voltage Check (> VDDA + 0.3V)
  //     Checks resistive voltage dividers (direct or via 1-hop RC filter resistor)
  //     and direct high-rail connections on explicit ADC/AIN or PA0~PA7 pins.
  // -------------------------------------------------------------------------
  const ADC_MCU_PATTERN = /STM32|GD32|CH32|ESP32|RP2040|NRF52|ATMEGA|\bMCU\b|MCU_GENERIC/i;
  const EXPLICIT_ADC_PIN = /(?:^|[/_(\s-])(?:ADC\d*(?:_?IN\d*)?|AIN\d*|AN\d+|VSENSE)(?:$|[/)_\s-])|^A\d{1,2}$/i;
  const MULTIPLEX_ADC_PIN = /^(?:PA[0-7]|PB[01]|PC[0-5])(?:$|[/_(\s-])/i;
  const EXPLICIT_ADC_NET = /(?:^|_)(?:ADC\d*|AIN\d*|VSENSE|V_SENSE|VBAT_SENSE|VIN_SENSE|VMON)(?:$|\d|_)/i;
  const NON_ADC_PIN_SKIP = /^(?:VDD|VCC|VSS|GND|VDDA|VSSA|AVDD|AVCC|NRST|RESET|RST|BOOT\d*|OSC|XTAL|TX|RX|SDA|SCL|SWDIO|SWCLK)/i;

  const resolveMcuVdda = (comp: SchematicComponentNode): { voltage: number; netName: string } => {
    const analogSupply = comp.pins.find(
      (p) => /^(VDDA|AVDD|AVCC|VREF\+?|ADC_VDD)$/i.test(p.pinName) && p.netName && (graph.powerRails[p.netName]?.nominalVoltage ?? 0) > 0
    );
    if (analogSupply?.netName) {
      return { voltage: graph.powerRails[analogSupply.netName].nominalVoltage, netName: analogSupply.netName };
    }
    const digitalSupply = comp.pins.find(
      (p) => /^(VDD(?:_\d+)?|VCC|VDDIO)$/i.test(p.pinName) && p.netName && (graph.powerRails[p.netName]?.nominalVoltage ?? 0) > 0
    );
    if (digitalSupply?.netName) {
      return { voltage: graph.powerRails[digitalSupply.netName].nominalVoltage, netName: digitalSupply.netName };
    }
    return {
      voltage: graph.powerRails[defaultLogicRail]?.nominalVoltage ?? 3.3,
      netName: defaultLogicRail,
    };
  };

  interface DividerMatch {
    vDiv: number;
    dividerNet: string;
    rTop: { comp: SchematicComponentNode; ohms: number; railNet: string; railVoltage: number };
    rBot: { comp: SchematicComponentNode; ohms: number };
  }

  const findResistiveDivider = (targetNet: string): DividerMatch | null => {
    const members = graph.nets[targetNet] ?? [];
    const tops: DividerMatch['rTop'][] = [];
    const bots: DividerMatch['rBot'][] = [];

    for (const m of members) {
      const rc = compById.get(m.primitiveId);
      if (!rc || !/^R\d+$/i.test(rc.designator) || rc.pins.length !== 2) continue;
      const ohms = parseResistanceOhms(rc.value || rc.name);
      if (!ohms || ohms <= 0) continue;
      const otherPin = rc.pins.find((p) => p.pinNumber !== m.pinNumber);
      if (!otherPin?.netName) continue;

      if (isGroundNet(otherPin.netName)) {
        bots.push({ comp: rc, ohms });
      } else {
        const rail = graph.powerRails[otherPin.netName];
        if (rail && rail.nominalVoltage > 0) {
          tops.push({ comp: rc, ohms, railNet: rail.netName, railVoltage: rail.nominalVoltage });
        }
      }
    }

    if (tops.length === 0 || bots.length === 0) return null;
    // Pick the highest upstream rail when multiple pull paths exist
    tops.sort((a, b) => b.railVoltage - a.railVoltage);
    const rTop = tops[0];
    const rBot = bots.find((b) => b.comp.primitiveId !== rTop.comp.primitiveId);
    if (!rBot) return null;

    const vDiv = rTop.railVoltage * (rBot.ohms / (rTop.ohms + rBot.ohms));
    return { vDiv, dividerNet: targetNet, rTop, rBot };
  };

  for (const comp of graph.components) {
    const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;
    if (!ADC_MCU_PATTERN.test(label)) continue;

    const vdda = resolveMcuVdda(comp);
    const maxAllowed = vdda.voltage + 0.3;

    for (const pin of comp.pins) {
      if (!pin.netName || /^\$?UNCONNECTED/i.test(pin.netName) || isGroundNet(pin.netName)) continue;
      if (NON_ADC_PIN_SKIP.test(pin.pinName)) continue;

      const isExplicitPin = EXPLICIT_ADC_PIN.test(pin.pinName);
      const isMuxPin = MULTIPLEX_ADC_PIN.test(pin.pinName);
      const isAdcNet = EXPLICIT_ADC_NET.test(pin.netName);
      if (!isExplicitPin && !isMuxPin && !isAdcNet) continue;

      let divider = findResistiveDivider(pin.netName);
      let seriesFilterComp: SchematicComponentNode | null = null;

      // Follow one series filter resistor (e.g. divider -> R_series -> ADC pin with C_filter to GND)
      if (!divider) {
        for (const m of graph.nets[pin.netName] ?? []) {
          const rc = compById.get(m.primitiveId);
          if (!rc || !/^R\d+$/i.test(rc.designator) || rc.pins.length !== 2) continue;
          const midNet = rc.pins.find((p) => p.pinNumber !== m.pinNumber)?.netName;
          if (!midNet || isGroundNet(midNet) || graph.powerRails[midNet]) continue;
          const hopDivider = findResistiveDivider(midNet);
          if (hopDivider) {
            divider = hopDivider;
            seriesFilterComp = rc;
            break;
          }
        }
      }

      if (divider) {
        if (divider.vDiv > maxAllowed + 1e-6) {
          const safeTargetV = vdda.voltage * 0.9;
          const minRtopOhms = divider.rBot.ohms * (divider.rTop.railVoltage / safeTargetV - 1);
          const recRtopStr =
            minRtopOhms >= 1000 ? `${(minRtopOhms / 1000).toFixed(1)}kΩ` : `${Math.ceil(minRtopOhms)}Ω`;
          const viaSeries = seriesFilterComp ? `经滤波电阻 ${seriesFilterComp.designator} ` : '';
          const designators = [
            comp.designator,
            divider.rTop.comp.designator,
            divider.rBot.comp.designator,
            ...(seriesFilterComp ? [seriesFilterComp.designator] : []),
          ];
          const nets = Array.from(new Set([pin.netName, divider.dividerNet, divider.rTop.railNet]));
          const box = buildAnnotationBox(
            comp,
            `[CRITICAL] ${comp.designator}.${pin.pinName} 超量程 (${divider.vDiv.toFixed(2)}V>${maxAllowed.toFixed(1)}V)`
          );

          findings.push({
            id: `ADC-OV-${comp.designator}-${pin.pinName || pin.pinNumber}`,
            category: 'ADC_INPUT_OVERVOLTAGE',
            severity: 'CRITICAL',
            title: `${comp.designator} 模拟输入 ${pin.pinName || pin.pinNumber} 分压电压 ${divider.vDiv.toFixed(2)}V 超过 VDDA+0.3V (${maxAllowed.toFixed(2)}V)`,
            designators,
            nets,
            evidence: `${divider.rTop.railNet} (${divider.rTop.railVoltage}V) 经分压电阻 ${divider.rTop.comp.designator} (${divider.rTop.comp.value}) 与 ${divider.rBot.comp.designator} (${divider.rBot.comp.value}) 分压得到 ${divider.vDiv.toFixed(2)}V，${viaSeries}接入 ${comp.designator}.${pin.pinName}；当前 VDDA (${vdda.netName}) 为 ${vdda.voltage.toFixed(2)}V，超过手册允许上限 ${maxAllowed.toFixed(2)}V。`,
            datasheetReference: `${comp.value || comp.name} Datasheet Absolute Maximum Ratings: Analog/ADC input pin voltage must stay <= VDDA + 0.3V (${maxAllowed.toFixed(2)}V) to avoid forward-biasing internal ESD clamp diodes.`,
            suggestion: `保持下分压 ${divider.rBot.comp.designator} (${divider.rBot.comp.value}) 不变时，将上分压 ${divider.rTop.comp.designator} 增大至 ≥ ${recRtopStr}（按 0.9×VDDA = ${safeTargetV.toFixed(2)}V 留裕量），或改大下分压比例并按实际量程重算采样系数。`,
            detectedBy: 'deterministic-graph',
            autoFixable: false,
            repairActions: [
              {
                kind: 'ANNOTATE_ONLY',
                designator: comp.designator,
                boxX: box.x,
                boxY: box.y,
                boxWidth: box.width,
                boxHeight: box.height,
                labelText: box.label,
              },
            ],
            annotationBox: box,
          });
        }
        continue;
      }

      // Without a divider, only explicit ADC/AIN pins or ADC-named nets trigger direct-rail checks
      // so digital 5V-tolerant GPIOs with pull-up resistors are not flagged.
      if (!isExplicitPin && !isAdcNet) continue;

      const directRail = graph.powerRails[pin.netName];
      if (directRail && directRail.nominalVoltage > maxAllowed + 1e-6) {
        const box = buildAnnotationBox(
          comp,
          `[CRITICAL] ${comp.designator}.${pin.pinName} 直连 ${directRail.nominalVoltage}V>${maxAllowed.toFixed(1)}V`
        );
        findings.push({
          id: `ADC-OV-${comp.designator}-${pin.pinName || pin.pinNumber}`,
          category: 'ADC_INPUT_OVERVOLTAGE',
          severity: 'CRITICAL',
          title: `${comp.designator} 模拟输入 ${pin.pinName || pin.pinNumber} 直连 ${directRail.netName} (${directRail.nominalVoltage}V)，超过 VDDA+0.3V (${maxAllowed.toFixed(2)}V)`,
          designators: [comp.designator],
          nets: [pin.netName],
          evidence: `模拟输入引脚 ${comp.designator}.${pin.pinName} 直接连在电源轨 ${directRail.netName} (${directRail.nominalVoltage}V, ${directRail.sourceDescription}) 上且未见分压电阻网络，高于 VDDA+0.3V (${maxAllowed.toFixed(2)}V)。`,
          datasheetReference: `${comp.value || comp.name} Datasheet Absolute Maximum Ratings: Analog/ADC input pin voltage must stay <= VDDA + 0.3V (${maxAllowed.toFixed(2)}V).`,
          suggestion: `在 ${directRail.netName} 与 ${comp.designator}.${pin.pinName} 之间增加电阻分压网络（并可加 100nF 对地滤波电容），使满量程输入电压不超过 ${vdda.voltage.toFixed(2)}V。`,
          detectedBy: 'deterministic-graph',
          autoFixable: false,
          repairActions: [
            {
              kind: 'ANNOTATE_ONLY',
              designator: comp.designator,
              boxX: box.x,
              boxY: box.y,
              boxWidth: box.width,
              boxHeight: box.height,
              labelText: box.label,
            },
          ],
          annotationBox: box,
        });
      }
    }
  }

  return findings;
}
