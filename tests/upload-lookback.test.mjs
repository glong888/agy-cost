import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildAiWorkbenchReport } from '../lib/uploader.mjs';

test('the rolling eight-day scan includes the complete oldest 15-minute bucket', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-lookback-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const conversations = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, 'fixture.db'));
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB)');
    const insert = db.prepare('INSERT INTO steps VALUES (?, 23, ?)');
    for (const seconds of [10, 60]) {
      // Two checkpoint calls in the first bucket of the Unix epoch. Metadata fields
      // 1 and 9 carry the creation timestamp and Gemini Neon token usage respectively.
      const metadata = Buffer.from([10, 2, 8, seconds, 74, 7, 8, 252, 11, 16, 10, 24, 2]);
      insert.run(seconds, metadata);
    }
  } finally {
    db.close();
  }
  const scan = offset => buildAiWorkbenchReport({ home, env: {}, tempDir: home, ratesOverride: [],
    config: { deviceId: 'fixture', source: 'cli', lookbackDays: 8 }, nowMs: 8 * 86_400_000 + offset }).report.buckets;
  const full = scan(0);
  assert.equal(full.length, 1);
  assert.equal(full[0].requests, 2);
  assert.deepEqual(scan(30_000), full);
  assert.deepEqual(scan(15 * 60_000), []);
});
