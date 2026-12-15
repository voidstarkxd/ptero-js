import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import multer from 'multer';
import { config } from '../config/index';
import { db } from '../database/connection';
import { discoverJavaRuntimes } from '../minecraft/java';
import { ensureCsrfCookie, getCookieOptions, getRequestHost, isHttpsRequest, requireAdmin, sha256Hex } from '../middleware/auth';
import { processManager } from '../processes/ServerProcessManager';
import { browserManager } from '../services/browserManager';
import { playitManager } from '../services/playitManager';
import { generateWingsConfigYaml, getNodeById, isExternalNodeId, wingsClient } from '../services/wingsClient';
import { invalidateSiteSettingsCache } from './spaRouter';
import { gravatarUrl } from './transformers';

const router = Router();
router.use(requireAdmin);

const extensionZipUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
});

async function isPlayitEnabled(): Promise<boolean> {
    const row = await db.queryOne<{ value: string }>(
        "SELECT value FROM settings WHERE `key` = 'settings:playit:enabled'"
    );
    const val = String(row?.value || '0').trim().toLowerCase();
    return val === '1' || val === 'true';
}

function resolvePanelUrl(req: Request): string {
    const envUrl = config.appUrl;
    if (envUrl && !envUrl.includes('localhost') && !envUrl.includes('127.0.0.1')) {
        return envUrl;
    }
    const proto = isHttpsRequest(req) ? 'https' : 'http';
    return `${proto}://${getRequestHost(req)}`;
}

async function renderAdmin(req: Request, res: Response, template: string, data: Record<string, unknown> = {}) {
    const csrfToken = ensureCsrfCookie(req, res);
    const [siteSetting, playitEnabled, activeTheme, activeExtensions] = await Promise.all([
        db.queryOne<{ value: string }>("SELECT value FROM settings WHERE `key` = 'settings:app:name'"),
        isPlayitEnabled(),
        browserManager.getActiveThemeAssets(),
        browserManager.getActiveExtensionsFrontendAssets(),
    ]);
    const flashError = req.cookies?.['pterodactyl_flash_error'] || '';
    const flashSuccess = req.cookies?.['pterodactyl_flash_success'] || '';
    if (flashError) res.clearCookie('pterodactyl_flash_error', getCookieOptions(req, false));
    if (flashSuccess) res.clearCookie('pterodactyl_flash_success', getCookieOptions(req, false));

    res.render(`admin/${template}`, {
        csrfToken,
        siteName: siteSetting?.value || config.appName,
        appVersion: config.appVersion,
        currentUser: req.user!,
        gravatarUrl: gravatarUrl(req.user!.email),
        playitEnabled,
        activeTheme,
        activeExtensions,
        flashError,
        flashSuccess,
        ...data,
    });
}

function setFlash(res: Response, type: 'success' | 'error', message: string) {
    const req = res.req as Request | undefined;
    const opts = req ? getCookieOptions(req, false, 30_000) : { httpOnly: false, path: '/', maxAge: 30_000 };
    res.cookie(`pterodactyl_flash_${type}`, message, opts);
}

// Overview
router.get('/', async (req: Request, res: Response) => {
    const [serversCnt, usersCnt, allocCnt, nodesCnt, javaRuntimes] = await Promise.all([
        db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM servers'),
        db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users'),
        db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM allocations'),
        db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM nodes'),
        discoverJavaRuntimes(),
    ]);

    await renderAdmin(req, res, 'index', {
        nodeVersion: process.version,
        dbDriver: db.getDriver(),
        stats: {
            servers: serversCnt?.cnt || 0,
            users: usersCnt?.cnt || 0,
            allocations: allocCnt?.cnt || 0,
            nodes: nodesCnt?.cnt || 1,
        },
        javaRuntimes,
    });
});

// =========================================================================
// Multi-Node & External Wings Management (Alongside Local Node #1)
// =========================================================================

async function renderNodeView(req: Request, res: Response, activeTab: string): Promise<void> {
    const nodeId = Number(req.params.id);
    const node = await db.queryOne<any>('SELECT * FROM nodes WHERE id = ?', [nodeId]);
    if (!node) {
        setFlash(res, 'error', 'Node not found.');
        res.redirect('/admin/nodes');
        return;
    }
    const [allocations, servers, locations, allowedMounts] = await Promise.all([
        db.query<any>(
            `SELECT a.*, s.name AS server_name
             FROM allocations a
             LEFT JOIN servers s ON s.id = a.server_id
             WHERE a.node_id = ?
             ORDER BY a.ip ASC, a.port ASC`,
            [nodeId]
        ),
        db.query<any>(
            `SELECT s.*, u.username AS owner_username
             FROM servers s
             JOIN users u ON u.id = s.owner_id
             WHERE s.node_id = ?
             ORDER BY s.id ASC`,
            [nodeId]
        ),
        db.query<any>('SELECT * FROM locations ORDER BY id ASC'),
        getNodeAllowedMounts(nodeId),
    ]);
    const usedMemory = servers.reduce((acc, srv) => acc + Number(srv.memory || 0), 0);
    const usedDisk = servers.reduce((acc, srv) => acc + Number(srv.disk || 0), 0);
    const panelUrl = resolvePanelUrl(req);
    const configYaml = generateWingsConfigYaml(node, panelUrl, allowedMounts);
    const autoDeployCommand = `cd /etc/pterodactyl && sudo wings configure --panel-url ${panelUrl} --token ${node.daemon_token} --node ${node.id}`;
    const isExternal = Number(node.is_local ?? (node.id === 1 ? 1 : 0)) === 0;

    await renderAdmin(req, res, 'nodes-view', {
        node,
        isExternal,
        locations,
        nodeVersion: process.version,
        allocations,
        servers,
        usedMemory,
        usedDisk,
        configYaml,
        autoDeployCommand,
        activeTab,
    });
}

router.get('/nodes', async (req: Request, res: Response) => {
    const searchQuery = String(req.query.query || '').trim();
    const [nodes, locations] = await Promise.all([
        db.query<any>(
            `SELECT n.*, l.short AS location_short,
                    (SELECT COUNT(*) FROM servers s WHERE s.node_id = n.id) AS server_count,
                    (SELECT COALESCE(SUM(s.memory), 0) FROM servers s WHERE s.node_id = n.id) AS used_memory,
                    (SELECT COALESCE(SUM(s.disk), 0) FROM servers s WHERE s.node_id = n.id) AS used_disk
             FROM nodes n
             LEFT JOIN locations l ON l.id = n.location_id
             WHERE (? = '' OR LOWER(n.name) LIKE ? OR LOWER(n.fqdn) LIKE ? OR LOWER(COALESCE(l.short, '')) LIKE ?)
             ORDER BY n.id ASC`,
            [searchQuery, `%${searchQuery.toLowerCase()}%`, `%${searchQuery.toLowerCase()}%`, `%${searchQuery.toLowerCase()}%`]
        ),
        db.query<any>('SELECT * FROM locations ORDER BY id ASC'),
    ]);

    const panelUrl = resolvePanelUrl(req);
    const enrichedNodes = nodes.map((n) => ({
        ...n,
        isLocal: Number(n.is_local ?? (n.id === 1 ? 1 : 0)) === 1,
        isExternal: Number(n.is_local ?? (n.id === 1 ? 1 : 0)) === 0,
    }));

    await renderAdmin(req, res, 'nodes', {
        nodes: enrichedNodes,
        locations,
        panelUrl,
        searchQuery,
    });
});

router.get('/nodes/new', async (req: Request, res: Response) => {
    const locations = await db.query<any>('SELECT * FROM locations ORDER BY id ASC');
    await renderAdmin(req, res, 'nodes-new', { locations });
});

router.post('/nodes', (req: Request, res: Response, next) => {
    req.url = '/nodes/new';
    next();
});

