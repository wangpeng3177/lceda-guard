import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { detectEdaClient } from '../src/eda/detector.js';
import { extractEpruFromEpro2Buffer } from '../src/eda/repairer.js';
import { EdaCliSessionManager } from '../src/eda/session.js';

interface BuiltBoardArtifact {
  slug: string;
  title: string;
  epro2B64: string;
  pngB64: string;
}

async function main() {
  const client = await detectEdaClient({ probeBridge: true });
  if (!client.ok || !client.doctor?.connected) {
    throw new Error('请先打开嘉立创EDA专业版桌面客户端 (v4.1.70+) 后再运行基准工程生成脚本。');
  }

  const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length);
  const onlySet = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim())) : null;
  const shouldBuild = (slug: string) => !onlySet || onlySet.has(slug);

  console.log(`[build:benchmarks] 使用客户端 ${client.version} (${client.runMode}) 无头构建真实 .eprj3 硬件工程...`);
  const sessionMgr = new EdaCliSessionManager(client);

  const builtBoards = await sessionMgr.withIsolatedSession({ headless: true }, async (sid) => {
    const code = [
      "const RESERVED = new Set(['Symbol','Device','Footprint','Unique ID','3D Model','3D Model Title','3D Model Transform','Reuse Block','Group ID','Channel ID','Designator','Name']);",
      "async function toB64(blob) {",
      "  if (!blob) return '';",
      "  return await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result || '').split(',')[1] || ''); fr.onerror = () => r(''); fr.readAsDataURL(blob); });",
      "}",
      "await new Promise(r => setTimeout(r, 1500));",
      "const sysLib = await eda.lib_LibrariesList.getSystemLibraryUuid();",
      "const partCache = {};",
      "async function getPart(q) {",
      "  if (partCache[q]) return partCache[q];",
      "  const hits = await eda.lib_Device.search(q, sysLib);",
      "  if (!hits || !hits[0]) throw new Error('未在嘉立创系统元件库找到器件: ' + q);",
      "  partCache[q] = hits[0];",
      "  return hits[0];",
      "}",
      "function stubOffset(pin, len = 25) {",
      "  const s = String(pin.side || '').toLowerCase();",
      "  if (s === 'left') return { dx: -len, dy: 0 };",
      "  if (s === 'right') return { dx: len, dy: 0 };",
      "  if (s === 'top') return { dx: 0, dy: len };",
      "  if (s === 'bottom') return { dx: 0, dy: -len };",
      "  return { dx: len, dy: 0 };",
      "}",
      "async function wirePinNet(ctx, pin, netName) {",
      "  const { dx, dy } = stubOffset(pin, 30);",
      "  const ex = pin.x + dx;",
      "  const ey = pin.y + dy;",
      "  const w = await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [pin.x, pin.y, ex, ey], net: netName });",
      "  if (!w.ok) throw new Error('走线失败: ' + JSON.stringify(w.error));",
      "  const lx = Math.round((pin.x + ex) / 2);",
      "  const ly = Math.round((pin.y + ey) / 2);",
      "  const nl = await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...ctx, net: netName, x: lx, y: ly, rotation: 0 });",
      "  if (!nl.ok) throw new Error('网络标签失败: ' + JSON.stringify(nl.error));",
      "}",
      "async function setCompProps(ctx, primitiveId, overrides) {",
      "  const cur = await eda.sch_SourcePrimitiveComponent.get({ ...ctx, primitiveId });",
      "  if (!cur.ok || !cur.value) return;",
      "  const clean = {};",
      "  for (const [k, v] of Object.entries(cur.value.properties || {})) {",
      "    if (!RESERVED.has(k) && typeof v === 'string') clean[k] = v;",
      "  }",
      "  Object.assign(clean, overrides);",
      "  await eda.sch_SourcePrimitiveComponent.update({ ...ctx, primitiveId, properties: clean });",
      "}",
      "async function placeDev(ctx, query, ref, x, y, rotation = 0) {",
      "  const dev = await getPart(query);",
      "  const r = await eda.sch_SourcePrimitiveComponent.add({ ...ctx, libraryUuid: dev.libraryUuid || sysLib, name: dev.name, x, y, designator: ref, rotation, mirror: false });",
      "  if (!r.ok) throw new Error('放置 ' + ref + ' 失败: ' + JSON.stringify(r.error));",
      "  const pg = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: r.value.primitiveId });",
      "  if (!pg.ok) throw new Error('读取 ' + ref + ' 引脚失败');",
      "  return { id: r.value.primitiveId, pins: pg.value };",
      "}",
      "function findPin(pins, regex) {",
      "  return pins.find(p => regex.test(String(p.pinName || '')) || regex.test(String(p.pinNumber || '')));",
      "}",
      "async function buildBoard(slug, title, builderFn) {",
      "  const ts = Date.now();",
      "  const projName = slug + '-' + ts;",
      "  const uuid = await eda.dmt_Project.createProject(title + ' ' + ts, projName, undefined, undefined, title);",
      "  if (!uuid) throw new Error('创建工程失败: ' + slug);",
      "  try {",
      "    await new Promise(r => setTimeout(r, 1100));",
      "    await eda.dmt_Project.openProject(uuid);",
      "    await eda.dmt_Project.waitForReady();",
      "    let schInfos = await eda.dmt_Schematic.getAllSchematicsInfo();",
      "    if (!schInfos || schInfos.length === 0) {",
      "      await eda.dmt_Schematic.createSchematic();",
      "      await eda.dmt_Project.waitForReady();",
      "      schInfos = await eda.dmt_Schematic.getAllSchematicsInfo();",
      "    }",
      "    const sch = schInfos[0];",
      "    const pageUuid = sch.page[0].uuid;",
      "    const ctx = { projectId: uuid, schematicName: sch.name, pageName: sch.page[0].name };",
      "    const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);",
      "    await eda.dmt_EditorControl.waitForDocumentReady(tabId);",
      "",
      "    await builderFn(ctx);",
      "",
      "    await eda.sch_SourceDocument.waitForPersistReady({ projectId: uuid, timeoutMs: 60000 });",
      "    await eda.sch_Document.save();",
      "    await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });",
      "    const pf = await eda.sys_FileManager.getProjectFile(slug);",
      "    const png = await eda.sch_ManufactureData.getPngFile(slug, { width: 1500 });",
      "    return { slug, title, epro2B64: await toB64(pf), pngB64: await toB64(png) };",
      "  } finally {",
      "    try { await eda.dmt_Project.deleteProject(uuid); } catch (_) {}",
      "  }",
      "}",
      "",
      "const results = [];",
      "const ONLY = __CLI__.args.onlyList;",
      "const want = (slug) => !ONLY || ONLY.length === 0 || ONLY.includes(slug);",
      "",
      "// Case-01: Type-C Sink missing CC1/CC2 5.1k + 12V via FB1 into 6V ME6211 LDO & 6.3V Cap",
      "if (want('case-01-typec-ldo')) results.push(await buildBoard('case-01-typec-ldo', 'Case01 TypeC CC and 12V LDO Margin', async (ctx) => {",
      "  const usb1 = await placeDev(ctx, 'TYPE-C-31-M-12', 'USB1', 240, 480, 0);",
      "  const vbusPins = usb1.pins.filter(p => /^VBUS/i.test(p.pinName));",
      "  const gndPins = usb1.pins.filter(p => /^GND/i.test(p.pinName));",
      "  if (vbusPins[0]) await wirePinNet(ctx, vbusPins[0], 'VBUS');",
      "  if (gndPins[0]) await wirePinNet(ctx, gndPins[0], 'GND');",
      "  // CC1 & CC2 intentionally left floating!",
      "",
      "  const fb1 = await placeDev(ctx, 'BLM18PG121SN1D', 'FB1', 540, 580, 0);",
      "  await wirePinNet(ctx, fb1.pins[0], '12V');",
      "  await wirePinNet(ctx, fb1.pins[1], 'VIN_FILT');",
      "",
      "  const c1 = await placeDev(ctx, 'CL10A106MQ8NNNC', 'C1', 680, 450, 90);",
      "  await setCompProps(ctx, c1.id, { Value: '10uF 6.3V', 'Rated Voltage': '6.3V' });",
      "  const cTop = c1.pins.find(p => p.y >= 450) || c1.pins[0];",
      "  const cBot = c1.pins.find(p => p !== cTop) || c1.pins[1];",
      "  await wirePinNet(ctx, cTop, 'VIN_FILT');",
      "  await wirePinNet(ctx, cBot, 'GND');",
      "",
      "  const u1 = await placeDev(ctx, 'ME6211C33M5G-N', 'U1', 860, 520, 0);",
      "  const vin = findPin(u1.pins, /^(VIN|IN|1)$/i) || u1.pins[0];",
      "  const vss = findPin(u1.pins, /^(VSS|GND|2)$/i) || u1.pins[1];",
      "  const ce = findPin(u1.pins, /^(CE|EN|3)$/i);",
      "  const vout = findPin(u1.pins, /^(VOUT|OUT|5)$/i) || u1.pins[u1.pins.length - 1];",
      "  await wirePinNet(ctx, vin, 'VIN_FILT');",
      "  await wirePinNet(ctx, vss, 'GND');",
      "  if (ce && ce !== vin) await wirePinNet(ctx, ce, 'VIN_FILT');",
      "  await wirePinNet(ctx, vout, '3V3');",
      "}));",
      "",
      "// Case-02: MCU + CH340N UART TX-TX crossover + 8MHz Crystal 22uF capacitor typo",
      "if (want('case-02-mcu-uart-xtal')) results.push(await buildBoard('case-02-mcu-uart-xtal', 'Case02 MCU UART Swap and Crystal Cap', async (ctx) => {",
      "  const u1 = await placeDev(ctx, 'CH340N', 'U1', 300, 520, 0);",
      "  const u2 = await placeDev(ctx, 'CH340N', 'U2', 640, 520, 0);",
      "  for (const u of [u1, u2]) {",
      "    const tx = findPin(u.pins, /TXD|TX/i);",
      "    const rx = findPin(u.pins, /RXD|RX/i);",
      "    const vcc = findPin(u.pins, /VCC|VDD|5/i);",
      "    const gnd = findPin(u.pins, /GND|1/i);",
      "    if (tx) await wirePinNet(ctx, tx, 'UART_TX');",
      "    if (rx) await wirePinNet(ctx, rx, 'UART_RX');",
      "    if (vcc) await wirePinNet(ctx, vcc, '3V3');",
      "    if (gnd) await wirePinNet(ctx, gnd, 'GND');",
      "  }",
      "  const y1 = await placeDev(ctx, 'X32258MSB4SI', 'Y1', 420, 320, 0);",
      "  await wirePinNet(ctx, y1.pins[0], 'XTAL_IN');",
      "  const yGnd = y1.pins[1];",
      "  if (yGnd) await wirePinNet(ctx, yGnd, 'GND');",
      "  const c1 = await placeDev(ctx, 'CC0603KRX7R9BB104', 'C1', 660, 320, 90);",
      "  await setCompProps(ctx, c1.id, { Value: '22uF', 'Rated Voltage': '50V' });",
      "  const cTop = c1.pins.find(p => p.y >= 320) || c1.pins[0];",
      "  const cBot = c1.pins.find(p => p !== cTop) || c1.pins[1];",
      "  await wirePinNet(ctx, cTop, 'XTAL_IN');",
      "  await wirePinNet(ctx, cBot, 'GND');",
      "}));",
      "",
      "// Case-03: Dual AHT20 I2C Sensors missing SDA/SCL pull-up resistors",
      "if (want('case-03-i2c-open-drain')) results.push(await buildBoard('case-03-i2c-open-drain', 'Case03 I2C Bus Missing Pullups', async (ctx) => {",
      "  const u1 = await placeDev(ctx, 'AHT20', 'U1', 320, 500, 0);",
      "  const u2 = await placeDev(ctx, 'AHT20', 'U2', 680, 500, 0);",
      "  for (const u of [u1, u2]) {",
      "    const sda = findPin(u.pins, /SDA/i);",
      "    const scl = findPin(u.pins, /SCL/i);",
      "    const vdd = findPin(u.pins, /VDD|VCC/i);",
      "    const gnd = findPin(u.pins, /GND|VSS/i);",
      "    if (sda) await wirePinNet(ctx, sda, 'I2C_SDA');",
      "    if (scl) await wirePinNet(ctx, scl, 'I2C_SCL');",
      "    if (vdd) await wirePinNet(ctx, vdd, '3V3');",
      "    if (gnd) await wirePinNet(ctx, gnd, 'GND');",
      "  }",
      "}));",
      "",
      "// Case-04: SY8089 Buck with IN=12V (>6V datasheet limit) and floating EN pin",
      "if (want('case-04-datasheet-margin')) results.push(await buildBoard('case-04-datasheet-margin', 'Case04 SY8089 Datasheet Margin Violation', async (ctx) => {",
      "  const u1 = await placeDev(ctx, 'SY8089AAAC', 'U1', 460, 500, 0);",
      "  const inPin = findPin(u1.pins, /^(IN|VIN|4)$/i);",
      "  const gndPin = findPin(u1.pins, /^(GND|2)$/i);",
      "  const lxPin = findPin(u1.pins, /^(LX|SW|3)$/i);",
      "  const fbPin = findPin(u1.pins, /^(FB|5)$/i);",
      "  if (inPin) await wirePinNet(ctx, inPin, '12V');",
      "  if (gndPin) await wirePinNet(ctx, gndPin, 'GND');",
      "  if (lxPin) await wirePinNet(ctx, lxPin, 'SW_LX');",
      "  if (fbPin) await wirePinNet(ctx, fbPin, 'VFB');",
      "  // EN pin intentionally left floating!",
      "  const c1 = await placeDev(ctx, 'CC0603KRX7R9BB104', 'C1', 280, 500, 90);",
      "  await setCompProps(ctx, c1.id, { Value: '100nF 25V', 'Rated Voltage': '25V' });",
      "  const cTop = c1.pins.find(p => p.y >= 500) || c1.pins[0];",
      "  const cBot = c1.pins.find(p => p !== cTop) || c1.pins[1];",
      "  await wirePinNet(ctx, cTop, '12V');",
      "  await wirePinNet(ctx, cBot, 'GND');",
      "}));",
      "",
      "// Case-05: Golden Compliant Type-C + TP4056 Li-Ion Charger + NE555 Breathing LED Board (0 Bugs!)",
      "if (want('case-05-golden-555-typec')) results.push(await buildBoard('case-05-golden-555-typec', 'Case05 Golden TypeC TP4056 555 Breathing LED', async (ctx) => {",
      "  const usb1 = await placeDev(ctx, 'TYPE-C-31-M-12', 'USB1', 200, 500, 0);",
      "  const vbus = usb1.pins.find(p => /^VBUS/i.test(p.pinName));",
      "  const ugnd = usb1.pins.find(p => /^GND/i.test(p.pinName));",
      "  const cc1 = findPin(usb1.pins, /^CC1|A5$/i);",
      "  const cc2 = findPin(usb1.pins, /^CC2|B5$/i);",
      "  if (vbus) await wirePinNet(ctx, vbus, 'VBUS');",
      "  if (ugnd) await wirePinNet(ctx, ugnd, 'GND');",
      "  if (cc1) await wirePinNet(ctx, cc1, 'USB_CC1');",
      "  if (cc2) await wirePinNet(ctx, cc2, 'USB_CC2');",
      "",
      "  // Compliant independent 5.1k pull-down resistors on CC1 and CC2",
      "  const r1 = await placeDev(ctx, '0603WAF5101T5E', 'R1', 420, 580, 90);",
      "  await wirePinNet(ctx, r1.pins.find(p => p.y >= 580) || r1.pins[0], 'USB_CC1');",
      "  await wirePinNet(ctx, r1.pins.find(p => p.y < 580) || r1.pins[1], 'GND');",
      "",
      "  const r2 = await placeDev(ctx, '0603WAF5101T5E', 'R2', 420, 400, 90);",
      "  await wirePinNet(ctx, r2.pins.find(p => p.y >= 400) || r2.pins[0], 'USB_CC2');",
      "  await wirePinNet(ctx, r2.pins.find(p => p.y < 400) || r2.pins[1], 'GND');",
      "",
      "  // TP4056 Li-Ion Charger",
      "  const u1 = await placeDev(ctx, 'TP4056', 'U1', 600, 500, 0);",
      "  const tpVcc = findPin(u1.pins, /^(VCC|VIN|4)$/i);",
      "  const tpGnd = findPin(u1.pins, /^(GND|TEMP|3)$/i);",
      "  const tpBat = findPin(u1.pins, /^(BAT|5)$/i);",
      "  const tpCe = findPin(u1.pins, /^(CE|8)$/i);",
      "  if (tpVcc) await wirePinNet(ctx, tpVcc, 'VBUS');",
      "  if (tpGnd) await wirePinNet(ctx, tpGnd, 'GND');",
      "  if (tpBat) await wirePinNet(ctx, tpBat, 'VBAT');",
      "  if (tpCe) await wirePinNet(ctx, tpCe, 'VBUS');",
      "",
      "  // NE555 Breathing LED Driver",
      "  const u2 = await placeDev(ctx, 'NE555DR', 'U2', 840, 500, 0);",
      "  const n5Vcc = findPin(u2.pins, /^(VCC|VDD|8)$/i);",
      "  const n5Gnd = findPin(u2.pins, /^(GND|1)$/i);",
      "  const n5Out = findPin(u2.pins, /^(OUT|Q|3)$/i);",
      "  const n5Trig = findPin(u2.pins, /^(TRIG|TR|2)$/i);",
      "  if (n5Vcc) await wirePinNet(ctx, n5Vcc, 'VBAT');",
      "  if (n5Gnd) await wirePinNet(ctx, n5Gnd, 'GND');",
      "  if (n5Out) await wirePinNet(ctx, n5Out, 'LED_DRV');",
      "  if (n5Trig) await wirePinNet(ctx, n5Trig, 'RC_TIMING');",
      "",
      "  const r3 = await placeDev(ctx, '0603WAF1002T5E', 'R3', 1020, 580, 90);",
      "  await wirePinNet(ctx, r3.pins.find(p => p.y >= 580) || r3.pins[0], 'VBAT');",
      "  await wirePinNet(ctx, r3.pins.find(p => p.y < 580) || r3.pins[1], 'RC_TIMING');",
      "",
      "  const c1 = await placeDev(ctx, 'CC0603KRX7R9BB104', 'C1', 1020, 400, 90);",
      "  await setCompProps(ctx, c1.id, { Value: '100nF 50V', 'Rated Voltage': '50V' });",
      "  await wirePinNet(ctx, c1.pins.find(p => p.y >= 400) || c1.pins[0], 'RC_TIMING');",
      "  await wirePinNet(ctx, c1.pins.find(p => p.y < 400) || c1.pins[1], 'GND');",
      "",
      "  const led1 = await placeDev(ctx, 'KT-0603R', 'LED1', 1140, 480, 90);",
      "  await wirePinNet(ctx, led1.pins[0], 'LED_DRV');",
      "  await wirePinNet(ctx, led1.pins[1], 'GND');",
      "}));",
      "",
      "// Case-06: SY8089 wrong feedback divider (6.6V on 3V3 rail) + STM32 floating BOOT0/NRST & missing decoupling cap",
      "if (want('case-06-mcu-boot-fb-decap')) results.push(await buildBoard('case-06-mcu-boot-fb-decap', 'Case06 Feedback Divider and MCU Boot Decoupling', async (ctx) => {",
      "  const u1 = await placeDev(ctx, 'SY8089AAAC', 'U1', 260, 520, 0);",
      "  const inPin = findPin(u1.pins, /^(IN|VIN|4)$/i);",
      "  const enPin = findPin(u1.pins, /^(EN|1)$/i);",
      "  const gndPin = findPin(u1.pins, /^(GND|2)$/i);",
      "  const lxPin = findPin(u1.pins, /^(LX|SW|3)$/i);",
      "  const fbPin = findPin(u1.pins, /^(FB|5)$/i);",
      "  if (inPin) await wirePinNet(ctx, inPin, '5V');",
      "  if (enPin) await wirePinNet(ctx, enPin, '5V');",
      "  if (gndPin) await wirePinNet(ctx, gndPin, 'GND');",
      "  if (lxPin) await wirePinNet(ctx, lxPin, 'SW_NODE');",
      "  if (fbPin) await wirePinNet(ctx, fbPin, 'FB_NODE');",
      "",
      "  // Wrong R_top=100k, R_bot=10k -> 0.6 * (1 + 10) = 6.6V on 3V3 rail!",
      "  const r1 = await placeDev(ctx, '0603WAF1003T5E', 'R1', 460, 580, 90);",
      "  await wirePinNet(ctx, r1.pins.find(p => p.y >= 580) || r1.pins[0], '3V3');",
      "  await wirePinNet(ctx, r1.pins.find(p => p.y < 580) || r1.pins[1], 'FB_NODE');",
      "",
      "  const r2 = await placeDev(ctx, '0603WAF1002T5E', 'R2', 460, 420, 90);",
      "  await wirePinNet(ctx, r2.pins.find(p => p.y >= 420) || r2.pins[0], 'FB_NODE');",
      "  await wirePinNet(ctx, r2.pins.find(p => p.y < 420) || r2.pins[1], 'GND');",
      "",
      "  // STM32F103C8T6 with BOOT0 & NRST floating, and no 100nF cap on 3V3",
      "  const u2 = await placeDev(ctx, 'STM32F103C8T6', 'U2', 820, 500, 0);",
      "  const vdd = findPin(u2.pins, /^VDD(_\\d+)?$/i);",
      "  const vss = findPin(u2.pins, /^VSS(_\\d+)?$/i);",
      "  if (vdd) await wirePinNet(ctx, vdd, '3V3');",
      "  if (vss) await wirePinNet(ctx, vss, 'GND');",
      "}));",
      "",
      "// Case-07: Negative test with unfamiliar IC (MAX485ESA) and NO attached datasheet -> 0 CRITICAL false positives",
      "if (want('case-07-missing-datasheet-neg')) results.push(await buildBoard('case-07-missing-datasheet-neg', 'Case07 Missing Datasheet Negative Test', async (ctx) => {",
      "  const u1 = await placeDev(ctx, 'MAX485ESA', 'U1', 460, 500, 0);",
      "  const vcc = findPin(u1.pins, /^(VCC|8)$/i);",
      "  const gnd = findPin(u1.pins, /^(GND|5)$/i);",
      "  if (vcc) await wirePinNet(ctx, vcc, '5V');",
      "  if (gnd) await wirePinNet(ctx, gnd, 'GND');",
      "}));",
      "",
      "return results;",
    ].join('\n');

    return await sessionMgr.invokeCode<BuiltBoardArtifact[]>(
      sid,
      code,
      { onlyList: onlySet ? Array.from(onlySet) : [] },
      240000
    );
  });

  for (const b of builtBoards) {
    const caseDir = path.resolve('examples', b.slug);
    const schDir = path.join(caseDir, 'sch', 'Schematic1');
    mkdirSync(schDir, { recursive: true });

    const epro2Buf = Buffer.from(b.epro2B64, 'base64');
    const epro2Path = path.join(caseDir, `${b.slug}.epro2`);
    writeFileSync(epro2Path, epro2Buf);

    const esch2Text = extractEpruFromEpro2Buffer(epro2Buf);
    const esch2Path = path.join(schDir, 'P1.esch2');
    writeFileSync(esch2Path, esch2Text, 'utf8');

    const eprj3Path = path.join(caseDir, `${b.slug}.eprj3`);
    writeFileSync(
      eprj3Path,
      JSON.stringify(
        {
          format: 'eprj3',
          name: b.slug,
          friendlyName: b.title,
          createdWith: client.version,
          schematics: [{ name: 'Schematic1', pages: ['sch/Schematic1/P1.esch2'] }],
        },
        null,
        2
      ),
      'utf8'
    );

    if (b.pngB64) {
      writeFileSync(path.join(caseDir, 'preview.png'), Buffer.from(b.pngB64, 'base64'));
    }

    const fmtVal = await sessionMgr.validateSourceStream(esch2Path);
    if (!fmtVal.ok) {
      throw new Error(`${b.slug} format validate 校验未通过: ${JSON.stringify(fmtVal.problems)}`);
    }
    console.log(`  [OK] 已生成并通过 format validate: examples/${b.slug} (源码大小: ${esch2Text.length} bytes)`);
  }

  console.log(`\n全部 ${builtBoards.length} 组测试工程构建完成。`);
}

main().catch((err) => {
  console.error('[build:benchmarks 失败]', err);
  process.exit(1);
});
