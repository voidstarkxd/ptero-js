import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { Application, NextFunction, Request, Response, Router } from 'express';
import { config } from '../config/index';
import { db } from '../database/connection';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { processManager } from '../processes/ServerProcessManager';
import { wingsClient, isExternalNodeId } from './wingsClient';
import { logger } from '../utils/logger';

export const DEFAULT_GITHUB_REPO = 'JishnuTheGamer/ptero-js';
export const DEFAULT_GITHUB_BRANCH = 'main';

export const ALLOWED_OVERLAY_FILES = new Set(['manifest.json', 'client.css', 'client.js', 'admin.css']);
export const ALLOWED_ASSET_EXTENSIONS = new Set([
    '.js',
    '.css',
    '.json',
    '.woff',
    '.woff2',
    '.ttf',
    '.eot',
    '.svg',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.ico',
]);
const MAX_ASSET_BYTES = 5 * 1024 * 1024; // 5 MB per compiled frontend chunk
const MAX_EXTENSION_ZIP_BYTES = 15 * 1024 * 1024; // 15 MB per uploaded extension zip
const CATALOG_CACHE_TTL_MS = 2 * 60 * 1000;

export type BrowserItemType = 'theme' | 'extension';
export type ThemeMode = 'frontend-bundle' | 'overlay';

export interface CatalogEntryPoints {
    assetsManifest?: string;
    clientCss?: string;
    clientJs?: string;
    adminCss?: string;
}

export interface CatalogItem {
    id: string;
    type: BrowserItemType;
    mode: ThemeMode;
    name: string;
    version: string;
    author: string;
    license?: string;
    summary: string;
    description: string;
    upstreamUrl?: string;
    compatibleVersion?: string;
    palette?: {
        canvas?: string;
        sidebar?: string;
        surface?: string;
        accent?: string;
    };
    basePath: string;
    files: string[];
    entry: CatalogEntryPoints;
}

export interface InstalledItemRecord {
    id: string;
    type: BrowserItemType;
    mode: ThemeMode;
    name: string;
    version: string;
    author: string;
    source: 'github' | 'bundled';
    installedAt: string;
    entry: CatalogEntryPoints;
}

export interface CatalogSnapshot {
    repository: string;
    branch: string;
    catalogUrl: string;
    source: 'github' | 'bundled';
    githubReachable: boolean;
    notice: string | null;
    fetchedAt: string;
    items: CatalogItem[];
}

export interface ActiveThemeAssets {
    id: string;
    name: string;
    version: string;
    mode: ThemeMode;
    mainBundleSrc: string | null;
    assetsDir: string | null;
    clientCssUrl: string | null;
    clientJsUrl: string | null;
    adminCssUrl: string | null;
}

export interface ExtensionManifest {
    id: string;
    name: string;
    version: string;
    author: string;
    description?: string;
    type?: 'extension' | 'theme';
    backendEntry?: string;
    frontendJs?: string;
    frontendCss?: string;
    adminRoute?: string;
    builtin?: boolean;
}

export interface ExtensionStateRecord extends ExtensionManifest {
    enabled: boolean;
    dirPath: string;
    hasBackend: boolean;
    frontendJsUrl: string | null;
    frontendCssUrl: string | null;
}

export interface ActiveExtensionFrontendAssets {
    styles: Array<{ id: string; url: string }>;
    scripts: Array<{ id: string; url: string }>;
    adminLinks: Array<{ id: string; name: string; route: string }>;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})*$/;
const ITEM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,40}$/;

export function isValidGitHubRepo(repo: string): boolean {
    return REPO_PATTERN.test(repo.trim());
}

export function isValidGitHubBranch(branch: string): boolean {
    const trimmed = branch.trim();
    return BRANCH_PATTERN.test(trimmed) && !trimmed.includes('..');
}

export function isValidItemId(id: string): boolean {
    return ITEM_ID_PATTERN.test(id);
}

export function isValidAssetFile(relativeFile: string): boolean {
    const clean = relativeFile.trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.includes('\\') || !/^[A-Za-z0-9._/-]+$/.test(clean)) {
        return false;
    }
    if (ALLOWED_OVERLAY_FILES.has(clean)) {
        return true;
    }
    if (clean.startsWith('assets/')) {
        const ext = path.extname(clean).toLowerCase();
        return ALLOWED_ASSET_EXTENSIONS.has(ext);
    }
    return false;
}

export function isValidBasePath(basePath: string): boolean {
    const clean = basePath.replace(/^\/+|\/+$/g, '');
    if (!clean || clean.includes('..') || clean.includes('\\')) return false;
    return /^(themes|extensions)\/[a-z0-9][a-z0-9_-]{1,40}$/.test(clean);
}

export function buildGitHubRawUrl(repo: string, branch: string, relativePath: string): string {
    if (!isValidGitHubRepo(repo)) {
        throw new Error('Invalid GitHub repository format. Expected "owner/repo".');
    }
    if (!isValidGitHubBranch(branch)) {
        throw new Error('Invalid GitHub branch name.');
    }
    const cleanRel = relativePath.replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..') || cleanRel.includes('\\') || !/^[A-Za-z0-9._/-]+$/.test(cleanRel)) {
        throw new Error('Invalid relative repository asset path.');
    }
    return `https://raw.githubusercontent.com/${repo.trim()}/${branch.trim()}/${cleanRel}`;
}