router.post('/nodes/new', async (req: Request, res: Response) => {
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    const fqdn = String(req.body?.fqdn || '').trim();
    const scheme = String(req.body?.scheme || 'https').toLowerCase() === 'http' ? 'http' : 'https';
    const behindProxy = req.body?.behind_proxy === '1' ? 1 : 0;
    const isPublic = req.body?.public === '0' ? 0 : 1;
    const maintenanceMode = req.body?.maintenance_mode === '1' ? 1 : 0;
    const isLocal = req.body?.is_local === '1' ? 1 : 0;
    const locationId = Number(req.body?.location_id || 1);
    const memory = Math.max(128, Number(req.body?.memory || 8192));
    const memoryOverallocate = Number(req.body?.memory_overallocate || 0);
    const disk = Math.max(512, Number(req.body?.disk || 51200));
    const diskOverallocate = Number(req.body?.disk_overallocate || 0);
    const uploadSize = Math.max(1, Number(req.body?.upload_size || 100));
    const daemonListen = Math.max(1, Math.min(65535, Number(req.body?.daemonListen || 8080)));
    const daemonSFTP = Math.max(1, Math.min(65535, Number(req.body?.daemonSFTP || 2022)));
    const daemonBase = String(req.body?.daemonBase || '/var/lib/pterodactyl/volumes').trim() || '/var/lib/pterodactyl/volumes';

    if (!name || !fqdn) {
        setFlash(res, 'error', 'Node name and FQDN are required.');
        res.redirect('/admin/nodes/new');
        return;
    }

    const uuid = crypto.randomUUID();
    const daemonTokenId = crypto.randomBytes(8).toString('hex');
    const daemonToken = crypto.randomBytes(32).toString('hex');

    const inserted = await db.execute(
        `INSERT INTO nodes
         (uuid, public, name, description, location_id, fqdn, scheme, behind_proxy, maintenance_mode,
          memory, memory_overallocate, disk, disk_overallocate, upload_size,
          daemon_token_id, daemon_token, daemonListen, daemonSFTP, daemonBase, is_local)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            uuid, isPublic, name, description || null, locationId, fqdn, scheme, behindProxy, maintenanceMode,
            memory, memoryOverallocate, disk, diskOverallocate, uploadSize,
            daemonTokenId, daemonToken, daemonListen, daemonSFTP, daemonBase, isLocal,
        ]
    );
    const newNodeId = Number(inserted.insertId);
    setFlash(res, 'success', `Created node "${name}" (#${newNodeId}). Now assign allocations below.`);
    res.redirect(`/admin/nodes/view/${newNodeId}/allocation`);
});

router.get('/nodes/view/:id/system-information', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const node = await db.queryOne<any>('SELECT * FROM nodes WHERE id = ?', [nodeId]);
    if (!node) {
        res.status(404).json({ online: false, error: 'Node not found' });
        return;
    }
    const isLocal = Number(node.is_local ?? (node.id === 1 ? 1 : 0)) === 1;
    if (isLocal) {
        res.json({
            online: true,
            version: `ptero-js Local Engine (${process.version})`,
            os: `${os.type()} ${os.release()}`,
            kernel: os.release(),
            cpu_count: os.cpus().length,
            arch: os.arch(),
        });
        return;
    }
    const status = await wingsClient.pingNode(node);
    res.json({
        online: status.online,
        version: status.version || 'wings',
        os: (status as any).os || 'Linux',
        kernel: (status as any).kernel || 'Remote Wings',
        cpu_count: (status as any).cpu_count || 'N/A',
        arch: (status as any).arch || 'amd64',
        error: status.error,
    });
});

router.get('/nodes/view/:id', async (req: Request, res: Response) => {
    await renderNodeView(req, res, String(req.query.tab || 'about'));
});
router.get('/nodes/view/:id/settings', async (req: Request, res: Response) => {
    await renderNodeView(req, res, 'settings');
});
router.get('/nodes/view/:id/configuration', async (req: Request, res: Response) => {
    await renderNodeView(req, res, 'configuration');
});
router.get('/nodes/view/:id/allocation', async (req: Request, res: Response) => {
    await renderNodeView(req, res, 'allocation');
});
router.get('/nodes/view/:id/servers', async (req: Request, res: Response) => {
    await renderNodeView(req, res, 'servers');
});

router.post('/nodes/view/:id/settings', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const resetSecret = String(req.body?.reset_secret || '') === '1';
    if (resetSecret) {
        const newTokenId = crypto.randomBytes(8).toString('hex');
        const newToken = crypto.randomBytes(32).toString('hex');
        await db.execute('UPDATE nodes SET daemon_token_id = ?, daemon_token = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
            newTokenId,
            newToken,
            nodeId,
        ]);
        setFlash(res, 'success', 'Daemon Master Key has been reset. Update config.yml on the node.');
        res.redirect(`/admin/nodes/view/${nodeId}/configuration`);
        return;
    }

    await db.execute(
        `UPDATE nodes SET name = ?, description = ?, location_id = ?, fqdn = ?, scheme = ?, behind_proxy = ?,
         public = ?, maintenance_mode = ?, memory = ?, memory_overallocate = ?, disk = ?, disk_overallocate = ?,
         daemonListen = ?, daemonSFTP = ?, upload_size = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
            String(req.body?.name || 'Node').trim(),
            String(req.body?.description || '').trim() || null,
            Number(req.body?.location_id || 1),
            String(req.body?.fqdn || '127.0.0.1').trim(),
            String(req.body?.scheme || 'https') === 'http' ? 'http' : 'https',
            req.body?.behind_proxy === '1' ? 1 : 0,
            req.body?.public === '0' ? 0 : 1,
            req.body?.maintenance_mode === '1' ? 1 : 0,
            Math.max(128, Number(req.body?.memory || 8192)),
            Number(req.body?.memory_overallocate || 0),
            Math.max(512, Number(req.body?.disk || 51200)),
            Number(req.body?.disk_overallocate || 0),
            Number(req.body?.daemonListen || 8080),
            Number(req.body?.daemonSFTP || 2022),
            Math.max(1, Number(req.body?.upload_size || 100)),
            nodeId,
        ]
    );
    setFlash(res, 'success', 'Node settings saved.');
    res.redirect(`/admin/nodes/view/${nodeId}/settings`);
});

router.post('/nodes/view/:id/allocations', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const ip = String(req.body?.ip || '0.0.0.0').trim();
    const ipAlias = String(req.body?.ip_alias || '').trim() || null;
    const rawPorts = String(req.body?.ports || '').trim();
    const ports: number[] = [];

    for (const part of rawPorts.split(/[,\s]+/).filter(Boolean)) {
        if (part.includes('-')) {
            const [a, b] = part.split('-').map(Number);
            if (a >= 1025 && b >= a && b <= 65535 && b - a <= 1000) {
                for (let pNum = a; pNum <= b; pNum++) ports.push(pNum);
            }
        } else {
            const pNum = Number(part);
            if (pNum >= 1025 && pNum <= 65535) ports.push(pNum);
        }
    }

    if (ports.length === 0) {
        setFlash(res, 'error', 'No valid ports provided. Ports must be between 1025 and 65535 (max 1000 per range).');
        res.redirect(`/admin/nodes/view/${nodeId}/allocation`);
        return;
    }

    let added = 0;
    for (const port of Array.from(new Set(ports)).slice(0, 1000)) {
        try {
            await db.execute('INSERT INTO allocations (node_id, ip, ip_alias, port) VALUES (?, ?, ?, ?)', [
                nodeId,
                ip,
                ipAlias,
                port,
            ]);
            added++;
        } catch {
            // Skip duplicate IP:port
        }
    }
    setFlash(res, 'success', `Added ${added} allocation(s) to Node #${nodeId}.`);
    res.redirect(`/admin/nodes/view/${nodeId}/allocation`);
});

