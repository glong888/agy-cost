import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchedulePlan } from '../lib/scheduler.mjs';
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
    env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }
  });
  assert.equal(win.kind, 'schtasks');
  assert.equal(win.minutes, 5);
  assert.ok(win.ps1Path.endsWith('upload-hidden.ps1'));
  assert.ok(win.files[0].content.startsWith('\uFEFF'));
  assert.ok(win.files[0].content.includes('--upload --quiet'));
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
