import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceLogger } from '../src/logging.js';
import { buildApp } from '../src/app.js';

const day = 24 * 60 * 60 * 1000;
test('logs route independently; errors retain original and cause stacks and reach stderr', t => {
  const directory = mkdtempSync(join(tmpdir(), 'logging-'));
  const logger = new ServiceLogger(directory);
  t.after(() => { logger.close(); rmSync(directory, { recursive: true, force: true }); });
  const lines: string[] = [];
  const stderr = t.mock.method(process.stderr, 'write', (line: string) => { lines.push(line); return true; });
  logger.business('started');
  const cause = new Error('network failed');
  const error = new Error('request failed', { cause });
  logger.error('failed', error, { requestId: 'req-1' });
  stderr.mock.restore();
  const record = JSON.parse(readFileSync(join(directory, 'error.log'), 'utf8'));
  assert.equal(record.stack, error.stack);
  assert.equal(record.cause.stack, cause.stack);
  assert.equal(record.requestId, 'req-1');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).stack, error.stack);
  assert.equal(JSON.parse(readFileSync(join(directory, 'business.log'), 'utf8')).event, 'started');
});

test('size and date rotation preserve records; startup deletes only expired managed logs', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rotation-'));
  let now = Date.now();
  const expired = `error.log.${now - 8 * day}.abc`;
  const recent = `http.log.${now - day}.abc`;
  writeFileSync(join(directory, expired), 'old');
  writeFileSync(join(directory, recent), 'recent');
  writeFileSync(join(directory, 'keep.txt'), 'untouched');
  const logger = new ServiceLogger(directory, 200, () => now);
  t.after(() => { logger.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.ok(!readdirSync(directory).includes(expired));
  assert.ok(readdirSync(directory).includes(recent));
  assert.ok(readdirSync(directory).includes('keep.txt'));
  logger.business('first', { payload: 'x'.repeat(100) });
  logger.business('second', { payload: 'y'.repeat(100) });
  assert.equal(readdirSync(directory).filter(n => n.startsWith('business.log.')).length, 1);
  now += day;
  logger.business('next_day');
  assert.equal(readdirSync(directory).filter(n => n.startsWith('business.log.')).length, 2);
  logger.close();
  const old = new Date(now - 8 * day);
  utimesSync(join(directory, 'business.log'), old, old);
  const restarted = new ServiceLogger(directory, 200, () => now + 8 * day);
  restarted.close();
  assert.equal(readdirSync(directory).filter(n => /^(business|error|http)\.log\./.test(n)).length, 0);
});

test('HTTP success, errors and missing routes are logged without query secrets', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'http-logging-'));
  const { app } = buildApp({
    host: '127.0.0.1', port: 8787, anthropicPort: 8788, dataDir: join(directory, 'data'), logDir: join(directory, 'log'),
    adminKey: 'a'.repeat(32), encryptionKey: 'ab'.repeat(32), quotaEnabled: false,
    upstream: 'https://example.com', callback: 'http://127.0.0.1:8787/auth/callback', timeoutMs: 1000, maxConcurrent: 4,
  });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  app.get('/test-error', () => { throw new Error('deliberate failure'); });
  await app.inject('/health?token=secret');
  await app.inject('/missing');
  await app.inject('/test-error');
  const raw = readFileSync(join(directory, 'log/http.log'), 'utf8');
  const records = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(record => record.status), [200, 404, 500]);
  assert.ok(records.every(record => record.requestId && record.durationMs >= 0));
  assert.ok(!raw.includes('secret'));
  const failure = JSON.parse(readFileSync(join(directory, 'log/error.log'), 'utf8'));
  assert.match(failure.stack, /logging.test.ts/);
  assert.equal(failure.requestId, records[2].requestId);
});