router.post('/nodes/view/:id/allocations/delete-mass', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const rawIds = req.body?.allocation_ids;
    const ids = (Array.isArray(rawIds) ? rawIds : rawIds ? [rawIds] : []).map(Number).filter((n) => n > 0);
    let deleted = 0;
    for (const allocId of ids) {
        const resDel = await db.execute('DELETE FROM allocations WHERE id = ? AND node_id = ? AND server_id IS NULL', [
            allocId,
            nodeId,
        ]);
        deleted += resDel.affectedRows;
    }
    setFlash(res, 'success', `Deleted ${deleted} unassigned allocation(s).`);
    res.redirect(`/admin/nodes/view/${nodeId}/allocation`);
});

router.post('/nodes/view/:id/allocations/:allocId/alias', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const allocId = Number(req.params.allocId);
    const ipAlias = String(req.body?.ip_alias || '').trim() || null;
    await db.execute('UPDATE allocations SET ip_alias = ? WHERE id = ? AND node_id = ?', [ipAlias, allocId, nodeId]);
    setFlash(res, 'success', 'Allocation alias updated.');
    res.redirect(`/admin/nodes/view/${nodeId}/allocation`);
});

router.post('/nodes/view/:id/allocations/:allocId/delete', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const allocId = Number(req.params.allocId);
    await db.execute('DELETE FROM allocations WHERE id = ? AND node_id = ? AND server_id IS NULL', [allocId, nodeId]);
    setFlash(res, 'success', 'Unassigned allocation deleted.');
    res.redirect(`/admin/nodes/view/${nodeId}/allocation`);
});

router.post('/nodes/:id/delete', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    if (nodeId === 1) {
        setFlash(res, 'error', 'Cannot delete the default Local Node (#1).');
        res.redirect('/admin/nodes');
        return;
    }
    const srvCnt = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM servers WHERE node_id = ?', [nodeId]);
    if (Number(srvCnt?.cnt || 0) > 0) {
        setFlash(res, 'error', 'Cannot delete a node that still has servers assigned to it.');
        res.redirect(`/admin/nodes/view/${nodeId}/settings`);
        return;
    }
    await db.execute('DELETE FROM allocations WHERE node_id = ?', [nodeId]);
    await db.execute('DELETE FROM nodes WHERE id = ?', [nodeId]);
    setFlash(res, 'success', `Deleted Node #${nodeId}.`);
    res.redirect('/admin/nodes');
});

router.get('/nodes/:id/config', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const node = await db.queryOne<any>('SELECT * FROM nodes WHERE id = ?', [nodeId]);
    if (!node) {
        res.status(404).send('Node not found.');
        return;
    }
    const allowedMounts = await getNodeAllowedMounts(nodeId);
    res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
    res.send(generateWingsConfigYaml(node, resolvePanelUrl(req), allowedMounts));
});

router.get('/nodes/:id/status', async (req: Request, res: Response) => {
    const nodeId = Number(req.params.id);
    const node = await db.queryOne<any>('SELECT * FROM nodes WHERE id = ?', [nodeId]);
    if (!node) {
        res.status(404).json({ online: false, error: 'Node not found' });
        return;
    }
    if (Number(node.is_local ?? (node.id === 1 ? 1 : 0)) === 1) {
        res.json({ online: true, version: `ptero-js Local Engine (${process.version})` });
        return;
    }
    res.json(await wingsClient.pingNode(node));
});

// =========================================================================
// Settings (including Public Registration + Cloudflare Turnstile)
// =========================================================================

router.get('/settings', async (req: Request, res: Response) => {
    const rows = await db.query<{ key: string; value: string }>('SELECT `key`, value FROM settings');
    const settings: Record<string, string> = {};
    for (const r of rows) settings[r.key] = r.value;
    const javaRuntimes = await discoverJavaRuntimes();
    await renderAdmin(req, res, 'settings', { settings, javaRuntimes });
});

router.post('/settings', async (req: Request, res: Response) => {
    const playitEnabledVal = String(req.body?.['playit:enabled'] || '0').trim() === '1' ? '1' : '0';
    const rawPublicReg = String(req.body?.['auth:public_registration'] || 'disabled').trim().toLowerCase();
    const publicRegVal = rawPublicReg === 'enabled' || rawPublicReg === '1' || rawPublicReg === 'true' ? 'enabled' : 'disabled';

    const updates: Record<string, string> = {
        'settings:app:name': String(req.body?.['app:name'] || config.appName).trim(),
        'settings:pterodactyl:auth:2fa_required': String(req.body?.['pterodactyl:auth:2fa_required'] || '0'),
        'settings:java:default_path': String(req.body?.['java:default_path'] || '').trim(),
        'settings:playit:enabled': playitEnabledVal,
        'settings:auth:public_registration': publicRegVal,
        'settings:turnstile:site_key': String(req.body?.['turnstile:site_key'] || '').trim(),
        'settings:turnstile:secret_key': String(req.body?.['turnstile:secret_key'] || '').trim(),
        'settings:auth:block_disposable_emails':
            String(req.body?.['auth:block_disposable_emails'] || 'disabled').trim().toLowerCase() === 'enabled'
                ? 'enabled'
                : 'disabled',
        'settings:store:catalog_url': String(req.body?.['store:catalog_url'] || config.storeCatalogUrl).trim(),
    };
    for (const [k, v] of Object.entries(updates)) {
        const exists = await db.queryOne('SELECT id FROM settings WHERE `key` = ?', [k]);
        if (exists) {
            await db.execute('UPDATE settings SET value = ? WHERE `key` = ?', [v, k]);
        } else {
            await db.execute('INSERT INTO settings (`key`, value) VALUES (?, ?)', [k, v]);
        }
    }
    invalidateSiteSettingsCache();
    if (playitEnabledVal === '0') {
        await playitManager.stopAllAgents();
    }
    setFlash(
        res,
        'success',
        `Panel settings updated. Public Registration: ${publicRegVal === 'enabled' ? 'Enabled' : 'Disabled'} | Playit.gg: ${playitEnabledVal === '1' ? 'Enabled' : 'Disabled'}.`
    );
    res.redirect('/admin/settings');
});

// =========================================================================
// Themes & Blueprint-Style Extension Engine Browser
// =========================================================================

router.get('/store', (_req: Request, res: Response) => {
    res.redirect('/admin/browser');
});

router.get('/browser', async (req: Request, res: Response) => {
    const [catalog, installedMap, activeThemeId, extensions, storeCatalog] = await Promise.all([
        browserManager.fetchCatalog(false),
        browserManager.getInstalledMap(),
        browserManager.getActiveThemeId(),
        browserManager.listExtensions(),
        browserManager.fetchStoreCatalog(),
    ]);
    await renderAdmin(req, res, 'browser', {
        catalog,
        installedMap,
        activeThemeId,
        extensions,
        storeCatalog,
    });
});

