#!/usr/bin/env python3
"""Encrypted, off-server backup for Open Envelope.

Run this on an always-on machine that is not the app server. It asks the
server to take a consistent SQLite snapshot and a manifest of row counts,
tar and encrypts them inside the server container to a public key whose
private key is not on the server, and streams only ciphertext here.

Configuration lives in ~/.config/openenvelope/backup.env (KEY=VALUE lines):

  OE_SSH                 ssh name of the app server; empty runs docker locally
  OE_CONTAINER           container name (default openenvelope)
  OE_DB, OE_DOCS         database and documents paths inside the container
  OE_BACKUP_DIR          where daily/ and weekly/ archives and status.json live
  OE_RECIPIENT_FILE      public keys (age or ssh-ed25519) to encrypt to, one per line; any one opens a backup
  OE_IDENTITY_FILE       private key file used by restore-test; leave it empty when the private key is
                         kept elsewhere (see restore-test)
  OE_KEEP_DAILY          14
  OE_KEEP_WEEKLY         8
  OE_MAX_BACKUP_AGE_HOURS 26
  OE_MAX_RESTORE_TEST_AGE_DAYS 35
  OE_MAX_WEEKLY_AGE_DAYS 9
  OE_MAX_KEY_TEST_AGE_DAYS 100   only without OE_IDENTITY_FILE: how old the last test with the real key may be
  OE_NOTIFY_SSH          ssh name of the machine that runs kaypoh; empty disables
  OE_SCRATCH_DIR         directory for restore-test scratch copies (default /dev/shm if writable)

Commands: backup, restore-test [--live] [--require-live-match] [--identity-stdin], watchdog, status.

restore-test opens the newest backup with OE_IDENTITY_FILE. Without that file it can't, and says so: it
checks the newest backup's checksum, then takes one extra backup that a one-time key can also open,
restores that and deletes it. That proves the whole path except that the kept key still opens the files,
so now and then run `restore-test --identity-stdin` with the real key on standard input.
Only row counts, table names, checksums, sizes and timestamps are ever printed.
"""
import argparse
import datetime
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

HOME = os.path.expanduser('~')
DEFAULT_CONFIG = os.path.join(HOME, '.config/openenvelope/backup.env')
ARCHIVE_PREFIX = 'openenvelope-'
ARCHIVE_SUFFIX = '.tar.gz.age'

DEFAULTS = {
    'OE_SSH': '',
    'OE_CONTAINER': 'openenvelope',
    'OE_DB': '/data/openenvelope.db',
    'OE_DOCS': '/data/documents',
    'OE_BACKUP_DIR': '~/.local/state/openenvelope-backups',
    'OE_RECIPIENT_FILE': '~/.ssh/id_ed25519.pub',
    'OE_IDENTITY_FILE': '~/.ssh/id_ed25519',
    'OE_KEEP_DAILY': '14',
    'OE_KEEP_WEEKLY': '8',
    'OE_MAX_BACKUP_AGE_HOURS': '26',
    'OE_MAX_RESTORE_TEST_AGE_DAYS': '35',
    'OE_MAX_WEEKLY_AGE_DAYS': '9',
    'OE_MAX_KEY_TEST_AGE_DAYS': '100',
    'OE_NOTIFY_SSH': '',
    'OE_SCRATCH_DIR': '',
}

