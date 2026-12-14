import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { DetectedEdaClient } from './detector.js';
import { EdaCliSessionManager } from './session.js';
import { inferPowerTree } from '../engine/power-tree.js';
import { NetLabelNode, PinConnection, SchematicComponentNode, SchematicGraph } from '../engine/types.js';

export class GuardInputError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GuardInputError';
    this.code = code;
  }
}

export function resolveTargetFiles(targetPath: string): {
  esch2Path: string;
  esch2Paths: string[];
  epro2Path?: string;
  projectRootDir: string;
  projectName: string;
} {
  if (!targetPath || !existsSync(targetPath)) {
    throw new GuardInputError('TARGET_NOT_FOUND', `目标工程路径不存在: ${targetPath}`);
  }

  const resolved = path.resolve(targetPath);
  const st = statSync(resolved);

  if (st.isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    if (ext === '.esch2' || ext === '.epru') {
      const projectRootDir = resolved.includes(`${path.sep}sch${path.sep}`)
        ? path.dirname(path.dirname(path.dirname(resolved)))
        : path.dirname(resolved);
      const epro2 = findFirstExtInDir(projectRootDir, '.epro2') ?? undefined;
      return {
        esch2Path: resolved,
        esch2Paths: [resolved],
        epro2Path: epro2,
        projectRootDir,
        projectName: path.basename(projectRootDir) || path.basename(resolved, ext),
      };
    }
    if (ext === '.eprj3') {
      const rootDir = path.dirname(resolved);
      const schFiles = findAllExtInDir(path.join(rootDir, 'sch'), '.esch2');
      const allFiles = schFiles.length > 0 ? schFiles : findAllExtInDir(rootDir, '.esch2');
      if (allFiles.length === 0) {
        throw new GuardInputError('EMPTY_SCHEMATIC', `工程 ${resolved} 下未找到任何 .esch2 原理图图页文件。`);
      }
      return {
        esch2Path: allFiles[0],
        esch2Paths: allFiles,
        epro2Path: findFirstExtInDir(rootDir, '.epro2') ?? undefined,
        projectRootDir: rootDir,
        projectName: path.basename(resolved, '.eprj3'),
      };
    }
    throw new GuardInputError(
      'UNSUPPORTED_FILE_TYPE',
      `不支持的输入文件类型 "${ext}"，请传入嘉立创EDA专业版 .eprj3 工程路径或 .esch2 原理图文件。`
    );
  }

  if (st.isDirectory()) {
    const eprjFiles = readdirSync(resolved).filter((f) => f.toLowerCase().endsWith('.eprj3'));
    const schFiles = findAllExtInDir(path.join(resolved, 'sch'), '.esch2');
    const allFiles = schFiles.length > 0 ? schFiles : findAllExtInDir(resolved, '.esch2');
    if (allFiles.length === 0) {
      throw new GuardInputError(
        'INVALID_PROJECT_DIR',
        `目录 ${resolved} 中未检测到有效的 .eprj3 原理图源数据 (.esch2)。`
      );
    }
    return {
      esch2Path: allFiles[0],
      esch2Paths: allFiles,
      epro2Path: findFirstExtInDir(resolved, '.epro2') ?? undefined,
      projectRootDir: resolved,
      projectName: eprjFiles[0] ? path.basename(eprjFiles[0], '.eprj3') : path.basename(resolved),
    };
  }

  throw new GuardInputError('INVALID_TARGET', `无效的目标路径: ${targetPath}`);
}

function findFirstExtInDir(dir: string, extLower: string): string | null {
  const all = findAllExtInDir(dir, extLower);
  return all[0] ?? null;
}

function findAllExtInDir(dir: string, extLower: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith(extLower)) {
      results.push(full);
    } else if (entry.isDirectory()) {
      results.push(...findAllExtInDir(full, extLower));
    }
  }
  return results;
}

class PointUnionFind {
  private readonly parent = new Map<string, string>();

  find(k: string): string {
    let cur = k;
    while (this.parent.has(cur) && this.parent.get(cur) !== cur) {
      cur = this.parent.get(cur)!;
    }
    if (!this.parent.has(cur)) {
      this.parent.set(cur, cur);
    }
    return cur;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent.set(ra, rb);
    }
  }
}

