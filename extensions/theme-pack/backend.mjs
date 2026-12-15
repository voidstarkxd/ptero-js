import { Router } from 'express';

const PRESETS = {
    obsidian: { bg: '#0b0f17', surface: '#131a26', accent: '#38bdf8', text: '#e2e8f0' },
    crimson: { bg: '#121212', surface: '#1e1e24', accent: '#e11d48', text: '#f3f4f6' },
    emerald: { bg: '#071310', surface: '#0f231e', accent: '#10b981', text: '#ecfdf5' },
    default: { bg: '', surface: '', accent: '', text: '' },
};

function escHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function loadThemeConfig(db) {
    const row = await db.queryOne("SELECT value FROM settings WHERE `key` = 'ext:theme-pack:config'");
    try {
        return row?.value
            ? JSON.parse(row.value)
            : { preset: 'obsidian', accent: '#38bdf8', logoUrl: '', bgUrl: '', customCss: '' };
    } catch {
        return { preset: 'obsidian', accent: '#38bdf8', logoUrl: '', bgUrl: '', customCss: '' };
    }
}

export default function registerExtension(ctx) {
    const { db, requireAdmin } = ctx;
    const router = Router();

    router.get('/ext/theme-pack/api/config', async (_req, res) => {
        const cfg = await loadThemeConfig(db);
        res.json(cfg);
    });

    router.get('/ext/theme-pack/api/theme.css', async (_req, res) => {
        const cfg = await loadThemeConfig(db);
        const preset = PRESETS[cfg.preset] || PRESETS.obsidian;
        const accent = /^#[0-9a-fA-F]{3,8}$/.test(cfg.accent || '') ? cfg.accent : preset.accent;
        const bgCss = cfg.bgUrl ? `background-image:url("${String(cfg.bgUrl).replace(/"/g, '')}");background-size:cover;background-attachment:fixed;` : '';
        const css = `
:root {
    --ptero-accent: ${accent || '#38bdf8'};
    --ptero-bg: ${preset.bg || '#0f172a'};
    --ptero-surface: ${preset.surface || '#1e293b'};
}
${preset.bg ? `body { background-color: ${preset.bg} !important; ${bgCss} }` : ''}
${accent ? `a:hover, .text-cyan-400 { color: ${accent} !important; }` : ''}
${cfg.customCss || ''}
`;
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.send(css);
    });

    router.get('/admin/extensions/theme-pack', requireAdmin, async (req, res) => {
        const cfg = await loadThemeConfig(db);
        const csrfToken = req.cookies?.['XSRF-TOKEN'] || '';
        const saved = req.query.saved ? '<div class="alert alert-success">Theme settings saved!</div>' : '';

        res.send(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8"><title>Custom Branding & Theme Pack</title>
<link rel="stylesheet" href="/themes/pterodactyl/vendor/bootstrap/bootstrap.min.css">
<link rel="stylesheet" href="/themes/pterodactyl/vendor/adminlte/admin.min.css">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/4.7.0/css/font-awesome.min.css">
<style>body{background:#181d24;color:#e2e8f0;padding:24px;} .box{background:#1f2733;border-top-color:#38bdf8;color:#e2e8f0;} .form-control{background:#0f172a;color:#e2e8f0;border-color:#334155;}</style>
</head>
<body>
<div class="container" style="max-width:760px;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
        <h3 style="margin:0;"><i class="fa fa-paint-brush text-aqua"></i> Custom Branding &amp; Theme Pack</h3>
        <a href="/admin/browser" class="btn btn-sm btn-default"><i class="fa fa-arrow-left"></i> Back to Store</a>
    </div>
    ${saved}
    <form method="POST" action="/admin/extensions/theme-pack" class="box box-info">
        <input type="hidden" name="_token" value="${escHtml(csrfToken)}">
        <div class="box-body">
            <div class="form-group">
                <label>Theme Preset</label>
                <select name="preset" class="form-control">
                    <option value="obsidian" ${cfg.preset === 'obsidian' ? 'selected' : ''}>Midnight Obsidian</option>
                    <option value="crimson" ${cfg.preset === 'crimson' ? 'selected' : ''}>NookTheme Crimson</option>
                    <option value="emerald" ${cfg.preset === 'emerald' ? 'selected' : ''}>Cyber Emerald</option>
                    <option value="default" ${cfg.preset === 'default' ? 'selected' : ''}>Default Pterodactyl</option>
                </select>
            </div>
            <div class="form-group">
                <label>Primary Accent Color (Hex)</label>
                <input type="text" name="accent" value="${escHtml(cfg.accent || '#38bdf8')}" class="form-control" placeholder="#38bdf8">
            </div>
            <div class="form-group">
                <label>Custom Logo URL (optional)</label>
                <input type="url" name="logoUrl" value="${escHtml(cfg.logoUrl || '')}" class="form-control" placeholder="https://example.com/logo.png">
            </div>
            <div class="form-group">
                <label>Custom Background Image URL (optional)</label>
                <input type="url" name="bgUrl" value="${escHtml(cfg.bgUrl || '')}" class="form-control" placeholder="https://example.com/bg.jpg">
            </div>
            <div class="form-group">
                <label>Custom CSS Override</label>
                <textarea name="customCss" rows="5" class="form-control" placeholder="/* Custom CSS rules */">${escHtml(cfg.customCss || '')}</textarea>
            </div>
        </div>
        <div class="box-footer">
            <button type="submit" class="btn btn-info pull-right"><i class="fa fa-save"></i> Save Branding</button>
        </div>
    </form>
</div>
</body>
</html>`);
    });

    router.post('/admin/extensions/theme-pack', requireAdmin, async (req, res) => {
        const payload = {
            preset: String(req.body?.preset || 'obsidian'),
            accent: String(req.body?.accent || '#38bdf8').trim(),
            logoUrl: String(req.body?.logoUrl || '').trim(),
            bgUrl: String(req.body?.bgUrl || '').trim(),
            customCss: String(req.body?.customCss || ''),
        };
        const exists = await db.queryOne("SELECT id FROM settings WHERE `key` = 'ext:theme-pack:config'");
        if (exists) {
            await db.execute("UPDATE settings SET value = ? WHERE `key` = 'ext:theme-pack:config'", [JSON.stringify(payload)]);
        } else {
            await db.execute("INSERT INTO settings (`key`, value) VALUES ('ext:theme-pack:config', ?)", [JSON.stringify(payload)]);
        }
        res.redirect('/admin/extensions/theme-pack?saved=1');
    });

    return router;
}