REMOTE_BACKUP = r'''
import hashlib, json, os, shutil, sqlite3, subprocess, sys, tarfile, tempfile, time

db_path, docs_path, recipients = sys.argv[1], sys.argv[2], sys.argv[3:]
work = tempfile.mkdtemp(prefix='oe-offsite-')
try:
    snap = os.path.join(work, 'openenvelope.db')
    try:
        src = sqlite3.connect('file:%s?mode=ro' % db_path, uri=True)
        dst = sqlite3.connect(snap)
        try:
            src.backup(dst)
        finally:
            src.close()
            dst.close()
    except sqlite3.Error as error:
        sys.stderr.write('snapshot failed: %s\n' % error)
        sys.exit(1)
    if not os.path.isfile(snap):
        sys.stderr.write('snapshot failed: no snapshot file\n')
        sys.exit(1)
    conn = sqlite3.connect(snap)
    try:
        # Text messages never leave the server: the snapshot is rebuilt without them, free pages included.
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sms_messages'").fetchone():
            conn.execute('DELETE FROM sms_messages')
            conn.commit()
            conn.execute('VACUUM')
        if conn.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            sys.stderr.write('snapshot failed integrity_check\n')
            sys.exit(1)
        tables = [row[0] for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        counts = {t: conn.execute('SELECT COUNT(*) FROM "%s"' % t.replace('"', '""')).fetchone()[0] for t in tables}
        schema_version = None
        if 'schema_migrations' in tables:
            schema_version = conn.execute('SELECT COALESCE(MAX(version), 0) FROM schema_migrations').fetchone()[0]
    finally:
        conn.close()
    digest = hashlib.sha256()
    with open(snap, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            digest.update(chunk)
    docs_files = 0
    if docs_path and os.path.isdir(docs_path):
        for base, _, files in os.walk(docs_path):
            for name in files:
                full = os.path.join(base, name)
                if os.path.isfile(full) and not os.path.islink(full):
                    docs_files += 1
    manifest = {
        'created_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'db_sha256': digest.hexdigest(),
        'schema_version': schema_version,
        'tables': counts,
        'documents_files': docs_files,
    }
    manifest_path = os.path.join(work, 'manifest.json')
    with open(manifest_path, 'w') as f:
        json.dump(manifest, f, indent=2, sort_keys=True)
    age = subprocess.Popen(['age'] + [a for r in recipients for a in ('-r', r)], stdin=subprocess.PIPE, stdout=sys.stdout.buffer)
    try:
        with tarfile.open(fileobj=age.stdin, mode='w|gz') as tar:
            tar.add(manifest_path, arcname='manifest.json')
            tar.add(snap, arcname='openenvelope.db')
            if docs_files and docs_path:
                tar.add(docs_path, arcname='documents')
        age.stdin.close()
        code = age.wait()
    except BrokenPipeError:
        age.kill()
        code = age.wait() or 1
    except BaseException:
        age.kill()
        age.wait()
        raise
    if code != 0:
        sys.stderr.write('age encryption failed\n')
        sys.exit(code or 1)
finally:
    shutil.rmtree(work, ignore_errors=True)
'''

REMOTE_LIVE_COUNTS = r'''
import json, sqlite3, sys
conn = sqlite3.connect('file:%s?mode=ro' % sys.argv[1], uri=True)
try:
    tables = [row[0] for row in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    counts = {t: conn.execute('SELECT COUNT(*) FROM "%s"' % t.replace('"', '""')).fetchone()[0] for t in tables}
finally:
    conn.close()
sys.stdout.write(json.dumps(counts, sort_keys=True))
'''


class Failure(Exception):
    pass


def load_config(path):
    config = dict(DEFAULTS)
    if path and os.path.exists(path):
        with open(path) as f:
            for number, line in enumerate(f, 1):
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                key, value = line.split('=', 1)
                key = key.strip()
                if key not in config:
                    raise Failure(f'{path}:{number}: unknown setting {key}')
                config[key] = value.strip().strip('"\'')
    for key in ('OE_BACKUP_DIR', 'OE_RECIPIENT_FILE', 'OE_IDENTITY_FILE', 'OE_SCRATCH_DIR'):
        if config[key]:
            config[key] = os.path.expanduser(config[key])
    config['OE_KEEP_DAILY'] = max(1, int(config['OE_KEEP_DAILY']))
    config['OE_KEEP_WEEKLY'] = max(1, int(config['OE_KEEP_WEEKLY']))
    config['OE_MAX_BACKUP_AGE_HOURS'] = float(config['OE_MAX_BACKUP_AGE_HOURS'])
    config['OE_MAX_RESTORE_TEST_AGE_DAYS'] = float(config['OE_MAX_RESTORE_TEST_AGE_DAYS'])
    config['OE_MAX_WEEKLY_AGE_DAYS'] = float(config['OE_MAX_WEEKLY_AGE_DAYS'])
    config['OE_MAX_KEY_TEST_AGE_DAYS'] = float(config['OE_MAX_KEY_TEST_AGE_DAYS'])
    return config