export function getMimeTypeForAsset(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    switch (ext) {
        case '.js':
        case '.mjs':
            return 'application/javascript; charset=utf-8';
        case '.css':
            return 'text/css; charset=utf-8';
        case '.json':
            return 'application/json; charset=utf-8';
        case '.woff2':
            return 'font/woff2';
        case '.woff':
            return 'font/woff';
        case '.ttf':
            return 'font/ttf';
        case '.eot':
            return 'application/vnd.ms-fontobject';
        case '.svg':
            return 'image/svg+xml';
        case '.png':
            return 'image/png';
        case '.jpg':
        case '.jpeg':
            return 'image/jpeg';
        case '.gif':
            return 'image/gif';
        case '.webp':
            return 'image/webp';
        case '.ico':
            return 'image/x-icon';
        default:
            return 'application/octet-stream';
    }
}

export function parseCatalogPayload(raw: unknown): CatalogItem[] {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Catalog manifest is not a valid JSON object.');
    }
    const itemsRaw = (raw as { items?: unknown }).items;
    if (!Array.isArray(itemsRaw)) {
        throw new Error('Catalog manifest is missing an "items" array.');
    }

    const validated: CatalogItem[] = [];
    for (const candidate of itemsRaw) {
        if (!candidate || typeof candidate !== 'object') continue;
        const c = candidate as Record<string, unknown>;
        const id = String(c.id || '').trim().toLowerCase();
        const type = c.type === 'extension' ? 'extension' : c.type === 'theme' ? 'theme' : null;
        const mode: ThemeMode = c.mode === 'frontend-bundle' ? 'frontend-bundle' : 'overlay';
        const name = String(c.name || '').trim();
        const version = String(c.version || '').trim();
        const author = String(c.author || 'Unknown').trim();
        const summary = String(c.summary || '').trim();
        const description = String(c.description || summary).trim();
        const basePath = String(c.basePath || '').trim().replace(/^\/+|\/+$/g, '');
        const filesRaw = Array.isArray(c.files) ? c.files.map((f) => String(f || '').trim()) : [];
        const files = filesRaw.filter((f) => isValidAssetFile(f));

        if (!type || !isValidItemId(id) || !name || !version || !isValidBasePath(basePath) || files.length === 0) {
            continue;
        }

        const entryRaw = (c.entry && typeof c.entry === 'object' ? c.entry : {}) as Record<string, unknown>;
        const entry: CatalogEntryPoints = {};
        if (typeof entryRaw.assetsManifest === 'string' && isValidAssetFile(entryRaw.assetsManifest)) {
            entry.assetsManifest = entryRaw.assetsManifest;
        }
        if (typeof entryRaw.clientCss === 'string' && isValidAssetFile(entryRaw.clientCss)) {
            entry.clientCss = entryRaw.clientCss;
        }
        if (typeof entryRaw.clientJs === 'string' && isValidAssetFile(entryRaw.clientJs)) {
            entry.clientJs = entryRaw.clientJs;
        }
        if (typeof entryRaw.adminCss === 'string' && isValidAssetFile(entryRaw.adminCss)) {
            entry.adminCss = entryRaw.adminCss;
        }

        const upstreamRaw = typeof c.upstreamUrl === 'string' ? c.upstreamUrl.trim() : '';
        const upstreamUrl = /^https:\/\/[A-Za-z0-9.-]+(\/[^\s]*)?$/.test(upstreamRaw) ? upstreamRaw : undefined;

        const paletteRaw = (c.palette && typeof c.palette === 'object' ? c.palette : {}) as Record<string, unknown>;
        const safeHex = (v: unknown) =>
            typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? v.trim() : undefined;

        validated.push({
            id,
            type,
            mode,
            name: name.slice(0, 80),
            version: version.slice(0, 40),
            author: author.slice(0, 80),
            license: typeof c.license === 'string' ? c.license.trim().slice(0, 32) : undefined,
            summary: summary.slice(0, 240),
            description: description.slice(0, 1200),
            upstreamUrl,
            compatibleVersion:
                typeof c.compatibleVersion === 'string' ? c.compatibleVersion.trim().slice(0, 32) : undefined,
            palette: {
                canvas: safeHex(paletteRaw.canvas),
                sidebar: safeHex(paletteRaw.sidebar),
                surface: safeHex(paletteRaw.surface),
                accent: safeHex(paletteRaw.accent),
            },
            basePath,
            files,
            entry,
        });
    }

    return validated;
}

export function validateExtensionManifest(raw: unknown): ExtensionManifest {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Extension manifest.json must be a valid JSON object.');
    }
    const m = raw as Record<string, unknown>;
    const id = String(m.id || '').trim().toLowerCase();
    const name = String(m.name || '').trim();
    const version = String(m.version || '1.0.0').trim();
    const author = String(m.author || 'Community').trim();

    if (!isValidItemId(id)) {
        throw new Error(`Invalid extension id "${id}". Must match lowercase alphanumeric, hyphens, or underscores.`);
    }
    if (!name) {
        throw new Error('Extension manifest.json is missing a "name" field.');
    }

    const cleanRel = (val: unknown): string | undefined => {
        if (typeof val !== 'string' || !val.trim()) return undefined;
        const c = val.trim().replace(/^\/+/, '');
        if (c.includes('..') || c.includes('\\') || !/^[A-Za-z0-9._/-]+$/.test(c)) {
            throw new Error(`Invalid relative file path in manifest: ${c}`);
        }
        return c;
    };

    const adminRouteRaw = typeof m.adminRoute === 'string' ? m.adminRoute.trim() : '';
    const adminRoute =
        adminRouteRaw && adminRouteRaw.startsWith('/admin/extensions/') && !adminRouteRaw.includes('..')
            ? adminRouteRaw
            : undefined;

    return {
        id,
        name: name.slice(0, 80),
        version: version.slice(0, 32),
        author: author.slice(0, 80),
        description: typeof m.description === 'string' ? m.description.trim().slice(0, 500) : '',
        type: m.type === 'theme' ? 'theme' : 'extension',
        backendEntry: cleanRel(m.backendEntry),
        frontendJs: cleanRel(m.frontendJs),
        frontendCss: cleanRel(m.frontendCss),
        adminRoute,
        builtin: Boolean(m.builtin),
    };
}

