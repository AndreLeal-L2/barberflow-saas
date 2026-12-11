const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { crc32 } = require('node:zlib');

const root = path.resolve(__dirname, '..');
const magic = Buffer.from('COMPASSO-APPLICATION-BACKUP-1\n');
const tables = [
  'barbershops',
  'app_users',
  'barbers',
  'barbershop_services',
  'availability_rules',
  'blocked_times',
  'bookings',
  'account_action_tokens',
  'notification_outbox',
  'request_rate_limits',
  'spring_session',
  'spring_session_attributes',
  'barbershop_images',
  'flyway_schema_history',
];

function seal(plain, key) {
  assert.equal(key.length, 32, 'An AES-256 key must contain 32 bytes');
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(magic);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([magic, nonce, cipher.getAuthTag(), data]);
}
function unseal(archive, key) {
  assert.equal(key.length, 32, 'An AES-256 key must contain 32 bytes');
  assert.ok(archive.length >= magic.length + 28, 'Truncated backup');
  assert.ok(archive.subarray(0, magic.length).equals(magic), 'Unknown backup format');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    archive.subarray(magic.length, magic.length + 12),
    { authTagLength: 16 },
  );
  decipher.setAAD(magic);
  decipher.setAuthTag(archive.subarray(magic.length + 12, magic.length + 28));
  return Buffer.concat([decipher.update(archive.subarray(magic.length + 28)), decipher.final()]);
}
function parseExport(text) {
  const source = text.replace(/^\uFEFF/, '').trim();
  let value;
  if (source.startsWith('{') || source.startsWith('[')) value = JSON.parse(source);
  else {
    // Supabase's one-column CSV export. Quotes and embedded newlines follow RFC 4180.
    const records = [];
    let record = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (char === '"') {
        if (quoted && source[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = !quoted;
      } else if (!quoted && (char === ',' || char === '\n')) {
        record.push(field.replace(/\r$/, ''));
        field = '';
        if (char === '\n') {
          records.push(record);
          record = [];
        }
      } else field += char;
    }
    assert.equal(quoted, false, 'Malformed CSV export');
    record.push(field.replace(/\r$/, ''));
    records.push(record);
    assert.deepEqual(records[0], ['compasso_backup']);
    assert.equal(records.length, 2, 'Expected exactly one exported snapshot');
    assert.equal(records[1].length, 1);
    value = JSON.parse(records[1][0]);
  }
  if (Array.isArray(value)) {
    assert.equal(value.length, 1);
    value = value[0];
  }
  if (value.compasso_backup) value = value.compasso_backup;
  if (typeof value === 'string') value = JSON.parse(value);
  assert.equal(value.format, 'compasso-application-v1');
  return value;
}
function validateSnapshot(snapshot) {
  assert.equal(snapshot.format, 'compasso-application-v1');
  assert.deepEqual(Object.keys(snapshot.data).sort(), [...tables].sort());
  assert.deepEqual(Object.keys(snapshot.fingerprints).sort(), [...tables].sort());
  for (const table of tables) {
    assert.ok(Array.isArray(snapshot.data[table]));
    assert.equal(snapshot.data[table].length, snapshot.fingerprints[table].rows);
    assert.match(snapshot.fingerprints[table].sha256, /^[0-9a-f]{64}$/);
  }
  const history = snapshot.data.flyway_schema_history;
  assert.equal(history.length, 13, 'Update this exporter before backing up a newer schema');
  for (const migration of history) {
    assert.equal(migration.success, true);
    assert.equal(migration.type, 'SQL');
    assert.match(migration.script, /^V\d+__[a-z0-9_]+\.sql$/i);
  }
}
function keyFromFile(filename, create = false) {
  if (create && !fs.existsSync(filename)) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filename, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
  }
  const stat = fs.lstatSync(filename);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Use a private regular key file');
  assert.equal(stat.mode & 0o077, 0, 'Backup key permissions must be 600 or stricter');
  const key = fs.readFileSync(filename);
  assert.equal(key.length, 32);
  return key;
}
function sealExport(input, output, keyFile, projectRef) {
  assert.match(projectRef, /^[a-z0-9]{20}$/);
  const snapshot = parseExport(fs.readFileSync(input, 'utf8'));
  validateSnapshot(snapshot);
  snapshot.source_project = projectRef;
  snapshot.source_commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  snapshot.schema = snapshot.data.flyway_schema_history.map((migration) => {
    const sql = fs.readFileSync(
      path.join(root, 'backend/src/main/resources/db/migration', migration.script),
      'utf8',
    );
    const checksum =
      crc32(
        Buffer.from(
          sql
            .replace(/^\uFEFF/, '')
            .split(/\r\n|\n|\r/)
            .join(''),
        ),
      ) | 0;
    assert.equal(checksum, migration.checksum, `Migration checksum mismatch: ${migration.script}`);
    return {
      name: migration.script,
      sql,
      sha256: crypto.createHash('sha256').update(sql).digest('hex'),
    };
  });
  const key = keyFromFile(keyFile, true);
  const plain = Buffer.from(JSON.stringify(snapshot));
  const encrypted = seal(plain, key);
  assert.ok(unseal(encrypted, key).equals(plain));
  fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
  fs.writeFileSync(output, encrypted, { flag: 'wx', mode: 0o600 });
  key.fill(0);
  plain.fill(0);
  return {
    encrypted_file: output,
    bytes: encrypted.length,
    tables: tables.length,
    rows: Object.fromEntries(tables.map((table) => [table, snapshot.data[table].length])),
  };
}
function snapshotCte() {
  return `WITH snapshots AS (${tables
    .map(
      (table) => `SELECT '${table}' AS name,
    coalesce(jsonb_agg(to_jsonb(t) ORDER BY (to_jsonb(t)::text) COLLATE "C"), '[]'::jsonb) AS rows
    FROM public.${table} t`,
    )
    .join(' UNION ALL ')})`;
}
function fingerprintQuery() {
  return `${snapshotCte()} SELECT jsonb_object_agg(name, jsonb_build_object('rows', jsonb_array_length(rows),
      'sha256', encode(sha256(convert_to(rows::text, 'UTF8')), 'hex'))) FROM snapshots;`;
}
function exportQuery() {
  return `${snapshotCte()} SELECT jsonb_build_object(
    'format', 'compasso-application-v1', 'source_timezone', current_setting('TimeZone'),
    'captured_at', clock_timestamp(), 'data', (SELECT jsonb_object_agg(name, rows) FROM snapshots),
    'fingerprints', (SELECT jsonb_object_agg(name, jsonb_build_object('rows', jsonb_array_length(rows),
      'sha256', encode(sha256(convert_to(rows::text, 'UTF8')), 'hex'))) FROM snapshots)
    ) AS compasso_backup;`;
}
async function assertNoApi() {
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: 18080 });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error('Stop the local API before restoring real backup data'));
    });
    socket.once('error', (error) => (error.code === 'ECONNREFUSED' ? resolve() : reject(error)));
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error('Cannot verify that the local API is stopped'));
    });
  });
}
async function verifyE2e(archiveFile, keyFile) {
  await assertNoApi();
  const compose = ['compose', '-f', path.join(root, 'docker-compose.e2e.yml')];
  const binding = execFileSync('docker', [...compose, 'port', 'database', '5432'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(binding, '127.0.0.1:5433');
  const sql = (query) =>
    execFileSync(
      'docker',
      [
        ...compose,
        'exec',
        '-T',
        'database',
        'psql',
        '-X',
        '-qtA',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        'barberflow_e2e',
        '-d',
        'barberflow_e2e',
      ],
      { input: query, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
    ).trim();
  assert.equal(sql('select current_database();'), 'barberflow_e2e');
  assert.equal(sql('select count(*) from app_users;'), '0', 'Use a fresh disposable database');
  const key = keyFromFile(keyFile);
  const snapshot = JSON.parse(unseal(fs.readFileSync(archiveFile), key).toString('utf8'));
  key.fill(0);
  validateSnapshot(snapshot);
  const localHistory = JSON.parse(
    sql(
      "select jsonb_agg(jsonb_build_object('version',version,'checksum',checksum) order by installed_rank) from flyway_schema_history where success;",
    ),
  );
  const expectedHistory = [...snapshot.data.flyway_schema_history]
    .sort((a, b) => a.installed_rank - b.installed_rank)
    .map((row) => ({ version: row.version, checksum: row.checksum }));
  assert.deepEqual(
    localHistory,
    expectedHistory,
    'Prepare the target with the same validated migrations',
  );
  const data = JSON.stringify(snapshot.data).replace(/"/g, '""');
  sql(`BEGIN; CREATE TEMP TABLE compasso_restore_payload (data jsonb);
    COPY compasso_restore_payload FROM STDIN WITH (FORMAT csv);
"${data}"
\\.
    TRUNCATE ${tables.map((table) => `public.${table}`).join(', ')};
    ${tables
      .map(
        (table) => `INSERT INTO public.${table} SELECT * FROM jsonb_populate_recordset(
      NULL::public.${table}, (SELECT data->'${table}' FROM compasso_restore_payload));`,
      )
      .join('\n')}
    COMMIT;`);
  const zone = snapshot.source_timezone.replace(/'/g, "''");
  const restored = JSON.parse(sql(`SET TIME ZONE '${zone}'; ${fingerprintQuery()}`));
  assert.deepEqual(
    restored,
    snapshot.fingerprints,
    'Restored rows differ from the source snapshot',
  );
  return {
    source_project: snapshot.source_project,
    source_commit: snapshot.source_commit,
    verified_tables: tables.length,
    sha256_match: true,
    rows: Object.fromEntries(tables.map((table) => [table, restored[table].rows])),
  };
}

module.exports = {
  tables,
  seal,
  unseal,
  parseExport,
  validateSnapshot,
  sealExport,
  verifyE2e,
  exportQuery,
};
if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  (async () => {
    if (command === 'export-sql' && args.length === 0) {
      process.stdout.write(exportQuery() + '\n');
      return;
    }
    if (command === 'seal' && args.length === 4) return sealExport(...args);
    if (command === 'verify-e2e' && args.length === 2) return verifyE2e(...args);
    throw new Error(
      'Use: application-backup.cjs seal EXPORT OUTPUT KEY_FILE PROJECT_REF | verify-e2e ARCHIVE KEY_FILE',
    );
  })()
    .then((result) => {
      if (result !== undefined) console.log(JSON.stringify(result));
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