def now_epoch():
    override = os.environ.get('OE_NOW')
    if override:
        return float(override)
    return time.time()


def iso(ts):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(ts))


def stamp(ts):
    return time.strftime('%Y%m%dT%H%M%SZ', time.gmtime(ts))


def daily_dir(config):
    return os.path.join(config['OE_BACKUP_DIR'], 'daily')


def weekly_dir(config):
    return os.path.join(config['OE_BACKUP_DIR'], 'weekly')


def status_path(config):
    return os.path.join(config['OE_BACKUP_DIR'], 'status.json')


def log_path(config):
    return os.path.join(config['OE_BACKUP_DIR'], 'backup.log')


def log(config, message):
    os.makedirs(config['OE_BACKUP_DIR'], mode=0o700, exist_ok=True)
    with open(log_path(config), 'a') as f:
        f.write(f'{iso(now_epoch())} {message}\n')


def load_status(config):
    try:
        with open(status_path(config)) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_status(config, status):
    os.makedirs(config['OE_BACKUP_DIR'], mode=0o700, exist_ok=True)
    path = status_path(config)
    temp = path + '.part'
    with open(temp, 'w') as f:
        json.dump(status, f, indent=2, sort_keys=True)
        f.write('\n')
    os.chmod(temp, 0o600)
    os.replace(temp, path)


def archives(directory):
    if not os.path.isdir(directory):
        return []
    names = [n for n in os.listdir(directory)
             if n.startswith(ARCHIVE_PREFIX) and n.endswith(ARCHIVE_SUFFIX)
             and len(n) == len(ARCHIVE_PREFIX) + 16 + len(ARCHIVE_SUFFIX)]
    return [os.path.join(directory, n) for n in sorted(names)]


def archive_week(path):
    name = os.path.basename(path)
    try:
        dt = datetime.datetime.strptime(name[len(ARCHIVE_PREFIX):len(ARCHIVE_PREFIX) + 16], '%Y%m%dT%H%M%SZ')
    except ValueError:
        return None
    calendar = dt.isocalendar()
    return calendar[0], calendar[1]


def prune(files, keep):
    for old in files[:-keep]:
        try:
            os.unlink(old)
        except FileNotFoundError:
            pass


def read_recipients(config):
    try:
        with open(config['OE_RECIPIENT_FILE']) as f:
            lines = [line.strip() for line in f if line.strip() and not line.startswith('#')]
    except OSError as error:
        raise Failure(f'cannot read recipient file: {error}')
    if not lines:
        raise Failure('recipient file is empty')
    if not all(line.startswith(('age1', 'ssh-')) for line in lines):
        raise Failure('recipient file has a line that does not start with an age1 or ssh- key')
    return lines


def fetch_backup(config, path, recipients):
    """Take a snapshot on the server and save it, encrypted to the recipients, at path. Returns its size."""
    with open(path, 'wb') as out:
        result = subprocess.run(
            remote_command(config, config['OE_DB'], config['OE_DOCS'], *recipients),
            input=REMOTE_BACKUP, stdout=out, stderr=subprocess.PIPE, text=True, timeout=900)
    if result.returncode != 0:
        detail = (result.stderr or '').strip().splitlines()
        raise Failure(detail[-1] if detail else f'remote backup exited {result.returncode}')
    size = os.path.getsize(path)
    if size < 256:
        raise Failure(f'encrypted backup too small ({size} bytes)')
    with open(path, 'rb') as f:
        if not f.read(22).startswith(b'age-encryption.org/'):
            raise Failure('output is not age ciphertext')
    os.chmod(path, 0o600)
    return size


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def remote_command(config, *args):
    docker = ['docker', 'exec', '-i', config['OE_CONTAINER'], 'python3', '-'] + list(args)
    if config['OE_SSH']:
        return ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15',
                config['OE_SSH'], shlex.join(docker)]
    return docker


