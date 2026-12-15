import assert from 'node:assert/strict';
import test from 'node:test';
import {
    formatPlayitSecretToml,
    getPlayitPm2Name,
    hasPlayitSecretInToml,
    parsePlayitLogs,
    parsePm2ProcessFromJlist,
    redactPlayitSecrets,
    resolvePlayitAssetNames,
    sanitizePlayitSecret,
} from './playitManager';

test('getPlayitPm2Name formats sanitized dedicated PM2 app names', () => {
    assert.equal(getPlayitPm2Name('a1b2c3d4'), 'ptero-playit-a1b2c3d4');
    assert.equal(getPlayitPm2Name('My/Server;rm -rf'), 'ptero-playit-myserverrm-rf');
});

test('resolvePlayitAssetNames maps Linux CPU architectures to official release assets', () => {
    const x64 = resolvePlayitAssetNames('x64');
    assert.equal(x64.daemonAsset, 'playit-linux-amd64');
    assert.equal(x64.cliAsset, 'playit-cli-linux-amd64');

    const arm64 = resolvePlayitAssetNames('arm64');
    assert.equal(arm64.daemonAsset, 'playit-linux-aarch64');
    assert.equal(arm64.cliAsset, 'playit-cli-linux-aarch64');

    const arm = resolvePlayitAssetNames('arm');
    assert.equal(arm.daemonAsset, 'playit-linux-armv7');
    assert.equal(arm.cliAsset, 'playit-cli-linux-armv7');

    assert.throws(() => resolvePlayitAssetNames('mips64'));
});

test('sanitizePlayitSecret accepts raw keys and TOML lines while rejecting shell metacharacters', () => {
    const raw = 'a1b2c3d4e5f67890abcdef1234567890';
    assert.equal(sanitizePlayitSecret(raw), raw);
    assert.equal(sanitizePlayitSecret(`secret_key = "${raw}"`), raw);
    assert.equal(sanitizePlayitSecret('short'), null);
    assert.equal(sanitizePlayitSecret(`${raw}; whoami`), null);

    const toml = formatPlayitSecretToml(raw);
    assert.equal(hasPlayitSecretInToml(toml), true);
    assert.equal(hasPlayitSecretInToml('secret_key = ""'), false);
});

test('parsePlayitLogs extracts claim URLs, public tunnel hostnames, and connection phases', () => {
    const v2ClaimResult = parsePlayitLogs([
        '2026-12-05T10:08:56Z INFO playitd::daemon: Waiting for frontend secret provisioning over IPC',
        'Open this link to finish setting up playit:',
        'https://playit.gg/claim/ce0126e9c9',
    ]);
    assert.equal(v2ClaimResult.claimUrl, 'https://playit.gg/claim/ce0126e9c9');
    assert.equal(v2ClaimResult.phaseHint, 'waiting_claim');

    const activeResult = parsePlayitLogs([
        'Open this link to finish setting up playit:',
        'https://playit.gg/claim/oldclaim123',
        '2026-12-05T10:15:14Z INFO playitd::daemon: Secret provisioned successfully',
        '2026-12-05T10:16:22Z INFO playitd::daemon: playit tunnel state updated agent_id=abc tunnel_count=1',
        'tunnels: survival-mc.gl.joinmc.link => 127.0.0.1:25565',
        'extra: proxy.at.ply.gg:19132',
    ]);
    assert.equal(activeResult.claimUrl, null);
    assert.equal(activeResult.phaseHint, 'connected');
    assert.equal(activeResult.tunnelCount, 2);
    assert.deepEqual(activeResult.tunnels, ['survival-mc.gl.joinmc.link', 'proxy.at.ply.gg:19132']);
});

test('redactPlayitSecrets masks secret keys in log lines', () => {
    const redacted = redactPlayitSecrets('loaded secret_key = "abcdef0123456789abcdef0123456789" ok');
    assert.equal(redacted.includes('abcdef0123456789'), false);
    assert.equal(redacted.includes('[REDACTED]'), true);
});

test('parsePm2ProcessFromJlist isolates exact app status from multi-app PM2 JSON', () => {
    const sample =
        'PM2 warning banner\n' +
        JSON.stringify([
            { name: 'ptero-js', pid: 101, pm2_env: { status: 'online', pm_uptime: Date.now() - 5000, restart_time: 0 } },
            { name: 'ptero-playit-abcd1234', pid: 202, pm2_env: { status: 'stopped', pm_uptime: 0, restart_time: 2 } },
        ]);

    const ptero = parsePm2ProcessFromJlist(sample, 'ptero-js');
    const playit = parsePm2ProcessFromJlist(sample, 'ptero-playit-abcd1234');
    const missing = parsePm2ProcessFromJlist(sample, 'ptero-playit-other');

    assert.equal(ptero?.status, 'online');
    assert.equal(ptero?.pid, 101);
    assert.equal(playit?.status, 'stopped');
    assert.equal(playit?.restarts, 2);
    assert.equal(missing, null);
});
