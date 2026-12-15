import crypto from 'node:crypto';
import fs from 'node:fs';
import bcrypt from 'bcryptjs';
import { db } from '../backend/src/database/connection';
import { backupDatabase, restoreDatabase } from '../backend/src/database/backup';
import { runMigrations } from '../backend/src/database/migrate';
import { runSeeders } from '../backend/src/database/seed';
import { discoverJavaRuntimes, installTemurinJava } from '../backend/src/minecraft/java';
import { browserManager } from '../backend/src/services/browserManager';
import { wingsClient, isExternalNodeId, type WingsNodeRecord } from '../backend/src/services/wingsClient';
import { config } from '../backend/src/config/index';

async function main() {
    const [, , cmd, ...args] = process.argv;

    try {
        switch (cmd) {
            case 'migrate': {
                const ran = await runMigrations();
                console.log('Migrations complete:', ran.length ? ran.join(', ') : 'up to date');
                break;
            }
            case 'seed': {
                await runMigrations();
                await runSeeders();
                console.log('Database seeding complete.');
                break;
            }
            case 'db-backup': {
                const dest = await backupDatabase(args[0]);
                console.log('Database backup created:', dest);
                break;
            }
            case 'db-restore': {
                if (!args[0]) throw new Error('Usage: cli.ts db-restore <backup-file>');
                await restoreDatabase(args[0]);
                console.log('Database restored from:', args[0]);
                break;
            }
            case 'java-check': {
                const runtimes = await discoverJavaRuntimes();
                console.log(JSON.stringify(runtimes, null, 2));
                break;
            }
            case 'java-install': {
                const ver = Number(args[0] || 21) as 8 | 11 | 17 | 21 | 25;
                if (![8, 11, 17, 21, 25].includes(ver)) throw new Error('Supported Java versions: 8, 11, 17, 21, 25');
                const rt = await installTemurinJava(ver, (m) => console.log(m));
                console.log('Installed:', rt);
                break;
            }
            case 'create-admin': {
                const email = args[0]?.trim();
                const username = args[1]?.trim().toLowerCase();
                const password = args[2];
                if (!email || !username || !password) {
                    throw new Error('Usage: cli.ts create-admin <email> <username> <password>');
                }
                await runMigrations();
                const hash = await bcrypt.hash(password, 12);
                const existing = await db.queryOne<{ id: number }>(
                    'SELECT id FROM users WHERE email = ? OR username = ?',
                    [email, username]
                );
                if (existing) {
                    await db.execute('UPDATE users SET password = ?, root_admin = 1 WHERE id = ?', [hash, existing.id]);
                    console.log(`Updated admin user ${username} (${email})`);
                } else {
                    await db.execute(
                        `INSERT INTO users (uuid, username, email, name_first, name_last, password, language, root_admin, gravatar)
                         VALUES (?, ?, ?, 'System', 'Administrator', ?, 'en', 1, 1)`,
                        [crypto.randomUUID(), username, email, hash]
                    );
                    console.log(`Created admin user ${username} (${email})`);
                }
                break;
            }
            case 'nodes-list': {
                await runMigrations();
                const nodes = await db.query<WingsNodeRecord>('SELECT * FROM nodes ORDER BY id ASC');
                if (!nodes.length) {
                    console.log('No nodes registered.');
                    break;
                }
                for (const n of nodes) {
                    const mode = isExternalNodeId(n.id) ? 'External Wings' : 'Local Single-Node';
                    let status = 'online (local)';
                    if (isExternalNodeId(n.id)) {
                        const ping = await wingsClient.pingNode(n);
                        status = ping.online ? `online (${ping.version || 'wings'})` : `offline (${ping.error || 'unreachable'})`;
                    }
                    console.log(
                        `#${n.id} | ${n.name} | ${mode} | ${n.scheme}://${n.fqdn}:${n.daemonListen} | SFTP:${n.daemonSFTP} | RAM:${n.memory}MB | Disk:${n.disk}MB | ${status}`
                    );
                }
                break;
            }
            case 'node-add': {
                // Usage: cli.ts node-add <name> <fqdn> [scheme=https] [daemonListen=8080] [daemonSFTP=2022] [memory=8192] [disk=51200] [panelUrl]
                const [name, fqdn, schemeArg, listenArg, sftpArg, memArg, diskArg, panelUrlArg] = args;
                if (!name || !fqdn) {
                    throw new Error(
                        'Usage: cli.ts node-add <name> <fqdn> [scheme] [daemonListen] [daemonSFTP] [memoryMB] [diskMB] [panelUrl]'
                    );
                }
                await runMigrations();
                const loc = await db.queryOne<{ id: number }>('SELECT id FROM locations ORDER BY id ASC LIMIT 1');
                const locationId = loc?.id || 1;
                const uuid = crypto.randomUUID();
                const tokenId = crypto.randomBytes(8).toString('hex');
                const token = crypto.randomBytes(32).toString('hex');
                const scheme = schemeArg === 'http' ? 'http' : 'https';
                const daemonListen = Number(listenArg) || 8080;
                const daemonSFTP = Number(sftpArg) || 2022;
                const memory = Number(memArg) || 8192;
                const disk = Number(diskArg) || 51200;

                const res = await db.execute(
                    `INSERT INTO nodes
                     (uuid, public, name, description, location_id, fqdn, scheme, behind_proxy, maintenance_mode,
                      memory, memory_overallocate, disk, disk_overallocate, upload_size,
                      daemon_token_id, daemon_token, daemonListen, daemonSFTP, daemonBase)
                     VALUES (?, 1, ?, 'External Wings Node (CLI)', ?, ?, ?, 0, 0, ?, 0, ?, 0, 100, ?, ?, ?, ?, '/var/lib/pterodactyl/volumes')`,
                    [uuid, name, locationId, fqdn, scheme, memory, disk, tokenId, token, daemonListen, daemonSFTP]
                );
                const node = await db.queryOne<WingsNodeRecord>('SELECT * FROM nodes WHERE id = ?', [res.insertId]);
                if (!node) throw new Error('Failed to load newly created node.');
                const panelUrl = (panelUrlArg || config.appUrl || `http://localhost:${config.port}`).replace(/\/+$/, '');
                console.log(`Created External Wings Node #${node.id} (${node.name})`);
                console.log('--- BEGIN /etc/pterodactyl/config.yml ---');
                console.log(wingsClient.generateWingsConfigYaml(node, panelUrl));
                console.log('--- END /etc/pterodactyl/config.yml ---');
                break;
            }
            case 'node-config': {
                const nodeId = Number(args[0]);
                const panelUrl = (args[1] || config.appUrl || `http://localhost:${config.port}`).replace(/\/+$/, '');
                if (!nodeId || Number.isNaN(nodeId)) {
                    throw new Error('Usage: cli.ts node-config <nodeId> [panelUrl]');
                }
                await runMigrations();
                const node = await db.queryOne<WingsNodeRecord>('SELECT * FROM nodes WHERE id = ?', [nodeId]);
                if (!node) throw new Error(`Node #${nodeId} not found.`);
                const allowedMounts = await wingsClient.getNodeAllowedMounts(node.id);
                console.log(wingsClient.generateWingsConfigYaml(node, panelUrl, allowedMounts));
                break;
            }
            case 'ext-list': {
                const exts = browserManager.listExtensions();
                if (!exts.length) {
                    console.log('No extensions installed in /extensions.');
                    break;
                }
                for (const ext of exts) {
                    const state = ext.enabled ? 'ENABLED ' : 'DISABLED';
                    const tag = ext.builtin ? 'built-in' : 'custom';
                    console.log(`[${state}] ${ext.id} — ${ext.name} v${ext.version} by ${ext.author} (${tag})`);
                }
                break;
            }
            case 'ext-enable': {
                if (!args[0]) throw new Error('Usage: cli.ts ext-enable <extensionId>');
                const ext = await browserManager.setExtensionEnabled(args[0], true);
                console.log(`Enabled extension: ${ext.name} (${ext.id})`);
                break;
            }
            case 'ext-disable': {
                if (!args[0]) throw new Error('Usage: cli.ts ext-disable <extensionId>');
                const ext = await browserManager.setExtensionEnabled(args[0], false);
                console.log(`Disabled extension: ${ext.name} (${ext.id})`);
                break;
            }
            case 'ext-install-url': {
                if (!args[0]) throw new Error('Usage: cli.ts ext-install-url <github-or-zip-url>');
                const ext = await browserManager.installExtensionFromGitHubUrl(args[0]);
                console.log(`Installed extension: ${ext.name} v${ext.version} (${ext.id})`);
                break;
            }
            case 'ext-install-zip': {
                if (!args[0] || !fs.existsSync(args[0])) {
                    throw new Error('Usage: cli.ts ext-install-zip </path/to/extension.zip>');
                }
                const buf = fs.readFileSync(args[0]);
                const ext = await browserManager.installExtensionFromZip(buf);
                console.log(`Installed extension: ${ext.name} v${ext.version} (${ext.id})`);
                break;
            }
            case 'ext-remove': {
                if (!args[0]) throw new Error('Usage: cli.ts ext-remove <extensionId>');
                await browserManager.removeExtension(args[0]);
                console.log(`Removed extension: ${args[0]}`);
                break;
            }
            default:
                console.error(
                    'Usage: tsx scripts/cli.ts <migrate|seed|db-backup|db-restore|java-check|java-install|create-admin|nodes-list|node-add|node-config|ext-list|ext-enable|ext-disable|ext-install-url|ext-install-zip|ext-remove>'
                );
                process.exitCode = 1;
        }
    } finally {
        await db.close();
    }
}

main().catch((err) => {
    console.error('CLI Error:', err instanceof Error ? err.message : err);
    process.exit(1);
});