function ptKey(x: number, y: number): string {
  return `${Math.round(x)},${Math.round(y)}`;
}

function isPointOnOrthogonalSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): boolean {
  const rx = Math.round(px);
  const ry = Math.round(py);
  const ax = Math.round(x1);
  const ay = Math.round(y1);
  const bx = Math.round(x2);
  const by = Math.round(y2);
  if (ax === bx && rx === ax) {
    return ry >= Math.min(ay, by) && ry <= Math.max(ay, by);
  }
  if (ay === by && ry === ay) {
    return rx >= Math.min(ax, bx) && rx <= Math.max(ax, bx);
  }
  return false;
}

interface RawRecord {
  type: string;
  id: string;
  payload: Record<string, any>;
}

export interface ExtractedRawTopology {
  wires: Array<{ x1: number; y1: number; x2: number; y2: number; net?: string }>;
  labels: Array<{ net: string; x: number; y: number; rotation: number }>;
}

export function extractRawWiresAndLabelsFromEsch2(esch2Content: string): ExtractedRawTopology {
  const lines = esch2Content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const sections: Array<{ head: Record<string, any>; records: RawRecord[] }> = [];
  for (const line of lines) {
    const sepIdx = line.indexOf('||');
    if (sepIdx < 0) continue;
    try {
      const shell = JSON.parse(line.slice(0, sepIdx)) as { type: string; id: string };
      const payload = JSON.parse(line.slice(sepIdx + 2).replace(/\|$/, '')) as Record<string, any>;
      if (shell.type === 'DOCHEAD') sections.push({ head: payload, records: [] });
      else if (sections.length > 0) sections[sections.length - 1].records.push({ type: shell.type, id: shell.id, payload });
    } catch {
      // ignore
    }
  }
  const schPages = sections.filter((s) => s.head.docType === 'SCH_PAGE');
  const schPage =
    schPages
      .filter((p) => p.records.filter((r) => r.type === 'COMPONENT').length > 1)
      .sort((a, b) => Number(b.head.updateTime ?? 0) - Number(a.head.updateTime ?? 0))[0] ??
    schPages[schPages.length - 1];
  if (!schPage) return { wires: [], labels: [] };

  const wireIds = new Set<string>();
  const rawSegs: Array<{ wireId: string; x1: number; y1: number; x2: number; y2: number }> = [];
  for (const r of schPage.records) {
    if (r.type === 'WIRE') wireIds.add(r.id);
    else if (r.type === 'LINE' && typeof r.payload.startX === 'number') {
      rawSegs.push({
        wireId: String(r.payload.lineGroup ?? r.id),
        x1: r.payload.startX,
        y1: -r.payload.startY,
        x2: r.payload.endX,
        y2: -r.payload.endY,
      });
    }
  }
  const netByWire = new Map<string, string>();
  const labels: ExtractedRawTopology['labels'] = [];
  for (const r of schPage.records) {
    if (r.type === 'ATTR' && r.payload.parentId && wireIds.has(String(r.payload.parentId)) && /^NET$/i.test(String(r.payload.key ?? '')) && r.payload.value) {
      const net = String(r.payload.value);
      netByWire.set(String(r.payload.parentId), net);
      labels.push({
        net,
        x: Number(r.payload.x ?? 0),
        y: -Number(r.payload.y ?? 0),
        rotation: Number(r.payload.rotation ?? 0),
      });
    }
  }
  return {
    wires: rawSegs.map((s) => ({ x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, net: netByWire.get(s.wireId) })),
    labels,
  };
}

/**
 * Parses a JLCEDA Pro v4.1.x `.esch2` / `.epru` multi-document DOCHEAD stream into a `SchematicGraph`.
 * Accurately handles JLCEDA Pro's internal Y-axis sign convention (`apiY = -eschY`),
 * `partId`-indexed `SYMBOL` `PIN` definitions, `DEVICE` `META` attributes, `WIRE`/`LINE` groups,
 * `Global Net Name` NetFlags, and `WIRE`-parented `NET` NetLabels.
 */
