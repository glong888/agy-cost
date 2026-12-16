import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchedulePlan, cleanupLegacyAgyQuotaSync, installUploadSchedule } from '../lib/scheduler.mjs';
import { buildInstalledMcpConfig, installAntigravityPlugin } from '../install-plugin.mjs';
import { runSelfUpdate } from '../lib/updater.mjs';

test('buildSchedulePlan generates cross-platform headless schedule configs cleanly', () => {
  const lin = buildSchedulePlan({
    platform: 'linux',
    nodeBin: '/usr/bin/node',
    cliPath: '/home/u/agy-cost/cli.mjs',
    intervalSec: 300,
    home: '/home/u',
    env: {}
  });
  assert.equal(lin.kind, 'systemd-user');
  assert.ok(lin.files[0].content.includes('ExecStart="/usr/bin/node" "/home/u/agy-cost/cli.mjs" --upload --quiet'));
  assert.ok(lin.files[1].content.includes('OnUnitActiveSec=300s'));

  const mac = buildSchedulePlan({
    platform: 'darwin',
    nodeBin: '/opt/homebrew/bin/node',
    cliPath: '/Users/u/agy-cost/cli.mjs',
    intervalSec: 300,
    home: '/Users/u',
    env: {}
  });
  assert.equal(mac.kind, 'launchd');
  assert.ok(mac.files[0].content.includes('<integer>300</integer>'));
  assert.ok(mac.files[0].content.includes('<string>--quiet</string>'));

  const win = buildSchedulePlan({
    platform: 'win32',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    cliPath: 'C:\\Users\\u\\agy-cost\\cli.mjs',
    intervalSec: 300,
    home: 'C:\\Users\\u',
    env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    electronRunAsNode: true
  });
  assert.equal(win.kind, 'schtasks');
  assert.equal(win.engineMode, '3-tier-zero-popup');
  assert.equal(win.minutes, 5);
  assert.ok(win.schedulerDir.endsWith('scheduler'));
  assert.equal(win.electronRunAsNode, true);
  assert.deepEqual(win.files, []);
});

