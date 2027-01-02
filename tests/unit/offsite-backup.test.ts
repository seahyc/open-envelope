import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';

function hasCommand(name: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' }).status === 0;
}

const script = join(process.cwd(), 'scripts/offsite-backup.py');
const hasTools = ['python3', 'age', 'age-keygen'].every(hasCommand);

if (process.env.CI && !hasTools) {
  throw new Error('Offsite backup tests require python3, age and age-keygen in CI; they must not skip');
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'oe-offsite-test-'));
  for (const dir of ['bin', 'data/documents/sub', 'scratch']) mkdirSync(join(root, dir), { recursive: true });
  const dbPath = join(root, 'data/openenvelope.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE accounts(id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE transactions(id INTEGER PRIMARY KEY);
    CREATE TABLE schema_migrations(version INTEGER);
    INSERT INTO accounts(name) VALUES ('one'), ('two');
    INSERT INTO transactions DEFAULT VALUES;
    INSERT INTO transactions DEFAULT VALUES;
    INSERT INTO transactions DEFAULT VALUES;
    INSERT INTO schema_migrations(version) VALUES (1), (2), (3);
  `);
  db.close();
  writeFileSync(join(root, 'data/documents/a.txt'), 'one\n');
  writeFileSync(join(root, 'data/documents/sub/b.txt'), 'two\n');
  const identity = join(root, 'id');
  execFileSync('age-keygen', ['-o', identity], { stdio: 'ignore' });
  const recipient = join(root, 'id.pub');
  writeFileSync(recipient, execFileSync('age-keygen', ['-y', identity], { encoding: 'utf-8' }));
  writeFileSync(join(root, 'bin/ssh'), `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-i|-p|-l) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host=$1; shift
exec sh -c "$*"
`);
  writeFileSync(join(root, 'bin/docker'), `#!/bin/sh
