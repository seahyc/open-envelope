#!/usr/bin/env python3
"""Bring new statements from a folder on another computer into Open Envelope.

Run this on an always-on machine. The folder is only ever read: files are listed, hashed and
copied out, never moved, renamed or changed. When that computer is asleep the run ends quietly
and the next one tries again, so start it every couple of hours; it stops early once a run has
finished that day.

Configuration lives in ~/.config/openenvelope/folder.env (KEY=VALUE lines):

  OE_SSH              ssh name of the app server; empty runs docker locally
  OE_CONTAINER        container name (default openenvelope)
  OE_FOLDER_SSH       ssh name of the computer with the folder; empty reads it locally
  OE_FOLDER           path of the folder there
  OE_FOLDER_DIRS      comma-separated subfolders to read
  OE_FOLDER_FROM      first month to take, as in the file names (YY-MM)
  OE_FOLDER_IGNORE    regular expression for files that are not statements
  OE_FOLDER_STATE     where the record of files already read is kept

Files are named YY-MM_something.pdf. Commands: run [--force], check (writes nothing), status.
Prints file names, outcomes and counts only.
"""
import argparse
import base64
import collections
import datetime
import fcntl
import json
import os
import re
import shlex
import subprocess
import sys

HOME = os.path.expanduser('~')
CONFIG = os.path.join(HOME, '.config/openenvelope/folder.env')
DEFAULTS = {
    'OE_SSH': '', 'OE_CONTAINER': 'openenvelope', 'OE_FOLDER_SSH': '', 'OE_FOLDER': '', 'OE_FOLDER_DIRS': '',
    'OE_FOLDER_FROM': '', 'OE_FOLDER_IGNORE': '', 'OE_FOLDER_STATE': '~/.local/state/openenvelope-folder',
}
FINAL = {'added', 'already-had'}
SSH = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15']
LIST = 'cd "$1" && shift && find "$@" -type f -name "[0-9][0-9]-[0-9][0-9]_*.pdf" -exec shasum -a 256 {} +'


class Away(Exception):
    """The computer with the folder cannot be reached now."""


def load_config(path):
    config = dict(DEFAULTS)
    with open(path) as handle:
        for line in handle:
            key, _, value = line.strip().partition('=')
            if key in config:
                config[key] = value.strip().strip('"').strip("'")
    if not config['OE_FOLDER'] or not config['OE_FOLDER_DIRS']:
        sys.exit('Set OE_FOLDER and OE_FOLDER_DIRS in ' + path)
    config['OE_FOLDER_STATE'] = os.path.expanduser(config['OE_FOLDER_STATE'])
    return config


def on(host, argv, **kwargs):
    command = SSH + [host, shlex.join(argv)] if host else argv
    return subprocess.run(command, capture_output=True, timeout=1800, **kwargs)


def from_folder(config, argv):
    done = on(config['OE_FOLDER_SSH'], argv)
    if config['OE_FOLDER_SSH'] and done.returncode == 255:
        raise Away()
    if done.returncode != 0:
        raise RuntimeError('The folder could not be read')
    return done.stdout


def wanted(config, path):
    name = os.path.basename(path)
    if config['OE_FOLDER_FROM'] and name[:5] < config['OE_FOLDER_FROM']:
        return False
    return not (config['OE_FOLDER_IGNORE'] and re.search(config['OE_FOLDER_IGNORE'], path))


def list_files(config):
    dirs = [part.strip() for part in config['OE_FOLDER_DIRS'].split(',') if part.strip()]
    out = from_folder(config, ['bash', '-c', LIST, 'list', config['OE_FOLDER'], *dirs]).decode()
    rows = [(line[:64], line[66:]) for line in out.splitlines() if len(line) > 66]
    # Oldest month first, so each statement opens where the one before it closed.
    return sorted([row for row in rows if wanted(config, row[1])], key=lambda row: (os.path.basename(row[1]), row[1]))


def in_app(config, args, payload=None):
    command = ['docker', 'exec', *(['-i'] if payload is not None else []), config['OE_CONTAINER'], 'node', 'dist/scripts/import-statements.js', *args]
    done = on(config['OE_SSH'], command, input=payload)
    rows = [json.loads(line) for line in done.stdout.decode().splitlines() if line.startswith('{"name"') or line.startswith('{"runId"')]
    if done.returncode != 0:
        raise RuntimeError('The app could not take the files')
    return rows


def read_state(config):
    try:
        with open(os.path.join(config['OE_FOLDER_STATE'], 'state.json')) as handle:
            return json.load(handle)
    except FileNotFoundError:
        return {'files': {}}


def write_state(config, state):
    path = os.path.join(config['OE_FOLDER_STATE'], 'state.json')
    with open(path + '.new', 'w') as handle:
        json.dump(state, handle, indent=1)
    os.replace(path + '.new', path)


def bring(config, state, apply):
    files = list_files(config)
    new = [(sha, path) for sha, path in files if state['files'].get(sha, {}).get('outcome') not in FINAL]
    lines, names = [], {}
    for sha, path in new:
        data = from_folder(config, ['cat', os.path.join(config['OE_FOLDER'], path)])
        names[path] = sha
        lines.append(json.dumps({'name': path, 'data': base64.b64encode(data).decode()}))
    rows = in_app(config, ['--apply'] if apply else [], ('\n'.join(lines) + '\n').encode()) if lines else []
    results = [row for row in rows if row.get('name') in names]
    if len(results) != len(new):
        raise RuntimeError('The app did not answer for every file')
    if apply:
        for row in results:
            state['files'][names[row['name']]] = {'name': row['name'], 'outcome': row['outcome']}
        run_ids = [row['runId'] for row in rows if 'runId' in row and row.get('rowsChanged')]
        state['runs'] = (state.get('runs', []) + run_ids)[-50:]
        write_state(config, state)
        present = {sha for sha, _ in files}
        held = [{'name': item['name'], 'reason': item['outcome']} for sha, item in state['files'].items()
                if sha in present and item['outcome'] not in FINAL]
        in_app(config, ['--checked', json.dumps(held)])
    return len(files), results


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('command', choices=['run', 'check', 'status'])
    parser.add_argument('--force', action='store_true', help='run again on a day that is already done')
    parser.add_argument('--config', default=CONFIG)
    args = parser.parse_args()
    config = load_config(args.config)
    os.makedirs(config['OE_FOLDER_STATE'], mode=0o700, exist_ok=True)
    state = read_state(config)
    if args.command == 'status':
        print(json.dumps({'lastDone': state.get('done'), 'outcomes': collections.Counter(item['outcome'] for item in state['files'].values())}))
        return
    today = datetime.date.today().isoformat()
    with open(os.path.join(config['OE_FOLDER_STATE'], 'lock'), 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('Another run is going')
            return
        if args.command == 'run' and state.get('done') == today and not args.force:
            print('Already done today')
            return
        try:
            seen, results = bring(config, state, args.command == 'run')
        except Away:
            print('The computer with the folder is away; the next run tries again')
            return
        if args.command == 'run':
            state['done'] = today
            write_state(config, state)
        for row in results:
            print(json.dumps(row))
        print(json.dumps({'files': seen, 'read': len(results), 'outcomes': collections.Counter(row['outcome'] for row in results)}))


if __name__ == '__main__':
    main()
