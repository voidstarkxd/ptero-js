const KEY_MESSAGE = 'ext:announcement-banner:message';
const KEY_LEVEL = 'ext:announcement-banner:level';
const KEY_DISMISSIBLE = 'ext:announcement-banner:dismissible';

async function getBannerConfig(db) {
    const rows = await db.query(
        'SELECT `key`, value FROM settings WHERE `key` IN (?, ?, ?)',
        [KEY_MESSAGE, KEY_LEVEL, KEY_DISMISSIBLE]
    );
    const map = new Map(rows.map((r) => [r.key, String(r.value || '')]));
    return {
        message: map.get(KEY_MESSAGE) || 'Welcome to Ptero-JS! Configure this banner in Admin -> Browser -> Announcement Banner.',
        level: ['info', 'success', 'warning', 'danger'].includes(map.get(KEY_LEVEL)) ? map.get(KEY_LEVEL) : 'info',
        dismissible: map.get(KEY_DISMISSIBLE) !== '0',
    };
}

async function upsert(db, key, value) {
    const exists = await db.queryOne('SELECT id FROM settings WHERE `key` = ?', [key]);
    if (exists) {
        await db.execute('UPDATE settings SET value = ? WHERE `key` = ?', [value, key]);
    } else {
        await db.execute('INSERT INTO settings (`key`, value) VALUES (?, ?)', [key, value]);
    }
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function createExtension({ db, requireAdmin, Router }) {
    const apiRouter = Router();
    const adminRouter = Router();

    apiRouter.get('/api/current', async (_req, res) => {
        try {
            const cfg = await getBannerConfig(db);
            res.json({ ok: true, ...cfg });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    apiRouter.post('/api/config', requireAdmin, async (req, res) => {
        const message = String(req.body?.message || '').trim().slice(0, 500);
        const level = ['info', 'success', 'warning', 'danger'].includes(String(req.body?.level))
            ? String(req.body.level)
            : 'info';
        const dismissible = req.body?.dismissible === '0' || req.body?.dismissible === false ? '0' : '1';
        await Promise.all([
            upsert(db, KEY_MESSAGE, message),
            upsert(db, KEY_LEVEL, level),
            upsert(db, KEY_DISMISSIBLE, dismissible),
        ]);
        res.json({ ok: true, message, level, dismissible: dismissible === '1' });
    });

    adminRouter.get('/', async (req, res) => {
        const cfg = await getBannerConfig(db);
        const csrfToken = req.cookies?.['XSRF-TOKEN'] || '';
        const saved = req.query.saved === '1';
        res.send(`<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Announcement Banner - Extension Settings</title>
    <link rel="stylesheet" href="/themes/pterodactyl/vendor/bootstrap/bootstrap.min.css">
    <link rel="stylesheet" href="/themes/pterodactyl/vendor/adminlte/admin.min.css">
    <style>body{background:#1b222c;color:#e5e7eb;padding:30px;} .box{background:#242e3c;border-top:3px solid #3c8dbc;}</style>
</head>
<body>
    <div class="container" style="max-width:720px;">
        <div style="margin-bottom:16px;"><a href="/admin/browser" class="btn btn-default btn-sm">&larr; Back to Browser</a></div>
        ${saved ? '<div class="alert alert-success">Announcement banner settings saved!</div>' : ''}
        <div class="box">
            <div class="box-header with-border"><h3 class="box-title" style="color:#fff;">Announcement Banner Settings</h3></div>
            <form method="POST" action="/admin/extensions/announcement-banner/save">
                <input type="hidden" name="_token" value="${escapeHtml(csrfToken)}">
                <div class="box-body">
                    <div class="form-group">
                        <label>Banner Message</label>
                        <textarea name="message" class="form-control" rows="3" maxlength="500" required>${escapeHtml(cfg.message)}</textarea>
                    </div>
                    <div class="form-group">
                        <label>Banner Style</label>
                        <select name="level" class="form-control">
                            <option value="info" ${cfg.level === 'info' ? 'selected' : ''}>Info (Blue)</option>
                            <option value="success" ${cfg.level === 'success' ? 'selected' : ''}>Success (Green)</option>
                            <option value="warning" ${cfg.level === 'warning' ? 'selected' : ''}>Warning (Amber)</option>
                            <option value="danger" ${cfg.level === 'danger' ? 'selected' : ''}>Danger (Red)</option>
                        </select>
                    </div>
                    <div class="checkbox">
                        <label><input type="checkbox" name="dismissible" value="1" ${cfg.dismissible ? 'checked' : ''}> Allow users to dismiss banner</label>
                    </div>
                </div>
                <div class="box-footer">
                    <button type="submit" class="btn btn-primary pull-right">Save Banner</button>
                </div>
            </form>
        </div>
    </div>
</body>
</html>`);
    });

    adminRouter.post('/save', async (req, res) => {
        const message = String(req.body?.message || '').trim().slice(0, 500);
        const level = ['info', 'success', 'warning', 'danger'].includes(String(req.body?.level))
            ? String(req.body.level)
            : 'info';
        const dismissible = req.body?.dismissible === '1' ? '1' : '0';
        await Promise.all([
            upsert(db, KEY_MESSAGE, message),
            upsert(db, KEY_LEVEL, level),
            upsert(db, KEY_DISMISSIBLE, dismissible),
        ]);
        res.redirect('/admin/extensions/announcement-banner?saved=1');
    });

    return { apiRouter, adminRouter };
}

export default createExtension;