export function parseEsch2ToSchematicGraph(
  esch2Content: string,
  meta: { projectName: string; projectPath?: string; schematicName?: string; pageName?: string }
): SchematicGraph {
  const lines = esch2Content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const sections: Array<{ head: Record<string, any>; records: RawRecord[] }> = [];

  for (const line of lines) {
    const sepIdx = line.indexOf('||');
    if (sepIdx < 0) continue;
    const shellStr = line.slice(0, sepIdx);
    const bodyStr = line.slice(sepIdx + 2).replace(/\|$/, '');
    try {
      const shell = JSON.parse(shellStr) as { type: string; id: string };
      const payload = JSON.parse(bodyStr) as Record<string, any>;
      if (shell.type === 'DOCHEAD') {
        sections.push({ head: payload, records: [] });
      } else if (sections.length > 0) {
        sections[sections.length - 1].records.push({
          type: shell.type,
          id: shell.id,
          payload,
        });
      }
    } catch {
      // Skip unparseable line
    }
  }

  // Index SYMBOL pins by both `partId` (e.g. "0603WAF5101T5E.1") and symbol `uuid`
  const pinsByPartOrSym = new Map<
    string,
    Array<{ pinNumber: string; pinName: string; relX: number; relY: number }>
  >();

  for (const sec of sections) {
    if (sec.head.docType !== 'SYMBOL') continue;
    const symUuid = String(sec.head.uuid ?? '');
    const pinMap = new Map<
      string,
      { partId: string; pinNumber: string; pinName: string; relX: number; relY: number }
    >();

    for (const r of sec.records) {
      if (r.type === 'PIN') {
        pinMap.set(r.id, {
          partId: String(r.payload.partId ?? ''),
          pinNumber: String(r.payload.number ?? r.payload.pinNumber ?? '1'),
          pinName: String(r.payload.name ?? r.payload.pinName ?? r.payload.number ?? '1'),
          // Note: inside SYMBOL definitions, x/y are in standard local coordinates (e.g. x=20,y=0; x=0,y=-10 for GND)
          relX: Number(r.payload.x ?? 0),
          relY: -Number(r.payload.y ?? 0),
        });
      } else if (r.type === 'ATTR' && r.payload.parentId && pinMap.has(String(r.payload.parentId))) {
        const entry = pinMap.get(String(r.payload.parentId))!;
        const k = String(r.payload.key ?? '');
        const v = String(r.payload.value ?? '');
        if (/^(Pin Number|NUMBER)$/i.test(k) && v) entry.pinNumber = v;
        if (/^(Pin Name|NAME)$/i.test(k) && v) entry.pinName = v;
      }
    }

    const allPins = Array.from(pinMap.values());
    if (symUuid) {
      pinsByPartOrSym.set(symUuid, allPins);
    }
    const byPart = new Map<string, typeof allPins>();
    for (const p of allPins) {
      if (!p.partId) continue;
      if (!byPart.has(p.partId)) byPart.set(p.partId, []);
      byPart.get(p.partId)!.push(p);
    }
    for (const [pid, list] of byPart.entries()) {
      pinsByPartOrSym.set(pid, list);
    }
  }

  // Index DEVICE metadata by device `uuid`
  const deviceMetaByUuid = new Map<string, { title: string; attributes: Record<string, string> }>();
  for (const sec of sections) {
    if (sec.head.docType !== 'DEVICE') continue;
    const devUuid = String(sec.head.uuid ?? '');
    const metaRec = sec.records.find((r) => r.type === 'META');
    if (devUuid && metaRec) {
      const attrs: Record<string, string> = {};
      if (metaRec.payload.attributes && typeof metaRec.payload.attributes === 'object') {
        for (const [k, v] of Object.entries(metaRec.payload.attributes)) {
          if (typeof v === 'string') attrs[k] = v;
        }
      }
      deviceMetaByUuid.set(devUuid, {
        title: String(metaRec.payload.title ?? ''),
        attributes: attrs,
      });
    }
  }

  // Collect all populated SCH_PAGE sections (deduplicating repeated UUIDs by latest updateTime)
  const schPages = sections.filter((s) => s.head.docType === 'SCH_PAGE');
  if (schPages.length === 0) {
    throw new GuardInputError('EMPTY_SCHEMATIC', '原理图源码流中未找到 SCH_PAGE 图页数据段。');
  }
  const latestByUuid = new Map<string, (typeof schPages)[number]>();
  for (let i = 0; i < schPages.length; i++) {
    const p = schPages[i];
    const key = String(p.head.uuid ?? `page-${i}`);
    const prev = latestByUuid.get(key);
    if (!prev || Number(p.head.updateTime ?? 0) >= Number(prev.head.updateTime ?? 0)) {
      latestByUuid.set(key, p);
    }
  }
  const uniquePages = Array.from(latestByUuid.values());
  const populatedPages = uniquePages.filter((p) => p.records.filter((r) => r.type === 'COMPONENT').length > 1);
  const pagesToParse = populatedPages.length > 0 ? populatedPages : [uniquePages[uniquePages.length - 1]];

  const parsedPageGraphs: SchematicGraph[] = [];
  for (const schPage of pagesToParse) {
    const pageGraph = parseSingleSchPageSection(schPage, pinsByPartOrSym, deviceMetaByUuid, meta);
    if (pageGraph) parsedPageGraphs.push(pageGraph);
  }
  if (parsedPageGraphs.length === 0) {
    throw new GuardInputError('EMPTY_SCHEMATIC', `原理图 ${meta.projectName} 中未放置任何有效电子元器件。`);
  }
  return mergeSchematicGraphs(parsedPageGraphs, {
    projectName: meta.projectName,
    projectPath: meta.projectPath,
  });
}

