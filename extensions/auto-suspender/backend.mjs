import { Router } from 'express';

let cronStarted = false;
let cronTimer = null;

function escHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function ensureTable(db) {
    const driver = db.getDriver();
    if (driver === 'mysql') {
        await db.execRaw(`
            CREATE TABLE IF NOT EXISTS server_expirations (
                id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                server_id INT UNSIGNED NOT NULL UNIQUE,
                expires_at DATETIME NULL,
                suspend_reason VARCHAR(255) NOT NULL DEFAULT 'Server Suspended — Contact Admin / Renew',
                auto_suspend TINYINT(1) NOT NULL DEFAULT 1,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);
    } else {
        await db.execRaw(`
            CREATE TABLE IF NOT EXISTS server_expirations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                server_id INTEGER NOT NULL UNIQUE,
                expires_at TEXT NULL,
                suspend_reason TEXT NOT NULL DEFAULT 'Server Suspended — Contact Admin / Renew',
                auto_suspend INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `);
    }
}

async function runSuspensionSweep(ctx) {
    const { db, processManager, wingsClient, isExternalNodeId, logger } = ctx;
    try {
        await ensureTable(db);
        const nowIso = new Date().toISOString().slice(0, 19).replace('T', ' ');
        const expired = await db.query(
            `SELECT e.server_id, e.expires_at, e.suspend_reason, s.uuid, s.name, s.node_id, s.status
             FROM server_expirations e
             JOIN servers s ON s.id = e.server_id
             WHERE e.auto_suspend = 1
               AND e.expires_at IS NOT NULL
               AND e.expires_at <= ?
               AND (s.status IS NULL OR s.status != 'suspended')`,
            [nowIso]
        );

        for (const srv of expired) {
            try {
                if (isExternalNodeId && isExternalNodeId(srv.node_id) && wingsClient) {
                    const node = await db.queryOne('SELECT * FROM nodes WHERE id = ?', [srv.node_id]);
                    if (node) {
                        await wingsClient.sendPowerAction(node, srv.uuid, 'kill').catch(() => {});
                    }
                } else if (processManager) {
                    await processManager.powerAction(srv.server_id, 'kill').catch(() => {});
                }
                await db.execute("UPDATE servers SET status = 'suspended', updated_at = CURRENT_TIMESTAMP WHERE id = ?", [
                    srv.server_id,
                ]);
                logger?.info?.(`[ext:auto-suspender] Auto-suspended expired server #${srv.server_id} (${srv.name})`);
            } catch (err) {
                logger?.warn?.(`[ext:auto-suspender] Failed suspending server #${srv.server_id}: ${err?.message || err}`);
            }
        }
    } catch (err) {
        logger?.warn?.(`[ext:auto-suspender] Sweep error: ${err?.message || err}`);
    }
}

