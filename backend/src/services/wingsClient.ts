import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { db } from '../database/connection';

export type WingsNodeRecord = NodeRecord;

export interface NodeRecord {
    id: number;
    uuid: string;
    public: number;
    name: string;
    description: string | null;
    location_id: number;
    fqdn: string;
    scheme: string;
    behind_proxy: number;
    maintenance_mode: number;
    memory: number;
    memory_overallocate: number;
    disk: number;
    disk_overallocate: number;
    upload_size: number;
    daemon_token_id: string;
    daemon_token: string;
    daemonListen: number;
    daemonSFTP: number;
    daemonBase: string;
    is_local?: number;
    created_at?: string;
    updated_at?: string;
}

export function isExternalNodeId(nodeId: number | string | null | undefined): boolean {
    const id = Number(nodeId || 1);
    return Number.isFinite(id) && id > 1;
}

export async function getNodeById(nodeId: number): Promise<NodeRecord | null> {
    const row = await db.queryOne<NodeRecord>('SELECT * FROM nodes WHERE id = ?', [nodeId]);
    return row || null;
}

export function getWingsBaseUrl(node: NodeRecord): string {
    const scheme = node.scheme === 'https' ? 'https' : 'http';
    const port = Number(node.daemonListen || 8080);
    return `${scheme}://${node.fqdn}:${port}`;
}

export function getWingsWsBaseUrl(node: NodeRecord): string {
    const scheme = node.scheme === 'https' ? 'wss' : 'ws';
    const port = Number(node.daemonListen || 8080);
    return `${scheme}://${node.fqdn}:${port}`;
}

export function generateWingsConfigYaml(node: NodeRecord, panelUrl: string, allowedMounts: string[] = []): string {
    const cleanPanelUrl = panelUrl.replace(/\/+$/, '');
    const useSsl = node.scheme === 'https' && !node.behind_proxy;
    const dataDir = node.daemonBase && node.daemonBase.startsWith('/') ? node.daemonBase : '/var/lib/pterodactyl/volumes';
    const mountsLines =
        allowedMounts.length > 0
            ? ['allowed_mounts:', ...allowedMounts.map((m) => `  - '${String(m).replace(/'/g, "''")}'`)]
            : ['allowed_mounts: []'];

    return [
        `debug: false`,
        `uuid: ${node.uuid}`,
        `token_id: ${node.daemon_token_id}`,
        `token: ${node.daemon_token}`,
        `api:`,
        `  host: 0.0.0.0`,
        `  port: ${Number(node.daemonListen || 8080)}`,
        `  ssl:`,
        `    enabled: ${useSsl ? 'true' : 'false'}`,
        `    cert: /etc/letsencrypt/live/${node.fqdn}/fullchain.pem`,
        `    key: /etc/letsencrypt/live/${node.fqdn}/privkey.pem`,
        `  upload_limit: ${Number(node.upload_size || 100)}`,
        `system:`,
        `  data: ${dataDir}`,
        `  sftp:`,
        `    bind_port: ${Number(node.daemonSFTP || 2022)}`,
        ...mountsLines,
        `remote: '${cleanPanelUrl}'`,
        ``,
    ].join('\n');
}

export async function getNodeAllowedMounts(nodeId: number): Promise<string[]> {
    try {
        const rows = await db.query<{ source: string }>(
            `SELECT m.source FROM mounts m JOIN mount_node mn ON mn.mount_id = m.id WHERE mn.node_id = ? ORDER BY m.id ASC`,
            [nodeId]
        );
        return rows.map((r) => r.source).filter(Boolean);
    } catch {
        return [];
    }
}

export function signWingsJwt(node: NodeRecord, payload: Record<string, unknown>, expiresInSeconds = 900): string {
    return jwt.sign(
        {
            ...payload,
            jti: crypto.randomBytes(16).toString('hex'),
            unique_id: crypto.randomBytes(8).toString('hex'),
        },
        node.daemon_token,
        {
            algorithm: 'HS256',
            expiresIn: expiresInSeconds,
            issuer: 'ptero-js',
        }
    );
}

export function buildWingsWebsocketCredentials(
    node: NodeRecord,
    serverUuid: string,
    userUuid: string,
    permissions: string[]
): { token: string; socket: string } {
    const token = signWingsJwt(
        node,
        {
            server_uuid: serverUuid,
            user_uuid: userUuid,
            permissions,
        },
        900
    );
    return {
        token,
        socket: `${getWingsWsBaseUrl(node)}/api/servers/${serverUuid}/ws`,
    };
}

export function buildWingsSignedDownloadUrl(node: NodeRecord, serverUuid: string, filePath: string): string {
    const token = signWingsJwt(
        node,
        {
            server_uuid: serverUuid,
            file_path: filePath,
        },
        300
    );
    return `${getWingsBaseUrl(node)}/download/file?token=${encodeURIComponent(token)}`;
}

export function buildWingsSignedUploadUrl(node: NodeRecord, serverUuid: string): string {
    const token = signWingsJwt(
        node,
        {
            server_uuid: serverUuid,
        },
        900
    );
    return `${getWingsBaseUrl(node)}/upload/file?token=${encodeURIComponent(token)}`;
}