if [ "$1" = exec ] && [ "$2" = -i ]; then shift 3; exec "$@"; fi
echo "fake docker unsupported: $*" >&2
exit 127
`);
  chmodSync(join(root, 'bin/ssh'), 0o755);
  chmodSync(join(root, 'bin/docker'), 0o755);
  const config = join(root, 'backup.env');
  writeFileSync(config, [
    'OE_SSH=testhost',
    `OE_DB=${dbPath}`,
    `OE_DOCS=${join(root, 'data/documents')}`,
    `OE_BACKUP_DIR=${join(root, 'backups')}`,
    `OE_RECIPIENT_FILE=${recipient}`,
    `OE_IDENTITY_FILE=${identity}`,
    `OE_SCRATCH_DIR=${join(root, 'scratch')}`,
    'OE_NOTIFY_SSH=',
    '',
  ].join('\n'));
  const env = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` };
  const run = (args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync('python3', [script, '--config', config, ...args], {
      encoding: 'utf-8', env: { ...env, ...extraEnv },
    });
  return { root, dbPath, config, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

if (hasTools) {
  describe('offsite backup', () => {
    it('takes an encrypted backup and restore-tests it in a deleted scratch copy', () => {
      const f = makeFixture();
      try {
        const backup = f.run(['backup']);
        expect(backup.status, backup.stderr).toBe(0);
        const dailyDir = join(f.root, 'backups/daily');
        const daily = readdirSync(dailyDir);
        expect(daily).toHaveLength(1);
        const archive = join(dailyDir, daily[0]!);
        const raw = readFileSync(archive);
        expect(raw.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
        expect(raw.toString()).not.toContain('CREATE TABLE');
        expect(statSync(archive).mode & 0o777).toBe(0o600);
        expect(readdirSync(join(f.root, 'backups/weekly'))).toEqual(daily);

        const restore = f.run(['restore-test', '--live', '--require-live-match']);
        expect(restore.status, restore.stderr).toBe(0);
        expect(restore.stdout).toContain('3 tables');
        expect(restore.stdout).toContain('8 rows');
        expect(restore.stdout).toContain('2 document files');
        expect(restore.stdout).toContain('live: 3/3 tables match');
        expect(readdirSync(join(f.root, 'scratch'))).toEqual([]);

        const watchdog = f.run(['watchdog']);
        expect(watchdog.status, watchdog.stderr).toBe(0);
      } finally {
        f.cleanup();
      }
    });

    it('leaves text messages out of the backup and keeps everything else', () => {
      const f = makeFixture();
      try {
        const db = new Database(f.dbPath);
        db.exec("CREATE TABLE sms_messages(id TEXT, body TEXT); INSERT INTO sms_messages VALUES ('a', 'zzprivatetext'), ('b', 'zzprivatetext')");
        db.close();
        expect(f.run(['backup']).status).toBe(0);
        const daily = join(f.root, 'backups/daily');
        const out = join(f.root, 'opened.tar.gz');
        execFileSync('age', ['-d', '-i', join(f.root, 'id'), '-o', out, join(daily, readdirSync(daily)[0]!)]);
        execFileSync('tar', ['-xzf', out, '-C', f.root, 'openenvelope.db', 'manifest.json']);
        expect(readFileSync(join(f.root, 'openenvelope.db')).includes('zzprivatetext')).toBe(false);
        expect(readFileSync(f.dbPath).includes('zzprivatetext')).toBe(true); // The live database is untouched.
        expect(JSON.parse(readFileSync(join(f.root, 'manifest.json'), 'utf-8')).tables)
          .toEqual({ accounts: 2, transactions: 3, schema_migrations: 3, sms_messages: 0 });
        const restore = f.run(['restore-test', '--live', '--require-live-match']);
        expect(restore.status, restore.stderr).toBe(0);
      } finally {
        f.cleanup();
      }
    });

    it('keeps 14 daily and 8 weekly archives and one copy per ISO week', () => {
      const f = makeFixture();
      try {
        const dailyDir = join(f.root, 'backups/daily');
        const weeklyDir = join(f.root, 'backups/weekly');
        mkdirSync(dailyDir, { recursive: true });
        mkdirSync(weeklyDir, { recursive: true });
        for (let i = 1; i <= 20; i++) {
          writeFileSync(join(dailyDir, `openenvelope-202001${String(i).padStart(2, '0')}T000000Z.tar.gz.age`), 'x');
        }
        for (let i = 1; i <= 10; i++) {
          writeFileSync(join(weeklyDir, `openenvelope-202001${String(i * 7).padStart(2, '0')}T000000Z.tar.gz.age`), 'x');
        }
        const first = f.run(['backup'], { OE_NOW: '1768000000' });
        expect(first.status, first.stderr).toBe(0);
        expect(readdirSync(dailyDir)).toHaveLength(14);
        const weeklyAfterFirst = readdirSync(weeklyDir);
        expect(weeklyAfterFirst).toHaveLength(8);
        const newName = readFileSync(join(f.root, 'backups/status.json'), 'utf-8');
        const created = JSON.parse(newName).lastBackup.file as string;
        expect(weeklyAfterFirst).toContain(created);

        const second = f.run(['backup'], { OE_NOW: String(1768000000 + 3600) });
        expect(second.status, second.stderr).toBe(0);
        expect(readdirSync(dailyDir)).toHaveLength(14);
        expect(readdirSync(weeklyDir)).toHaveLength(8);
        expect(readdirSync(weeklyDir)).toContain(created);
      } finally {
        f.cleanup();
      }
    });

    it('records a failed backup and the watchdog notices a late backup', () => {
      const f = makeFixture();
      try {
        const ok = f.run(['backup']);
        expect(ok.status, ok.stderr).toBe(0);
        const restore = f.run(['restore-test']);
        expect(restore.status, restore.stderr).toBe(0);
        const now = Math.floor(Date.now() / 1000);
        const late = f.run(['watchdog'], { OE_NOW: String(now + 27 * 3600) });
        expect(late.status).not.toBe(0);
        expect(late.stderr).toContain('backup is late');
        const status = JSON.parse(readFileSync(join(f.root, 'backups/status.json'), 'utf-8'));
        expect(status.alerts['openenvelope-backup-missed']).toBeTruthy();

        const badConfig = readFileSync(f.config, 'utf-8').replace(/OE_DB=.*/, 'OE_DB=/nonexistent/openenvelope.db');
        writeFileSync(f.config, badConfig);
        const failed = f.run(['backup'], { OE_NOW: String(now + 28 * 3600) });
        expect(failed.status).not.toBe(0);
        const after = JSON.parse(readFileSync(join(f.root, 'backups/status.json'), 'utf-8'));
        expect(after.lastBackupFailure.error).toBeTruthy();
        expect(readFileSync(join(f.root, 'backups/backup.log'), 'utf-8')).toContain('FAIL Backup');
        const watchdog = f.run(['watchdog'], { OE_NOW: String(now + 28 * 3600) });
        expect(watchdog.status).not.toBe(0);
        expect(watchdog.stderr).toContain('backup failed');
      } finally {
        f.cleanup();
      }
    });

    it('works without the private key here, and still proves the kept key when it is lent', () => {
      const f = makeFixture();
      try {
        const kept = readFileSync(join(f.root, 'id'), 'utf-8');
        const second = join(f.root, 'id2');
        execFileSync('age-keygen', ['-o', second], { stdio: 'ignore' });
        const pub2 = execFileSync('age-keygen', ['-y', second], { encoding: 'utf-8' });
        writeFileSync(join(f.root, 'id.pub'), readFileSync(join(f.root, 'id.pub'), 'utf-8') + pub2);
        rmSync(join(f.root, 'id'));
        writeFileSync(f.config, readFileSync(f.config, 'utf-8').replace(/OE_IDENTITY_FILE=.*/, 'OE_IDENTITY_FILE='));
        const run = (args: string[], input?: string) => spawnSync('python3', [script, '--config', f.config, ...args], {
          encoding: 'utf-8', input, env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}` },
        });
        expect(run(['backup']).status).toBe(0);
        const dailyDir = join(f.root, 'backups/daily');
        const archive = join(dailyDir, readdirSync(dailyDir)[0]!);

        const monthly = run(['restore-test']);
        expect(monthly.status, monthly.stderr).toBe(0);
        expect(monthly.stdout).toContain('one-time key; the kept key was not used');
        expect(readdirSync(join(f.root, 'scratch'))).toEqual([]);
        expect(readdirSync(dailyDir)).toHaveLength(1);
        const due = run(['watchdog']);
        expect(due.status).toBe(1);
        expect(due.stderr).toContain('never opened a backup');

        for (const key of [kept, readFileSync(second, 'utf-8')]) {
          const real = run(['restore-test', '--identity-stdin'], key);
          expect(real.status, real.stderr).toBe(0);
          expect(real.stdout).toContain('8 rows');
        }
        expect(run(['watchdog']).status).toBe(0);
        const wrong = run(['restore-test', '--identity-stdin'], execFileSync('age-keygen', [], { encoding: 'utf-8', stdio: 'pipe' }));
        expect(wrong.status).toBe(1);
        expect(wrong.stderr).toContain('decrypt failed');

        const raw = readFileSync(archive);
        raw[raw.length - 5] = raw[raw.length - 5]! ^ 1;
        writeFileSync(archive, raw);
        const damaged = run(['restore-test']);
        expect(damaged.status).toBe(1);
        expect(damaged.stderr).toContain('has changed since it was made');
      } finally {
        f.cleanup();
      }
    });

    it('fails a tampered archive and still deletes the scratch copy', () => {
      const f = makeFixture();
      try {
        expect(f.run(['backup']).status).toBe(0);
        const dailyDir = join(f.root, 'backups/daily');
        const archive = join(dailyDir, readdirSync(dailyDir)[0]!);
        const tampered = join(f.root, 'tampered.tar.gz.age');
        const buf = readFileSync(archive);
        writeFileSync(tampered, buf.subarray(0, Math.floor(buf.length / 2)));
        const result = f.run(['restore-test', '--archive', tampered]);
        expect(result.status).not.toBe(0);
        expect(existsSync(join(f.root, 'backups/status.json'))).toBe(true);
        expect(readdirSync(join(f.root, 'scratch'))).toEqual([]);
      } finally {
        f.cleanup();
      }
    });
  });
}