export default async function registerExtension(ctx) {
    const { db, requireAdmin, requireAuth, processManager, wingsClient, isExternalNodeId } = ctx;
    await ensureTable(db);

    if (!cronStarted) {
        cronStarted = true;
        cronTimer = setInterval(() => {
            void runSuspensionSweep(ctx);
        }, 5 * 60 * 1000);
        if (typeof cronTimer.unref === 'function') cronTimer.unref();
        // Run an initial sweep 15 seconds after boot
        const bootTimer = setTimeout(() => void runSuspensionSweep(ctx), 15_000);
        if (typeof bootTimer.unref === 'function') bootTimer.unref();
    }

    const router = Router();

    // Client-side API: returns suspended or expiring servers for the logged-in user
    router.get('/ext/auto-suspender/api/my-status', requireAuth, async (req, res) => {
        try {
            const rows = await db.query(
                `SELECT s.id, s.uuid, s.uuidShort, s.name, s.status,
                        e.expires_at, e.suspend_reason, e.auto_suspend
                 FROM servers s
                 LEFT JOIN server_expirations e ON e.server_id = s.id
                 WHERE s.owner_id = ?
                 ORDER BY s.id ASC`,
                [req.user.id]
            );
            res.json({ servers: rows });
        } catch (err) {
            res.status(500).json({ error: err?.message || 'Failed to check suspension status' });
        }
    });

    // Admin management page
    router.get('/admin/extensions/auto-suspender', requireAdmin, async (req, res) => {
        await ensureTable(db);
        const rows = await db.query(
            `SELECT s.id, s.name, s.uuidShort, s.status, u.username AS owner_username,
                    e.expires_at, e.suspend_reason, e.auto_suspend
             FROM servers s
             JOIN users u ON u.id = s.owner_id
             LEFT JOIN server_expirations e ON e.server_id = s.id
             ORDER BY s.id ASC`
        );
        const csrfToken = req.cookies?.['XSRF-TOKEN'] || '';
        const flash = req.query.saved ? `<div class="alert alert-success">${escHtml(req.query.saved)}</div>` : '';

        const tableRows = rows
            .map((r) => {
                const isSusp = r.status === 'suspended';
                const expVal = r.expires_at ? String(r.expires_at).slice(0, 16).replace(' ', 'T') : '';
                const statusBadge = isSusp
                    ? '<span class="label label-danger">Suspended</span>'
                    : '<span class="label label-success">Active</span>';
                return `
                <tr>
                    <td><code>#${r.id}</code></td>
                    <td><strong>${escHtml(r.name)}</strong><br><small class="text-muted">${escHtml(r.uuidShort)} &middot; ${escHtml(r.owner_username)}</small></td>
                    <td>${statusBadge}</td>
                    <td>
                        <form method="POST" action="/admin/extensions/auto-suspender/set" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                            <input type="hidden" name="_token" value="${escHtml(csrfToken)}">
                            <input type="hidden" name="server_id" value="${r.id}">
                            <input type="datetime-local" name="expires_at" value="${escHtml(expVal)}" class="form-control input-sm" style="width:185px;">
                            <input type="text" name="suspend_reason" value="${escHtml(r.suspend_reason || 'Server Suspended — Contact Admin / Renew')}" class="form-control input-sm" style="width:220px;" placeholder="Suspension reason">
                            <button type="submit" class="btn btn-xs btn-primary">Save</button>
                        </form>
                    </td>
                    <td style="white-space:nowrap;">
                        <form method="POST" action="/admin/extensions/auto-suspender/extend" style="display:inline;">
                            <input type="hidden" name="_token" value="${escHtml(csrfToken)}">
                            <input type="hidden" name="server_id" value="${r.id}">
                            <input type="hidden" name="days" value="7">
                            <button type="submit" class="btn btn-xs btn-info">+7d</button>
                        </form>
                        <form method="POST" action="/admin/extensions/auto-suspender/extend" style="display:inline;">
                            <input type="hidden" name="_token" value="${escHtml(csrfToken)}">
                            <input type="hidden" name="server_id" value="${r.id}">
                            <input type="hidden" name="days" value="30">
                            <button type="submit" class="btn btn-xs btn-success">+30d</button>
                        </form>
                        ${
                            isSusp
                                ? `<form method="POST" action="/admin/extensions/auto-suspender/unsuspend" style="display:inline;">
                                       <input type="hidden" name="_token" value="${escHtml(csrfToken)}">
                                       <input type="hidden" name="server_id" value="${r.id}">
                                       <button type="submit" class="btn btn-xs btn-warning">Unsuspend &amp; Start</button>
                                   </form>`
                                : ''
                        }
                    </td>
                </tr>`;
            })
            .join('');

        res.send(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8"><title>Auto-Suspender Manager</title>
<link rel="stylesheet" href="/themes/pterodactyl/vendor/bootstrap/bootstrap.min.css">
<link rel="stylesheet" href="/themes/pterodactyl/vendor/adminlte/admin.min.css">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/4.7.0/css/font-awesome.min.css">
<style>body{background:#181d24;color:#e2e8f0;padding:24px;} .box{background:#1f2733;border-top-color:#f59e0b;color:#e2e8f0;} .table>tbody>tr>td,.table>tbody>tr>th{border-color:#2d3748;vertical-align:middle;} .form-control{background:#0f172a;color:#e2e8f0;border-color:#334155;}</style>
</head>
<body>
<div class="container-fluid" style="max-width:1280px;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
        <h3 style="margin:0;"><i class="fa fa-clock-o text-yellow"></i> Auto-Suspender &amp; Renewal Manager</h3>
        <div>
            <form method="POST" action="/admin/extensions/auto-suspender/sweep" style="display:inline;margin-right:8px;">
                <input type="hidden" name="_token" value="${escHtml(csrfToken)}">
                <button type="submit" class="btn btn-sm btn-warning"><i class="fa fa-refresh"></i> Run Sweep Now</button>
            </form>
            <a href="/admin/browser" class="btn btn-sm btn-default"><i class="fa fa-arrow-left"></i> Back to Store</a>
        </div>
    </div>
    ${flash}
    <div class="box box-warning">
        <div class="box-header with-border">
            <h3 class="box-title">Server Expiration Schedule (Auto-checks every 5 minutes)</h3>
        </div>
        <div class="box-body table-responsive no-padding">
            <table class="table table-hover">
                <tbody>
                    <tr><th>ID</th><th>Server / Owner</th><th>Status</th><th>Expiry &amp; Suspension Reason</th><th>Quick Actions</th></tr>
                    ${tableRows || '<tr><td colspan="5" class="text-center text-muted">No servers found.</td></tr>'}
                </tbody>
            </table>
        </div>
    </div>
</div>
</body>
</html>`);
    });

    router.post('/admin/extensions/auto-suspender/set', requireAdmin, async (req, res) => {
        const serverId = Number(req.body?.server_id);
        const rawExp = String(req.body?.expires_at || '').trim();
        const reason = String(req.body?.suspend_reason || 'Server Suspended — Contact Admin / Renew').trim().slice(0, 250);
        const expiresSql = rawExp ? rawExp.replace('T', ' ') + (rawExp.length === 16 ? ':00' : '') : null;

        const existing = await db.queryOne('SELECT id FROM server_expirations WHERE server_id = ?', [serverId]);
        if (existing) {
            await db.execute(
                'UPDATE server_expirations SET expires_at = ?, suspend_reason = ?, auto_suspend = 1, updated_at = CURRENT_TIMESTAMP WHERE server_id = ?',
                [expiresSql, reason, serverId]
            );
        } else {
            await db.execute(
                'INSERT INTO server_expirations (server_id, expires_at, suspend_reason, auto_suspend) VALUES (?, ?, ?, 1)',
                [serverId, expiresSql, reason]
            );
        }
        res.redirect('/admin/extensions/auto-suspender?saved=Updated+server+expiration+schedule.');
    });

    router.post('/admin/extensions/auto-suspender/extend', requireAdmin, async (req, res) => {
        const serverId = Number(req.body?.server_id);
        const days = Math.max(1, Math.min(365, Number(req.body?.days || 7)));
        const existing = await db.queryOne('SELECT expires_at FROM server_expirations WHERE server_id = ?', [serverId]);
        const baseTime = existing?.expires_at ? Math.max(Date.now(), new Date(String(existing.expires_at).replace(' ', 'T') + 'Z').getTime()) : Date.now();
        const nextSql = new Date(baseTime + days * 86400 * 1000).toISOString().slice(0, 19).replace('T', ' ');

        if (existing) {
            await db.execute(
                'UPDATE server_expirations SET expires_at = ?, auto_suspend = 1, updated_at = CURRENT_TIMESTAMP WHERE server_id = ?',
                [nextSql, serverId]
            );
        } else {
            await db.execute(
                'INSERT INTO server_expirations (server_id, expires_at, auto_suspend) VALUES (?, ?, 1)',
                [serverId, nextSql]
            );
        }
        await db.execute("UPDATE servers SET status = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'suspended'", [
            serverId,
        ]);
        res.redirect(`/admin/extensions/auto-suspender?saved=Extended+server+%23${serverId}+by+${days}+days.`);
    });

    router.post('/admin/extensions/auto-suspender/unsuspend', requireAdmin, async (req, res) => {
        const serverId = Number(req.body?.server_id);
        const srv = await db.queryOne('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (srv) {
            await db.execute('UPDATE servers SET status = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [serverId]);
            if (isExternalNodeId && isExternalNodeId(srv.node_id) && wingsClient) {
                const node = await db.queryOne('SELECT * FROM nodes WHERE id = ?', [srv.node_id]);
                if (node) await wingsClient.sendPowerAction(node, srv.uuid, 'start').catch(() => {});
            } else if (processManager) {
                await processManager.powerAction(serverId, 'start').catch(() => {});
            }
        }
        res.redirect(`/admin/extensions/auto-suspender?saved=Unsuspended+and+started+server+%23${serverId}.`);
    });

    router.post('/admin/extensions/auto-suspender/sweep', requireAdmin, async (_req, res) => {
        await runSuspensionSweep(ctx);
        res.redirect('/admin/extensions/auto-suspender?saved=Suspension+sweep+completed.');
    });

    return router;
}