def notify(config, status, key, title, message):
    log(config, f'ALERT {key}: {message}')
    alerts = status.setdefault('alerts', {})
    entry = alerts.get(key) or {}
    last = entry.get('notified_at', 0)
    if now_epoch() - last < 24 * 3600:
        return
    alerts[key] = {'notified_at': now_epoch(), 'message': message}
    if not config['OE_NOTIFY_SSH']:
        return
    remote = shlex.join(['kaypoh', 'post', '--source', 'openenvelope', '--key', key,
                         '--subtitle', 'in open-envelope', '--title', title,
                         '--message', message, '--urgency', 'urgent'])
    command = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', config['OE_NOTIFY_SSH'], remote]
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
        if result.returncode != 0:
            log(config, f'notify failed: {result.stderr.strip()[:200]}')
    except (OSError, subprocess.SubprocessError) as error:
        log(config, f'notify failed: {error}')


def record_failure(config, status, kind, message):
    status[f'last{kind}Failure'] = {'at': iso(now_epoch()), 'epoch': now_epoch(), 'error': message}
    save_status(config, status)
    log(config, f'FAIL {kind}: {message}')


def cmd_backup(config):
    status = load_status(config)
    daily = daily_dir(config)
    weekly = weekly_dir(config)
    os.makedirs(daily, mode=0o700, exist_ok=True)
    os.makedirs(weekly, mode=0o700, exist_ok=True)
    ts = now_epoch()
    name = f'{ARCHIVE_PREFIX}{stamp(ts)}{ARCHIVE_SUFFIX}'
    target = os.path.join(daily, name)
    part = target + '.part'
    try:
        recipients = read_recipients(config)
        log(config, f'backup start -> {name}')
        if os.path.exists(part):
            os.unlink(part)
        size = fetch_backup(config, part, recipients)
        digest = sha256_file(part)
        os.replace(part, target)
    except (Failure, OSError, subprocess.SubprocessError) as error:
        try:
            os.unlink(part)
        except OSError:
            pass
        message = str(error).splitlines()[0] if str(error) else error.__class__.__name__
        record_failure(config, status, 'Backup', message)
        notify(config, status, 'openenvelope-backup-failed', 'Open Envelope backup failed', message[:180])
        save_status(config, status)
        print(f'backup: FAILED: {message}', file=sys.stderr)
        return 1

    week = archive_week(target)
    existing_weeks = {archive_week(p) for p in archives(weekly)}
    if week is not None and week not in existing_weeks:
        weekly_target = os.path.join(weekly, name)
        weekly_part = weekly_target + '.part'
        shutil.copyfile(target, weekly_part)
        os.chmod(weekly_part, 0o600)
        os.replace(weekly_part, weekly_target)
    prune(archives(daily), config['OE_KEEP_DAILY'])
    prune(archives(weekly), config['OE_KEEP_WEEKLY'])

    status['lastBackup'] = {'at': iso(ts), 'epoch': ts, 'file': name, 'bytes': size}
    status['lastBackupSuccess'] = {'at': iso(ts), 'epoch': ts, 'file': name, 'bytes': size, 'sha256': digest}
    status.get('alerts', {}).pop('openenvelope-backup-failed', None)
    status.get('alerts', {}).pop('openenvelope-backup-missed', None)
    save_status(config, status)
    log(config, f'backup ok {name} {size} bytes daily={len(archives(daily))} weekly={len(archives(weekly))}')
    print(f'backup: ok {name} ({size} bytes), daily={len(archives(daily))} weekly={len(archives(weekly))}')
    return 0


def scratch_root(config):
    if config['OE_SCRATCH_DIR']:
        os.makedirs(config['OE_SCRATCH_DIR'], mode=0o700, exist_ok=True)
        return config['OE_SCRATCH_DIR']
    if os.path.isdir('/dev/shm') and os.access('/dev/shm', os.W_OK):
        return '/dev/shm'
    return tempfile.gettempdir()


def safe_member_name(name):
    if name.startswith('/') or '..' in name.split('/'):
        return False
    return True


