const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { seal, unseal, parseExport } = require('./application-backup.cjs');

test('authenticated backup preserves binary data and uses a fresh nonce', () => {
  const key = randomBytes(32);
  const original = randomBytes(65536);
  const first = seal(original, key);
  const second = seal(original, key);
  assert.ok(unseal(first, key).equals(original));
  assert.ok(unseal(second, key).equals(original));
  assert.notDeepEqual(first, second);
});
for (const part of ['header', 'nonce', 'tag', 'ciphertext']) {
  test(`authenticated backup rejects an altered ${part}`, () => {
    const key = randomBytes(32);
    const encrypted = seal(Buffer.from('private data'), key);
    const headerSize = Buffer.byteLength('COMPASSO-APPLICATION-BACKUP-1\n');
    const offsets = {
      header: 0,
      nonce: headerSize,
      tag: headerSize + 12,
      ciphertext: encrypted.length - 1,
    };
    encrypted[offsets[part]] ^= 1;
    assert.throws(() => unseal(encrypted, key));
  });
}
test('authenticated backup rejects another key and a truncated archive', () => {
  const key = randomBytes(32);
  const encrypted = seal(Buffer.from('private data'), key);
  assert.throws(() => unseal(encrypted, randomBytes(32)));
  assert.throws(() => unseal(encrypted.subarray(0, 10), key));
  assert.throws(() => seal(Buffer.from('data'), randomBytes(16)));
});
test('Supabase JSON and quoted CSV exports preserve the same snapshot', () => {
  const value = { format: 'compasso-application-v1', data: { sample: 'quotes " and\nlines' } };
  const json = JSON.stringify(value);
  const csv = 'compasso_backup\r\n"' + json.replace(/"/g, '""') + '"\r\n';
  assert.deepEqual(parseExport(csv), value);
  assert.deepEqual(parseExport(JSON.stringify([{ compasso_backup: value }])), value);
});
test('export reader refuses an unrelated result or multiple snapshots', () => {
  assert.throws(() => parseExport('wrong_column\n{}'));
  assert.throws(() => parseExport('compasso_backup\n{}\n{}'));
  assert.throws(() => parseExport(JSON.stringify({ format: 'other-application' })));
});
