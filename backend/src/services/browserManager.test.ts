import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    buildGitHubRawUrl,
    isValidAssetFile,
    isValidBasePath,
    isValidGitHubBranch,
    isValidGitHubRepo,
    isValidItemId,
    parseCatalogPayload,
    BrowserManager,
} from './browserManager';

test('validates GitHub repositories, branches, item IDs, and asset paths strictly', () => {
    assert.equal(isValidGitHubRepo('JishnuTheGamer/ptero-js'), true);
    assert.equal(isValidGitHubRepo('https://evil.example/repo'), false);
    assert.equal(isValidGitHubRepo('owner/repo/extra'), false);
    assert.equal(isValidGitHubRepo('../etc/passwd'), false);

    assert.equal(isValidGitHubBranch('main'), true);
    assert.equal(isValidGitHubBranch('release/v1.15.2'), true);
    assert.equal(isValidGitHubBranch('../main'), false);
    assert.equal(isValidGitHubBranch('main?foo=1'), false);

    assert.equal(isValidItemId('nooktheme'), true);
    assert.equal(isValidItemId('custom_theme-2'), true);
    assert.equal(isValidItemId('../escape'), false);
    assert.equal(isValidItemId('UPPERCASE'), false);

    assert.equal(isValidAssetFile('manifest.json'), true);
    assert.equal(isValidAssetFile('assets/manifest.json'), true);
    assert.equal(isValidAssetFile('assets/bundle.28940f7c.js'), true);
    assert.equal(isValidAssetFile('assets/svgs/pterodactyl.svg'), true);
    assert.equal(isValidAssetFile('assets/b33a81b76947ac354369.woff2'), true);
    assert.equal(isValidAssetFile('assets/index.php'), false);
    assert.equal(isValidAssetFile('assets/../shell.sh'), false);
    assert.equal(isValidAssetFile('shell.sh'), false);

    assert.equal(isValidBasePath('themes/nooktheme'), true);
    assert.equal(isValidBasePath('extensions/playit'), true);
    assert.equal(isValidBasePath('themes/../etc'), false);
    assert.equal(isValidBasePath('backend/src'), false);
});

test('buildGitHubRawUrl pins all fetches to raw.githubusercontent.com and blocks traversal', () => {
    const url = buildGitHubRawUrl('JishnuTheGamer/ptero-js', 'main', 'registry/catalog.json');
    assert.equal(url, 'https://raw.githubusercontent.com/JishnuTheGamer/ptero-js/main/registry/catalog.json');

    assert.throws(() => buildGitHubRawUrl('http://127.0.0.1/test', 'main', 'registry/catalog.json'));
    assert.throws(() => buildGitHubRawUrl('JishnuTheGamer/ptero-js', 'main', '../../etc/passwd'));
});

test('parseCatalogPayload validates the genuine bundled NookTheme frontend bundle', () => {
    const catalogPath = path.resolve(process.cwd(), 'registry/catalog.json');
    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const items = parseCatalogPayload(parsed);

    assert.ok(items.length >= 1, 'Expected at least one catalog item');
    const nook = items.find((i) => i.id === 'nooktheme');
    assert.ok(nook, 'Expected nooktheme in bundled registry/catalog.json');
    assert.equal(nook.type, 'theme');
    assert.equal(nook.mode, 'frontend-bundle');
    assert.equal(nook.entry.assetsManifest, 'assets/manifest.json');
    assert.ok(nook.files.includes('assets/bundle.28940f7c.js'));
    assert.ok(nook.files.includes('assets/manifest.json'));

    // Ensure every declared NookTheme file actually exists in themes/nooktheme/
    for (const rel of nook.files) {
        const full = path.resolve(process.cwd(), nook.basePath, rel);
        assert.ok(fs.existsSync(full), `Missing bundled file: ${rel}`);
    }

    // Unsafe entries and PHP/shell files must be rejected
    const mixed = parseCatalogPayload({
        items: [
            {
                id: '../evil',
                type: 'theme',
                name: 'Evil',
                version: '1.0.0',
                basePath: 'themes/evil',
                files: ['assets/bundle.js'],
            },
            {
                id: 'good-theme',
                type: 'theme',
                mode: 'frontend-bundle',
                name: 'Good Theme',
                version: '1.0.0',
                basePath: 'themes/good-theme',
                files: ['assets/bundle.js', 'assets/backdoor.php', 'malicious.sh'],
                entry: { assetsManifest: 'assets/manifest.json' },
            },
        ],
    });
    assert.equal(mixed.length, 1);
    assert.equal(mixed[0].id, 'good-theme');
    assert.deepEqual(mixed[0].files, ['assets/bundle.js']);
});

test('resolveThemeBundleAsset confines reads inside installed assets directory', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptero-browser-test-'));
    try {
        const assetsDir = path.join(tmpDir, 'nooktheme/assets/svgs');
        fs.mkdirSync(assetsDir, { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'nooktheme/assets/bundle.test.js'), 'console.log(1);', 'utf8');
        fs.writeFileSync(path.join(assetsDir, 'pterodactyl.svg'), '<svg/>', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'nooktheme/assets/evil.php'), '<?php', 'utf8');

        const mgr = new BrowserManager(tmpDir, process.cwd());
        const js = mgr.resolveThemeBundleAsset('nooktheme', 'bundle.test.js');
        assert.ok(js);
        assert.equal(js.contentType, 'application/javascript; charset=utf-8');

        const svg = mgr.resolveThemeBundleAsset('nooktheme', 'svgs/pterodactyl.svg');
        assert.ok(svg);
        assert.equal(svg.contentType, 'image/svg+xml');

        assert.equal(mgr.resolveThemeBundleAsset('nooktheme', 'evil.php'), null);
        assert.equal(mgr.resolveThemeBundleAsset('nooktheme', '../../etc/passwd'), null);
        assert.equal(mgr.resolveThemeBundleAsset('../nooktheme', 'bundle.test.js'), null);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
