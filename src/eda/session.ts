import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CliEnvelope, DetectedEdaClient, runRawCliCommand } from './detector.js';

export interface EdaSessionInfo {
  sessionId: string;
  renderId?: number;
  headless: boolean;
  origin: 'cli' | 'user';
  path: string | null;
  title?: string | null;
  status?: string;
}

/**
 * Safe isolated CLI session wrapper.
 * Strictly honors EasyEDA CLI safety rules:
 * 1. Opens isolated `--headless true` sessions by default.
 * 2. Tracks sessions created by THIS instance and closes ONLY those with `--destroy`.
 * 3. NEVER closes or aborts `origin: "user"` windows.
 */
export class EdaCliSessionManager {
  private readonly executable: string;
  private readonly ownedSessions = new Set<string>();
  private readonly tempCodeDir: string;

  constructor(client: Pick<DetectedEdaClient, 'executable'>) {
    this.executable = client.executable;
    this.tempCodeDir = path.join(os.tmpdir(), 'lceda-guard-invoke');
    mkdirSync(this.tempCodeDir, { recursive: true });
  }

  async listSessions(): Promise<EdaSessionInfo[]> {
    const { envelope } = await runRawCliCommand<EdaSessionInfo[]>(this.executable, ['session', 'list'], 15000);
    if (!envelope?.ok || !Array.isArray(envelope.value)) {
      throw new Error(`无法读取会话列表: ${envelope?.error?.message ?? '未知 CLI 响应'}`);
    }
    return envelope.value;
  }

  async openIsolatedSession(options: { projectPath?: string; headless?: boolean } = {}): Promise<string> {
    const headless = options.headless ?? true;
    const args = ['open', '--headless', String(headless)];
    if (options.projectPath) {
      args.push('--path', options.projectPath.replace(/\\/g, '/'));
    }

    const { envelope, rawStdout } = await runRawCliCommand<{ sessionId: string }>(this.executable, args, 30000);
    if (!envelope?.ok || !envelope.value?.sessionId) {
      throw new Error(`创建无头 CLI 会话失败: ${envelope?.error?.message ?? rawStdout}`);
    }

    const sid = envelope.value.sessionId;
    this.ownedSessions.add(sid);
    return sid;
  }

  async invokeCode<T = unknown>(
    sessionId: string,
    jsBody: string,
    argsObj?: Record<string, unknown>,
    timeoutMs = 60000
  ): Promise<T> {
    const tempFile = path.join(this.tempCodeDir, `invoke-${crypto.randomUUID()}.js`);
    const injectedHeader = `const __GUARD_ARGS__ = ${JSON.stringify(argsObj ?? {})};\n`;
    const bodyRewritten = jsBody.replace(/__CLI__\.args/g, '__GUARD_ARGS__');
    writeFileSync(tempFile, `${injectedHeader}${bodyRewritten}`, 'utf8');

    try {
      const cliArgs = [
        'invoke',
        '--session',
        sessionId,
        '--code-file',
        tempFile.replace(/\\/g, '/'),
        '--timeout',
        String(timeoutMs),
      ];

      const { envelope, rawStdout } = await runRawCliCommand<T>(this.executable, cliArgs, timeoutMs + 10000);
      if (!envelope) {
        throw new Error(`CLI invoke 未返回有效 JSON: ${rawStdout.slice(0, 400)}`);
      }
      if (!envelope.ok) {
        throw new Error(`[${envelope.error?.code ?? 'INVOKE_ERR'}] ${envelope.error?.message ?? '调用失败'}`);
      }
      return envelope.value as T;
    } finally {
      try {
        rmSync(tempFile, { force: true });
      } catch {
        // Ignore temp file cleanup error
      }
    }
  }

  async validateSourceStream(filePath: string): Promise<{
    ok: boolean;
    summary?: unknown;
    problems?: unknown[];
  }> {
    const normalized = filePath.replace(/\\/g, '/');
    const { envelope } = await runRawCliCommand<{
      ok: boolean;
      summary?: unknown;
      problems?: unknown[];
    }>(this.executable, ['format', 'validate', '--file', normalized], 25000);

    if (!envelope?.ok || !envelope.value) {
      return { ok: false, problems: [envelope?.error ?? 'format validate 调用失败'] };
    }
    return {
      ok: Boolean(envelope.value.ok),
      summary: envelope.value.summary,
      problems: envelope.value.problems,
    };
  }

  async closeSessionSafely(sessionId: string): Promise<void> {
    if (!this.ownedSessions.has(sessionId)) {
      return;
    }
    try {
      await runRawCliCommand<unknown>(
        this.executable,
        ['session', 'close', '--session', sessionId, '--destroy'],
        15000
      );
    } finally {
      this.ownedSessions.delete(sessionId);
    }
  }

  async closeAllOwnedSessions(): Promise<void> {
    for (const sid of Array.from(this.ownedSessions)) {
      await this.closeSessionSafely(sid);
    }
  }

  async withIsolatedSession<T>(
    options: { projectPath?: string; headless?: boolean },
    fn: (sessionId: string) => Promise<T>
  ): Promise<T> {
    const sid = await this.openIsolatedSession(options);
    try {
      return await fn(sid);
    } finally {
      await this.closeSessionSafely(sid);
    }
  }
}

export type { CliEnvelope };
