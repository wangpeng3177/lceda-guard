import { PowerRailInfo, SchematicComponentNode, SchematicGraph } from './types.js';

interface KnownRegulatorSpec {
  pattern: RegExp;
  fixedVout?: number;
  maxVin: number;
  minDropout: number;
  vinPins: RegExp;
  voutPins: RegExp;
  datasheet: string;
}

export const KNOWN_REGULATORS: KnownRegulatorSpec[] = [
  {
    pattern: /ME6211C33|ME6211.*33/i,
    fixedVout: 3.3,
    maxVin: 6.0,
    minDropout: 0.25,
    vinPins: /^(VIN|IN|1)$/i,
    voutPins: /^(VOUT|OUT|5)$/i,
    datasheet: 'Microne ME6211 Datasheet: Absolute Maximum Input Voltage VIN = 6.5V (Recommended Max 6.0V)',
  },
  {
    pattern: /XC6206P33|XC6206.*33/i,
    fixedVout: 3.3,
    maxVin: 6.0,
    minDropout: 0.25,
    vinPins: /^(VIN|IN|3)$/i,
    voutPins: /^(VOUT|OUT|2)$/i,
    datasheet: 'Torex XC6206 Datasheet: Maximum Input Voltage VIN = 6.0V',
  },
  {
    pattern: /RT9013-33|RT9013.*33/i,
    fixedVout: 3.3,
    maxVin: 5.5,
    minDropout: 0.25,
    vinPins: /^(VIN|IN|1)$/i,
    voutPins: /^(VOUT|OUT|5)$/i,
    datasheet: 'Richtek RT9013 Datasheet: Recommended Input Voltage 2.2V to 5.5V (Abs Max 6.0V)',
  },
  {
    pattern: /AMS1117-3\.3|AMS1117.*33|LM1117.*3\.?3|LD1117.*3\.?3/i,
    fixedVout: 3.3,
    maxVin: 15.0,
    minDropout: 1.1,
    vinPins: /^(VIN|IN|3)$/i,
    voutPins: /^(VOUT|OUT|2|4)$/i,
    datasheet: 'AMS1117/LM1117-3.3 Datasheet: Recommended Max VIN = 15V, Dropout ~ 1.1V@800mA',
  },
  {
    pattern: /AMS1117-5\.0|AMS1117.*50|LM1117.*5\.?0|LD1117.*5\.?0/i,
    fixedVout: 5.0,
    maxVin: 15.0,
    minDropout: 1.1,
    vinPins: /^(VIN|IN|3)$/i,
    voutPins: /^(VOUT|OUT|2|4)$/i,
    datasheet: 'AMS1117/LM1117-5.0 Datasheet: Recommended Max VIN = 15V, Dropout ~ 1.1V',
  },
  {
    pattern: /HT7333/i,
    fixedVout: 3.3,
    maxVin: 12.0,
    minDropout: 0.15,
    vinPins: /^(VIN|IN|2)$/i,
    voutPins: /^(VOUT|OUT|3)$/i,
    datasheet: 'Holtek HT7333 Datasheet: Maximum Input Voltage VIN = 12V, Dropout ~ 0.15V',
  },
  {
    pattern: /HT7533/i,
    fixedVout: 3.3,
    maxVin: 24.0,
    minDropout: 0.15,
    vinPins: /^(VIN|IN|2)$/i,
    voutPins: /^(VOUT|OUT|3)$/i,
    datasheet: 'Holtek HT7533 Datasheet: Maximum Input Voltage VIN = 24V, Dropout ~ 0.15V',
  },
  {
    pattern: /ME6206A33|ME6206.*33/i,
    fixedVout: 3.3,
    maxVin: 6.5,
    minDropout: 0.25,
    vinPins: /^(VIN|IN|3)$/i,
    voutPins: /^(VOUT|OUT|2)$/i,
    datasheet: 'Microne ME6206A33 Datasheet: Maximum Input Voltage VIN = 6.5V, Dropout ~ 0.25V',
  },
  {
    pattern: /AP2112K?-?3\.?3/i,
    fixedVout: 3.3,
    maxVin: 6.0,
    minDropout: 0.25,
    vinPins: /^(VIN|IN|1)$/i,
    voutPins: /^(VOUT|OUT|5)$/i,
    datasheet: 'Diodes AP2112K-3.3 Datasheet: Recommended Max VIN = 6.0V, Dropout ~ 0.25V@600mA',
  },
  {
    pattern: /(?:LM|L|MC)7805|78M05/i,
    fixedVout: 5.0,
    maxVin: 35.0,
    minDropout: 2.0,
    vinPins: /^(VIN|IN|1)$/i,
    voutPins: /^(VOUT|OUT|3)$/i,
    datasheet: '7805 Linear Regulator Datasheet: Max VIN = 35V, Typical Dropout = 2.0V (Requires VIN >= 7.0V)',
  },
  {
    pattern: /(?:LM|L|MC)7812|78M12/i,
    fixedVout: 12.0,
    maxVin: 35.0,
    minDropout: 2.0,
    vinPins: /^(VIN|IN|1)$/i,
    voutPins: /^(VOUT|OUT|3)$/i,
    datasheet: '7812 Linear Regulator Datasheet: Max VIN = 35V, Typical Dropout = 2.0V (Requires VIN >= 14.0V)',
  },
];