def table_counts(db_path):
    import sqlite3
    conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    try:
        if conn.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise Failure('restored database failed integrity_check')
        tables = [row[0] for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        counts = {t: conn.execute('SELECT COUNT(*) FROM "%s"' % t.replace('"', '""')).fetchone()[0] for t in tables}
        schema_version = None
        if 'schema_migrations' in tables:
            schema_version = conn.execute('SELECT COALESCE(MAX(version), 0) FROM schema_migrations').fetchone()[0]
        return counts, schema_version
    finally:
        conn.close()


def live_counts(config):
    result = subprocess.run(remote_command(config, config['OE_DB']),
                            input=REMOTE_LIVE_COUNTS, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, timeout=120)
    if result.returncode != 0:
        raise Failure('live count query failed: ' + (result.stderr.strip().splitlines()[-1] if result.stderr.strip() else 'unknown'))
    return json.loads(result.stdout)


def cmd_restore_test(config, archive, compare_live, require_live_match, identity=None):
    status = load_status(config)
    if archive:
        chosen = os.path.expanduser(archive)
    else:
        found = archives(daily_dir(config))
        chosen = found[-1] if found else None
    if not chosen or not os.path.isfile(chosen):
        message = 'no backup archive to restore'
        record_failure(config, status, 'RestoreTest', message)
        notify(config, status, 'openenvelope-restore-test-failed', 'Open Envelope restore test failed', message)
        save_status(config, status)
        print(f'restore-test: FAILED: {message}', file=sys.stderr)
        return 1
    one_time = identity is None and not config['OE_IDENTITY_FILE']
    if identity is None and not one_time and not os.path.isfile(config['OE_IDENTITY_FILE']):
        message = 'identity file not found'
        record_failure(config, status, 'RestoreTest', message)
        notify(config, status, 'openenvelope-restore-test-failed', 'Open Envelope restore test failed', message)
        save_status(config, status)
        print(f'restore-test: FAILED: {message}', file=sys.stderr)
        return 1
    work = tempfile.mkdtemp(prefix='oe-restore-', dir=scratch_root(config))
    try:
        source = chosen
        if one_time:
            recorded = status.get('lastBackupSuccess') or {}
            if recorded.get('file') == os.path.basename(chosen) and recorded.get('sha256') not in (None, sha256_file(chosen)):
                raise Failure('the newest backup has changed since it was made')
            made = subprocess.run(['age-keygen'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
            identity = made.stdout
            public = [line.split()[-1] for line in identity.splitlines() if line.startswith('# public key:')]
            if made.returncode != 0 or not public:
                raise Failure('could not make a one-time key')
            source = os.path.join(work, 'extra.age')
            fetch_backup(config, source, read_recipients(config) + public)
        tar_path = os.path.join(work, 'archive.tar.gz')
        with open(tar_path, 'wb') as out:
            result = subprocess.run(['age', '-d', '-i', '-' if identity else config['OE_IDENTITY_FILE'], source],
                                    input=identity, stdout=out, stderr=subprocess.PIPE, text=True, timeout=300)
        if result.returncode != 0:
            raise Failure('decrypt failed: ' + (result.stderr.strip().splitlines()[-1] if result.stderr.strip() else 'unknown'))
        manifest = None
        db_file = os.path.join(work, 'openenvelope.db')
        doc_members = 0
        with tarfile.open(tar_path, 'r:gz') as tar:
            members = tar.getmembers()
            for member in members:
                if not safe_member_name(member.name):
                    raise Failure('archive contains an unsafe member path')
                if member.name == 'manifest.json':
                    with tar.extractfile(member) as f:
                        manifest = json.loads(f.read().decode())
                elif member.name == 'openenvelope.db':
                    with tar.extractfile(member) as src, open(db_file, 'wb') as dst:
                        shutil.copyfileobj(src, dst)
                elif member.name.startswith('documents/') and member.isfile():
                    doc_members += 1
        if manifest is None:
            raise Failure('archive has no manifest.json')
        if not os.path.isfile(db_file):
            raise Failure('archive has no openenvelope.db')
        counts, schema_version = table_counts(db_file)
        expected = manifest.get('tables')
        if not isinstance(expected, dict):
            raise Failure('manifest has no table counts')
        if counts != expected:
            missing = sorted(set(expected) - set(counts))
            extra = sorted(set(counts) - set(expected))
            differing = sorted(k for k in set(counts) & set(expected) if counts[k] != expected[k])
            raise Failure(f'row counts differ from manifest (missing={missing} extra={extra} differing={differing})')
        if manifest.get('schema_version') is not None and schema_version != manifest.get('schema_version'):
            raise Failure('schema version differs from manifest')
        expected_docs = manifest.get('documents_files', 0)
        if doc_members != expected_docs:
            raise Failure(f'document file count differs from manifest ({doc_members} != {expected_docs})')
        total_rows = sum(counts.values())
        if total_rows == 0:
            raise Failure('restored database has no rows')
        live_note = ''
        if compare_live:
            live = live_counts(config)
            common = sorted(set(counts) & set(live))
            # Text messages are left out of a backup on purpose.
            differing = [t for t in common if counts[t] != live[t] and t != 'sms_messages']
            missing_live = sorted(set(counts) - set(live))
            if require_live_match and (differing or missing_live):
                raise Failure('live row counts differ from restored backup on ' +
                              ', '.join(differing + missing_live)[:120])
            live_note = f', live: {len(common) - len(differing)}/{len(common)} tables match'
        status['lastRestoreTest'] = {
            'at': iso(now_epoch()), 'epoch': now_epoch(), 'ok': True,
            'archive': os.path.basename(chosen), 'tables': len(counts),
            'rows': total_rows, 'documents': doc_members,
        }
        if one_time:
            status['lastRestoreTest']['oneTimeKey'] = True
        elif identity:
            status['lastKeyTest'] = dict(status['lastRestoreTest'])
        status['alerts'] = {k: v for k, v in status.get('alerts', {}).items()
                            if k not in ('openenvelope-restore-test-failed', 'openenvelope-restore-test-missed')}
        save_status(config, status)
        log(config, f'restore-test ok {os.path.basename(chosen)} tables={len(counts)} rows={total_rows} docs={doc_members}{live_note}')
        print(f'restore-test: ok {os.path.basename(chosen)}: {len(counts)} tables, {total_rows} rows, '
              f'{doc_members} document files{live_note}'
              + (' (opened an extra copy with a one-time key; the kept key was not used)' if one_time else ''))
        return 0
    except (Failure, OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        message = str(error).splitlines()[0] if str(error) else error.__class__.__name__
        record_failure(config, status, 'RestoreTest', message)
        notify(config, status, 'openenvelope-restore-test-failed', 'Open Envelope restore test failed', message[:180])
        save_status(config, status)
        print(f'restore-test: FAILED: {message}', file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(work, ignore_errors=True)


def cmd_watchdog(config):
    status = load_status(config)
    issues = []
    now = now_epoch()
    daily = archives(daily_dir(config))
    if not daily:
        issues.append(('openenvelope-backup-missed', 'Open Envelope backup missing',
                       'No off-server backup archive exists yet'))
    else:
        newest = os.path.getmtime(daily[-1])
        age_hours = (now - newest) / 3600
        if age_hours > config['OE_MAX_BACKUP_AGE_HOURS']:
            issues.append(('openenvelope-backup-missed', 'Open Envelope backup is late',
                           f'Newest backup is {age_hours:.0f} hours old'))
    weekly = archives(weekly_dir(config))
    if daily and not weekly:
        issues.append(('openenvelope-weekly-missed', 'Open Envelope weekly backup missing',
                       'No weekly copy has been kept'))
    elif weekly:
        age_days = (now - os.path.getmtime(weekly[-1])) / 86400
        if age_days > config['OE_MAX_WEEKLY_AGE_DAYS']:
            issues.append(('openenvelope-weekly-missed', 'Open Envelope weekly backup is late',
                           f'Newest weekly copy is {age_days:.0f} days old'))
    failure = status.get('lastBackupFailure')
    success = status.get('lastBackupSuccess') or {}
    if failure and failure.get('epoch', 0) > success.get('epoch', 0):
        issues.append(('openenvelope-backup-failed', 'Open Envelope backup failed',
                       str(failure.get('error', 'unknown'))[:180]))
    restore = status.get('lastRestoreTest')
    if not restore:
        issues.append(('openenvelope-restore-test-missed', 'Open Envelope restore test missing',
                       'No successful restore test has been recorded'))
    else:
        age_days = (now - restore.get('epoch', 0)) / 86400
        if age_days > config['OE_MAX_RESTORE_TEST_AGE_DAYS']:
            issues.append(('openenvelope-restore-test-missed', 'Open Envelope restore test is due',
                           f'Last successful restore test was {age_days:.0f} days ago'))

    if not config['OE_IDENTITY_FILE']:
        tested = (status.get('lastKeyTest') or {}).get('epoch')
        age_days = (now - tested) / 86400 if tested else None
        if age_days is None or age_days > config['OE_MAX_KEY_TEST_AGE_DAYS']:
            issues.append(('openenvelope-key-test-due', 'Open Envelope backup key needs a test',
                           'The kept key has never opened a backup' if age_days is None
                           else f'The kept key last opened a backup {age_days:.0f} days ago'))

    alerts = status.setdefault('alerts', {})
    for key, title, message in issues:
        notify(config, status, key, title, message)
    active = {key for key, _, _ in issues}
    for key in list(alerts):
        if key not in active:
            alerts.pop(key, None)
    save_status(config, status)
    if issues:
        for _, title, message in issues:
            print(f'watchdog: {title}: {message}', file=sys.stderr)
        return 1
    print(f'watchdog: ok: {len(daily)} daily, {len(weekly)} weekly, newest '
          f'{(now - os.path.getmtime(daily[-1])) / 3600:.1f}h old, restore test '
          f'{(now - restore.get("epoch", 0)) / 86400:.1f}d old')
    return 0


def cmd_status(config):
    status = load_status(config)
    summary = {
        'backup_dir': config['OE_BACKUP_DIR'],
        'daily': [os.path.basename(p) for p in archives(daily_dir(config))],
        'weekly': [os.path.basename(p) for p in archives(weekly_dir(config))],
        'lastBackup': status.get('lastBackup'),
        'lastBackupFailure': status.get('lastBackupFailure'),
        'lastRestoreTest': status.get('lastRestoreTest'),
        'lastRestoreTestFailure': status.get('lastRestoreTestFailure'),
        'lastKeyTest': status.get('lastKeyTest'),
        'alerts': status.get('alerts', {}),
    }
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--config', default=os.environ.get('OE_BACKUP_CONFIG', DEFAULT_CONFIG))
    sub = parser.add_subparsers(dest='verb', required=True)
    sub.add_parser('backup', help='take one encrypted backup from the server')
    restore = sub.add_parser('restore-test', help='decrypt and check the newest backup in a scratch directory')
    restore.add_argument('--archive', help='check a particular archive instead of the newest daily')
    restore.add_argument('--live', action='store_true', help='also fetch live row counts and compare')
    restore.add_argument('--require-live-match', action='store_true', help='fail unless live row counts match')
    restore.add_argument('--identity-stdin', action='store_true',
                         help='read the private key from standard input; it is never written to disk')
    sub.add_parser('watchdog', help='fail and alert when a backup or restore test is missed or failed')
    sub.add_parser('status', help='print backup status and counts only')
    args = parser.parse_args()
    try:
        config = load_config(args.config)
        if args.verb == 'backup':
            return cmd_backup(config)
        if args.verb == 'restore-test':
            identity = sys.stdin.read() if args.identity_stdin else None
            if args.identity_stdin and 'AGE-SECRET-KEY-' not in identity:
                raise Failure('no age private key on standard input')
            return cmd_restore_test(config, args.archive, args.live, args.require_live_match, identity)
        if args.verb == 'watchdog':
            return cmd_watchdog(config)
        return cmd_status(config)
    except Failure as error:
        print(f'error: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