async function wingsFetch(
    node: NodeRecord,
    endpointPath: string,
    options: {
        method?: string;
        body?: unknown;
        rawBody?: string;
        contentType?: string;
        timeoutMs?: number;
        expectText?: boolean;
    } = {}
): Promise<{ status: number; data: any }> {
    const url = `${getWingsBaseUrl(node)}${endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);

    try {
        const headers: Record<string, string> = {
            Accept: options.expectText ? 'text/plain, */*' : 'application/json',
            Authorization: `Bearer ${node.daemon_token}`,
        };

        let bodyPayload: string | undefined;
        if (options.rawBody !== undefined) {
            headers['Content-Type'] = options.contentType || 'text/plain';
            bodyPayload = options.rawBody;
        } else if (options.body !== undefined) {
            headers['Content-Type'] = options.contentType || 'application/json';
            bodyPayload = JSON.stringify(options.body);
        }

        const resp = await fetch(url, {
            method: options.method || 'GET',
            headers,
            body: bodyPayload,
            signal: controller.signal,
        });

        const text = await resp.text();
        if (!resp.ok) {
            let msg = `Wings daemon responded with HTTP ${resp.status}`;
            try {
                const parsed = JSON.parse(text);
                if (parsed?.error) msg = String(parsed.error);
            } catch {
                if (text) msg = text.slice(0, 300);
            }
            throw new Error(msg);
        }

        if (options.expectText) {
            return { status: resp.status, data: text };
        }
        if (!text) {
            return { status: resp.status, data: null };
        }
        try {
            return { status: resp.status, data: JSON.parse(text) };
        } catch {
            return { status: resp.status, data: text };
        }
    } finally {
        clearTimeout(timer);
    }
}

export const wingsClient = {
    async pingNode(node: NodeRecord): Promise<{ online: boolean; version?: string; error?: string }> {
        try {
            const { data } = await wingsFetch(node, '/api/system', { timeoutMs: 5_000 });
            return {
                online: true,
                version: data?.version ? String(data.version) : 'unknown',
            };
        } catch (err) {
            return {
                online: false,
                error: (err as Error).message,
            };
        }
    },

    async getServerResources(node: NodeRecord, serverUuid: string) {
        const { data } = await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}`);
        const u = data?.utilization || {};
        return {
            state: String(data?.state || 'offline'),
            memory_bytes: Number(u.memory_bytes || 0),
            cpu_absolute: Number(u.cpu_absolute || 0),
            disk_bytes: Number(u.disk_bytes || 0),
            network: {
                rx_bytes: Number(u.network?.rx_bytes || 0),
                tx_bytes: Number(u.network?.tx_bytes || 0),
            },
            uptime: Number(u.uptime || 0),
        };
    },

    async sendPowerAction(node: NodeRecord, serverUuid: string, signal: 'start' | 'stop' | 'restart' | 'kill') {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/power`, {
            method: 'POST',
            body: { action: signal },
        });
    },

    async sendCommand(node: NodeRecord, serverUuid: string, command: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/commands`, {
            method: 'POST',
            body: { commands: [command] },
        });
    },

    async listFiles(node: NodeRecord, serverUuid: string, directory: string) {
        const qs = new URLSearchParams({ directory: directory || '/' });
        const { data } = await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/list-directory?${qs}`);
        return Array.isArray(data) ? data : [];
    },

    async getFileContents(node: NodeRecord, serverUuid: string, file: string): Promise<string> {
        const qs = new URLSearchParams({ file });
        const { data } = await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/contents?${qs}`, {
            expectText: true,
        });
        return String(data ?? '');
    },

    async writeFileContents(node: NodeRecord, serverUuid: string, file: string, content: string) {
        const qs = new URLSearchParams({ file });
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/write?${qs}`, {
            method: 'POST',
            rawBody: content,
            contentType: 'text/plain',
        });
    },

    async createFolder(node: NodeRecord, serverUuid: string, root: string, name: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/create-directory`, {
            method: 'POST',
            body: { path: root, name },
        });
    },

    async renameFiles(node: NodeRecord, serverUuid: string, root: string, files: Array<{ from: string; to: string }>) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/rename`, {
            method: 'PUT',
            body: { root, files },
        });
    },

    async copyFile(node: NodeRecord, serverUuid: string, location: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/copy`, {
            method: 'POST',
            body: { location },
        });
    },

    async deleteFiles(node: NodeRecord, serverUuid: string, root: string, files: string[]) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/delete`, {
            method: 'POST',
            body: { root, files },
        });
    },

    async chmodFiles(node: NodeRecord, serverUuid: string, root: string, files: Array<{ file: string; mode: string }>) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/chmod`, {
            method: 'POST',
            body: { root, files },
        });
    },

    async compressFiles(node: NodeRecord, serverUuid: string, root: string, files: string[]) {
        const { data } = await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/compress`, {
            method: 'POST',
            body: { root, files },
            timeoutMs: 60_000,
        });
        return data;
    },

    async decompressFile(node: NodeRecord, serverUuid: string, root: string, file: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/decompress`, {
            method: 'POST',
            body: { root, file },
            timeoutMs: 60_000,
        });
    },

    async pullFile(node: NodeRecord, serverUuid: string, directory: string, url: string, filename?: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/files/pull`, {
            method: 'POST',
            body: { root: directory, url, file_name: filename || undefined },
            timeoutMs: 30_000,
        });
    },

    async syncServer(node: NodeRecord, serverUuid: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/sync`, {
            method: 'POST',
        });
    },

    async deleteServer(node: NodeRecord, serverUuid: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}`, {
            method: 'DELETE',
        });
    },

    async reinstallServer(node: NodeRecord, serverUuid: string) {
        await wingsFetch(node, `/api/servers/${encodeURIComponent(serverUuid)}/reinstall`, {
            method: 'POST',
        });
    },
};
