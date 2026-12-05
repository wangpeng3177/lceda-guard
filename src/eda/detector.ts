import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DetectedEdaClient {
  ok: boolean;
  distribution: 'lceda-pro' | 'easyeda-pro' | 'unknown';
  product: string;
  executable: string;
  installDir: string;
  version: string;
  buildId: string;
  cliCapable: boolean;
  doctor?: {
    connected: boolean;
    endpoint: string | null;
    bridgeVersion: string | null;
    versionMatch: boolean | null;
  };
  runMode?: 'ONLINE' | 'HALF_OFFLINE' | 'OFFLINE' | 'UNKNOWN';
  error?: string;
}

export interface CliEnvelope<T = unknown> {
  ok: boolean;
  value?: T;
  logs?: unknown[];
  durationMs?: number;
  error?: {
    code: string;
    message: string;
    cause?: unknown;
  };
}

function normalizeSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

function parseVersionTuple(ver: string): number[] {
  const matches = ver.match(/\d+/g);
  if (!matches) return [0, 0, 0];
  return matches.slice(0, 4).map((n) => Number.parseInt(n, 10));
}

export function isVersionAtLeast(ver: string, minTuple: [number, number, number]): boolean {
  const actual = parseVersionTuple(ver);
  for (let i = 0; i < 3; i++) {
    const a = actual[i] ?? 0;
    const b = minTuple[i];
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

async function queryWindowsRegistryCandidates(): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const found: string[] = [];
  const regRoots = [
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];

  for (const root of regRoots) {
    try {
      const { stdout } = await execFileAsync('reg.exe', ['query', root, '/s', '/v', 'InstallLocation'], {
        windowsHide: true,
        timeout: 5000,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/InstallLocation\s+REG_SZ\s+(.+)$/i);
        if (m?.[1]) {
          const dir = m[1].trim().replace(/^"|"$/g, '');
          if (/lceda-pro|easyeda-pro/i.test(dir)) {
            found.push(path.join(dir, 'lceda-pro.exe'));
            found.push(path.join(dir, 'easyeda-pro.exe'));
          }
        }
      }
    } catch {
      // Ignore missing registry hive
    }
  }
  return found;
}

function collectStaticCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env.LCEDA_PRO_BIN) {
    candidates.push(process.env.LCEDA_PRO_BIN.trim());
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? '';
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const drives = ['C:', 'D:', 'E:', 'F:'];

    for (const base of [pf, pf86, path.join(localAppData, 'Programs')]) {
      if (!base) continue;
      candidates.push(path.join(base, 'lceda-pro', 'lceda-pro.exe'));
      candidates.push(path.join(base, 'easyeda-pro', 'easyeda-pro.exe'));
    }
    for (const d of drives) {
      candidates.push(`${d}\\lceda-pro\\lceda-pro.exe`);
      candidates.push(`${d}\\Program Files\\lceda-pro\\lceda-pro.exe`);
      candidates.push(`${d}\\CPH\\CPHAPP\\lceda-pro\\lceda-pro.exe`);
      candidates.push(`${d}\\Software\\lceda-pro\\lceda-pro.exe`);
      candidates.push(`${d}\\App\\lceda-pro\\lceda-pro.exe`);
      candidates.push(`${d}\\easyeda-pro\\easyeda-pro.exe`);
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/JLCEDA Pro.app/Contents/MacOS/lceda-pro');
    candidates.push('/Applications/EasyEDA Pro.app/Contents/MacOS/easyeda-pro');
  } else {
    candidates.push('/opt/lceda-pro/lceda-pro');
    candidates.push('/opt/easyeda-pro/easyeda-pro');
    candidates.push('/usr/local/bin/lceda-pro');
    candidates.push('/usr/local/bin/easyeda-pro');
  }

  return candidates;
}

export async function runRawCliCommand<T = unknown>(
  executable: string,
  args: string[],
  timeoutMs = 30000
): Promise<{ rawStdout: string; envelope: CliEnvelope<T> | null }> {
  let stdout = '';
  let stderr = '';
  try {
    const res = await execFileAsync(executable, args, {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      cwd: path.dirname(executable),
    });
    stdout = res.stdout ?? '';
    stderr = res.stderr ?? '';
  } catch (err: any) {
    stdout = typeof err?.stdout === 'string' ? err.stdout : '';
    stderr = typeof err?.stderr === 'string' ? err.stderr : '';
    if (!stdout && !stderr) {
      throw err;
    }
  }

  const combined = `${stdout}\n${stderr}`.trim();
  const lines = combined.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line) as CliEnvelope<T>;
        if (typeof parsed.ok === 'boolean') {
          return { rawStdout: combined, envelope: parsed };
        }
      } catch {
        // Keep scanning earlier lines
      }
    }
  }
  return { rawStdout: combined, envelope: null };
}