async function upsertSetting(key: string, value: string): Promise<void> {
    const existing = await db.queryOne<{ id: number }>('SELECT id FROM settings WHERE `key` = ?', [key]);
    if (existing) {
        await db.execute('UPDATE settings SET value = ? WHERE `key` = ?', [value, key]);
    } else {
        await db.execute('INSERT INTO settings (`key`, value) VALUES (?, ?)', [key, value]);
    }
}

async function getSetting(key: string): Promise<string | null> {
    const row = await db.queryOne<{ value: string }>('SELECT value FROM settings WHERE `key` = ?', [key]);
    return row ? String(row.value) : null;
}

async function fetchBufferWithTimeout(
    url: string,
    timeoutMs = 15_000,
    maxBytes = MAX_ASSET_BYTES
): Promise<{ ok: boolean; status: number; buffer: Buffer }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                Accept: '*/*',
                'User-Agent': 'ptero-js-browser/1.15.2',
            },
        });
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > maxBytes) {
            throw new Error(`Remote file exceeds maximum allowed size (${maxBytes} bytes).`);
        }
        return { ok: res.ok, status: res.status, buffer: buf };
    } finally {
        clearTimeout(timer);
    }
}

export class BrowserManager {
    private readonly installedRoot: string;
    private readonly bundledRoot: string;
    private readonly extensionsRoot: string;
    private catalogCache: { at: number; key: string; snapshot: CatalogSnapshot } | null = null;
    private activeThemeCache: { at: number; assets: ActiveThemeAssets | null } | null = null;
    private activeExtAssetsCache: { at: number; assets: ActiveExtensionFrontendAssets } | null = null;
    private loadedExtensionRouters = new Map<string, { apiRouter?: Router; adminRouter?: Router }>();

    constructor(installedRoot?: string, bundledRoot?: string, extensionsRoot?: string) {
        this.installedRoot = path.resolve(installedRoot || path.join(config.paths.storageDir, 'browser/installed'));
        this.bundledRoot = path.resolve(bundledRoot || config.rootDir);
        this.extensionsRoot = path.resolve(extensionsRoot || path.join(this.bundledRoot, 'extensions'));
        fs.mkdirSync(this.installedRoot, { recursive: true });
        fs.mkdirSync(this.extensionsRoot, { recursive: true });
    }

    public getExtensionsRoot(): string {
        return this.extensionsRoot;
    }

    public invalidateCaches(): void {
        this.catalogCache = null;
        this.activeThemeCache = null;
        this.activeExtAssetsCache = null;
    }

    // =========================================================================
    // Existing Theme / Catalog Methods (Preserved for 100% Backwards Compatibility)
    // =========================================================================

    public async getRepositoryConfig(): Promise<{ repository: string; branch: string }> {
        const [repoRaw, branchRaw] = await Promise.all([
            getSetting('settings:browser:github_repo'),
            getSetting('settings:browser:github_branch'),
        ]);
        const repository = repoRaw && isValidGitHubRepo(repoRaw) ? repoRaw.trim() : DEFAULT_GITHUB_REPO;
        const branch = branchRaw && isValidGitHubBranch(branchRaw) ? branchRaw.trim() : DEFAULT_GITHUB_BRANCH;
        return { repository, branch };
    }

    public async setRepositoryConfig(repository: string, branch: string): Promise<{ repository: string; branch: string }> {
        const cleanRepo = repository.trim();
        const cleanBranch = branch.trim() || DEFAULT_GITHUB_BRANCH;
        if (!isValidGitHubRepo(cleanRepo)) {
            throw new Error('Repository must be in "owner/repo" format (for example: JishnuTheGamer/ptero-js).');
        }
        if (!isValidGitHubBranch(cleanBranch)) {
            throw new Error('Branch name contains invalid characters.');
        }
        await Promise.all([
            upsertSetting('settings:browser:github_repo', cleanRepo),
            upsertSetting('settings:browser:github_branch', cleanBranch),
        ]);
        this.catalogCache = null;
        return { repository: cleanRepo, branch: cleanBranch };
    }

    public async getInstalledMap(): Promise<Record<string, InstalledItemRecord>> {
        const raw = await getSetting('settings:browser:installed_json');
        if (!raw) return {};
        try {
            const parsed = JSON.parse(raw) as Record<string, InstalledItemRecord>;
            if (!parsed || typeof parsed !== 'object') return {};
            const cleaned: Record<string, InstalledItemRecord> = {};
            for (const [id, rec] of Object.entries(parsed)) {
                if (!isValidItemId(id) || !rec || typeof rec !== 'object') continue;
                const dirPath = this.resolveItemDir(id);
                if (fs.existsSync(dirPath)) {
                    cleaned[id] = rec;
                }
            }
            return cleaned;
        } catch {
            return {};
        }
    }

    private async saveInstalledMap(map: Record<string, InstalledItemRecord>): Promise<void> {
        await upsertSetting('settings:browser:installed_json', JSON.stringify(map));
    }

    public async getActiveThemeId(): Promise<string> {
        const raw = await getSetting('settings:browser:active_theme');
        const id = String(raw || '').trim().toLowerCase();
        return isValidItemId(id) ? id : '';
    }