test('installUploadSchedule on win32 uses 3-tier helper and installAntigravityPlugin embeds resolved node + preserves legacy task until paired', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sched-plug-'));
  try {
    const calls = [];
    const mockExec = (bin, args) => {
      calls.push({ bin, args });
      if (args.includes('install')) return JSON.stringify({ ok: true, engine: 'conhost-headless', minutes: 5 });
      if (args.includes('cleanup-legacy')) return JSON.stringify({ ok: true, removed: true, taskName: 'AIWorkbenchAgyQuotaSync' });
      return '';
    };

    const schedRes = installUploadSchedule({
      platform: 'win32',
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      cliPath: 'C:\\Users\\u\\agy-cost\\cli.mjs',
      intervalSec: 300,
      home: dir,
      env: { APPDATA: join(dir, 'roaming'), LOCALAPPDATA: join(dir, 'local') },
      execFn: mockExec
    });
    assert.equal(schedRes.ok, true);
    assert.equal(schedRes.engine, 'conhost-headless');
    assert.ok(calls[0].args.includes('-Action') && calls[0].args.includes('install'));
    assert.ok(calls[0].args.includes('-SchedulerDir'));
    assert.ok(calls[0].args.includes('-ConfigDir'));

    // Without force and without targetOrigin, cleanup fails closed without invoking helper
    const callsBeforeNoOrigin = calls.length;
    const noOriginRes = cleanupLegacyAgyQuotaSync({ platform: 'win32', home: dir, env: {}, execFn: mockExec });
    assert.equal(noOriginRes.removed, false);
    assert.equal(calls.length, callsBeforeNoOrigin);

    const legacy = cleanupLegacyAgyQuotaSync({ platform: 'win32', home: dir, env: {}, force: true, execFn: mockExec });
    assert.equal(legacy.removed, true);
    assert.equal(legacy.error, null);

    // Same-origin guard: legacy config pointing to another site must NOT be removed
    const legacyCfgPath = join(dir, 'legacy-cfg.json');
    writeFileSync(legacyCfgPath, JSON.stringify({
      workbenchUrl: 'https://other-team.example.com',
      deviceId: 'win-legacy.host'
    }));
    const callsBeforeDiff = calls.length;
    const diffRes = cleanupLegacyAgyQuotaSync({
      platform: 'win32',
      home: dir,
      env: { AIW_SHARED_QUOTA_CONFIG: legacyCfgPath },
      targetOrigin: 'https://ai.ximulong.cn',
      execFn: mockExec
    });
    assert.equal(diffRes.removed, false);
    assert.equal(diffRes.skippedDifferentOrigin, true);
    assert.equal(calls.length, callsBeforeDiff);

    // Same-origin legacy config IS removed cleanly
    const sameRes = cleanupLegacyAgyQuotaSync({
      platform: 'win32',
      home: dir,
      env: { AIW_SHARED_QUOTA_CONFIG: legacyCfgPath },
      targetOrigin: 'https://other-team.example.com',
      execFn: mockExec
    });
    assert.equal(sameRes.removed, true);

    // Real cleanup error must be surfaced instead of silently returning removed: false
    const legacyErr = cleanupLegacyAgyQuotaSync({
      platform: 'win32',
      home: dir,
      env: {},
      force: true,
      execFn: () => { throw new Error('Access denied'); }
    });
    assert.equal(legacyErr.removed, false);
    assert.ok(legacyErr.error.includes('Access denied'));

    const mcp = buildInstalledMcpConfig(
      { mcpServers: { tracker: { command: 'node', args: ['a.mjs'] } } },
      { nodeBin: 'C:\\Users\\u\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe', electronRunAsNode: true }
    );
    assert.equal(mcp.mcpServers.tracker.command, 'C:\\Users\\u\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe');
    assert.equal(mcp.mcpServers.tracker.env.ELECTRON_RUN_AS_NODE, '1');

    // Default installAntigravityPlugin preserves active legacy task until pairing succeeds
    const callsBeforeInstall = calls.length;
    const inst = installAntigravityPlugin({
      home: dir,
      env: {},
      platform: 'win32',
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      electronRunAsNode: false,
      execFn: mockExec
    });
    assert.equal(inst.ok, true);
    assert.equal(inst.legacyCleanup.removed, false);
    assert.equal(calls.length, callsBeforeInstall);
    const writtenMcp = JSON.parse(readFileSync(join(inst.destDir, 'mcp_config.json'), 'utf8'));
    assert.equal(writtenMcp.mcpServers.tracker.command, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(writtenMcp.mcpServers.tracker.env, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runSelfUpdate updates clean git clones via ff-only pull and refuses overwrite when local tree is dirty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-upd-'));
  try {
    const bare = join(dir, 'origin.git');
    const author = join(dir, 'author');
    const client = join(dir, 'client');
    const git = (args, cwd = dir) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

    git(['init', '--bare', '-b', 'main', bare]);
    git(['clone', bare, author]);
    git(['config', 'user.email', 'test@example.com'], author);
    git(['config', 'user.name', 'Tester'], author);
    writeFileSync(join(author, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    git(['add', '-A'], author);
    git(['commit', '-m', 'init'], author);
    git(['push', '-u', 'origin', 'main'], author);

    git(['clone', bare, client]);
    git(['config', 'user.email', 'test@example.com'], client);
    git(['config', 'user.name', 'Tester'], client);

    const r0 = await runSelfUpdate({ rootDir: client });
    assert.equal(r0.status, 'up-to-date');

    // Push a new commit upstream
    writeFileSync(join(author, 'package.json'), JSON.stringify({ version: '1.1.0' }));
    git(['add', '-A'], author);
    git(['commit', '-m', 'bump v1.1.0'], author);
    git(['push', 'origin', 'main'], author);

    // Dirty client working tree must abort cleanly without discarding edits
    writeFileSync(join(client, 'local-edit.txt'), 'wip');
    const rDirty = await runSelfUpdate({ rootDir: client });
    assert.equal(rDirty.status, 'dirty');
    assert.equal(readFileSync(join(client, 'local-edit.txt'), 'utf8'), 'wip');

    rmSync(join(client, 'local-edit.txt'));
    const rUpdated = await runSelfUpdate({ rootDir: client });
    assert.equal(rUpdated.status, 'updated');
    assert.equal(rUpdated.version, '1.1.0');

    // Non-git tarball upgrade path preserves unrelated local files
    const srcPkg = join(dir, 'tar-src', 'agy-cost-main');
    mkdirSync(join(srcPkg, 'lib'), { recursive: true });
    writeFileSync(join(srcPkg, 'package.json'), JSON.stringify({ version: '1.2.0' }));
    writeFileSync(join(srcPkg, 'cli.mjs'), '#!/usr/bin/env node\nconsole.log("v1.2.0");\n');
    const tgz = join(dir, 'release.tar.gz');
    execFileSync('tar', ['-czf', tgz, '-C', join(dir, 'tar-src'), 'agy-cost-main']);
    const tgzBytes = readFileSync(tgz);

    const zipInstall = join(dir, 'zip-install');
    mkdirSync(join(zipInstall, 'lib'), { recursive: true });
    writeFileSync(join(zipInstall, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    writeFileSync(join(zipInstall, 'sync.json'), '{"memberName":"keep-me"}');
    const rTar = await runSelfUpdate({
      rootDir: zipInstall,
      fetcher: async () => new Response(tgzBytes, { status: 200 })
    });
    assert.equal(rTar.status, 'updated');
    assert.equal(rTar.mode, 'tarball');
    assert.equal(rTar.to, '1.2.0');
    assert.ok(existsSync(join(zipInstall, 'cli.mjs')));
    assert.equal(readFileSync(join(zipInstall, 'sync.json'), 'utf8'), '{"memberName":"keep-me"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