export async function detectEdaClient(options: { probeBridge?: boolean } = { probeBridge: true }): Promise<DetectedEdaClient> {
  const regCandidates = await queryWindowsRegistryCandidates();
  const allRaw = [...(process.env.LCEDA_PRO_BIN ? [process.env.LCEDA_PRO_BIN] : []), ...regCandidates, ...collectStaticCandidates()];
  const uniquePaths = Array.from(
    new Set(
      allRaw
        .map((p) => p.trim().replace(/^"|"$/g, ''))
        .filter((p) => p && existsSync(p))
        .map((p) => path.resolve(p))
    )
  );

  if (uniquePaths.length === 0) {
    return {
      ok: false,
      distribution: 'unknown',
      product: 'JLCEDA Pro / EasyEDA Pro',
      executable: '',
      installDir: '',
      version: '',
      buildId: '',
      cliCapable: false,
      error: '未检测到嘉立创EDA专业版客户端，请安装 v4.1.70+ 桌面专业版或通过环境变量 LCEDA_PRO_BIN 指定路径。',
    };
  }

  const probedList: DetectedEdaClient[] = [];

  for (const exe of uniquePaths) {
    const installDir = normalizeSlash(path.dirname(exe));
    const leaf = path.basename(exe, path.extname(exe)).toLowerCase();
    const distribution: 'lceda-pro' | 'easyeda-pro' = leaf === 'easyeda-pro' ? 'easyeda-pro' : 'lceda-pro';
    const versionFile = path.join(path.dirname(exe), 'version');
    const buildId = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').split(/\r?\n/)[0].trim() : '';

    try {
      const { stdout } = await execFileAsync(exe, ['--help'], {
        windowsHide: true,
        timeout: 12000,
        cwd: path.dirname(exe),
      });
      const firstLine = stdout.split(/\r?\n/).find((l) => /JLCEDA Pro|EasyEDA Pro/i.test(l)) ?? '';
      const verMatch = firstLine.match(/(\d+\.\d+\.\d+(?:\.[0-9a-zA-Z_-]+)?)/);
      const version = verMatch?.[1] ?? '';
      const cliCapable = Boolean(version) && isVersionAtLeast(version, [4, 1, 70]);

      probedList.push({
        ok: cliCapable,
        distribution,
        product: distribution === 'lceda-pro' ? '嘉立创EDA专业版 (JLCEDA Pro)' : 'EasyEDA Pro',
        executable: normalizeSlash(exe),
        installDir,
        version,
        buildId,
        cliCapable,
      });
    } catch {
      // Legacy 3.x binaries may fail single-instance lock on --help; record as non-CLI-capable
      probedList.push({
        ok: false,
        distribution,
        product: distribution === 'lceda-pro' ? '嘉立创EDA专业版 (旧版)' : 'EasyEDA Pro (Legacy)',
        executable: normalizeSlash(exe),
        installDir,
        version: '3.x-legacy',
        buildId,
        cliCapable: false,
      });
    }
  }

  probedList.sort((a, b) => {
    if (a.cliCapable !== b.cliCapable) return a.cliCapable ? -1 : 1;
    const va = parseVersionTuple(a.version);
    const vb = parseVersionTuple(b.version);
    for (let i = 0; i < 4; i++) {
      if ((va[i] ?? 0) !== (vb[i] ?? 0)) return (vb[i] ?? 0) - (va[i] ?? 0);
    }
    return 0;
  });

  const best = probedList[0];
  if (!best.cliCapable) {
    return {
      ...best,
      ok: false,
      error: `已检测到客户端 (${best.executable})，但版本低于 v4.1.70，不支持内置 CLI API，请升级至最新版嘉立创EDA专业版。`,
    };
  }

  if (options.probeBridge) {
    try {
      const docRes = await runRawCliCommand<{
        endpoint: string | null;
        connected: boolean;
        bridgeVersion: string | null;
        versionMatch: boolean | null;
      }>(best.executable, ['doctor'], 10000);
      if (docRes.envelope?.ok && docRes.envelope.value) {
        best.doctor = {
          connected: Boolean(docRes.envelope.value.connected),
          endpoint: docRes.envelope.value.endpoint ?? null,
          bridgeVersion: docRes.envelope.value.bridgeVersion ?? null,
          versionMatch: docRes.envelope.value.versionMatch ?? null,
        };
      }
      const modeRes = await runRawCliCommand<{ mode: 'ONLINE' | 'HALF_OFFLINE' | 'OFFLINE' }>(
        best.executable,
        ['mode', 'query'],
        10000
      );
      if (modeRes.envelope?.ok && modeRes.envelope.value?.mode) {
        best.runMode = modeRes.envelope.value.mode;
      }
    } catch {
      best.runMode = 'UNKNOWN';
    }
  }

  return best;
}