function inferDirectRailVoltage(netName: string): { voltage: number; desc: string } | null {
  const n = netName.trim().toUpperCase();
  if (/^(GND|AGND|DGND|PGND|VSS|0V)$/.test(n)) {
    return { voltage: 0, desc: `地参考网络 (${netName})` };
  }
  if (/^(VBUS|USB_5V|5V|\+5V|VCC_5V|5V0|SYS_5V)$/.test(n)) {
    return { voltage: 5.0, desc: `5V 标准供电网络 (${netName})` };
  }
  if (/^(3V3|\+3\.3V|3\.3V|VCC_3V3|VDD_3V3|VDD33)$/.test(n)) {
    return { voltage: 3.3, desc: `3.3V 逻辑供电网络 (${netName})` };
  }
  if (/^(1V8|\+1\.8V|1\.8V|VDD_1V8)$/.test(n)) {
    return { voltage: 1.8, desc: `1.8V 低压供电网络 (${netName})` };
  }
  if (/^(12V|\+12V|VIN_12V|DC_12V|VCC_12V|12V0)$/.test(n)) {
    return { voltage: 12.0, desc: `12V 外部电源输入网络 (${netName})` };
  }
  if (/^(24V|\+24V|VIN_24V|DC_24V|24V0)$/.test(n)) {
    return { voltage: 24.0, desc: `24V 工业电源输入网络 (${netName})` };
  }
  if (/^(VBAT|BAT|BAT\+|LI_BAT|BATT)$/.test(n)) {
    return { voltage: 4.2, desc: `单节锂电池供电网络 (${netName}, 满电 4.2V)` };
  }
  if (/^(VCC|VDD)$/.test(n)) {
    return { voltage: 5.0, desc: `默认主电源网络 (${netName}, 默认按 5.0V 评估)` };
  }
  const explicitMatch = n.match(/^(?:VCC_|VDD_|VIN_|DC_|\+)?(\d+)V(\d)?$/);
  if (explicitMatch) {
    const whole = Number.parseInt(explicitMatch[1], 10);
    const frac = explicitMatch[2] ? Number.parseInt(explicitMatch[2], 10) / 10 : 0;
    return { voltage: whole + frac, desc: `由网络命名推导供电轨 (${netName})` };
  }
  const decimalMatch = n.match(/^(?:VCC_|VDD_|VIN_|DC_|\+)?(\d+\.\d+)V$/);
  if (decimalMatch) {
    return { voltage: Number.parseFloat(decimalMatch[1]), desc: `由网络命名推导供电轨 (${netName})` };
  }
  return null;
}

function isSeriesPassPassive(comp: SchematicComponentNode): boolean {
  const des = comp.designator.toUpperCase();
  const val = `${comp.value} ${comp.name}`.toUpperCase();
  // Inductors and ferrite beads conduct DC rail voltage directly
  if (/^(FB|L|B)\d*$/.test(des)) {
    return comp.pins.length === 2;
  }
  // 0-ohm jumper resistors conduct DC rail voltage directly
  if (/^R\d*$/.test(des) && comp.pins.length === 2) {
    if (/^(0R|0\s*OHM|0Ω|0\.0R|0)$/.test(comp.value.trim().toUpperCase()) || /\b0R0\b/.test(val)) {
      return true;
    }
  }
  // Fuse / PTC polyfuse conducts DC rail voltage
  if (/^(F|FUSE|PTC)\d*$/.test(des) && comp.pins.length === 2) {
    return true;
  }
  return false;
}

