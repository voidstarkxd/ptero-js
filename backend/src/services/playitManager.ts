import { ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config/index';
import { logger } from '../utils/logger';

const execFileAsync = promisify(execFile);

export type PlayitStatusPhase = 'offline' | 'starting' | 'waiting_claim' | 'online' | 'error';

export interface PlayitServerTarget {
    id: number;
    uuid: string;
    uuidShort: string;
    name: string;
    primaryPort: number;
    minecraftStatus?: 'offline' | 'starting' | 'running' | 'stopping';
}

export interface PlayitStatusSnapshot {
    serverId: number;
    uuid: string;
    uuidShort: string;
    pm2AppName: string;
    runner: 'pm2' | 'managed';
    pm2Available: boolean;
    binaryInstalled: boolean;
    binaryPath: string | null;
    binaryVersion: string | null;
    status: PlayitStatusPhase;
    pid: number | null;
    uptimeMs: number;
    restarts: number;
    secretConfigured: boolean;
    claimUrl: string | null;
    tunnels: string[];
    tunnelCount: number;
    localTarget: string;
    localPort: number;
    localPortListening: boolean;
    minecraftStatus: 'offline' | 'starting' | 'running' | 'stopping';
    lastError: string | null;
    logs: string[];
}

export interface ParsedPlayitLogInfo {
    claimUrl: string | null;
    tunnels: string[];
    tunnelCount: number;
    phaseHint: 'waiting_claim' | 'connected' | 'error' | null;
    lastError: string | null;
}

export interface Pm2ProcessRecord {
    status: string;
    pid: number | null;
    uptimeMs: number;
    restarts: number;
}

const MAX_LOG_LINES = 160;
const PLAYIT_RELEASE_BASE = 'https://github.com/playit-cloud/playit-agent/releases/latest/download';

export function getPlayitPm2Name(uuidShort: string): string {
    const clean = String(uuidShort || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '')
        .slice(0, 24);
    return `ptero-playit-${clean || 'server'}`;
}

export function resolvePlayitAssetNames(arch: string = process.arch): {
    arch: string;
    daemonAsset: string;
    cliAsset: string;
    candidates: string[];
} {
    switch (arch) {
        case 'x64':
        case 'x86_64':
        case 'amd64':
            return {
                arch: 'amd64',
                daemonAsset: 'playit-linux-amd64',
                cliAsset: 'playit-cli-linux-amd64',
                candidates: ['playit-linux-amd64', 'playit-cli-linux-amd64'],
            };
        case 'arm64':
        case 'aarch64':
            return {
                arch: 'aarch64',
                daemonAsset: 'playit-linux-aarch64',
                cliAsset: 'playit-cli-linux-aarch64',
                candidates: ['playit-linux-aarch64', 'playit-cli-linux-aarch64'],
            };
        case 'arm':
        case 'armv7l':
        case 'armhf':
            return {
                arch: 'armv7',
                daemonAsset: 'playit-linux-armv7',
                cliAsset: 'playit-cli-linux-armv7',
                candidates: ['playit-linux-armv7', 'playit-cli-linux-armv7'],
            };
        case 'ia32':
        case 'i686':
            return {
                arch: 'i686',
                daemonAsset: 'playit-linux-i686',
                cliAsset: 'playit-cli-linux-i686',
                candidates: ['playit-linux-i686', 'playit-cli-linux-i686'],
            };
        default:
            throw new Error(`Unsupported CPU architecture for playit-agent: ${arch}`);
    }
}

export function sanitizePlayitSecret(raw: string): string | null {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;

    // Support pasting full `secret_key = "..."` TOML line or raw secret key
    const tomlMatch = trimmed.match(/secret_key\s*=\s*["']?([A-Za-z0-9_+/-]{16,256}=*)["']?/i);
    const candidate = (tomlMatch ? tomlMatch[1] : trimmed).replace(/^["'`]+|["'`]+$/g, '').trim();

    if (!/^[A-Za-z0-9_+/-]{16,256}=*$/.test(candidate)) {
        return null;
    }
    return candidate;
}

export function formatPlayitSecretToml(secretKey: string): string {
    return `secret_key = "${secretKey}"\n`;
}

export function hasPlayitSecretInToml(content: string): boolean {
    return /secret_key\s*=\s*["'][A-Za-z0-9_+/-]{16,256}=*["']/i.test(content);
}

export function stripAnsiCodes(input: string): string {
    return input
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\u001b\][^\u0007]*\u0007/g, '')
        .replace(/\r/g, '');
}

export function redactPlayitSecrets(line: string): string {
    return line
        .replace(/(secret_key\s*=\s*["']?)[A-Za-z0-9_+/-]{8,}=*(["']?)/gi, '$1[REDACTED]$2')
        .replace(/(--secret\s+)[A-Za-z0-9_+/-]{8,}=*/gi, '$1[REDACTED]');
}

export function parsePlayitLogs(lines: string[]): ParsedPlayitLogInfo {
    let claimUrl: string | null = null;
    let phaseHint: 'waiting_claim' | 'connected' | 'error' | null = null;
    let lastError: string | null = null;
    let tunnelCount = 0;
    const tunnelsSet = new Set<string>();

    const claimRegex = /https:\/\/playit\.gg\/claim\/[A-Za-z0-9_-]{4,64}/g;
    const tunnelRegex =
        /\b([a-z0-9][a-z0-9-]{1,62}\.(?:gl\.joinmc\.link|joinmc\.link|gl\.at\.ply\.gg|at\.ply\.gg|tun\.ply\.gg|ply\.gg)(?::\d{2,5})?)\b/gi;
    const tunnelCountRegex = /\btunnel_count=(\d+)\b/i;

    for (const rawLine of lines) {
        const line = stripAnsiCodes(rawLine).trim();
        if (!line) continue;

        const claimMatches = line.match(claimRegex);
        if (claimMatches && claimMatches.length > 0) {
            claimUrl = claimMatches[claimMatches.length - 1];
            phaseHint = 'waiting_claim';
        }

        const tcMatch = line.match(tunnelCountRegex);
        if (tcMatch) {
            tunnelCount = Number(tcMatch[1]) || 0;
        }

        let tm: RegExpExecArray | null;
        tunnelRegex.lastIndex = 0;
        while ((tm = tunnelRegex.exec(line)) !== null) {
            const host = tm[1].toLowerCase();
            if (!host.startsWith('control.') && !host.startsWith('api.') && !host.startsWith('ping.')) {
                tunnelsSet.add(host);
            }
        }

        const lower = line.toLowerCase();
        if (
            lower.includes('tunnel running') ||
            lower.includes('agent registered') ||
            lower.includes('connected to playit') ||
            lower.includes('playit connected') ||
            lower.includes('playit tunnel state updated') ||
            lower.includes('secret provisioned successfully') ||
            lower.includes('playit setup is complete') ||
            lower.includes('client registered') ||
            lower.includes('tunnel registered') ||
            lower.includes('setup completed') ||
            lower.includes('agent ready') ||
            tunnelsSet.size > 0
        ) {
            phaseHint = 'connected';
            if (
                lower.includes('tunnel running') ||
                lower.includes('agent registered') ||
                lower.includes('playit connected') ||
                lower.includes('playit tunnel state updated') ||
                lower.includes('secret provisioned successfully') ||
                lower.includes('playit setup is complete') ||
                lower.includes('setup completed') ||
                lower.includes('agent ready')
            ) {
                claimUrl = null;
            }
        } else if (
            lower.includes('open this link to finish setting up playit') ||
            lower.includes('waiting for frontend secret provisioning') ||
            lower.includes('visit link to setup') ||
            lower.includes('approve agent') ||
            lower.includes('waiting for claim')
        ) {
            if (phaseHint !== 'connected') {
                phaseHint = 'waiting_claim';
            }
        } else if (
            lower.includes('error:') ||
            lower.includes('failed to') ||
            lower.includes('invalid secret') ||
            lower.includes('invalidagentkey') ||
            lower.includes('configured agent secret is no longer valid') ||
            lower.includes('unauthorized')
        ) {
            lastError = redactPlayitSecrets(line).slice(0, 260);
            if (phaseHint === null) {
                phaseHint = 'error';
            }
        }
    }

    return {
        claimUrl,
        tunnels: Array.from(tunnelsSet),
        tunnelCount: Math.max(tunnelCount, tunnelsSet.size),
        phaseHint,
        lastError,
    };
}

export function checkLocalPortListening(port: number, host: string = '127.0.0.1', timeoutMs: number = 250): Promise<boolean> {
    return new Promise((resolve) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            resolve(false);
            return;
        }
        const socket = new net.Socket();
        let settled = false;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(ok);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
        socket.connect(port, host);
    });
}

export function parsePm2ProcessFromJlist(rawJson: string, appName: string): Pm2ProcessRecord | null {
    if (!rawJson) return null;
    const idx = rawJson.indexOf('[');
    if (idx === -1) return null;
    try {
        const parsed = JSON.parse(rawJson.slice(idx));
        if (!Array.isArray(parsed)) return null;
        const proc = parsed.find((item: any) => item && item.name === appName);
        if (!proc) return null;
        const status = String(proc.pm2_env?.status || 'stopped');
        const pid = typeof proc.pid === 'number' && proc.pid > 0 ? proc.pid : null;
        const pmUptime = Number(proc.pm2_env?.pm_uptime || 0);
        const uptimeMs = status === 'online' && pmUptime > 0 ? Math.max(0, Date.now() - pmUptime) : 0;
        const restarts = Number(proc.pm2_env?.restart_time || 0);
        return { status, pid, uptimeMs, restarts };
    } catch {
        return null;
    }
}

interface FallbackProcessEntry {
    child: ChildProcess;
    startedAt: number;
    logs: string[];
    stopping: boolean;
}

class PlayitManager {
    private playitStorageRoot: string;
    private runtimeBinDir: string;
    private fallbackProcs = new Map<string, FallbackProcessEntry>();
    private setupProcs = new Map<string, ChildProcess>();
    private installPromise: Promise<{ daemonPath: string; cliPath: string }> | null = null;

    constructor() {
        this.playitStorageRoot = path.resolve(config.paths.storageDir, 'playit');
        this.runtimeBinDir = path.resolve(config.rootDir, 'runtime', 'bin');
        fs.mkdirSync(this.playitStorageRoot, { recursive: true });
    }

    private resolveServerDir(uuid: string): string {
        const clean = String(uuid || '').trim();
        if (!/^[a-zA-Z0-9_-]{4,64}$/.test(clean)) {
            throw new Error('Invalid server identifier for Playit workspace');
        }
        const resolved = path.resolve(this.playitStorageRoot, clean);
        if (!resolved.startsWith(this.playitStorageRoot + path.sep)) {
            throw new Error('Playit workspace path escapes storage boundary');
        }
        fs.mkdirSync(resolved, { recursive: true });
        return resolved;
    }

    private getSecretPath(uuid: string): string {
        return path.join(this.resolveServerDir(uuid), 'playit.toml');
    }

    private getSocketPath(uuid: string): string {
        return path.join(this.resolveServerDir(uuid), 'playit.sock');
    }

    private getLogPath(uuid: string): string {
        return path.join(this.resolveServerDir(uuid), 'playit.log');
    }

    private async isExecutable(filePath: string): Promise<boolean> {
        try {
            await fs.promises.access(filePath, fs.constants.X_OK);
            const st = await fs.promises.stat(filePath);
            return st.isFile();
        } catch {
            return false;
        }
    }

    async findPm2Binary(): Promise<string | null> {
        const candidates = [
            path.resolve(config.rootDir, 'runtime', 'node', 'bin', 'pm2'),
            path.resolve(config.rootDir, 'node_modules', '.bin', 'pm2'),
            '/usr/local/bin/pm2',
            '/usr/bin/pm2',
            ...(process.env.PATH || '')
                .split(path.delimiter)
                .filter(Boolean)
                .map((dir) => path.join(dir, 'pm2')),
        ];
        for (const c of candidates) {
            if (await this.isExecutable(c)) return c;
        }
        return null;
    }

    async findPlayitDaemonBinary(): Promise<string | null> {
        const candidates = [
            path.join(this.runtimeBinDir, 'playitd'),
            '/usr/local/bin/playitd',
            '/usr/bin/playitd',
            ...(process.env.PATH || '')
                .split(path.delimiter)
                .filter(Boolean)
                .map((dir) => path.join(dir, 'playitd')),
        ];
        for (const c of candidates) {
            if (await this.isExecutable(c)) return c;
        }
        return null;
    }

    async findPlayitCliBinary(): Promise<string | null> {
        const candidates = [
            path.join(this.runtimeBinDir, 'playit'),
            '/usr/local/bin/playit',
            '/usr/bin/playit',
            ...(process.env.PATH || '')
                .split(path.delimiter)
                .filter(Boolean)
                .map((dir) => path.join(dir, 'playit')),
        ];
        for (const c of candidates) {
            if (await this.isExecutable(c)) return c;
        }
        return null;
    }

    async findPlayitBinary(): Promise<string | null> {
        return this.findPlayitDaemonBinary();
    }

    async getPlayitVersion(cliPath: string | null): Promise<string | null> {
        if (!cliPath) return null;
        for (const args of [['version'], ['--version']]) {
            try {
                const { stdout, stderr } = await execFileAsync(cliPath, args, { timeout: 4000 });
                const line = `${stdout || ''}\n${stderr || ''}`
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .find(Boolean);
                if (line && !line.toLowerCase().startsWith('error:')) {
                    return line.startsWith('playit') ? line : `playit v${line}`;
                }
            } catch {
                // try next flag format
            }
        }
        return null;
    }

    private async downloadPlayitAsset(asset: string, destPath: string): Promise<string> {
        const url = `${PLAYIT_RELEASE_BASE}/${asset}`;
        const tmpPath = `${destPath}.download-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        try {
            logger.info('Downloading official Playit.gg Linux binary', { asset, url });
            const res = await fetch(url, {
                headers: { 'User-Agent': 'ptero-js/1.15.2 (Playit PM2 Manager)' },
                redirect: 'follow',
            });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status} downloading ${asset}`);
            }
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length < 100_000 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
                throw new Error(`Downloaded artifact ${asset} was not a valid Linux ELF executable`);
            }
            await fs.promises.writeFile(tmpPath, buf, { mode: 0o755 });
            await fs.promises.chmod(tmpPath, 0o755);
            await fs.promises.rename(tmpPath, destPath);
            logger.info('Installed Playit.gg binary', { asset, path: destPath, bytes: buf.length });
            return destPath;
        } catch (err) {
            await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
            throw err;
        }
    }

    async ensurePlayitBinaries(): Promise<{ daemonPath: string; cliPath: string }> {
        const [existingDaemon, existingCli] = await Promise.all([
            this.findPlayitDaemonBinary(),
            this.findPlayitCliBinary(),
        ]);
        if (existingDaemon && existingCli) {
            return { daemonPath: existingDaemon, cliPath: existingCli };
        }

        if (this.installPromise) {
            return this.installPromise;
        }

        this.installPromise = (async () => {
            const { daemonAsset, cliAsset } = resolvePlayitAssetNames(process.arch);
            await fs.promises.mkdir(this.runtimeBinDir, { recursive: true });

            const daemonPath =
                existingDaemon || (await this.downloadPlayitAsset(daemonAsset, path.join(this.runtimeBinDir, 'playitd')));
            const cliPath =
                existingCli || (await this.downloadPlayitAsset(cliAsset, path.join(this.runtimeBinDir, 'playit')));

            return { daemonPath, cliPath };
        })().finally(() => {
            this.installPromise = null;
        });

        return this.installPromise;
    }

    async ensurePlayitBinary(): Promise<string> {
        const { daemonPath } = await this.ensurePlayitBinaries();
        return daemonPath;
    }

    private async readLogTail(uuid: string): Promise<string[]> {
        const logPath = this.getLogPath(uuid);
        const fallback = this.fallbackProcs.get(uuid);
        try {
            const raw = await fs.promises.readFile(logPath, 'utf8');
            const lines = raw
                .split(/\r?\n/)
                .map((l) => redactPlayitSecrets(stripAnsiCodes(l)))
                .filter((l) => l.trim().length > 0);
            if (lines.length > 0) {
                return lines.slice(-MAX_LOG_LINES);
            }
        } catch {
            // file may not exist yet
        }
        return fallback ? fallback.logs.slice(-MAX_LOG_LINES) : [];
    }

    private isSecretConfigured(uuid: string): boolean {
        const secretPath = this.getSecretPath(uuid);
        try {
            if (!fs.existsSync(secretPath)) return false;
            const content = fs.readFileSync(secretPath, 'utf8');
            return hasPlayitSecretInToml(content);
        } catch {
            return false;
        }
    }

    private async queryPm2Process(pm2Bin: string, appName: string): Promise<Pm2ProcessRecord | null> {
        try {
            const { stdout } = await execFileAsync(pm2Bin, ['jlist'], { timeout: 6000, maxBuffer: 4 * 1024 * 1024 });
            return parsePm2ProcessFromJlist(stdout || '', appName);
        } catch {
            return null;
        }
    }

    async getStatus(target: PlayitServerTarget): Promise<PlayitStatusSnapshot> {
        const pm2AppName = getPlayitPm2Name(target.uuidShort);
        const [pm2Bin, playitDaemonBin, playitCliBin, logs] = await Promise.all([
            this.findPm2Binary(),
            this.findPlayitDaemonBinary(),
            this.findPlayitCliBinary(),
            this.readLogTail(target.uuid),
        ]);

        const secretConfigured = this.isSecretConfigured(target.uuid);
        const parsedLogs = parsePlayitLogs(logs);
        const binaryVersion = await this.getPlayitVersion(playitCliBin);

        let runner: 'pm2' | 'managed' = pm2Bin ? 'pm2' : 'managed';
        let processRunning = false;
        let pid: number | null = null;
        let uptimeMs = 0;
        let restarts = 0;
        let rawProcessStatus = 'stopped';

        if (pm2Bin) {
            const proc = await this.queryPm2Process(pm2Bin, pm2AppName);
            if (proc) {
                rawProcessStatus = proc.status;
                processRunning = proc.status === 'online';
                pid = proc.pid;
                uptimeMs = proc.uptimeMs;
                restarts = proc.restarts;
            }
        }

        const fb = this.fallbackProcs.get(target.uuid);
        if (!processRunning && fb && fb.child.exitCode === null && !fb.child.killed) {
            runner = 'managed';
            processRunning = true;
            rawProcessStatus = 'online';
            pid = fb.child.pid ?? null;
            uptimeMs = Math.max(0, Date.now() - fb.startedAt);
        }

        const waitingForClaim =
            parsedLogs.phaseHint === 'waiting_claim' || (Boolean(parsedLogs.claimUrl) && !secretConfigured);

        let status: PlayitStatusPhase = 'offline';
        if (processRunning) {
            if (waitingForClaim) {
                status = 'waiting_claim';
            } else if (parsedLogs.phaseHint === 'connected' || secretConfigured) {
                status = 'online';
            } else if (uptimeMs < 8000) {
                status = 'starting';
            } else {
                status = 'online';
            }
        } else if (rawProcessStatus === 'errored') {
            status = 'error';
        }

        const port = Number(target.primaryPort || 25565);
        const localPortListening = await checkLocalPortListening(port);
        const minecraftStatus = target.minecraftStatus || (localPortListening ? 'running' : 'offline');

        return {
            serverId: target.id,
            uuid: target.uuid,
            uuidShort: target.uuidShort,
            pm2AppName,
            runner,
            pm2Available: Boolean(pm2Bin),
            binaryInstalled: Boolean(playitDaemonBin && playitCliBin),
            binaryPath: playitDaemonBin,
            binaryVersion,
            status,
            pid,
            uptimeMs,
            restarts,
            secretConfigured,
            claimUrl: processRunning && waitingForClaim ? parsedLogs.claimUrl : null,
            tunnels: parsedLogs.tunnels,
            tunnelCount: parsedLogs.tunnelCount,
            localTarget: `127.0.0.1:${port}`,
            localPort: port,
            localPortListening,
            minecraftStatus,
            lastError: status === 'online' ? null : parsedLogs.lastError,
            logs,
        };
    }

    async saveSecretKey(target: PlayitServerTarget, rawSecret: string): Promise<PlayitStatusSnapshot> {
        const clean = sanitizePlayitSecret(rawSecret);
        if (!clean) {
            throw new Error('Invalid Playit.gg secret key format. Paste the secret key from playit.gg (at least 16 characters).');
        }
        const secretPath = this.getSecretPath(target.uuid);
        await fs.promises.writeFile(secretPath, formatPlayitSecretToml(clean), { mode: 0o600 });
        await fs.promises.chmod(secretPath, 0o600).catch(() => {});
        return this.getStatus(target);
    }

    private async stopFallbackProcess(uuid: string): Promise<void> {
        const entry = this.fallbackProcs.get(uuid);
        if (!entry) return;
        entry.stopping = true;
        this.fallbackProcs.delete(uuid);
        try {
            if (entry.child.exitCode === null && !entry.child.killed) {
                entry.child.kill('SIGTERM');
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(() => {
                        try {
                            if (entry.child.exitCode === null) entry.child.kill('SIGKILL');
                        } catch {
                            // ignore
                        }
                        resolve();
                    }, 3000);
                    entry.child.once('close', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                });
            }
        } catch {
            // ignore
        }
    }

    private stopSetupProcess(uuid: string): void {
        const proc = this.setupProcs.get(uuid);
        if (!proc) return;
        this.setupProcs.delete(uuid);
        try {
            if (proc.exitCode === null && !proc.killed) {
                proc.kill('SIGTERM');
            }
        } catch {
            // ignore
        }
    }

    private launchSetupProvisioner(uuid: string, cliPath: string, socketPath: string, logPath: string, cwd: string): void {
        this.stopSetupProcess(uuid);
        const setupProc = spawn(cliPath, ['--stdout', '--socket-path', socketPath, 'setup'], {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                TERM: 'dumb',
                NO_COLOR: '1',
            },
        });
        this.setupProcs.set(uuid, setupProc);

        const appendOutput = (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            fs.promises.appendFile(logPath, text).catch(() => {});
            const fb = this.fallbackProcs.get(uuid);
            if (fb) {
                for (const rawLine of text.split(/\r?\n/)) {
                    const clean = redactPlayitSecrets(stripAnsiCodes(rawLine)).trim();
                    if (!clean) continue;
                    fb.logs.push(clean);
                    if (fb.logs.length > MAX_LOG_LINES) fb.logs.shift();
                }
            }
        };

        setupProc.stdout?.on('data', appendOutput);
        setupProc.stderr?.on('data', appendOutput);
        setupProc.on('close', () => {
            if (this.setupProcs.get(uuid) === setupProc) {
                this.setupProcs.delete(uuid);
            }
        });
    }

    async stop(target: PlayitServerTarget): Promise<PlayitStatusSnapshot> {
        const pm2AppName = getPlayitPm2Name(target.uuidShort);
        const pm2Bin = await this.findPm2Binary();
        this.stopSetupProcess(target.uuid);
        await this.stopFallbackProcess(target.uuid);

        if (pm2Bin) {
            await execFileAsync(pm2Bin, ['stop', pm2AppName], { timeout: 6000 }).catch(() => {});
            await execFileAsync(pm2Bin, ['delete', pm2AppName], { timeout: 6000 }).catch(() => {});
            await execFileAsync(pm2Bin, ['save'], { timeout: 6000 }).catch(() => {});
        }
        await fs.promises.rm(this.getSocketPath(target.uuid), { force: true }).catch(() => {});
        return this.getStatus(target);
    }

    async start(target: PlayitServerTarget): Promise<PlayitStatusSnapshot> {
        const { daemonPath, cliPath } = await this.ensurePlayitBinaries();
        const pm2Bin = await this.findPm2Binary();
        const pm2AppName = getPlayitPm2Name(target.uuidShort);
        const serverPlayitDir = this.resolveServerDir(target.uuid);
        const secretPath = this.getSecretPath(target.uuid);
        const socketPath = this.getSocketPath(target.uuid);
        const logPath = this.getLogPath(target.uuid);

        this.stopSetupProcess(target.uuid);
        await this.stopFallbackProcess(target.uuid);
        if (pm2Bin) {
            await execFileAsync(pm2Bin, ['delete', pm2AppName], { timeout: 6000 }).catch(() => {});
        }
        await fs.promises.rm(socketPath, { force: true }).catch(() => {});

        // Start fresh log file for clean claim URL & tunnel detection
        await fs.promises.writeFile(logPath, '', { mode: 0o640 });

        const playitDaemonArgs = ['--secret-path', secretPath, '--socket-path', socketPath];

        if (pm2Bin) {
            await execFileAsync(
                pm2Bin,
                [
                    'start',
                    daemonPath,
                    '--interpreter',
                    'none',
                    '--name',
                    pm2AppName,
                    '--cwd',
                    serverPlayitDir,
                    '--output',
                    logPath,
                    '--error',
                    logPath,
                    '--merge-logs',
                    '--',
                    ...playitDaemonArgs,
                ],
                {
                    timeout: 12000,
                    env: {
                        ...process.env,
                        TERM: 'dumb',
                        NO_COLOR: '1',
                    },
                }
            );
            await execFileAsync(pm2Bin, ['save'], { timeout: 6000 }).catch(() => {});
            logger.info('Started Playit.gg daemon under PM2', { pm2AppName, uuid: target.uuid });
        } else {
            const child = spawn(daemonPath, playitDaemonArgs, {
                cwd: serverPlayitDir,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: {
                    ...process.env,
                    TERM: 'dumb',
                    NO_COLOR: '1',
                },
            });

            const entry: FallbackProcessEntry = {
                child,
                startedAt: Date.now(),
                logs: [],
                stopping: false,
            };
            this.fallbackProcs.set(target.uuid, entry);

            const handleOutput = (chunk: Buffer) => {
                const text = chunk.toString('utf8');
                fs.promises.appendFile(logPath, text).catch(() => {});
                for (const rawLine of text.split(/\r?\n/)) {
                    const clean = redactPlayitSecrets(stripAnsiCodes(rawLine)).trim();
                    if (!clean) continue;
                    entry.logs.push(clean);
                    if (entry.logs.length > MAX_LOG_LINES) {
                        entry.logs.shift();
                    }
                }
            };

            child.stdout?.on('data', handleOutput);
            child.stderr?.on('data', handleOutput);
            child.on('close', (code) => {
                this.stopSetupProcess(target.uuid);
                if (!entry.stopping) {
                    const msg = `[ptero-js] Playit.gg process exited (code=${code ?? 'null'}).`;
                    entry.logs.push(msg);
                    fs.promises.appendFile(logPath, msg + '\n').catch(() => {});
                }
                if (this.fallbackProcs.get(target.uuid) === entry) {
                    this.fallbackProcs.delete(target.uuid);
                }
            });
            logger.info('Started Playit.gg daemon in managed process mode (PM2 not installed)', {
                uuid: target.uuid,
                pid: child.pid,
            });
        }

        // Wait for playitd IPC socket to become ready, then trigger `playit setup` if unclaimed/invalid
        let setupTriggered = false;
        for (let i = 0; i < 12; i++) {
            await new Promise((r) => setTimeout(r, 350));
            const logs = await this.readLogTail(target.uuid);
            const parsed = parsePlayitLogs(logs);
            if (parsed.claimUrl || parsed.phaseHint === 'connected') {
                break;
            }
            const needsProvisioning = !this.isSecretConfigured(target.uuid) || parsed.phaseHint === 'waiting_claim';
            if (!setupTriggered && needsProvisioning && fs.existsSync(socketPath)) {
                setupTriggered = true;
                this.launchSetupProvisioner(target.uuid, cliPath, socketPath, logPath, serverPlayitDir);
            }
        }

        return this.getStatus(target);
    }

    async restart(target: PlayitServerTarget): Promise<PlayitStatusSnapshot> {
        await this.stop(target);
        return this.start(target);
    }

    async resetAgent(target: PlayitServerTarget): Promise<PlayitStatusSnapshot> {
        await this.stop(target);
        const secretPath = this.getSecretPath(target.uuid);
        const logPath = this.getLogPath(target.uuid);
        await fs.promises.rm(secretPath, { force: true }).catch(() => {});
        await fs.promises.rm(logPath, { force: true }).catch(() => {});
        return this.getStatus(target);
    }

    async stopAllFallbackProcesses(): Promise<void> {
        for (const u of Array.from(this.setupProcs.keys())) {
            this.stopSetupProcess(u);
        }
        const uuids = Array.from(this.fallbackProcs.keys());
        await Promise.allSettled(uuids.map((u) => this.stopFallbackProcess(u)));
    }

    async stopAllAgents(): Promise<void> {
        await this.stopAllFallbackProcesses();
        const pm2Bin = await this.findPm2Binary();
        if (pm2Bin) {
            try {
                const { stdout } = await execFileAsync(pm2Bin, ['jlist'], { timeout: 6000, maxBuffer: 4 * 1024 * 1024 });
                const idx = (stdout || '').indexOf('[');
                if (idx !== -1) {
                    const list = JSON.parse(stdout.slice(idx));
                    if (Array.isArray(list)) {
                        const names = list
                            .map((item: any) => String(item?.name || ''))
                            .filter((n: string) => n.startsWith('ptero-playit-'));
                        for (const name of names) {
                            await execFileAsync(pm2Bin, ['stop', name], { timeout: 6000 }).catch(() => {});
                            await execFileAsync(pm2Bin, ['delete', name], { timeout: 6000 }).catch(() => {});
                        }
                        if (names.length > 0) {
                            await execFileAsync(pm2Bin, ['save'], { timeout: 6000 }).catch(() => {});
                        }
                    }
                }
            } catch {
                // ignore if PM2 daemon is not running
            }
        }
    }
}

export const playitManager = new PlayitManager();