function parseSingleSchPageSection(
  schPage: { head: Record<string, any>; records: RawRecord[] },
  pinsByPartOrSym: Map<string, Array<{ pinNumber: string; pinName: string; relX: number; relY: number }>>,
  deviceMetaByUuid: Map<string, { title: string; attributes: Record<string, string> }>,
  meta: { projectName: string; projectPath?: string; schematicName?: string; pageName?: string }
): SchematicGraph | null {
  const metaRec = schPage.records.find((r) => r.type === 'META');
  const resolvedPageName = String(metaRec?.payload?.title ?? meta.pageName ?? 'P1');

  const compRawMap = new Map<string, RawRecord>();
  const compAttrs = new Map<string, Record<string, string>>();
  const wireIds = new Set<string>();
  const wireLineSegments: Array<{ wireId: string; x1: number; y1: number; x2: number; y2: number }> = [];
  const wireNetAttrs: Array<{ attrId: string; wireId: string; net: string; x: number; y: number; rotation: number }> = [];

  for (const r of schPage.records) {
    if (r.type === 'COMPONENT') {
      compRawMap.set(r.id, r);
      if (!compAttrs.has(r.id)) compAttrs.set(r.id, {});
    } else if (r.type === 'WIRE') {
      wireIds.add(r.id);
    } else if (r.type === 'LINE') {
      if (
        typeof r.payload.startX === 'number' &&
        typeof r.payload.startY === 'number' &&
        typeof r.payload.endX === 'number' &&
        typeof r.payload.endY === 'number'
      ) {
        wireLineSegments.push({
          wireId: String(r.payload.lineGroup ?? r.id),
          x1: r.payload.startX,
          y1: -r.payload.startY,
          x2: r.payload.endX,
          y2: -r.payload.endY,
        });
      }
    }
  }

  for (const r of schPage.records) {
    if (r.type !== 'ATTR') continue;
    const parentId = r.payload.parentId ? String(r.payload.parentId) : '';
    const key = String(r.payload.key ?? '');
    if (r.payload.value === null || r.payload.value === undefined) continue;
    const val = String(r.payload.value);

    if (parentId && compRawMap.has(parentId) && key && val !== '') {
      compAttrs.get(parentId)![key] = val;
    } else if (parentId && wireIds.has(parentId) && /^NET$/i.test(key) && val !== '') {
      wireNetAttrs.push({
        attrId: r.id,
        wireId: parentId,
        net: val,
        x: Number(r.payload.x ?? 0),
        y: -Number(r.payload.y ?? 0),
        rotation: Number(r.payload.rotation ?? 0),
      });
    }
  }

  function transformPinToApiSpace(
    anchorX: number,
    anchorY: number,
    rotDeg: number,
    mirror: boolean,
    relX: number,
    relY: number
  ): { x: number; y: number } {
    const mx = mirror ? -relX : relX;
    const my = relY;
    const rad = ((rotDeg % 360) * Math.PI) / 180;
    const cos = Math.round(Math.cos(rad));
    const sin = Math.round(Math.sin(rad));
    return {
      x: Math.round(anchorX + mx * cos - my * sin),
      y: Math.round(anchorY + mx * sin + my * cos),
    };
  }

  const uf = new PointUnionFind();
  const pointExplicitNets = new Map<string, string>();
  const wireFirstPoint = new Map<string, string>();

  for (const seg of wireLineSegments) {
    const k1 = ptKey(seg.x1, seg.y1);
    const k2 = ptKey(seg.x2, seg.y2);
    uf.union(k1, k2);
    if (wireFirstPoint.has(seg.wireId)) {
      uf.union(wireFirstPoint.get(seg.wireId)!, k1);
    } else {
      wireFirstPoint.set(seg.wireId, k1);
    }
  }

  const netLabels: NetLabelNode[] = [];
  for (const wn of wireNetAttrs) {
    netLabels.push({
      primitiveId: wn.attrId,
      net: wn.net,
      x: wn.x,
      y: wn.y,
      rotation: wn.rotation,
      pageName: resolvedPageName,
    });
    const anchorKey = wireFirstPoint.get(wn.wireId);
    if (anchorKey) {
      pointExplicitNets.set(anchorKey, wn.net);
    }
  }

  const components: SchematicComponentNode[] = [];

  for (const [compId, raw] of compRawMap.entries()) {
    const pageAttrs = compAttrs.get(compId) ?? {};
    const partId = String(raw.payload.partId ?? '');

    let devUuid = pageAttrs['Device'] ?? '';
    if (!devUuid && typeof raw.payload.attrs?.DeviceName === 'string') {
      try {
        const parsedDn = JSON.parse(raw.payload.attrs.DeviceName);
        if (parsedDn?.uuid) devUuid = String(parsedDn.uuid);
      } catch {
        // Ignore non-JSON DeviceName
      }
    }
    const devMeta = devUuid ? deviceMetaByUuid.get(devUuid) : undefined;
    const mergedProps: Record<string, string> = {
      ...(devMeta?.attributes ?? {}),
      ...pageAttrs,
    };

    if (devMeta?.title === 'Sheet-Symbol_A4' || mergedProps['Page Size'] === 'A4') {
      continue;
    }

    const cx = Number(raw.payload.x ?? 0);
    const cy = -Number(raw.payload.y ?? 0);
    const rot = Number(raw.payload.rotation ?? 0);
    const mirror = Boolean(raw.payload.isMirror ?? false);

    const symUuid = mergedProps['Symbol'] ?? '';
    const symPinDefs = pinsByPartOrSym.get(partId) ?? pinsByPartOrSym.get(symUuid) ?? [];

    const globalNetName = pageAttrs['Global Net Name'] ?? '';
    if (globalNetName) {
      const flagPins = symPinDefs.length > 0 ? symPinDefs : [{ pinNumber: '1', pinName: '1', relX: 0, relY: 0 }];
      for (const fp of flagPins) {
        const wp = transformPinToApiSpace(cx, cy, rot, mirror, fp.relX, fp.relY);
        const pk = ptKey(wp.x, wp.y);
        pointExplicitNets.set(pk, globalNetName);
        for (const seg of wireLineSegments) {
          if (isPointOnOrthogonalSegment(wp.x, wp.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
            uf.union(pk, ptKey(seg.x1, seg.y1));
          }
        }
      }
      continue;
    }

    const designator = pageAttrs['Designator'] ?? '';
    if (!designator) continue;

    const pins: PinConnection[] = symPinDefs.map((pd) => {
      const wp = transformPinToApiSpace(cx, cy, rot, mirror, pd.relX, pd.relY);
      const pk = ptKey(wp.x, wp.y);
      for (const seg of wireLineSegments) {
        if (isPointOnOrthogonalSegment(wp.x, wp.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
          uf.union(pk, ptKey(seg.x1, seg.y1));
        }
      }
      return {
        pinNumber: pd.pinNumber,
        pinName: pd.pinName,
        netName: null,
        x: wp.x,
        y: wp.y,
      };
    });

    const resolvedName =
      devMeta?.title ||
      mergedProps['Manufacturer Part'] ||
      mergedProps['LCSC Part Name'] ||
      partId.replace(/\.\d+$/, '') ||
      designator;
    const rawVal = mergedProps['Value'] ?? '';
    const resolvedVal = rawVal && rawVal !== '={Value}' ? rawVal : resolvedName;

    components.push({
      primitiveId: compId,
      designator,
      name: resolvedName,
      value: resolvedVal,
      footprint: mergedProps['Supplier Footprint'] ?? '',
      lcscId: mergedProps['Supplier Part'],
      manufacturerPart: mergedProps['Manufacturer Part'],
      x: cx,
      y: cy,
      rotation: rot,
      mirror,
      pageName: resolvedPageName,
      properties: mergedProps,
      pins,
    });
  }

  // Union identical named nets across the page (e.g. two NetFlags both named "GND" or two NetLabels both named "UART_TX")
  const firstRootByNetName = new Map<string, string>();
  for (const [pk, netName] of pointExplicitNets.entries()) {
    const r = uf.find(pk);
    if (firstRootByNetName.has(netName)) {
      uf.union(firstRootByNetName.get(netName)!, r);
    } else {
      firstRootByNetName.set(netName, r);
    }
  }

  const rootToNetName = new Map<string, string>();
  for (const [pk, netName] of pointExplicitNets.entries()) {
    const r = uf.find(pk);
    const prev = rootToNetName.get(r);
    if (!prev || /^(GND|AGND|VBUS|12V|24V|5V|3V3|VBAT)$/i.test(netName)) {
      rootToNetName.set(r, netName);
    }
  }

  const rootPinTouchCount = new Map<string, number>();
  for (const c of components) {
    for (const p of c.pins) {
      const r = uf.find(ptKey(p.x, p.y));
      rootPinTouchCount.set(r, (rootPinTouchCount.get(r) ?? 0) + 1);
    }
  }

  let autoNetSeq = 1;
  const nets: SchematicGraph['nets'] = {};

  for (const c of components) {
    for (const p of c.pins) {
      const r = uf.find(ptKey(p.x, p.y));
      let assigned = rootToNetName.get(r) ?? null;
      if (!assigned && (rootPinTouchCount.get(r) ?? 0) >= 2) {
        assigned = `$AUTO_NET_${autoNetSeq++}`;
        rootToNetName.set(r, assigned);
      }
      p.netName = assigned;
      if (assigned) {
        if (!nets[assigned]) nets[assigned] = [];
        nets[assigned].push({
          designator: c.designator,
          primitiveId: c.primitiveId,
          pinNumber: p.pinNumber,
          pinName: p.pinName,
        });
      }
    }
  }

  if (components.length === 0) {
    return null;
  }

  const graph: SchematicGraph = {
    projectUuid: String(schPage.head.uuid ?? 'local-eprj3'),
    projectName: meta.projectName,
    projectPath: meta.projectPath,
    schematicName: meta.schematicName ?? 'Schematic1',
    pageName: resolvedPageName,
    pageNames: [resolvedPageName],
    extractedAt: new Date().toISOString(),
    extractionMode: 'eprj3-source',
    components,
    netLabels,
    nets,
    powerRails: {},
  };
  graph.powerRails = inferPowerTree(graph);
  return graph;
}

/**
 * Merges multiple schematic page graphs into one unified project-level graph.
 * Named nets (NetLabels and Global Net Flags) are unified across pages, while
 * unnamed local `$AUTO_NET_*` nets stay page-scoped so separate sheets never short.
 */
export function mergeSchematicGraphs(
  pageGraphs: SchematicGraph[],
  meta: { projectName: string; projectPath?: string }
): SchematicGraph {
  if (pageGraphs.length === 0) {
    throw new GuardInputError('EMPTY_SCHEMATIC', `原理图 ${meta.projectName} 中未放置任何有效电子元器件。`);
  }
  if (pageGraphs.length === 1) {
    const single = pageGraphs[0];
    return {
      ...single,
      pageNames: single.pageNames ?? [single.pageName],
    };
  }

  const components: SchematicComponentNode[] = [];
  const netLabels: NetLabelNode[] = [];
  const nets: SchematicGraph['nets'] = {};
  const pageNames: string[] = [];
  const seenCompIds = new Set<string>();

  for (let pageIdx = 0; pageIdx < pageGraphs.length; pageIdx++) {
    const g = pageGraphs[pageIdx];
    const pName = g.pageName || `P${pageIdx + 1}`;
    pageNames.push(pName);

    const remapNet = (net: string | null): string | null => {
      if (!net) return null;
      if (net.startsWith('$AUTO_NET_')) {
        return `$P${pageIdx + 1}_${net.slice(1)}`;
      }
      return net;
    };

    for (const comp of g.components) {
      let pid = comp.primitiveId;
      if (seenCompIds.has(pid)) {
        pid = `${pName}:${pid}`;
      }
      seenCompIds.add(pid);

      const remappedPins = comp.pins.map((p) => ({
        ...p,
        netName: remapNet(p.netName),
      }));

      components.push({
        ...comp,
        primitiveId: pid,
        pageName: comp.pageName ?? pName,
        pins: remappedPins,
      });

      for (const p of remappedPins) {
        if (!p.netName) continue;
        if (!nets[p.netName]) nets[p.netName] = [];
        nets[p.netName].push({
          designator: comp.designator,
          primitiveId: pid,
          pinNumber: p.pinNumber,
          pinName: p.pinName,
        });
      }
    }

    for (const lbl of g.netLabels) {
      netLabels.push({
        ...lbl,
        pageName: lbl.pageName ?? pName,
      });
    }
  }

  const merged: SchematicGraph = {
    projectUuid: pageGraphs[0].projectUuid,
    projectName: meta.projectName,
    projectPath: meta.projectPath ?? pageGraphs[0].projectPath,
    schematicName: pageGraphs[0].schematicName,
    pageName: `${pageNames.join(', ')} (${pageNames.length} 页)`,
    pageNames,
    extractedAt: new Date().toISOString(),
    extractionMode: pageGraphs[0].extractionMode,
    components,
    netLabels,
    nets,
    powerRails: {},
  };
  merged.powerRails = inferPowerTree(merged);
  return merged;
}

/**
 * Extracts `SchematicGraph` from `.eprj3` / `.esch2` (merging all schematic pages in the project),
 * optionally enriching component bounding boxes and native DRC status via an isolated headless
 * `lceda-pro` session when `.epro2` or live session is present.
 */
export async function extractSchematicGraph(
  targetPath: string,
  client: DetectedEdaClient,
  options: { preferLiveCli?: boolean } = { preferLiveCli: true }
): Promise<{ graph: SchematicGraph; esch2Path: string; epro2Path?: string; esch2Content: string }> {
  const { esch2Path, esch2Paths, epro2Path, projectName } = resolveTargetFiles(targetPath);
  const esch2Content = readFileSync(esch2Path, 'utf8');

  const pageGraphs: SchematicGraph[] = [];
  for (const filePath of esch2Paths) {
    const content = filePath === esch2Path ? esch2Content : readFileSync(filePath, 'utf8');
    const fallbackPageName = path.basename(filePath, path.extname(filePath));
    try {
      const g = parseEsch2ToSchematicGraph(content, {
        projectName,
        projectPath: path.resolve(targetPath),
        pageName: fallbackPageName,
      });
      pageGraphs.push(g);
    } catch (err) {
      if (err instanceof GuardInputError && err.code === 'EMPTY_SCHEMATIC' && esch2Paths.length > 1) {
        continue;
      }
      throw err;
    }
  }

  const graph = mergeSchematicGraphs(pageGraphs, {
    projectName,
    projectPath: path.resolve(targetPath),
  });

  if (!options.preferLiveCli || !client.ok || !client.doctor?.connected || !epro2Path) {
    return { graph, esch2Path, epro2Path, esch2Content };
  }

  const epro2B64 = readFileSync(epro2Path).toString('base64');
  const sessionMgr = new EdaCliSessionManager(client);

  try {
    const liveEnrichment = await sessionMgr.withIsolatedSession({ headless: true }, async (sid) => {
      const code = [
        "await new Promise(r => setTimeout(r, 1400));",
        "const bin = Uint8Array.from(atob(__CLI__.args.epro2B64), c => c.charCodeAt(0));",
        "const file = new File([bin], 'audit_import.epro2', { type: 'application/octet-stream' });",
        "const impName = 'lceda-guard-audit-' + Date.now();",
        "const brief = await eda.sys_FileManager.importProjectByProjectFile(file, undefined, undefined, { operation: 'New Project', newProjectOwnerTeamUuid: undefined, newProjectName: impName, newProjectFriendlyName: impName });",
        "const uuid = brief && brief.uuid;",
        "if (!uuid) throw new Error('导入工程至审查沙箱失败');",
        "try {",
        "  await new Promise(r => setTimeout(r, 1000));",
        "  await eda.dmt_Project.openProject(uuid);",
        "  await eda.dmt_Project.waitForReady();",
        "  const schInfos = await eda.dmt_Schematic.getAllSchematicsInfo();",
        "  const sch = schInfos[schInfos.length - 1];",
        "  const pageUuid = sch.page[0].uuid;",
        "  const ctx = { projectId: uuid, schematicName: sch.name, pageName: sch.page[0].name };",
        "  const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);",
        "  await eda.dmt_EditorControl.waitForDocumentReady(tabId);",
        "  await eda.sch_Document.waitForAllDocsConsistent();",
        "  const drcVerbose = await eda.sch_Drc.check(true, false, true);",
        "  const allIds = await eda.sch_PrimitiveComponent.getAllPrimitiveId();",
        "  const compBoxes = [];",
        "  for (const cid of allIds) {",
        "    const cg = await eda.sch_SourcePrimitiveComponent.get({ ...ctx, primitiveId: cid });",
        "    const pg = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: cid });",
        "    if (cg && cg.ok && cg.value && cg.value.designator && pg && pg.ok && pg.value && pg.value[0]) {",
        "      compBoxes.push({ designator: cg.value.designator, primitiveId: cid, pins: pg.value });",
        "    }",
        "  }",
        "  return { drcCount: drcVerbose.length, drcViolations: drcVerbose.map(v => v.rule + '(' + v.type + ')'), compBoxes };",
        "} finally {",
        "  try { await eda.dmt_Project.deleteProject(uuid); } catch (_) {}",
        "}"
      ].join('\n');

      return await sessionMgr.invokeCode<{
        drcCount: number;
        drcViolations: string[];
        compBoxes: Array<{
          designator: string;
          primitiveId: string;
          pins: Array<{
            pinNumber: string;
            pinName: string;
            x: number;
            y: number;
            side?: string;
            bodyBBox?: { minX: number; minY: number; maxX: number; maxY: number };
          }>;
        }>;
      }>(sid, code, { epro2B64 }, 90000);
    });

    for (const box of liveEnrichment.compBoxes) {
      const node = graph.components.find((c) => c.designator === box.designator);
      if (!node) continue;
      const bb = box.pins[0]?.bodyBBox;
      if (bb) {
        node.bbox = {
          x: bb.minX,
          y: bb.minY,
          width: bb.maxX - bb.minX,
          height: bb.maxY - bb.minY,
        };
      }
    }
    graph.extractionMode = 'cli-live';
    graph.nativeDrcViolationCount = liveEnrichment.drcCount;
    graph.nativeDrcViolations = liveEnrichment.drcViolations;
  } catch {
    // Keep high-precision `.esch2` parsed graph if sandbox import isn't supported in a specific run mode
  }

  return { graph, esch2Path, epro2Path, esch2Content };
}
