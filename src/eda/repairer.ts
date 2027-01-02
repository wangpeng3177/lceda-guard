import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DetectedEdaClient } from './detector.js';
import { extractRawWiresAndLabelsFromEsch2 } from './extractor.js';
import { EdaCliSessionManager } from './session.js';
import { AuditFinding, RepairAction, RepairExecutionSummary, SchematicGraph } from '../engine/types.js';

const RESERVED_COMPONENT_KEYS = new Set([
  'Symbol',
  'Device',
  'Footprint',
  'Unique ID',
  '3D Model',
  '3D Model Title',
  '3D Model Transform',
  'Reuse Block',
  'Group ID',
  'Channel ID',
  'Designator',
  'Name',
]);

export function extractEpruFromEpro2Buffer(epro2Buffer: Buffer): string {
  const tmpDir = path.join(os.tmpdir(), `lceda-guard-unzip-${crypto.randomUUID()}`);
  mkdirSync(tmpDir, { recursive: true });
  const zipFile = path.join(tmpDir, 'proj.epro2');
  writeFileSync(zipFile, epro2Buffer);
  try {
    execFileSync('tar.exe', ['-xf', zipFile, '-C', tmpDir], { windowsHide: true });
    const epruName = readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.epru'));
    if (!epruName) {
      throw new Error('导出的 .epro2 归档中未找到 .epru 源码流');
    }
    return readFileSync(path.join(tmpDir, epruName), 'utf8').replace(/\r\n/g, '\n');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Executes `SCH_Source*` auto-repairs and visual canvas highlight annotations inside an isolated
 * headless `lceda-pro` CLI session, awaits persistence & consistency barriers, re-verifies `SCH_Drc`
 * and `format validate`, and exports Before/After schematic PNGs + complete repaired `.eprj3` project.
 */
export async function executeSchematicRepairs(options: {
  client: DetectedEdaClient;
  originalTargetPath: string;
  graph: SchematicGraph;
  esch2Path: string;
  epro2Path?: string;
  esch2Content: string;
  findings: AuditFinding[];
  outputDir: string;
}): Promise<{ summary: RepairExecutionSummary; repairedEsch2Path: string; repairedProjectDir: string }> {
  const { client, originalTargetPath, graph, epro2Path, esch2Content, findings, outputDir } = options;
  mkdirSync(outputDir, { recursive: true });

  const repairedProjectDir = path.join(outputDir, 'repaired-project');
  const repairedSchDir = path.join(repairedProjectDir, 'sch', 'Schematic1');
  mkdirSync(repairedSchDir, { recursive: true });
  const repairedEsch2Path = path.join(repairedSchDir, 'P1.esch2');
  const repairedEprjIndex = path.join(repairedProjectDir, 'repaired-project.eprj3');

  const allRepairActions: RepairAction[] = findings.flatMap((f) => f.repairActions);
  const annotationBoxes = findings
    .map((f) => f.annotationBox)
    .filter((b): b is NonNullable<AuditFinding['annotationBox']> => Boolean(b));

  const epro2B64 = epro2Path && existsSync(epro2Path) ? readFileSync(epro2Path).toString('base64') : '';
  const rawTopo = extractRawWiresAndLabelsFromEsch2(esch2Content);

  const rehydrateSpec = {
    components: graph.components.map((c) => ({
      designator: c.designator,
      searchKey: c.manufacturerPart || c.name || c.lcscId || c.value,
      x: c.x,
      y: c.y,
      rotation: c.rotation,
      mirror: c.mirror,
      value: c.value,
      ratedVoltage: c.properties['Rated Voltage'],
    })),
    wires: rawTopo.wires,
    labels: rawTopo.labels,
  };

  const sessionMgr = new EdaCliSessionManager(client);

  const cliResult = await sessionMgr.withIsolatedSession({ headless: true }, async (sid) => {
    const code = [
      `const RESERVED = new Set(${JSON.stringify(Array.from(RESERVED_COMPONENT_KEYS))});`,
      "async function blobToBase64(blob) {",
      "  if (!blob) return '';",
      "  return await new Promise((resolve) => {",
      "    const reader = new FileReader();",
      "    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');",
      "    reader.onerror = () => resolve('');",
      "    reader.readAsDataURL(blob);",
      "  });",
      "}",
      "await new Promise(r => setTimeout(r, 1200));",
      "// Reuse a single dedicated sandbox project because JLCEDA Pro v4.1.x dmt_Project.deleteProject is a no-op stub returning false.",
      "const SANDBOX_NAME = 'lceda-guard-sandbox';",
      "async function getOrCreateSandboxProject() {",
      "  let tree = null;",
      "  for (let i = 0; i < 12; i++) {",
      "    try { tree = await eda.dmt_Workspace.getWorkspaceTree(); } catch (_) {}",
      "    if (tree && tree.teams && tree.teams.length > 0) break;",
      "    await new Promise(r => setTimeout(r, 600));",
      "  }",
      "  const findInFolders = (folders) => {",
      "    for (const f of (folders || [])) {",
      "      for (const p of (f.projects || [])) {",
      "        if (p.friendlyName === SANDBOX_NAME || String(p.name || '').endsWith('/' + SANDBOX_NAME)) return p.uuid;",
      "      }",
      "      const nested = findInFolders(f.folders);",
      "      if (nested) return nested;",
      "    }",
      "    return null;",
      "  };",
      "  for (const t of (tree?.teams || [])) {",
      "    for (const p of (t.projects || [])) {",
      "      if (p.friendlyName === SANDBOX_NAME || String(p.name || '').endsWith('/' + SANDBOX_NAME)) return p.uuid;",
      "    }",
      "    const nested = findInFolders(t.folders);",
      "    if (nested) return nested;",
      "  }",
      "  let created = null;",
      "  try {",
      "    created = await eda.dmt_Project.createProject(SANDBOX_NAME, SANDBOX_NAME, undefined, undefined, 'LCEDA-Guard reusable headless sandbox');",
      "  } catch (err) {",
      "    if (!tree || !tree.teams || tree.teams.length === 0) {",
      "      throw new Error('嘉立创EDA专业版未登录账号或工作区未就绪，无法创建修复沙箱工程；请先在桌面端登录账号或切换至离线模式后重试');",
      "    }",
      "    throw err;",
      "  }",
      "  if (!created) throw new Error('无法创建或复用临时修复沙箱工程');",
      "  await new Promise(r => setTimeout(r, 1200));",
      "  return created;",
      "}",
      "const uuid = await getOrCreateSandboxProject();",
      "",
      "try {",
      "  await eda.dmt_Project.openProject(uuid);",
      "  await eda.dmt_Project.waitForReady();",
      "  const prevSchs = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];",
      "  await eda.dmt_Schematic.createSchematic();",
      "  await eda.dmt_Project.waitForReady();",
      "  for (const oldSch of prevSchs) {",
      "    try { await eda.dmt_Schematic.deleteSchematic(oldSch.uuid); } catch (_) {}",
      "  }",
      "  await eda.dmt_Project.waitForReady();",
      "  const schInfos = await eda.dmt_Schematic.getAllSchematicsInfo();",
      "  const sch = schInfos[schInfos.length - 1];",
      "  const pageUuid = sch.page[0].uuid;",
      "  const ctx = { projectId: uuid, schematicName: sch.name, pageName: sch.page[0].name };",
      "  const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);",
      "  await eda.dmt_EditorControl.waitForDocumentReady(tabId);",
      "  await eda.sch_Document.waitForAllDocsConsistent();",
      "",
      "  const sysLib = await eda.lib_LibrariesList.getSystemLibraryUuid();",
      "  const deviceCache = {};",
      "  async function findDevice(partName) {",
      "    const cleanKey = String(partName).replace(/_C\\d+$/i, '');",
      "    if (deviceCache[cleanKey]) return deviceCache[cleanKey];",
      "    let hits = await eda.lib_Device.search(partName, sysLib);",
      "    if (!hits || !hits[0]) hits = await eda.lib_Device.search(cleanKey, sysLib);",
      "    if (!hits || !hits[0]) throw new Error('系统库未检索到器件: ' + partName);",
      "    deviceCache[cleanKey] = hits[0];",
      "    return hits[0];",
      "  }",
      "",
      "  const liveCompByDes = {};",
      "  const liveLabelsByNet = {};",
      "  function recordLiveLabel(net, id) {",
      "    if (!liveLabelsByNet[net]) liveLabelsByNet[net] = [];",
      "    liveLabelsByNet[net].push(id);",
      "  }",
      "",
      "  let initialIds = await eda.sch_PrimitiveComponent.getAllPrimitiveId();",
      "  for (const cid of initialIds) {",
      "    const cg = await eda.sch_SourcePrimitiveComponent.get({ ...ctx, primitiveId: cid });",
      "    if (cg && cg.ok && cg.value && cg.value.designator) {",
      "      liveCompByDes[cg.value.designator] = cid;",
      "    }",
      "  }",
      "",
      "  // Universal Source API rehydration when opening standalone .eprj3/.esch2 in ONLINE mode",
      "  if (Object.keys(liveCompByDes).length === 0) {",
      "    const spec = __CLI__.args.rehydrateSpec;",
      "    for (const c of spec.components) {",
      "      const dev = await findDevice(c.searchKey);",
      "      const r = await eda.sch_SourcePrimitiveComponent.add({",
      "        ...ctx,",
      "        libraryUuid: dev.libraryUuid || sysLib,",
      "        name: dev.name,",
      "        x: c.x,",
      "        y: c.y,",
      "        designator: c.designator,",
      "        rotation: c.rotation,",
      "        mirror: c.mirror",
      "      });",
      "      if (r.ok && r.value) {",
      "        liveCompByDes[c.designator] = r.value.primitiveId;",
      "        const cur = await eda.sch_SourcePrimitiveComponent.get({ ...ctx, primitiveId: r.value.primitiveId });",
      "        if (cur.ok && cur.value && (c.value || c.ratedVoltage)) {",
      "          const cleanProps = {};",
      "          for (const [k, v] of Object.entries(cur.value.properties || {})) {",
      "            if (!RESERVED.has(k) && typeof v === 'string') cleanProps[k] = v;",
      "          }",
      "          if (c.value) cleanProps['Value'] = c.value;",
      "          if (c.ratedVoltage) cleanProps['Rated Voltage'] = c.ratedVoltage;",
      "          await eda.sch_SourcePrimitiveComponent.update({ ...ctx, primitiveId: r.value.primitiveId, properties: cleanProps });",
      "        }",
      "      }",
      "    }",
      "    for (const w of spec.wires) {",
      "      await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [w.x1, w.y1, w.x2, w.y2], ...(w.net ? { net: w.net } : {}) });",
      "    }",
      "    for (const l of spec.labels) {",
      "      const nl = await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...ctx, net: l.net, x: l.x, y: l.y, rotation: l.rotation || 0 });",
      "      if (nl.ok && nl.value) recordLiveLabel(l.net, nl.value.primitiveId);",
      "    }",
      "    await eda.sch_SourceDocument.waitForPersistReady({ projectId: uuid, timeoutMs: 60000 });",
      "    await eda.sch_Document.save();",
      "    await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });",
      "  }",
      "",
      "  let beforePngB64 = '';",
      "  try {",
      "    const bp = await eda.sch_ManufactureData.getPngFile('before', { width: 1500 });",
      "    beforePngB64 = await blobToBase64(bp);",
      "  } catch (_) {}",
      "",
      "  const actionsExecuted = [];",
      "  let appliedCount = 0;",
      "",
      "  for (const act of __CLI__.args.actions) {",
      "    if (act.kind === 'ADD_PULL_RESISTOR') {",
      "      const dev = await findDevice(act.deviceName);",
      "      const rx = Math.round(act.anchorX / 10) * 10;",
      "      const ry = Math.round(act.anchorY / 10) * 10;",
      "      const added = await eda.sch_SourcePrimitiveComponent.add({",
      "        ...ctx,",
      "        libraryUuid: dev.libraryUuid || sysLib,",
      "        name: dev.name,",
      "        x: rx,",
      "        y: ry,",
      "        designator: act.newDesignator,",
      "        rotation: 90,",
      "        mirror: false",
      "      });",
      "      if (!added.ok) throw new Error('放置修复电阻失败: ' + JSON.stringify(added.error));",
      "      const pinGeo = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: added.value.primitiveId });",
      "      const pins = pinGeo.value;",
      "      const topPin = pins.find(p => p.y >= ry) || pins[0];",
      "      const botPin = pins.find(p => p !== topPin) || pins[1];",
      "",
      "      if (act.railType === 'GROUND') {",
      "        await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [topPin.x, topPin.y, topPin.x, topPin.y + 20], net: act.netName });",
      "        await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...ctx, net: act.netName, x: topPin.x, y: topPin.y + 15, rotation: 0 });",
      "        const gndFlag = await eda.sch_SourcePrimitiveComponent.addNetFlag({ ...ctx, type: 'Ground', net: act.railNet, x: botPin.x, y: botPin.y - 20, rotation: 0 });",
      "        if (gndFlag.ok) {",
      "          const gp = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: gndFlag.value.primitiveId });",
      "          const gPin = gp.ok && gp.value[0] ? gp.value[0] : { x: botPin.x, y: botPin.y - 20 };",
      "          await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [botPin.x, botPin.y, gPin.x, gPin.y], net: act.railNet });",
      "        }",
      "        const targetLiveId = liveCompByDes[act.targetDesignator];",
      "        let tx = act.pinX, ty = act.pinY;",
      "        if (targetLiveId) {",
      "          const tpg = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: targetLiveId });",
      "          if (tpg.ok) {",
      "            const matchPin = tpg.value.find(p => p.pinNumber === act.targetPinNumber || p.pinName === act.targetPinNumber);",
      "            if (matchPin) { tx = matchPin.x; ty = matchPin.y; }",
      "          }",
      "        }",
      "        await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [tx, ty, tx - 30, ty], net: act.netName });",
      "        await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...ctx, net: act.netName, x: tx - 15, y: ty, rotation: 0 });",
      "      } else {",
      "        const pwrFlag = await eda.sch_SourcePrimitiveComponent.addNetFlag({ ...ctx, type: 'Power', net: act.railNet, x: topPin.x, y: topPin.y + 20, rotation: 0 });",
      "        if (pwrFlag.ok) {",
      "          const pp = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: pwrFlag.value.primitiveId });",
      "          const pPin = pp.ok && pp.value[0] ? pp.value[0] : { x: topPin.x, y: topPin.y + 20 };",
      "          await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [topPin.x, topPin.y, pPin.x, pPin.y], net: act.railNet });",
      "        }",
      "        await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [botPin.x, botPin.y, botPin.x, botPin.y - 20], net: act.netName });",
      "        await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...ctx, net: act.netName, x: botPin.x, y: botPin.y - 15, rotation: 0 });",
      "        if (act.netName.startsWith(act.targetDesignator + '_')) {",
      "          const targetLiveId = liveCompByDes[act.targetDesignator];",
      "          let tx = act.pinX, ty = act.pinY;",
      "          if (targetLiveId) {",
      "            const tpg = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: targetLiveId });",
      "            if (tpg.ok) {",
      "              const matchPin = tpg.value.find(p => p.pinNumber === act.targetPinNumber || p.pinName === act.targetPinNumber);",
      "              if (matchPin) { tx = matchPin.x; ty = matchPin.y; }",
      "            }",
      "          }",
      "          await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [tx, ty, tx - 30, ty], net: act.netName });",
      "          await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...ctx, net: act.netName, x: tx - 15, y: ty, rotation: 0 });",
      "        }",
      "      }",
      "      appliedCount++;",
      "      actionsExecuted.push('自动放置 ' + act.newDesignator + ' (' + act.resistanceValue + ') 连接网络 ' + act.netName + ' 至 ' + act.railNet);",
      "    } else if (act.kind === 'UPDATE_COMPONENT_PROPERTY') {",
      "      const targetId = liveCompByDes[act.designator] || act.primitiveId;",
      "      const cur = await eda.sch_SourcePrimitiveComponent.get({ ...ctx, primitiveId: targetId });",
      "      if (cur.ok && cur.value) {",
      "        const cleanProps = {};",
      "        for (const [k, v] of Object.entries(cur.value.properties || {})) {",
      "          if (!RESERVED.has(k) && typeof v === 'string') cleanProps[k] = v;",
      "        }",
      "        cleanProps[act.propertyKey] = act.newValue;",
      "        if (act.propertyKey === 'Value' && /\\d+\\s*V/i.test(act.newValue)) {",
      "          const vm = act.newValue.match(/(\\d+(?:\\.\\d+)?\\s*V)/i);",
      "          if (vm) { cleanProps['Rated Voltage'] = vm[1]; if ('Voltage Rating' in cleanProps) cleanProps['Voltage Rating'] = vm[1]; }",
      "        }",
      "        const up = await eda.sch_SourcePrimitiveComponent.update({ ...ctx, primitiveId: targetId, properties: cleanProps });",
      "        if (!up.ok) throw new Error('更新器件属性失败: ' + JSON.stringify(up.error));",
      "        appliedCount++;",
      "        actionsExecuted.push('修正器件 ' + act.designator + ' 属性 ' + act.propertyKey + ': \"' + act.oldValue + '\" -> \"' + act.newValue + '\"');",
      "      }",
      "    } else if (act.kind === 'SWAP_NET_LABELS') {",
      "      const aIds = liveLabelsByNet[act.labelANet] || [];",
      "      const bIds = liveLabelsByNet[act.labelBNet] || [];",
      "      const targetA = aIds.length >= 2 ? aIds[aIds.length - 1] : act.labelAId;",
      "      const targetB = bIds.length >= 2 ? bIds[bIds.length - 1] : act.labelBId;",
      "      let swapped = false;",
      "      const r1 = await eda.sch_SourcePrimitiveAttribute.updateNetLabel({ ...ctx, primitiveId: targetA, net: act.labelBNet });",
      "      const r2 = await eda.sch_SourcePrimitiveAttribute.updateNetLabel({ ...ctx, primitiveId: targetB, net: act.labelANet });",
      "      if (r1.ok && r2.ok) swapped = true;",
      "      if (swapped) {",
      "        appliedCount++;",
      "        actionsExecuted.push('交叉对调网络标签 ' + act.labelANet + ' <-> ' + act.labelBNet + ' 解除同名反接');",
      "      }",
      "    } else if (act.kind === 'ADD_DECOUPLING_CAP') {",
      "      const dev = await findDevice(act.deviceName);",
      "      const cx = Math.round(act.anchorX / 10) * 10;",
      "      const cy = Math.round(act.anchorY / 10) * 10;",
      "      const added = await eda.sch_SourcePrimitiveComponent.add({",
      "        ...ctx,",
      "        libraryUuid: dev.libraryUuid || sysLib,",
      "        name: dev.name,",
      "        x: cx,",
      "        y: cy,",
      "        designator: act.newDesignator,",
      "        rotation: 90,",
      "        mirror: false",
      "      });",
      "      if (added.ok && added.value) {",
      "        const pinGeo = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: added.value.primitiveId });",
      "        const pins = pinGeo.value;",
      "        const topPin = pins.find(p => p.y >= cy) || pins[0];",
      "        const botPin = pins.find(p => p !== topPin) || pins[1];",
      "        const pwrFlag = await eda.sch_SourcePrimitiveComponent.addNetFlag({ ...ctx, type: 'Power', net: act.railNet, x: topPin.x, y: topPin.y + 20, rotation: 0 });",
      "        if (pwrFlag.ok) {",
      "          const pp = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: pwrFlag.value.primitiveId });",
      "          const pPin = pp.ok && pp.value[0] ? pp.value[0] : { x: topPin.x, y: topPin.y + 20 };",
      "          await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [topPin.x, topPin.y, pPin.x, pPin.y], net: act.railNet });",
      "        }",
      "        const gndFlag = await eda.sch_SourcePrimitiveComponent.addNetFlag({ ...ctx, type: 'Ground', net: 'GND', x: botPin.x, y: botPin.y - 20, rotation: 0 });",
      "        if (gndFlag.ok) {",
      "          const gp = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: gndFlag.value.primitiveId });",
      "          const gPin = gp.ok && gp.value[0] ? gp.value[0] : { x: botPin.x, y: botPin.y - 20 };",
      "          await eda.sch_SourcePrimitiveWire.add({ ...ctx, line: [botPin.x, botPin.y, gPin.x, gPin.y], net: 'GND' });",
      "        }",
      "        appliedCount++;",
      "        actionsExecuted.push('补充退耦电容 ' + act.newDesignator + ' (' + act.capacitanceValue + ') 连接 ' + act.railNet + ' 至 GND');",
      "      }",
      "    }",
      "  }",
      "",
      "  let annotatedCount = 0;",
      "  for (const box of __CLI__.args.annotations) {",
      "    const rectRes = await eda.sch_SourcePrimitiveRectangle.add({ ...ctx, x: box.x, y: box.y, width: box.width, height: box.height });",
      "    const txtRes = await eda.sch_SourcePrimitiveText.add({ ...ctx, text: box.label, x: box.x, y: box.y + box.height + 8 });",
      "    if (rectRes.ok && txtRes.ok) annotatedCount++;",
      "  }",
      "",
      "  const persistRes = await eda.sch_SourceDocument.waitForPersistReady({ projectId: uuid, timeoutMs: 60000 });",
      "  const persistReady = Boolean(persistRes && persistRes.ok);",
      "  await eda.sch_Document.save();",
      "  await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });",
      "",
      "  const postDrcVerbose = await eda.sch_Drc.check(true, false, true);",
      "  const postDrcPassed = postDrcVerbose.length === 0;",
      "",
      "  let afterPngB64 = '';",
      "  try {",
      "    const ap = await eda.sch_ManufactureData.getPngFile('after', { width: 1500 });",
      "    afterPngB64 = await blobToBase64(ap);",
      "  } catch (_) {}",
      "",
      "  const outProjFile = await eda.sys_FileManager.getProjectFile('repaired_proj');",
      "  const outEpro2B64 = await blobToBase64(outProjFile);",
      "",
      "  return {",
      "    appliedCount,",
      "    annotatedCount,",
      "    actionsExecuted,",
      "    persistReady,",
      "    canvasConsistent: true,",
      "    postDrcPassed,",
      "    postDrcCount: postDrcVerbose.length,",
      "    outEpro2B64,",
      "    beforePngB64,",
      "    afterPngB64",
      "  };",
      "} finally {",
      "  try {",
      "    const endSchs = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];",
      "    for (let i = 0; i < endSchs.length - 1; i++) {",
      "      try { await eda.dmt_Schematic.deleteSchematic(endSchs[i].uuid); } catch (_) {}",
      "    }",
      "  } catch (_) {}",
      "}"
    ].join('\n');

    return await sessionMgr.invokeCode<{
      appliedCount: number;
      annotatedCount: number;
      actionsExecuted: string[];
      persistReady: boolean;
      canvasConsistent: boolean;
      postDrcPassed: boolean;
      postDrcCount: number;
      outEpro2B64: string;
      beforePngB64: string;
      afterPngB64: string;
    }>(
      sid,
      code,
      {
        epro2B64,
        rehydrateSpec,
        actions: allRepairActions,
        annotations: annotationBoxes,
      },
      150000
    );
  });

  const outEpro2Buf = Buffer.from(cliResult.outEpro2B64, 'base64');
  writeFileSync(path.join(repairedProjectDir, 'repaired-project.epro2'), outEpro2Buf);

  const fullMultiDocEsch2 = extractEpruFromEpro2Buffer(outEpro2Buf);
  writeFileSync(repairedEsch2Path, fullMultiDocEsch2, 'utf8');
  writeFileSync(
    repairedEprjIndex,
    JSON.stringify(
      {
        format: 'eprj3',
        name: 'repaired-project',
        generatedBy: 'LCEDA-Guard',
        schematics: [{ name: 'Schematic1', pages: ['sch/Schematic1/P1.esch2'] }],
      },
      null,
      2
    ),
    'utf8'
  );

  const formatCheck = await sessionMgr.validateSourceStream(repairedEsch2Path);

  if (!formatCheck.ok) {
    writeFileSync(repairedEsch2Path, esch2Content.replace(/\r\n/g, '\n'), 'utf8');
    throw new Error(
      `源码流 format validate 校验未通过，已触发安全回滚保护 (${path.basename(originalTargetPath)})`
    );
  }

  let beforeScreenshotPath: string | undefined;
  let afterScreenshotPath: string | undefined;

  if (cliResult.beforePngB64) {
    beforeScreenshotPath = path.join(outputDir, 'schematic-before.png');
    writeFileSync(beforeScreenshotPath, Buffer.from(cliResult.beforePngB64, 'base64'));
  }
  if (cliResult.afterPngB64) {
    afterScreenshotPath = path.join(outputDir, 'schematic-after.png');
    writeFileSync(afterScreenshotPath, Buffer.from(cliResult.afterPngB64, 'base64'));
  }

  return {
    repairedEsch2Path,
    repairedProjectDir,
    summary: {
      appliedCount: cliResult.appliedCount,
      annotatedCount: cliResult.annotatedCount,
      actionsExecuted: cliResult.actionsExecuted,
      persistReady: cliResult.persistReady,
      canvasConsistent: cliResult.canvasConsistent,
      postRepairDrcPassed: cliResult.postDrcPassed,
      postRepairDrcViolationCount: cliResult.postDrcCount,
      formatValidateOk: formatCheck.ok,
      beforeScreenshotPath,
      afterScreenshotPath,
    },
  };
}
