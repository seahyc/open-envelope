import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve('scripts/auto-update/openenvelope-autoupdate.sh');
const RELEASE = path.resolve('scripts/release-on-server.sh');

/** Stands in for docker: /data is a folder, the health of each image tag is a file. */
const DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE/calls"
case $1 in
  exec)
    shift 3
    if [ "$2" = -c ]; then PATH="$FAKE/bin:$PATH" sh -c "$(printf %s "$3" | sed "s|/data/|$FAKE/data/|g")" "$4" "$5"
    else shift 3; sed "s|/data/|$FAKE/data/|g" | PATH="$FAKE/bin:$PATH" sh -s -- "$@"; fi ;;
  inspect)
    image=$(sed -nE 's/^ +image: //p' "$OE_DIR/docker-compose.override.yml")
    echo "$image $(cat "$FAKE/health-\${image#*:}" 2>/dev/null || echo healthy)" ;;
  build) [ ! -e "$FAKE/build-fails" ] ;;
esac`;
const SQLITE = `#!/usr/bin/env bash
[ "$1" = -bail ] && shift
case $2 in
  .backup*) f=\${2#*\\'}; echo copy > "\${f%\\'}" ;;
  *) echo ok ;;
esac`;
const CURL = `#!/usr/bin/env bash
url=\${@: -1}
sha=\${url#*head_sha=}; sha=\${sha%%&*}
read -r status conclusion < "$FAKE/ci" || true
printf '{"workflow_runs":[{"head_sha":"%s","head_branch":"main","event":"push","path":".github/workflows/ci.yml","status":"%s","conclusion":"%s"}]}' "$sha" "$status" "$conclusion"`;

describe.runIf(process.platform === 'linux')('openenvelope-autoupdate', () => {
  let dir: string;
  let live: string;
  const file = (name: string) => path.join(dir, name);
  const git = (...args: string[]) => execFileSync('git', ['-C', file('origin'), ...args], { encoding: 'utf8' }).trim();
  const commit = (name: string, body = 'x') => {
    fs.mkdirSync(path.dirname(file(`origin/${name}`)), { recursive: true });
    fs.writeFileSync(file(`origin/${name}`), body);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const run = (...args: string[]) => spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, FAKE: dir, OE_DIR: file('app'),
      OE_STATE_DIR: file('state'), OE_REPO: file('origin'), OE_RELEASE_SCRIPT: RELEASE, OE_CONF: file('none'), OE_HEALTH_SECONDS: '0',
      NOTIFY_CMD: `sh -c 'echo "$0" >> "$FAKE/told"'`,
    },
  });
  const image = () => fs.readFileSync(file('app/docker-compose.override.yml'), 'utf8');
  const told = () => (fs.existsSync(file('told')) ? fs.readFileSync(file('told'), 'utf8').trim().split('\n') : []);
  const copies = (prefix: string) => fs.readdirSync(file('data')).filter((name) => name.startsWith(prefix));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoupdate-'));
    for (const sub of ['bin', 'data', 'app', 'origin']) fs.mkdirSync(file(sub));
    for (const [name, body] of [['docker', DOCKER], ['sqlite3', SQLITE], ['curl', CURL]] as const) {
      fs.writeFileSync(file(`bin/${name}`), body, { mode: 0o755 });
    }
    fs.writeFileSync(file('ci'), 'completed success\n');
    git('init', '-q', '-b', 'main');
    live = commit('README.md').slice(0, 7);
    fs.writeFileSync(file('app/docker-compose.override.yml'), `services:\n  openenvelope:\n    image: openenvelope:${live}\n`);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('releases a new commit that passed CI, once', () => {
    const sha = commit('src/a.ts');
    const done = run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(image()).toContain(`openenvelope:${sha.slice(0, 7)}\n`);
    expect(copies('release-')).toHaveLength(1);
    expect(copies('pre-migration-')).toHaveLength(0);
    expect(run().stdout).toContain('up to date');
  });

  it.each([
    ['still running', 'in_progress null', 0],
    ['failed', 'completed failure', 1],
  ])('releases nothing while CI is %s', (_, ci, messages) => {
    commit('src/a.ts');
    fs.writeFileSync(file('ci'), `${ci}\n`);
    expect(run().status).toBe(0);
    run();
    expect(image()).toContain(`openenvelope:${live}`);
    expect(told()).toHaveLength(messages);
  });

  it('keeps a separate copy when the database code changed', () => {
    commit('src/server/db/migrations.ts');
    expect(run().status).toBe(0);
    expect(copies('pre-migration-')).toHaveLength(1);
  });

  it.each(['scripts/offsite-backup.py', 'docker-compose.yml'])('holds a change to %s until approved', (name) => {
    const sha = commit(name);
    expect(run().stdout).toContain('HELD');
    run();
    expect(image()).toContain(`openenvelope:${live}`);
    expect(told()).toHaveLength(1);
    expect(run('approve', sha).status).toBe(0);
    expect(run().status).toBe(0);
    expect(image()).toContain(sha.slice(0, 7));
  });

  it('rolls back an unhealthy release and does not retry it', () => {
    const sha = commit('src/a.ts');
    fs.writeFileSync(file(`health-${sha.slice(0, 7)}`), 'unhealthy');
    const done = run();
    expect(done.status).toBe(1);
    expect(done.stdout).toContain('rolled back');
    expect(image()).toContain(`openenvelope:${live}`);
    expect(run().stdout).toContain('failed to release before');
    expect(copies('release-')).toHaveLength(1);
  });

  it('retries a failed build three times, then stops', () => {
    commit('src/a.ts');
    fs.writeFileSync(file('build-fails'), '');
    expect([run().status, run().status, run().status]).toEqual([1, 1, 1]);
    expect(run().stdout).toContain('HELD');
    expect(image()).toContain(`openenvelope:${live}`);
  });

  it('does not undo a rollback made by hand', () => {
    commit('src/a.ts');
    run();
    fs.writeFileSync(file('app/docker-compose.override.yml'), image().replace(/openenvelope:[0-9a-f]{7}/, `openenvelope:${live}`));
    expect(run().stdout).toContain('by hand');
    expect(image()).toContain(`openenvelope:${live}`);
  });

  it('keeps the copy from before a failed database change through a later release', () => {
    const bad = commit('src/server/db/migrations.ts');
    fs.writeFileSync(file(`health-${bad.slice(0, 7)}`), 'unhealthy');
    run();
    const [first] = copies('pre-migration-');
    commit('src/a.ts');
    expect(run().status).toBe(0);
    expect(copies('pre-migration-')).toContain(first);
  });

  it('tries an approved commit only once', () => {
    const sha = commit('docker-compose.yml');
    fs.writeFileSync(file(`health-${sha.slice(0, 7)}`), 'unhealthy');
    run('approve', sha);
    expect(run().status).toBe(1);
    expect(run().stdout).toContain('HELD');
  });

  it('notices a rollback by hand before its own first release', () => {
    run();
    const newer = commit('src/a.ts').slice(0, 7);
    fs.writeFileSync(file('app/docker-compose.override.yml'), image().replace(live, newer));
    run();
    fs.writeFileSync(file('app/docker-compose.override.yml'), image().replace(newer, live));
    commit('src/b.ts');
    expect(run().stdout).toContain('by hand');
  });

  it('releases nothing when checking or paused', () => {
    commit('src/a.ts');
    expect(run('check').stdout).toContain('would release');
    run('pause');
    expect(run().stdout).toContain('paused');
    expect(image()).toContain(`openenvelope:${live}`);
  });
});