    public resolveItemDir(itemId: string): string {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid theme or extension identifier.');
        }
        const resolved = path.resolve(this.installedRoot, itemId);
        if (!resolved.startsWith(this.installedRoot + path.sep)) {
            throw new Error('Path traversal rejected.');
        }
        return resolved;
    }

    public resolveInstalledAssetPath(
        itemId: string,
        filename: string
    ): { filePath: string; contentType: string } | null {
        if (!isValidItemId(itemId) || !ALLOWED_OVERLAY_FILES.has(filename) || filename === 'manifest.json') {
            return null;
        }
        const itemDir = this.resolveItemDir(itemId);
        const filePath = path.resolve(itemDir, filename);
        if (!filePath.startsWith(itemDir + path.sep)) {
            return null;
        }
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        return { filePath, contentType: getMimeTypeForAsset(filename) };
    }

    public resolveThemeBundleAsset(
        itemId: string,
        relativeUnderAssets: string
    ): { filePath: string; contentType: string } | null {
        const clean = relativeUnderAssets.replace(/^\/+/, '');
        if (!isValidItemId(itemId) || !isValidAssetFile(`assets/${clean}`)) {
            return null;
        }
        const assetsRoot = path.resolve(this.resolveItemDir(itemId), 'assets');
        const filePath = path.resolve(assetsRoot, clean);
        if (!filePath.startsWith(assetsRoot + path.sep)) {
            return null;
        }
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        return { filePath, contentType: getMimeTypeForAsset(clean) };
    }

    public async resolveActiveThemePublicAsset(
        relativeUnderAssets: string
    ): Promise<{ filePath: string; contentType: string } | null> {
        const active = await this.getActiveThemeAssets();
        if (!active || !active.assetsDir) {
            return null;
        }
        return this.resolveThemeBundleAsset(active.id, relativeUnderAssets);
    }

    public async getActiveThemeAssets(): Promise<ActiveThemeAssets | null> {
        const now = Date.now();
        if (this.activeThemeCache && now - this.activeThemeCache.at < 15_000) {
            return this.activeThemeCache.assets;
        }

        const activeId = await this.getActiveThemeId();
        if (!activeId) {
            this.activeThemeCache = { at: now, assets: null };
            return null;
        }

        const installed = await this.getInstalledMap();
        const rec = installed[activeId];
        if (!rec || rec.type !== 'theme') {
            this.activeThemeCache = { at: now, assets: null };
            return null;
        }

        const ver = encodeURIComponent(rec.version || '1');
        const itemDir = this.resolveItemDir(activeId);
        let mainBundleSrc: string | null = null;
        let assetsDir: string | null = null;

        if (rec.entry.assetsManifest) {
            const manifestPath = path.resolve(itemDir, rec.entry.assetsManifest);
            if (manifestPath.startsWith(itemDir + path.sep) && fs.existsSync(manifestPath)) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                    const rawMain = String(parsed?.['main.js']?.src || '').trim();
                    if (rawMain.startsWith('/assets/') && !rawMain.includes('..')) {
                        mainBundleSrc = `${rawMain}?theme=${encodeURIComponent(activeId)}&v=${ver}`;
                        assetsDir = path.resolve(itemDir, 'assets');
                    }
                } catch {
                    // ignore invalid manifest
                }
            }
        }

        const hasOverlay = (name?: string) => Boolean(name && this.resolveInstalledAssetPath(activeId, name));

        const assets: ActiveThemeAssets = {
            id: activeId,
            name: rec.name,
            version: rec.version,
            mode: rec.mode || (mainBundleSrc ? 'frontend-bundle' : 'overlay'),
            mainBundleSrc,
            assetsDir,
            clientCssUrl: hasOverlay(rec.entry.clientCss)
                ? `/theme-assets/${activeId}/${rec.entry.clientCss}?v=${ver}`
                : null,
            clientJsUrl: hasOverlay(rec.entry.clientJs)
                ? `/theme-assets/${activeId}/${rec.entry.clientJs}?v=${ver}`
                : null,
            adminCssUrl: hasOverlay(rec.entry.adminCss)
                ? `/theme-assets/${activeId}/${rec.entry.adminCss}?v=${ver}`
                : null,
        };
        this.activeThemeCache = { at: now, assets };
        return assets;
    }

    private readBundledCatalog(): CatalogItem[] {
        const localPath = path.resolve(this.bundledRoot, 'registry/catalog.json');
        if (!fs.existsSync(localPath)) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(localPath, 'utf8'));
            return parseCatalogPayload(parsed);
        } catch {
            return [];
        }
    }

    public async fetchCatalog(forceRefresh = false): Promise<CatalogSnapshot> {
        const { repository, branch } = await this.getRepositoryConfig();
        const cacheKey = `${repository}@${branch}`;
        const now = Date.now();

        if (!forceRefresh && this.catalogCache && this.catalogCache.key === cacheKey && now - this.catalogCache.at < CATALOG_CACHE_TTL_MS) {
            return this.catalogCache.snapshot;
        }

        const catalogUrl = buildGitHubRawUrl(repository, branch, 'registry/catalog.json');
        let snapshot: CatalogSnapshot | null = null;

        try {
            const resp = await fetchBufferWithTimeout(catalogUrl, 8_000);
            if (resp.ok) {
                const parsed = JSON.parse(resp.buffer.toString('utf8'));
                const items = parseCatalogPayload(parsed);
                snapshot = {
                    repository,
                    branch,
                    catalogUrl,
                    source: 'github',
                    githubReachable: true,
                    notice: null,
                    fetchedAt: new Date().toISOString(),
                    items,
                };
            }
        } catch {
            // Fall through to bundled registry fallback
        }

        if (!snapshot) {
            const bundledItems = this.readBundledCatalog();
            snapshot = {
                repository,
                branch,
                catalogUrl,
                source: 'bundled',
                githubReachable: false,
                notice: `GitHub registry (${repository}@${branch}) does not contain registry/catalog.json yet — showing bundled catalog ready to push to GitHub.`,
                fetchedAt: new Date().toISOString(),
                items: bundledItems,
            };
        }

        this.catalogCache = { at: now, key: cacheKey, snapshot };
        return snapshot;
    }

    private async fetchAssetBuffer(
        repo: string,
        branch: string,
        basePath: string,
        relativeFile: string,
        preferGitHub: boolean
    ): Promise<{ buffer: Buffer; source: 'github' | 'bundled' }> {
        if (!isValidBasePath(basePath) || !isValidAssetFile(relativeFile)) {
            throw new Error(`Invalid asset reference: ${basePath}/${relativeFile}`);
        }

        if (preferGitHub) {
            try {
                const url = buildGitHubRawUrl(repo, branch, `${basePath}/${relativeFile}`);
                const resp = await fetchBufferWithTimeout(url, 15_000);
                if (resp.ok) {
                    return { buffer: resp.buffer, source: 'github' };
                }
            } catch {
                // Fall back to local bundled asset if available
            }
        }

        const expectedRoot = path.resolve(this.bundledRoot, basePath);
        const localFile = path.resolve(expectedRoot, relativeFile);
        if (!localFile.startsWith(expectedRoot + path.sep) || !fs.existsSync(localFile)) {
            throw new Error(`Asset "${relativeFile}" could not be fetched from GitHub or local bundle.`);
        }
        const stat = fs.statSync(localFile);
        if (stat.size > MAX_ASSET_BYTES) {
            throw new Error(`Bundled asset "${relativeFile}" exceeds maximum allowed size.`);
        }
        return { buffer: fs.readFileSync(localFile), source: 'bundled' };
    }

    public async installItem(itemId: string): Promise<InstalledItemRecord> {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid theme or extension ID.');
        }

        const catalog = await this.fetchCatalog(true);
        const item = catalog.items.find((entry) => entry.id === itemId);
        if (!item) {
            throw new Error(`Item "${itemId}" was not found in the Browser catalog.`);
        }

        const targetDir = this.resolveItemDir(item.id);
        const stagingDir = path.resolve(this.installedRoot, `.tmp-${item.id}-${Date.now()}`);
        if (!stagingDir.startsWith(this.installedRoot + path.sep)) {
            throw new Error('Invalid staging directory.');
        }

        fs.mkdirSync(stagingDir, { recursive: true });
        let installSource: 'github' | 'bundled' = catalog.source;

        try {
            for (const relativeFile of item.files) {
                if (!isValidAssetFile(relativeFile)) continue;
                const fetched = await this.fetchAssetBuffer(
                    catalog.repository,
                    catalog.branch,
                    item.basePath,
                    relativeFile,
                    catalog.source === 'github'
                );
                if (fetched.source === 'bundled') {
                    installSource = 'bundled';
                }
                const destFile = path.resolve(stagingDir, relativeFile);
                if (!destFile.startsWith(stagingDir + path.sep)) {
                    throw new Error('Invalid destination path.');
                }
                fs.mkdirSync(path.dirname(destFile), { recursive: true });
                fs.writeFileSync(destFile, fetched.buffer);
            }

            if (fs.existsSync(targetDir)) {
                fs.rmSync(targetDir, { recursive: true, force: true });
            }
            fs.renameSync(stagingDir, targetDir);
        } catch (err) {
            fs.rmSync(stagingDir, { recursive: true, force: true });
            throw err;
        }

        const record: InstalledItemRecord = {
            id: item.id,
            type: item.type,
            mode: item.mode,
            name: item.name,
            version: item.version,
            author: item.author,
            source: installSource,
            installedAt: new Date().toISOString(),
            entry: item.entry,
        };

        const installed = await this.getInstalledMap();
        installed[item.id] = record;
        await this.saveInstalledMap(installed);
        this.activeThemeCache = null;

        return record;
    }

    public async activateTheme(itemId: string): Promise<InstalledItemRecord> {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid theme ID.');
        }
        const installed = await this.getInstalledMap();
        const record = installed[itemId];
        if (!record) {
            throw new Error(`Theme "${itemId}" is not installed yet.`);
        }
        if (record.type !== 'theme') {
            throw new Error(`"${record.name}" is an extension and cannot be activated as a theme.`);
        }
        await upsertSetting('settings:browser:active_theme', itemId);
        this.activeThemeCache = null;
        return record;
    }

    public async deactivateTheme(): Promise<void> {
        await upsertSetting('settings:browser:active_theme', '');
        this.activeThemeCache = null;
    }

    public async uninstallItem(itemId: string): Promise<void> {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid item ID.');
        }
        const activeId = await this.getActiveThemeId();
        if (activeId === itemId) {
            await this.deactivateTheme();
        }
        const targetDir = this.resolveItemDir(itemId);
        if (fs.existsSync(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
        const installed = await this.getInstalledMap();
        delete installed[itemId];
        await this.saveInstalledMap(installed);
        this.activeThemeCache = null;
    }

    // =========================================================================
    // Blueprint-Style Modular Extension & Theme Engine (/extensions/<id>/)
    // =========================================================================

    public resolveExtensionDir(extId: string): string {
        if (!isValidItemId(extId)) {
            throw new Error('Invalid extension identifier.');
        }
        const resolved = path.resolve(this.extensionsRoot, extId);
        if (!resolved.startsWith(this.extensionsRoot + path.sep)) {
            throw new Error('Extension path traversal rejected.');
        }
        return resolved;
    }

    public resolveExtensionAssetPath(
        extId: string,
        relativeFile: string
    ): { filePath: string; contentType: string } | null {
        const clean = relativeFile.trim().replace(/^\/+/, '');
        if (!isValidItemId(extId) || !clean || clean.includes('..') || clean.includes('\\')) {
            return null;
        }
        const ext = path.extname(clean).toLowerCase();
        if (!ALLOWED_ASSET_EXTENSIONS.has(ext) || clean === 'manifest.json') {
            return null;
        }
        const extDir = this.resolveExtensionDir(extId);
        const filePath = path.resolve(extDir, clean);
        if (!filePath.startsWith(extDir + path.sep)) {
            return null;
        }
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        return { filePath, contentType: getMimeTypeForAsset(clean) };
    }

    public async getEnabledExtensionIds(): Promise<Set<string>> {
        const raw = await getSetting('settings:extensions:enabled_json');
        if (!raw) return new Set();
        try {
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return new Set();
            return new Set(parsed.map((id) => String(id).trim().toLowerCase()).filter(isValidItemId));
        } catch {
            return new Set();
        }
    }

    private async saveEnabledExtensionIds(ids: Set<string>): Promise<void> {
        await upsertSetting('settings:extensions:enabled_json', JSON.stringify(Array.from(ids).sort()));
        this.activeExtAssetsCache = null;
    }

    public async listExtensions(): Promise<ExtensionStateRecord[]> {
        fs.mkdirSync(this.extensionsRoot, { recursive: true });
        const enabledIds = await this.getEnabledExtensionIds();
        const entries = fs.readdirSync(this.extensionsRoot, { withFileTypes: true });
        const results: ExtensionStateRecord[] = [];

        for (const entry of entries) {
            if (!entry.isDirectory() || !isValidItemId(entry.name)) continue;
            const extDir = path.join(this.extensionsRoot, entry.name);
            const manifestFile = path.join(extDir, 'manifest.json');
            if (!fs.existsSync(manifestFile)) continue;
            try {
                const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
                const manifest = validateExtensionManifest(raw);
                if (manifest.id !== entry.name) continue;
                const ver = encodeURIComponent(manifest.version);
                const hasJs = Boolean(manifest.frontendJs && fs.existsSync(path.join(extDir, manifest.frontendJs)));
                const hasCss = Boolean(manifest.frontendCss && fs.existsSync(path.join(extDir, manifest.frontendCss)));
                const hasBackend = Boolean(
                    manifest.backendEntry && fs.existsSync(path.join(extDir, manifest.backendEntry))
                );

                results.push({
                    ...manifest,
                    enabled: enabledIds.has(manifest.id),
                    dirPath: extDir,
                    hasBackend,
                    frontendJsUrl: hasJs ? `/ext-assets/${manifest.id}/${manifest.frontendJs}?v=${ver}` : null,
                    frontendCssUrl: hasCss ? `/ext-assets/${manifest.id}/${manifest.frontendCss}?v=${ver}` : null,
                });
            } catch (err) {
                logger.warn(`Skipping invalid extension in ${entry.name}: ${(err as Error).message}`);
            }
        }

        return results.sort((a, b) => a.name.localeCompare(b.name));
    }

    public async getActiveExtensionsFrontendAssets(): Promise<ActiveExtensionFrontendAssets> {
        const now = Date.now();
        if (this.activeExtAssetsCache && now - this.activeExtAssetsCache.at < 10_000) {
            return this.activeExtAssetsCache.assets;
        }
        const all = await this.listExtensions();
        const active = all.filter((e) => e.enabled);
        const assets: ActiveExtensionFrontendAssets = {
            styles: active
                .filter((e) => Boolean(e.frontendCssUrl))
                .map((e) => ({ id: e.id, url: e.frontendCssUrl! })),
            scripts: active
                .filter((e) => Boolean(e.frontendJsUrl))
                .map((e) => ({ id: e.id, url: e.frontendJsUrl! })),
            adminLinks: active
                .filter((e) => Boolean(e.adminRoute))
                .map((e) => ({ id: e.id, name: e.name, route: e.adminRoute! })),
        };
        this.activeExtAssetsCache = { at: now, assets };
        return assets;
    }

    private async autoDisableFaultyExtension(extId: string, reason: string): Promise<void> {
        logger.warn(`[extensions] Auto-disabling faulty extension "${extId}": ${reason}`);
        this.loadedExtensionRouters.delete(extId);
        try {
            const enabledIds = await this.getEnabledExtensionIds();
            if (enabledIds.delete(extId)) {
                await this.saveEnabledExtensionIds(enabledIds);
            }
        } catch {
            // Ignore persistence errors during isolation recovery
        }
    }

    private async loadExtensionBackend(ext: ExtensionStateRecord): Promise<void> {
        if (!ext.backendEntry || !ext.hasBackend) return;
        const entryFile = path.resolve(ext.dirPath, ext.backendEntry);
        if (!entryFile.startsWith(ext.dirPath + path.sep) || !fs.existsSync(entryFile)) return;
        try {
            const moduleUrl = `${pathToFileURL(entryFile).href}?t=${Date.now()}`;
            const mod = await import(moduleUrl);
            const factory = mod.createExtension || mod.default;
            if (typeof factory !== 'function') {
                await this.autoDisableFaultyExtension(ext.id, 'backendEntry does not export a factory function');
                return;
            }
            const built = await factory({
                db,
                config,
                logger,
                requireAuth,
                requireAdmin,
                processManager,
                wingsClient,
                isExternalNodeId,
                Router,
                extensionId: ext.id,
            });
            if (built && typeof built === 'function') {
                this.loadedExtensionRouters.set(ext.id, { apiRouter: built as Router, fullPathRouter: built as Router } as any);
            } else if (built && typeof built === 'object') {
                this.loadedExtensionRouters.set(ext.id, {
                    apiRouter: built.router || built.apiRouter,
                    adminRouter: built.adminRouter,
                });
            }
            logger.info(`Loaded extension backend: ${ext.id} v${ext.version}`);
        } catch (err) {
            await this.autoDisableFaultyExtension(ext.id, (err as Error).message || String(err));
        }
    }

    public async mountExtensionDispatcher(app: Application): Promise<void> {
        const all = await this.listExtensions();
        for (const ext of all) {
            if (ext.enabled && ext.hasBackend) {
                try {
                    await this.loadExtensionBackend(ext);
                } catch (err) {
                    await this.autoDisableFaultyExtension(ext.id, (err as Error).message || String(err));
                }
            }
        }

        const safeInvoke = (extId: string, targetRouter: Router, req: Request, res: Response, next: NextFunction) => {
            try {
                targetRouter(req, res, (err?: any) => {
                    if (err) {
                        logger.warn(`[extensions] Runtime error in "${extId}": ${err?.message || err}`);
                        void this.autoDisableFaultyExtension(extId, err?.message || 'Unhandled route error');
                        if (!res.headersSent) {
                            res.status(500).json({ error: `Extension "${extId}" encountered an error and was safely disabled.` });
                        }
                        return;
                    }
                    next();
                });
            } catch (err) {
                logger.warn(`[extensions] Sync crash in "${extId}": ${(err as Error).message}`);
                void this.autoDisableFaultyExtension(extId, (err as Error).message || 'Sync crash');
                if (!res.headersSent) {
                    res.status(500).json({ error: `Extension "${extId}" crashed and was safely disabled.` });
                }
            }
        };

        // Full-path router dispatcher for extensions defining /ext/<id>/... or /admin/extensions/<id>...
        app.use((req: Request, res: Response, next: NextFunction) => {
            const extMatch = req.path.match(/^\/(?:ext|admin\/extensions)\/([a-z0-9_-]+)/i);
            if (!extMatch) {
                next();
                return;
            }
            const extId = extMatch[1].toLowerCase();
            const loaded = this.loadedExtensionRouters.get(extId) as any;
            if (loaded?.fullPathRouter) {
                safeInvoke(extId, loaded.fullPathRouter, req, res, next);
                return;
            }
            next();
        });

        // Dynamic prefixed API dispatcher at /ext/:extId/*
        app.use('/ext/:extId', (req: Request, res: Response, next: NextFunction) => {
            const extId = String(req.params.extId || '').trim().toLowerCase();
            const loaded = this.loadedExtensionRouters.get(extId) as any;
            if (!loaded?.apiRouter || loaded.fullPathRouter) {
                res.status(404).json({ error: 'Extension not active or has no backend router.' });
                return;
            }
            safeInvoke(extId, loaded.apiRouter, req, res, next);
        });

        // Dynamic prefixed Admin dispatcher at /admin/extensions/:extId
        app.use('/admin/extensions/:extId', requireAdmin, (req: Request, res: Response, next: NextFunction) => {
            const extId = String(req.params.extId || '').trim().toLowerCase();
            const loaded = this.loadedExtensionRouters.get(extId) as any;
            if (!loaded?.adminRouter || loaded.fullPathRouter) {
                res.status(404).send('Extension admin page not available or extension is disabled.');
                return;
            }
            safeInvoke(extId, loaded.adminRouter, req, res, next);
        });
    }

    public async getStoreCatalogUrl(): Promise<string> {
        const saved = await getSetting('settings:store:catalog_url');
        return (saved && /^https:\/\//i.test(saved.trim()) ? saved.trim() : config.storeCatalogUrl);
    }

    public async fetchStoreCatalog(): Promise<{ source: 'remote' | 'local'; catalogUrl: string; extensions: any[] }> {
        const catalogUrl = await this.getStoreCatalogUrl();
        try {
            const resp = await fetchBufferWithTimeout(catalogUrl, 6_000);
            if (resp.ok) {
                const parsed = JSON.parse(resp.buffer.toString('utf8'));
                if (Array.isArray(parsed?.extensions)) {
                    return { source: 'remote', catalogUrl, extensions: parsed.extensions };
                }
            }
        } catch {
            // Automatic fallback to bundled local registry/catalog.json
        }
        const localPath = path.resolve(this.bundledRoot, 'registry/catalog.json');
        let localExts: any[] = [];
        if (fs.existsSync(localPath)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(localPath, 'utf8'));
                if (Array.isArray(parsed?.extensions)) localExts = parsed.extensions;
            } catch {
                localExts = [];
            }
        }
        return { source: 'local', catalogUrl, extensions: localExts };
    }

    public async installCssThemePackage(rawName: string, cssBuffer: Buffer): Promise<ExtensionManifest> {
        if (!cssBuffer || cssBuffer.byteLength === 0) {
            throw new Error('Uploaded CSS theme file is empty.');
        }
        const safeName = (rawName || 'Custom CSS Theme').replace(/\.css$/i, '').trim().slice(0, 64) || 'Custom CSS Theme';
        const slug = safeName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || `css-theme-${Date.now()}`;
        const extId = `theme-${slug}`.slice(0, 48);
        const targetDir = this.resolveExtensionDir(extId);
        fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(path.join(targetDir, 'theme.css'), cssBuffer);
        const manifest: ExtensionManifest = {
            id: extId,
            name: safeName,
            version: '1.0.0',
            category: 'theme',
            author: 'Imported CSS Theme',
            description: 'Custom CSS / Blueprint theme stylesheet imported via Admin Store.',
            frontendCss: 'theme.css',
        };
        fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
        this.activeExtAssetsCache = null;
        return manifest;
    }

    public async setExtensionEnabled(extId: string, enabled: boolean): Promise<ExtensionStateRecord> {
        const cleanId = extId.trim().toLowerCase();
        if (!isValidItemId(cleanId)) {
            throw new Error('Invalid extension ID.');
        }
        const all = await this.listExtensions();
        const found = all.find((e) => e.id === cleanId);
        if (!found) {
            throw new Error(`Extension "${cleanId}" was not found in /extensions/.`);
        }

        const enabledIds = await this.getEnabledExtensionIds();
        if (enabled) {
            enabledIds.add(cleanId);
            await this.saveEnabledExtensionIds(enabledIds);
            if (found.hasBackend) {
                await this.loadExtensionBackend(found);
            }
        } else {
            enabledIds.delete(cleanId);
            await this.saveEnabledExtensionIds(enabledIds);
            this.loadedExtensionRouters.delete(cleanId);
        }

        return { ...found, enabled };
    }

    public async toggleExtension(extId: string): Promise<ExtensionStateRecord> {
        const enabledIds = await this.getEnabledExtensionIds();
        const nextState = !enabledIds.has(extId.trim().toLowerCase());
        return this.setExtensionEnabled(extId, nextState);
    }

    public async installExtensionFromZip(zipBuffer: Buffer): Promise<ExtensionManifest> {
        if (!zipBuffer || zipBuffer.byteLength === 0) {
            throw new Error('Uploaded zip archive is empty.');
        }
        if (zipBuffer.byteLength > MAX_EXTENSION_ZIP_BYTES) {
            throw new Error('Extension zip exceeds the 15 MB upload limit.');
        }

        const zip = new AdmZip(zipBuffer);
        const entries = zip.getEntries();
        if (entries.length === 0) {
            throw new Error('Extension zip archive contains no files.');
        }

        // Locate manifest.json (either at root or inside a single top-level folder like repo-main/)
        const manifestEntry = entries.find((e) => {
            if (e.isDirectory) return false;
            const norm = e.entryName.replace(/\\/g, '/').replace(/^\/+/, '');
            return norm === 'manifest.json' || /^[^/]+\/manifest\.json$/.test(norm);
        });
        if (!manifestEntry) {
            throw new Error('Extension zip must contain a valid manifest.json at its root or top-level folder.');
        }

        const normManifestPath = manifestEntry.entryName.replace(/\\/g, '/').replace(/^\/+/, '');
        const stripPrefix = normManifestPath.includes('/') ? normManifestPath.slice(0, normManifestPath.indexOf('/') + 1) : '';
        const parsedManifest = validateExtensionManifest(JSON.parse(manifestEntry.getData().toString('utf8')));

        const targetDir = this.resolveExtensionDir(parsedManifest.id);
        const stagingDir = path.resolve(this.extensionsRoot, `.tmp-${parsedManifest.id}-${Date.now()}`);
        fs.mkdirSync(stagingDir, { recursive: true });

        try {
            for (const entry of entries) {
                if (entry.isDirectory) continue;
                let rel = entry.entryName.replace(/\\/g, '/').replace(/^\/+/, '');
                if (stripPrefix) {
                    if (!rel.startsWith(stripPrefix)) continue;
                    rel = rel.slice(stripPrefix.length);
                }
                if (!rel || rel.includes('..') || rel.startsWith('__MACOSX/')) continue;
                const destPath = path.resolve(stagingDir, rel);
                if (!destPath.startsWith(stagingDir + path.sep)) {
                    throw new Error(`Unsafe zip entry rejected: ${rel}`);
                }
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                fs.writeFileSync(destPath, entry.getData());
            }

            if (fs.existsSync(targetDir)) {
                fs.rmSync(targetDir, { recursive: true, force: true });
            }
            fs.renameSync(stagingDir, targetDir);
        } catch (err) {
            fs.rmSync(stagingDir, { recursive: true, force: true });
            throw err;
        }

        this.activeExtAssetsCache = null;
        return parsedManifest;
    }

    public async installExtensionFromGitHubUrl(rawUrl: string): Promise<ExtensionManifest> {
        const trimmed = rawUrl.trim();
        if (!/^https:\/\//i.test(trimmed)) {
            throw new Error('URL must start with https://');
        }

        let downloadUrl = trimmed;
        // Convert https://github.com/owner/repo (or /tree/branch) into zip archive URL
        const ghMatch = trimmed.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/tree\/([A-Za-z0-9._/-]+))?\/?$/i);
        if (ghMatch) {
            const owner = ghMatch[1];
            const repo = ghMatch[2].replace(/\.git$/i, '');
            const branch = ghMatch[3] || 'main';
            downloadUrl = `https://github.com/${owner}/${repo}/archive/refs/heads/${branch}.zip`;
        }

        const resp = await fetchBufferWithTimeout(downloadUrl, 25_000, MAX_EXTENSION_ZIP_BYTES);
        if (!resp.ok) {
            throw new Error(`Failed to download extension archive (HTTP ${resp.status}).`);
        }
        return this.installExtensionFromZip(resp.buffer);
    }

    public async removeExtension(extId: string): Promise<void> {
        const cleanId = extId.trim().toLowerCase();
        if (!isValidItemId(cleanId)) {
            throw new Error('Invalid extension ID.');
        }
        const enabledIds = await this.getEnabledExtensionIds();
        enabledIds.delete(cleanId);
        await this.saveEnabledExtensionIds(enabledIds);
        this.loadedExtensionRouters.delete(cleanId);

        const targetDir = this.resolveExtensionDir(cleanId);
        if (fs.existsSync(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
        this.activeExtAssetsCache = null;
    }
}

export const browserManager = new BrowserManager();