router.post('/browser/extensions/upload-css', extensionZipUpload.single('theme_css'), async (req: Request, res: Response) => {
    try {
        if (!req.file?.buffer) throw new Error('Please choose a .css file to upload.');
        const themeName = String(req.body?.theme_name || req.file.originalname || 'Custom CSS Theme');
        const manifest = await browserManager.installCssThemePackage(themeName, req.file.buffer);
        setFlash(res, 'success', `Imported CSS theme "${manifest.name}" (${manifest.id}). Click Enable to activate.`);
    } catch (err) {
        setFlash(res, 'error', `CSS theme import failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/refresh', async (_req: Request, res: Response) => {
    try {
        const catalog = await browserManager.fetchCatalog(true);
        const label = catalog.source === 'github' ? `live GitHub (${catalog.repository}@${catalog.branch})` : 'bundled local catalog';
        setFlash(res, 'success', `Browser catalog synced from ${label} (${catalog.items.length} package${catalog.items.length === 1 ? '' : 's'}).`);
    } catch (err) {
        setFlash(res, 'error', `Failed to sync catalog: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/repo', async (req: Request, res: Response) => {
    try {
        const repo = String(req.body?.repository || '').trim();
        const branch = String(req.body?.branch || 'main').trim();
        const saved = await browserManager.setRepositoryConfig(repo, branch);
        await browserManager.fetchCatalog(true);
        setFlash(res, 'success', `Browser registry updated to ${saved.repository} (${saved.branch}).`);
    } catch (err) {
        setFlash(res, 'error', (err as Error).message);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/deactivate', async (_req: Request, res: Response) => {
    try {
        await browserManager.deactivateTheme();
        invalidateSiteSettingsCache();
        setFlash(res, 'success', 'Switched back to the Default Pterodactyl theme.');
    } catch (err) {
        setFlash(res, 'error', `Failed to deactivate theme: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/extensions/upload-zip', extensionZipUpload.single('extension_zip'), async (req: Request, res: Response) => {
    try {
        if (!req.file?.buffer) {
            throw new Error('Please choose a .zip file containing a manifest.json.');
        }
        const manifest = await browserManager.installExtensionFromZip(req.file.buffer);
        invalidateSiteSettingsCache();
        setFlash(res, 'success', `Installed extension "${manifest.name}" v${manifest.version}. Toggle it on below to activate.`);
    } catch (err) {
        setFlash(res, 'error', `Extension upload failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/extensions/install-url', async (req: Request, res: Response) => {
    try {
        const url = String(req.body?.extension_url || '').trim();
        if (!url) {
            throw new Error('Please provide a GitHub repository URL or direct .zip URL.');
        }
        const manifest = await browserManager.installExtensionFromGitHubUrl(url);
        invalidateSiteSettingsCache();
        setFlash(res, 'success', `Installed extension "${manifest.name}" v${manifest.version} from URL.`);
    } catch (err) {
        setFlash(res, 'error', `Extension install failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/extensions/:id/toggle', async (req: Request, res: Response) => {
    try {
        const ext = await browserManager.toggleExtension(String(req.params.id || ''));
        invalidateSiteSettingsCache();
        setFlash(res, 'success', `Extension "${ext.name}" is now ${ext.enabled ? 'ENABLED' : 'DISABLED'}.`);
    } catch (err) {
        setFlash(res, 'error', `Toggle failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/extensions/:id/remove', async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id || '').trim().toLowerCase();
        await browserManager.removeExtension(id);
        invalidateSiteSettingsCache();
        setFlash(res, 'success', `Removed extension "${id}".`);
    } catch (err) {
        setFlash(res, 'error', `Remove failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/:id/install', async (req: Request, res: Response) => {
    try {
        const record = await browserManager.installItem(String(req.params.id || '').trim().toLowerCase());
        invalidateSiteSettingsCache();
        setFlash(res, 'success', `Installed ${record.name} v${record.version} (${record.source === 'github' ? 'from GitHub' : 'from bundled catalog'}).`);
    } catch (err) {
        setFlash(res, 'error', `Install failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/:id/activate', async (req: Request, res: Response) => {
    try {
        const record = await browserManager.activateTheme(String(req.params.id || '').trim().toLowerCase());
        invalidateSiteSettingsCache();
        setFlash(res, 'success', `${record.name} is now active across the Client Panel and Admin Control Panel.`);
    } catch (err) {
        setFlash(res, 'error', `Activation failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

router.post('/browser/:id/uninstall', async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id || '').trim().toLowerCase();
        await browserManager.uninstallItem(id);
        invalidateSiteSettingsCache();
        setFlash(res, 'success', `Uninstalled "${id}".`);
    } catch (err) {
        setFlash(res, 'error', `Uninstall failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/browser');
});

// Playit.gg PM2 Tunnel Overview (only available when enabled in Admin Settings)
router.get('/playit', async (req: Request, res: Response) => {
    if (!(await isPlayitEnabled())) {
        setFlash(res, 'error', 'Playit.gg is currently disabled. Enable it in Panel Settings first.');
        res.redirect('/admin/settings');
        return;
    }
    const [pm2Bin, playitDaemonBin, playitCliBin, servers] = await Promise.all([
        playitManager.findPm2Binary(),
        playitManager.findPlayitDaemonBinary(),
        playitManager.findPlayitCliBinary(),
        db.query<any>(
            `SELECT s.id, s.uuid, s.uuidShort, s.name, COALESCE(a.port, 25565) AS primary_port
             FROM servers s
             LEFT JOIN allocations a ON a.id = s.allocation_id
             ORDER BY s.id ASC`
        ),
    ]);
    const playitVersion = await playitManager.getPlayitVersion(playitCliBin);
    const serverStatuses = await Promise.all(
        servers.map(async (s) => ({
            server: s,
            playit: await playitManager.getStatus({
                id: Number(s.id),
                uuid: String(s.uuid),
                uuidShort: String(s.uuidShort),
                name: String(s.name),
                primaryPort: Number(s.primary_port || 25565),
                minecraftStatus: processManager.getState(String(s.uuid)),
            }),
        }))
    );
    await renderAdmin(req, res, 'playit', {
        pm2Available: Boolean(pm2Bin),
        pm2Path: pm2Bin,
        binaryInstalled: Boolean(playitDaemonBin && playitCliBin),
        binaryPath: playitDaemonBin,
        binaryVersion: playitVersion,
        serverStatuses,
    });
});

router.post('/playit/install', async (_req: Request, res: Response) => {
    if (!(await isPlayitEnabled())) {
        setFlash(res, 'error', 'Playit.gg is currently disabled. Enable it in Panel Settings first.');
        res.redirect('/admin/settings');
        return;
    }
    try {
        const binPath = await playitManager.ensurePlayitBinary();
        setFlash(res, 'success', `Playit.gg CLI binary ready at ${binPath}.`);
    } catch (err) {
        setFlash(res, 'error', `Failed to install Playit.gg binary: ${(err as Error).message}`);
    }
    res.redirect('/admin/playit');
});

router.post('/playit/:id/:action(start|stop|restart)', async (req: Request, res: Response) => {
    if (!(await isPlayitEnabled())) {
        setFlash(res, 'error', 'Playit.gg is currently disabled. Enable it in Panel Settings first.');
        res.redirect('/admin/settings');
        return;
    }
    const server = await db.queryOne<any>(
        `SELECT s.id, s.uuid, s.uuidShort, s.name, COALESCE(a.port, 25565) AS primary_port
         FROM servers s
         LEFT JOIN allocations a ON a.id = s.allocation_id
         WHERE s.id = ?`,
        [req.params.id]
    );
    if (!server) {
        setFlash(res, 'error', 'Server not found.');
        res.redirect('/admin/playit');
        return;
    }
    const target = {
        id: Number(server.id),
        uuid: String(server.uuid),
        uuidShort: String(server.uuidShort),
        name: String(server.name),
        primaryPort: Number(server.primary_port || 25565),
    };
    try {
        if (req.params.action === 'start') await playitManager.start(target);
        else if (req.params.action === 'stop') await playitManager.stop(target);
        else await playitManager.restart(target);
        setFlash(res, 'success', `Playit.gg agent ${req.params.action} succeeded for ${server.name}.`);
    } catch (err) {
        setFlash(res, 'error', `Playit.gg ${req.params.action} failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/playit');
});

// Application API
router.get('/api', async (req: Request, res: Response) => {
    const keys = await db.query<any>('SELECT * FROM api_keys WHERE key_type = 2 ORDER BY id DESC');
    const newToken = req.cookies?.['pterodactyl_new_apikey'] || '';
    if (newToken) res.clearCookie('pterodactyl_new_apikey');
    await renderAdmin(req, res, 'api', { keys, newToken });
});

router.post('/api/new', async (req: Request, res: Response) => {
    const memo = String(req.body?.memo || '').trim();
    const identifier = crypto.randomBytes(8).toString('hex');
    const secret = crypto.randomBytes(24).toString('hex');
    await db.execute(
        `INSERT INTO api_keys (
            user_id, key_type, identifier, token, memo,
            r_servers, r_nodes, r_allocations, r_users, r_locations, r_nests, r_eggs, r_database_hosts, r_server_databases
        ) VALUES (?, 2, ?, ?, ?, 2, 2, 2, 2, 2, 2, 2, 2, 2)`,
        [req.user!.id, identifier, sha256Hex(secret), memo]
    );
    res.cookie('pterodactyl_new_apikey', `ptla_${identifier}${secret}`, { httpOnly: false, path: '/', maxAge: 30_000 });
    res.redirect('/admin/api');
});

router.post('/api/delete/:id', async (req: Request, res: Response) => {
    await db.execute('DELETE FROM api_keys WHERE id = ? AND key_type = 2', [req.params.id]);
    setFlash(res, 'success', 'API key deleted.');
    res.redirect('/admin/api');
});

// Databases
router.get('/databases', async (req: Request, res: Response) => {
    const hosts = await db.query<any>(
        `SELECT dh.*, (SELECT COUNT(*) FROM databases d WHERE d.database_host_id = dh.id) AS db_count
         FROM database_hosts dh ORDER BY dh.id ASC`
    );
    await renderAdmin(req, res, 'databases', { hosts });
});

router.post('/databases', async (req: Request, res: Response) => {
    const { name, host, port, username, password } = req.body || {};
    await db.execute(
        'INSERT INTO database_hosts (name, host, port, username, password, node_id) VALUES (?, ?, ?, ?, ?, 1)',
        [String(name), String(host), Number(port || 3306), String(username), String(password)]
    );
    setFlash(res, 'success', 'Database host created.');
    res.redirect('/admin/databases');
});

router.post('/databases/delete/:id', async (req: Request, res: Response) => {
    await db.execute('DELETE FROM database_hosts WHERE id = ?', [req.params.id]);
    setFlash(res, 'success', 'Database host removed.');
    res.redirect('/admin/databases');
});

// Locations
router.get('/locations', async (req: Request, res: Response) => {
    const locations = await db.query<any>(
        `SELECT l.*, (SELECT COUNT(*) FROM servers s JOIN nodes n ON n.id = s.node_id WHERE n.location_id = l.id) AS server_count
         FROM locations l ORDER BY l.id ASC`
    );
    await renderAdmin(req, res, 'locations', { locations });
});

router.post('/locations', async (req: Request, res: Response) => {
    const short = String(req.body?.short || '').trim();
    const long = String(req.body?.long || '').trim();
    if (short && long) {
        await db.execute('INSERT INTO locations (short, `long`) VALUES (?, ?)', [short, long]);
        setFlash(res, 'success', 'Location created.');
    }
    res.redirect('/admin/locations');
});

// Allocations (Supports Local Node #1 and External Wings Nodes)
router.get('/allocations', async (req: Request, res: Response) => {
    const nodes = await db.query<any>('SELECT * FROM nodes ORDER BY id ASC');
    const selectedNodeId = Number(req.query.node_id || 1);
    const node = nodes.find((n) => Number(n.id) === selectedNodeId) || nodes[0];
    const allocations = await db.query<any>(
        `SELECT a.*, s.name AS server_name
         FROM allocations a
         LEFT JOIN servers s ON s.id = a.server_id
         WHERE a.node_id = ?
         ORDER BY a.port ASC`,
        [node.id]
    );
    await renderAdmin(req, res, 'allocations', { node, nodes, allocations });
});

router.post('/allocations', async (req: Request, res: Response) => {
    const nodeId = Math.max(1, Number(req.body?.node_id || 1));
    const ip = String(req.body?.ip || '0.0.0.0').trim();
    const ipAlias = req.body?.ip_alias ? String(req.body.ip_alias).trim() : null;
    const portsRaw = String(req.body?.ports || '').trim();

    const ports: number[] = [];
    for (const part of portsRaw.split(',')) {
        const trimmed = part.trim();
        if (trimmed.includes('-')) {
            const [s, e] = trimmed.split('-').map(Number);
            if (Number.isInteger(s) && Number.isInteger(e) && e >= s && e - s <= 100) {
                for (let p = s; p <= e; p++) ports.push(p);
            }
        } else {
            const p = Number(trimmed);
            if (Number.isInteger(p) && p >= 1024 && p <= 65535) ports.push(p);
        }
    }

    for (const port of ports) {
        const exists = await db.queryOne('SELECT id FROM allocations WHERE node_id = ? AND ip = ? AND port = ?', [
            nodeId,
            ip,
            port,
        ]);
        if (!exists) {
            await db.execute('INSERT INTO allocations (node_id, ip, ip_alias, port) VALUES (?, ?, ?, ?)', [
                nodeId,
                ip,
                ipAlias,
                port,
            ]);
        }
    }
    setFlash(res, 'success', `Added ${ports.length} allocation(s) on ${ip}.`);
    res.redirect(`/admin/allocations?node_id=${nodeId}`);
});

router.post('/allocations/delete/:id', async (req: Request, res: Response) => {
    await db.execute('DELETE FROM allocations WHERE id = ? AND server_id IS NULL', [req.params.id]);
    setFlash(res, 'success', 'Allocation removed.');
    res.redirect('/admin/allocations');
});

router.post('/allocations/delete-mass', async (req: Request, res: Response) => {
    const rawIds = req.body?.ids;
    const idList = (Array.isArray(rawIds) ? rawIds : typeof rawIds === 'string' ? [rawIds] : [])
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n > 0);

    if (idList.length === 0) {
        setFlash(res, 'error', 'No unused allocations selected.');
        res.redirect('/admin/allocations');
        return;
    }

    const placeholders = idList.map(() => '?').join(', ');
    const result = await db.execute(
        `DELETE FROM allocations WHERE id IN (${placeholders}) AND server_id IS NULL`,
        idList
    );
    setFlash(res, 'success', `Removed ${result.affectedRows} unused allocation(s).`);
    res.redirect('/admin/allocations');
});

// Users
router.get('/users', async (req: Request, res: Response) => {
    const query = String(req.query.query || '').trim();
    let rows = await db.query<any>(
        `SELECT u.*, (SELECT COUNT(*) FROM servers s WHERE s.owner_id = u.id) AS servers_count
         FROM users u ORDER BY u.id ASC`
    );
    if (query) {
        const q = query.toLowerCase();
        rows = rows.filter(
            (u) =>
                u.email.toLowerCase().includes(q) ||
                u.username.toLowerCase().includes(q) ||
                u.name_first.toLowerCase().includes(q) ||
                u.name_last.toLowerCase().includes(q)
        );
    }
    const users = rows.map((u) => ({ ...u, avatar: gravatarUrl(u.email) }));
    await renderAdmin(req, res, 'users', { users, query });
});

router.get('/users/new', async (req: Request, res: Response) => {
    await renderAdmin(req, res, 'users-new');
});

router.post('/users/new', async (req: Request, res: Response) => {
    const { email, username, name_first, name_last, password, root_admin } = req.body || {};
    if (!email || !username || !name_first || !name_last || !password) {
        setFlash(res, 'error', 'All user fields are required.');
        res.redirect('/admin/users/new');
        return;
    }
    const existing = await db.queryOne('SELECT id FROM users WHERE email = ? OR username = ?', [
        String(email).trim(),
        String(username).trim().toLowerCase(),
    ]);
    if (existing) {
        setFlash(res, 'error', 'A user with that email or username already exists.');
        res.redirect('/admin/users/new');
        return;
    }
    const hash = await bcrypt.hash(String(password), 10);
    const result = await db.execute(
        `INSERT INTO users (uuid, username, email, name_first, name_last, password, language, root_admin, gravatar)
         VALUES (?, ?, ?, ?, ?, ?, 'en', ?, 1)`,
        [
            crypto.randomUUID(),
            String(username).trim().toLowerCase(),
            String(email).trim(),
            String(name_first).trim(),
            String(name_last).trim(),
            hash,
            root_admin === '1' ? 1 : 0,
        ]
    );
    setFlash(res, 'success', 'User account created.');
    res.redirect(`/admin/users/view/${result.insertId}`);
});

router.get('/users/view/:id', async (req: Request, res: Response) => {
    const user = await db.queryOne<any>('SELECT * FROM users WHERE id = ?', [req.params.id]);
    if (!user) {
        res.redirect('/admin/users');
        return;
    }
    const owned = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM servers WHERE owner_id = ?', [user.id]);
    await renderAdmin(req, res, 'users-view', { user, ownedServers: owned?.cnt || 0 });
});

router.post('/users/view/:id', async (req: Request, res: Response) => {
    const { email, username, name_first, name_last, password, root_admin } = req.body || {};
    await db.execute('UPDATE users SET email = ?, username = ?, name_first = ?, name_last = ?, root_admin = ? WHERE id = ?', [
        String(email).trim(),
        String(username).trim().toLowerCase(),
        String(name_first).trim(),
        String(name_last).trim(),
        root_admin === '1' ? 1 : 0,
        req.params.id,
    ]);
    if (password && String(password).length >= 8) {
        const hash = await bcrypt.hash(String(password), 10);
        await db.execute('UPDATE users SET password = ? WHERE id = ?', [hash, req.params.id]);
    }
    setFlash(res, 'success', 'User account updated.');
    res.redirect(`/admin/users/view/${req.params.id}`);
});

router.post('/users/delete/:id', async (req: Request, res: Response) => {
    if (Number(req.params.id) === req.user!.id) {
        setFlash(res, 'error', 'You cannot delete your own account.');
        res.redirect(`/admin/users/view/${req.params.id}`);
        return;
    }
    const owned = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM servers WHERE owner_id = ?', [
        req.params.id,
    ]);
    if ((owned?.cnt || 0) > 0) {
        setFlash(res, 'error', 'Cannot delete a user who owns active servers.');
        res.redirect(`/admin/users/view/${req.params.id}`);
        return;
    }
    await db.execute('DELETE FROM users WHERE id = ?', [req.params.id]);
    setFlash(res, 'success', 'User deleted.');
    res.redirect('/admin/users');
});

// Servers
router.get('/servers', async (req: Request, res: Response) => {
    const query = String(req.query.query || '').trim();
    let servers = await db.query<any>(
        `SELECT s.*, u.username AS owner_username, e.name AS egg_name, a.ip, a.port, n.name AS node_name
         FROM servers s
         JOIN users u ON u.id = s.owner_id
         JOIN eggs e ON e.id = s.egg_id
         JOIN nodes n ON n.id = s.node_id
         LEFT JOIN allocations a ON a.id = s.allocation_id
         ORDER BY s.id ASC`
    );
    if (query) {
        const q = query.toLowerCase();
        servers = servers.filter(
            (s) => s.name.toLowerCase().includes(q) || s.uuid.toLowerCase().includes(q) || s.owner_username.toLowerCase().includes(q)
        );
    }
    await renderAdmin(req, res, 'servers', { servers, query });
});

router.get('/servers/new', async (req: Request, res: Response) => {
    const users = await db.query<any>('SELECT id, username, email FROM users ORDER BY id ASC');
    const nodes = await db.query<any>('SELECT * FROM nodes ORDER BY id ASC');
    const node = nodes[0];
    const freeAllocations = await db.query<any>(
        'SELECT * FROM allocations WHERE server_id IS NULL ORDER BY node_id ASC, port ASC'
    );
    const nests = await db.query<any>('SELECT * FROM nests ORDER BY id ASC');
    const eggs = await db.query<any>('SELECT * FROM eggs ORDER BY id ASC');
    await renderAdmin(req, res, 'servers-new', { users, node, nodes, freeAllocations, nests, eggs });
});

router.post('/servers/new', async (req: Request, res: Response) => {
    const {
        name,
        owner_id,
        description,
        node_id,
        allocation_id,
        memory,
        disk,
        cpu,
        database_limit,
        allocation_limit,
        backup_limit,
        nest_id,
        egg_id,
        minecraft_version,
        image,
        startup,
        skip_scripts,
        start_on_completion,
    } = req.body || {};

    const alloc = await db.queryOne<any>('SELECT * FROM allocations WHERE id = ? AND server_id IS NULL', [
        Number(allocation_id),
    ]);
    if (!alloc) {
        setFlash(res, 'error', 'Selected allocation is invalid or already assigned.');
        res.redirect('/admin/servers/new');
        return;
    }

    const targetNodeId = Number(alloc.node_id || node_id || 1);
    const egg = await db.queryOne<any>('SELECT * FROM eggs WHERE id = ?', [Number(egg_id)]);
    if (!egg) {
        setFlash(res, 'error', 'Selected server software egg was not found.');
        res.redirect('/admin/servers/new');
        return;
    }

    const parseLimit = (val: unknown, defaultVal: number): number => {
        if (val === undefined || val === null || String(val).trim() === '') return defaultVal;
        const n = Number(val);
        return Number.isFinite(n) && n >= 0 ? Math.floor(n) : defaultVal;
    };

    const uuid = crypto.randomUUID();
    const uuidShort = uuid.split('-')[0];
    const skipScripts = skip_scripts === '1' ? 1 : 0;

    const resIns = await db.execute(
        `INSERT INTO servers (
            uuid, uuidShort, node_id, name, description, status, skip_scripts, owner_id,
            memory, swap, disk, io, cpu, oom_disabled, allocation_id, nest_id, egg_id,
            startup, image, allocation_limit, database_limit, backup_limit, installed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 500, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            uuid,
            uuidShort,
            targetNodeId,
            String(name).trim(),
            String(description || ''),
            skipScripts || isExternalNodeId(targetNodeId) ? null : 'installing',
            skipScripts,
            Number(owner_id),
            parseLimit(memory, 2048),
            parseLimit(disk, 10240),
            parseLimit(cpu, 0),
            alloc.id,
            Number(nest_id || egg.nest_id),
            egg.id,
            String(startup || egg.startup),
            String(image || 'java:auto'),
            parseLimit(allocation_limit, 1),
            parseLimit(database_limit, 0),
            parseLimit(backup_limit, 5),
            skipScripts || isExternalNodeId(targetNodeId) ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
        ]
    );
    const serverId = resIns.insertId;
    await db.execute('UPDATE allocations SET server_id = ? WHERE id = ?', [serverId, alloc.id]);

    // Populate server_variables from egg_variables
    const eggVars = await db.query<any>('SELECT * FROM egg_variables WHERE egg_id = ?', [egg.id]);
    for (const ev of eggVars) {
        let val = ev.default_value;
        if (ev.env_variable === 'MINECRAFT_VERSION' && minecraft_version) {
            val = String(minecraft_version).trim();
        }
        await db.execute('INSERT INTO server_variables (server_id, variable_id, variable_value) VALUES (?, ?, ?)', [
            serverId,
            ev.id,
            val,
        ]);
    }

    if (isExternalNodeId(targetNodeId)) {
        const extNode = await getNodeById(targetNodeId);
        if (extNode) {
            wingsClient.syncServer(extNode, uuid).catch(() => {});
        }
    } else {
        fs.mkdirSync(path.join(config.paths.serversDir, uuid), { recursive: true });
        if (!skipScripts) {
            processManager
                .installServer(serverId)
                .then(async () => {
                    if (start_on_completion === '1') {
                        await processManager.startServer(serverId).catch(() => {});
                    }
                })
                .catch(() => {});
        }
    }

    setFlash(res, 'success', `Server "${name}" created successfully.`);
    res.redirect(`/admin/servers/view/${serverId}`);
});

router.get('/servers/view/:id', async (req: Request, res: Response) => {
    const server = await db.queryOne<any>(
        `SELECT s.*, e.name AS egg_name, a.ip, a.port, n.name AS node_name
         FROM servers s
         JOIN eggs e ON e.id = s.egg_id
         JOIN nodes n ON n.id = s.node_id
         LEFT JOIN allocations a ON a.id = s.allocation_id
         WHERE s.id = ?`,
        [req.params.id]
    );
    if (!server) {
        res.redirect('/admin/servers');
        return;
    }
    let processState = processManager.getState(server.uuid);
    if (isExternalNodeId(server.node_id)) {
        const extNode = await getNodeById(server.node_id);
        if (extNode) {
            try {
                const resStats = await wingsClient.getServerResources(extNode, server.uuid);
                processState = resStats.state as typeof processState;
            } catch {
                processState = 'offline';
            }
        }
    }
    let eligibleMounts: any[] = [];
    try {
        const [candidates, attached] = await Promise.all([
            db.query<any>(
                `SELECT DISTINCT m.*
                 FROM mounts m
                 JOIN mount_node mn ON mn.mount_id = m.id AND mn.node_id = ?
                 JOIN mount_egg me ON me.mount_id = m.id AND me.egg_id = ?
                 ORDER BY m.id ASC`,
                [server.node_id, server.egg_id]
            ),
            db.query<{ mount_id: number }>('SELECT mount_id FROM mount_server WHERE server_id = ?', [server.id]),
        ]);
        const attachedSet = new Set(attached.map((r) => Number(r.mount_id)));
        eligibleMounts = candidates.map((m) => ({ ...m, attached: attachedSet.has(Number(m.id)) }));
    } catch {
        eligibleMounts = [];
    }
    await renderAdmin(req, res, 'servers-view', { server, processState, eligibleMounts });
});

router.post('/servers/view/:id/update', async (req: Request, res: Response) => {
    const { name, description, memory, disk, cpu, database_limit, allocation_limit, backup_limit, startup, image } =
        req.body || {};
    const parseLimit = (val: unknown, defaultVal: number): number => {
        if (val === undefined || val === null || String(val).trim() === '') return defaultVal;
        const n = Number(val);
        return Number.isFinite(n) && n >= 0 ? Math.floor(n) : defaultVal;
    };
    await db.execute(
        `UPDATE servers SET name = ?, description = ?, memory = ?, disk = ?, cpu = ?, database_limit = ?, allocation_limit = ?, backup_limit = ?, startup = ?, image = ? WHERE id = ?`,
        [
            String(name).trim(),
            String(description || ''),
            parseLimit(memory, 2048),
            parseLimit(disk, 10240),
            parseLimit(cpu, 0),
            parseLimit(database_limit, 0),
            parseLimit(allocation_limit, 1),
            parseLimit(backup_limit, 5),
            String(startup),
            String(image || 'java:auto'),
            req.params.id,
        ]
    );
    setFlash(res, 'success', 'Server details updated.');
    res.redirect(`/admin/servers/view/${req.params.id}`);
});

router.post('/servers/view/:id/reinstall', async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    const server = await db.queryOne<any>('SELECT * FROM servers WHERE id = ?', [id]);
    if (server && isExternalNodeId(server.node_id)) {
        const extNode = await getNodeById(server.node_id);
        if (extNode) {
            wingsClient.reinstallServer(extNode, server.uuid).catch(() => {});
        }
    } else {
        processManager.installServer(id).catch(() => {});
    }
    setFlash(res, 'success', 'Server software installation started in background.');
    res.redirect(`/admin/servers/view/${id}`);
});

router.post('/servers/view/:id/suspension', async (req: Request, res: Response) => {
    const server = await db.queryOne<any>('SELECT * FROM servers WHERE id = ?', [req.params.id]);
    if (server) {
        if (server.status === 'suspended') {
            await db.execute('UPDATE servers SET status = NULL WHERE id = ?', [server.id]);
            setFlash(res, 'success', 'Server unsuspended.');
        } else {
            if (isExternalNodeId(server.node_id)) {
                const extNode = await getNodeById(server.node_id);
                if (extNode) await wingsClient.sendPowerAction(extNode, server.uuid, 'kill').catch(() => {});
            } else {
                await processManager.stopServer(server.id, true);
            }
            await db.execute("UPDATE servers SET status = 'suspended' WHERE id = ?", [server.id]);
            setFlash(res, 'success', 'Server suspended.');
        }
    }
    res.redirect(`/admin/servers/view/${req.params.id}`);
});

router.post('/servers/view/:id/delete', async (req: Request, res: Response) => {
    const server = await db.queryOne<any>('SELECT * FROM servers WHERE id = ?', [req.params.id]);
    if (server) {
        if (isExternalNodeId(server.node_id)) {
            const extNode = await getNodeById(server.node_id);
            if (extNode) await wingsClient.deleteServer(extNode, server.uuid).catch(() => {});
        } else {
            await processManager.stopServer(server.id, true);
            fs.rmSync(path.join(config.paths.serversDir, server.uuid), { recursive: true, force: true });
            fs.rmSync(path.join(config.paths.backupsDir, server.uuid), { recursive: true, force: true });
        }
        await db.execute('UPDATE allocations SET server_id = NULL WHERE server_id = ?', [server.id]);
        await db.execute('DELETE FROM servers WHERE id = ?', [server.id]);
        setFlash(res, 'success', `Server "${server.name}" deleted.`);
    }
    res.redirect('/admin/servers');
});

// Nests & Official Pterodactyl Egg .json Importer
router.get('/nests', async (req: Request, res: Response) => {
    const [eggs, nests] = await Promise.all([
        db.query<any>(
            `SELECT e.*, n.name AS nest_name FROM eggs e JOIN nests n ON n.id = e.nest_id ORDER BY n.id ASC, e.id ASC`
        ),
        db.query<any>('SELECT * FROM nests ORDER BY id ASC'),
    ]);
    await renderAdmin(req, res, 'nests', { eggs, nests });
});

router.post('/nests/import-egg', extensionZipUpload.single('egg_file'), async (req: Request, res: Response) => {
    try {
        if (!req.file?.buffer) throw new Error('Please upload a Pterodactyl Egg .json file.');
        const nestId = Number(req.body?.nest_id || 1);
        const parsed = JSON.parse(req.file.buffer.toString('utf8'));
        const name = String(parsed?.name || '').trim();
        if (!name) throw new Error('Invalid Egg JSON: missing "name" field.');

        const uuid = crypto.randomUUID();
        const author = String(parsed?.author || 'imported@pterodactyl.io').trim();
        const description = String(parsed?.description || '').trim();
        const startup = String(parsed?.startup || '').trim();
        const dockerImages = JSON.stringify(parsed?.docker_images || { Default: parsed?.image || 'ghcr.io/pterodactyl/yolks:java_21' });
        const features = JSON.stringify(parsed?.features || []);
        const configFiles = typeof parsed?.config?.files === 'string' ? parsed.config.files : JSON.stringify(parsed?.config?.files || {});
        const configStartup = typeof parsed?.config?.startup === 'string' ? parsed.config.startup : JSON.stringify(parsed?.config?.startup || {});
        const configLogs = typeof parsed?.config?.logs === 'string' ? parsed.config.logs : JSON.stringify(parsed?.config?.logs || {});
        const configStop = String(parsed?.config?.stop || 'stop');
        const scriptInstall = String(parsed?.scripts?.installation?.script || '#!/bin/bash\necho "Imported Egg"');
        const scriptContainer = String(parsed?.scripts?.installation?.container || 'alpine:3.18');
        const scriptEntry = String(parsed?.scripts?.installation?.entrypoint || 'ash');

        const inserted = await db.execute(
            `INSERT INTO eggs (uuid, nest_id, author, name, description, features, docker_images, file_denylist,
             config_files, config_startup, config_logs, config_stop, startup, script_container, script_entry, script_install, software_type)
             VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, 'custom')`,
            [
                uuid, nestId, author, name, description, features, dockerImages,
                configFiles, configStartup, configLogs, configStop, startup,
                scriptContainer, scriptEntry, scriptInstall,
            ]
        );
        const eggId = Number(inserted.insertId);
        const vars = Array.isArray(parsed?.variables) ? parsed.variables : [];
        for (const v of vars) {
            if (!v?.env_variable) continue;
            await db.execute(
                `INSERT INTO egg_variables (egg_id, name, description, env_variable, default_value, user_viewable, user_editable, rules)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    eggId,
                    String(v.name || v.env_variable),
                    String(v.description || ''),
                    String(v.env_variable),
                    String(v.default_value ?? ''),
                    v.user_viewable === false ? 0 : 1,
                    v.user_editable === false ? 0 : 1,
                    String(v.rules || 'nullable|string'),
                ]
            );
        }
        setFlash(res, 'success', `Imported Pterodactyl Egg "${name}" (#${eggId}) with ${vars.length} variable(s).`);
    } catch (err) {
        setFlash(res, 'error', `Egg import failed: ${(err as Error).message}`);
    }
    res.redirect('/admin/nests');
});


// =========================================================================
// Server Mounts Attach / Detach
// =========================================================================
router.post('/servers/view/:id/mounts/:mountId/attach', async (req: Request, res: Response) => {
    const serverId = Number(req.params.id);
    const mountId = Number(req.params.mountId);
    try {
        await db.execute('INSERT INTO mount_server (mount_id, server_id) VALUES (?, ?)', [mountId, serverId]);
        setFlash(res, 'success', 'Mount attached to server.');
    } catch {
        setFlash(res, 'info', 'Mount is already attached.');
    }
    res.redirect(`/admin/servers/view/${serverId}`);
});

router.post('/servers/view/:id/mounts/:mountId/detach', async (req: Request, res: Response) => {
    const serverId = Number(req.params.id);
    const mountId = Number(req.params.mountId);
    await db.execute('DELETE FROM mount_server WHERE mount_id = ? AND server_id = ?', [mountId, serverId]);
    setFlash(res, 'success', 'Mount detached from server.');
    res.redirect(`/admin/servers/view/${serverId}`);
});

// =========================================================================
// Mounts CRUD (/admin/mounts)
// =========================================================================
router.get('/mounts', async (req: Request, res: Response) => {
    const mounts = await db.query<any>(
        `SELECT m.*,
                (SELECT COUNT(*) FROM mount_egg me WHERE me.mount_id = m.id) AS eggs_count,
                (SELECT COUNT(*) FROM mount_node mn WHERE mn.mount_id = m.id) AS nodes_count,
                (SELECT COUNT(*) FROM mount_server ms WHERE ms.mount_id = m.id) AS servers_count
         FROM mounts m
         ORDER BY m.id ASC`
    );
    await renderAdmin(req, res, 'mounts', { mounts });
});

router.post('/mounts', async (req: Request, res: Response) => {
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim() || null;
    const source = String(req.body?.source || '').trim();
    const target = String(req.body?.target || '').trim();
    const readOnly = req.body?.read_only === '1' ? 1 : 0;
    const userMountable = req.body?.user_mountable === '1' ? 1 : 0;

    if (!name || !source || !target) {
        setFlash(res, 'error', 'Name, Source path, and Target path are required.');
        res.redirect('/admin/mounts');
        return;
    }
    try {
        const inserted = await db.execute(
            `INSERT INTO mounts (uuid, name, description, source, target, read_only, user_mountable)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [crypto.randomUUID(), name, description, source, target, readOnly, userMountable]
        );
        setFlash(res, 'success', `Created mount "${name}".`);
        res.redirect(`/admin/mounts/view/${inserted.insertId}`);
    } catch (err) {
        setFlash(res, 'error', `Failed to create mount: ${(err as Error).message}`);
        res.redirect('/admin/mounts');
    }
});

router.get('/mounts/view/:id', async (req: Request, res: Response) => {
    const mountId = Number(req.params.id);
    const mount = await db.queryOne<any>('SELECT * FROM mounts WHERE id = ?', [mountId]);
    if (!mount) {
        setFlash(res, 'error', 'Mount not found.');
        res.redirect('/admin/mounts');
        return;
    }
    const [attachedEggs, allEggs, attachedNodes, allNodes] = await Promise.all([
        db.query<any>('SELECT e.id, e.name FROM eggs e JOIN mount_egg me ON me.egg_id = e.id WHERE me.mount_id = ? ORDER BY e.id ASC', [mountId]),
        db.query<any>('SELECT id, name FROM eggs ORDER BY id ASC'),
        db.query<any>('SELECT n.id, n.name, n.fqdn FROM nodes n JOIN mount_node mn ON mn.node_id = n.id WHERE mn.mount_id = ? ORDER BY n.id ASC', [mountId]),
        db.query<any>('SELECT id, name, fqdn FROM nodes ORDER BY id ASC'),
    ]);
    await renderAdmin(req, res, 'mounts-view', { mount, attachedEggs, allEggs, attachedNodes, allNodes });
});

router.post('/mounts/view/:id', async (req: Request, res: Response) => {
    const mountId = Number(req.params.id);
    await db.execute(
        `UPDATE mounts SET name = ?, description = ?, source = ?, target = ?, read_only = ?, user_mountable = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [
            String(req.body?.name || '').trim(),
            String(req.body?.description || '').trim() || null,
            String(req.body?.source || '').trim(),
            String(req.body?.target || '').trim(),
            req.body?.read_only === '1' ? 1 : 0,
            req.body?.user_mountable === '1' ? 1 : 0,
            mountId,
        ]
    );
    setFlash(res, 'success', 'Mount updated.');
    res.redirect(`/admin/mounts/view/${mountId}`);
});

router.post('/mounts/view/:id/delete', async (req: Request, res: Response) => {
    const mountId = Number(req.params.id);
    await db.execute('DELETE FROM mounts WHERE id = ?', [mountId]);
    setFlash(res, 'success', `Deleted mount #${mountId}.`);
    res.redirect('/admin/mounts');
});

router.post('/mounts/view/:id/eggs', async (req: Request, res: Response) => {
    const mountId = Number(req.params.id);
    const eggId = Number(req.body?.egg_id);
    try {
        await db.execute('INSERT INTO mount_egg (mount_id, egg_id) VALUES (?, ?)', [mountId, eggId]);
        setFlash(res, 'success', 'Egg attached to mount.');
    } catch {
        setFlash(res, 'info', 'Egg is already attached.');
    }
    res.redirect(`/admin/mounts/view/${mountId}`);
});

router.post('/mounts/view/:id/eggs/:eggId/delete', async (req: Request, res: Response) => {
    await db.execute('DELETE FROM mount_egg WHERE mount_id = ? AND egg_id = ?', [Number(req.params.id), Number(req.params.eggId)]);
    setFlash(res, 'success', 'Egg removed from mount.');
    res.redirect(`/admin/mounts/view/${req.params.id}`);
});

router.post('/mounts/view/:id/nodes', async (req: Request, res: Response) => {
    const mountId = Number(req.params.id);
    const nodeId = Number(req.body?.node_id);
    try {
        await db.execute('INSERT INTO mount_node (mount_id, node_id) VALUES (?, ?)', [mountId, nodeId]);
        setFlash(res, 'success', 'Node attached to mount.');
    } catch {
        setFlash(res, 'info', 'Node is already attached.');
    }
    res.redirect(`/admin/mounts/view/${mountId}`);
});

router.post('/mounts/view/:id/nodes/:nodeId/delete', async (req: Request, res: Response) => {
    await db.execute('DELETE FROM mount_node WHERE mount_id = ? AND node_id = ?', [Number(req.params.id), Number(req.params.nodeId)]);
    setFlash(res, 'success', 'Node removed from mount.');
    res.redirect(`/admin/mounts/view/${req.params.id}`);
});

export default router;

