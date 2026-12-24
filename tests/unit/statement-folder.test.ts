import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const script = join(process.cwd(), 'scripts/statement-folder.py');
const APP = `#!/usr/bin/env python3
import json, os, sys
log = os.path.join(os.environ['FAKE'], 'app.log')
with open(log, 'a') as handle: handle.write(' '.join(sys.argv[1:]) + '\\n')
if '--checked' in sys.argv: sys.exit(0)
for line in sys.stdin:
    if line.strip():
        name = json.loads(line)['name']
        print(json.dumps({'name': name, 'outcome': 'unbalanced' if 'odd' in name else 'added'}))
print(json.dumps({'runId': 'folder-test', 'rowsChanged': 1}))
`;

describe('statement folder job', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'oe-folder-test-'));
    for (const dir of ['bin', 'files/Bank']) mkdirSync(join(root, dir), { recursive: true });
    for (const name of ['25-12_Bank.pdf', '25-10_Bank.pdf', '26-01_odd.pdf', '26-01_Letter.pdf', 'notes.txt']) writeFileSync(join(root, 'files/Bank', name), name);
    writeFileSync(join(root, 'bin/docker'), APP);
    // "Mac" is reachable unless the marker says otherwise; the command then runs here.
    writeFileSync(join(root, 'bin/ssh'), `#!/bin/sh\n[ -e "$FAKE/away" ] && exit 255\nfor last; do :; done\nexec sh -c "$last"\n`);
    for (const name of ['docker', 'ssh']) chmodSync(join(root, 'bin', name), 0o755);
    writeFileSync(join(root, 'folder.env'), [`OE_FOLDER_SSH=laptop`, `OE_FOLDER=${root}/files`, 'OE_FOLDER_DIRS=Bank', 'OE_FOLDER_FROM=25-11', 'OE_FOLDER_IGNORE=Letter', `OE_FOLDER_STATE=${root}/state`].join('\n'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const done = spawnSync('python3', [script, ...args, '--config', join(root, 'folder.env')], { encoding: 'utf-8', env: { ...process.env, FAKE: root, PATH: `${root}/bin:${process.env.PATH}` } });
    expect(done.stderr).toBe('');
    expect(done.status).toBe(0);
    return done.stdout;
  };

  it('takes new files once, keeps asking about held ones, and tells the app', () => {
    expect(run('run')).toContain('"read": 2');
    const told = readFileSync(join(root, 'app.log'), 'utf-8');
    expect(told).toContain('--checked [{"name": "Bank/26-01_odd.pdf", "reason": "unbalanced"}]');
    expect(run('run')).toContain('Already done today');
    const again = run('run', '--force');
    expect(again).toContain('26-01_odd');
    expect(again).toContain('"read": 1');
  });

  it('ends quietly while the other computer is away, then catches up', () => {
    writeFileSync(join(root, 'away'), '');
    expect(run('run')).toContain('away');
    expect(existsSync(join(root, 'app.log'))).toBe(false);
    rmSync(join(root, 'away'));
    expect(run('run')).toContain('"read": 2');
  });

  it('writes nothing when only checking', () => {
    expect(run('check')).toContain('"read": 2');
    expect(readFileSync(join(root, 'app.log'), 'utf-8')).not.toContain('--apply');
    expect(run('status')).toContain('"lastDone": null');
  });
});