/**
 * Infers and propagates DC voltages across the schematic power tree:
 * 1. Seeds known power nets (GND, VBUS, 3V3, 5V, 12V, 24V, VBAT, Type-C VBUS).
 * 2. Propagates voltages across 2-pin DC pass-through components (0Ω jumpers, ferrite beads, inductors, fuses).
 * 3. Propagates regulated outputs across known LDOs (AMS1117, ME6211, XC6206, RT9013, HT7333).
 */
export function inferPowerTree(graph: Pick<SchematicGraph, 'components' | 'nets'>): Record<string, PowerRailInfo> {
  const rails: Record<string, PowerRailInfo> = {};

  // Step 1: Seed from explicit net names
  for (const netName of Object.keys(graph.nets)) {
    const direct = inferDirectRailVoltage(netName);
    if (direct) {
      rails[netName] = {
        netName,
        nominalVoltage: direct.voltage,
        sourceDescription: direct.desc,
      };
    }
  }

  // Also seed VBUS pin of USB Type-C connectors as 5.0V if not already labeled
  for (const comp of graph.components) {
    const combined = `${comp.name} ${comp.value} ${comp.designator}`.toUpperCase();
    if (/TYPE-?C|USB-?C|C2765186|C165948|HRO-TYPE-C/.test(combined)) {
      for (const pin of comp.pins) {
        if (/^VBUS/i.test(pin.pinName) && pin.netName && !(pin.netName in rails)) {
          rails[pin.netName] = {
            netName: pin.netName,
            nominalVoltage: 5.0,
            sourceDescription: `${comp.designator} Type-C VBUS 默认受电 5.0V`,
          };
        }
      }
    }
  }

  // Step 2 & 3: Iterative fixed-point propagation through pass-through passives & LDOs
  let changed = true;
  let guard = 0;
  while (changed && guard < 12) {
    changed = false;
    guard++;

    for (const comp of graph.components) {
      if (isSeriesPassPassive(comp)) {
        const [p1, p2] = comp.pins;
        if (!p1?.netName || !p2?.netName) continue;
        const r1 = rails[p1.netName];
        const r2 = rails[p2.netName];
        if (r1 && r1.nominalVoltage > 0 && !r2) {
          rails[p2.netName] = {
            netName: p2.netName,
            nominalVoltage: r1.nominalVoltage,
            sourceDescription: `由 ${r1.netName} (${r1.nominalVoltage}V) 经导通器件 ${comp.designator} (${comp.value || comp.name}) 传导`,
            propagatedVia: [...(r1.propagatedVia ?? []), comp.designator],
          };
          changed = true;
        } else if (r2 && r2.nominalVoltage > 0 && !r1) {
          rails[p1.netName] = {
            netName: p1.netName,
            nominalVoltage: r2.nominalVoltage,
            sourceDescription: `由 ${r2.netName} (${r2.nominalVoltage}V) 经导通器件 ${comp.designator} (${comp.value || comp.name}) 传导`,
            propagatedVia: [...(r2.propagatedVia ?? []), comp.designator],
          };
          changed = true;
        }
      }

      // LDO output rail inference
      const label = `${comp.value} ${comp.name} ${comp.manufacturerPart ?? ''}`;
      const reg = KNOWN_REGULATORS.find((r) => r.pattern.test(label));
      if (reg && reg.fixedVout !== undefined) {
        const voutPin = comp.pins.find((p) => reg.voutPins.test(p.pinName) || reg.voutPins.test(p.pinNumber));
        if (voutPin?.netName && !(voutPin.netName in rails)) {
          rails[voutPin.netName] = {
            netName: voutPin.netName,
            nominalVoltage: reg.fixedVout,
            sourceDescription: `稳压器 ${comp.designator} (${comp.value || comp.name}) 标称输出 ${reg.fixedVout}V`,
            propagatedVia: [comp.designator],
          };
          changed = true;
        }
      }
    }
  }

  return rails;
}
