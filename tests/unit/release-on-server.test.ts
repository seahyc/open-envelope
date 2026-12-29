import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fs.readFileSync('scripts/release-on-server.sh', 'utf8');
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

/** Stands in for docker: `exec` runs the script's shell here with /data moved to a folder, the rest is noted. */
const DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE/calls"
case $1 in
  exec) shift 6; sed "s|/data/|$FAKE/data/|g" | PATH="$FAKE/bin:$PATH" sh -s -- "$@" ;;
  inspect) echo "$(sed -nE 's/^ +image: //p' "$OE_DIR/docker-compose.override.yml") $FAKE_HEALTH" ;;
  build) [ "$FAKE_BUILD" != fail ] ;;
  compose) [ "$FAKE_COMPOSE" != fail ] ;;
esac`;
const SQLITE = `#!/usr/bin/env bash
[ "$1" = -bail ] && shift
case $2 in
  .backup*) f=\${2#*\\'}; echo copy > "\${f%\\'}" ;;
  *) echo "\${FAKE_CHECK:-ok}" ;;
esac`;

describe('release-on-server.sh', () => {
  let dir: string;
  const data = () => fs.readdirSync(path.join(dir, 'data')).sort();
  const image = () => fs.readFileSync(path.join(dir, 'app/docker-compose.override.yml'), 'utf8');
  const run = (env: Record<string, string> = {}, sha = SHA) => spawnSync('bash', ['-s', '--', sha], {
    input: SCRIPT, // piped in, as over ssh
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, FAKE: dir, FAKE_HEALTH: 'healthy',
      OE_DIR: `${dir}/app`, OE_HEALTH_SECONDS: '0', ...env,
    },
  });
  const OLD = ['release-20261201T000000Z-1111111.db', 'release-20261201T000000Z-1111111.db-wal'];
  const KEPT = ['openenvelope.db', 'pre-body-20261229.db', 'release-notes.db',
    'release-20261201T000000Z-manual1.db', 'release-1T1Z-1111111.db'];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
    for (const sub of ['bin', 'data', 'app']) fs.mkdirSync(path.join(dir, sub));
    fs.writeFileSync(path.join(dir, 'bin/docker'), DOCKER, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'bin/sqlite3'), SQLITE, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'app/docker-compose.override.yml'), 'services:\n  openenvelope:\n    image: openenvelope:0000000\n');
    for (const file of [...OLD, ...KEPT]) fs.writeFileSync(path.join(dir, 'data', file), 'x');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps one private copy for the new release and clears earlier release copies, nothing else', () => {
    const done = run();
    expect(done.stderr).toBe('');
    expect(done.status).toBe(0);
    expect(image()).toContain('image: openenvelope:abcdef0\n');
    const copies = data().filter((file) => !KEPT.includes(file));
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^release-\d{8}T\d{6}Z-abcdef0\.db$/);
    expect(fs.statSync(path.join(dir, 'data', copies[0]!)).mode & 0o777).toBe(0o600);
    expect(data()).toEqual(expect.arrayContaining(KEPT));
  });

  it('deletes nothing when the new version is not healthy, and says how to undo it', () => {
    const done = run({ FAKE_HEALTH: 'unhealthy' });
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('image: openenvelope:0000000');
    expect(data()).toEqual(expect.arrayContaining([...OLD, ...KEPT]));
  });

  it('says how to undo it when Docker cannot start the new version', () => {
    const done = run({ FAKE_COMPOSE: 'fail' });
    expect(done.status).toBe(1);
    expect(done.stderr).toContain("put 'image: openenvelope:0000000' back");
    expect(data()).toEqual(expect.arrayContaining([...OLD, ...KEPT]));
  });

  it.each([
    ['the build fails', { FAKE_BUILD: 'fail' }],
    ['the copy does not open', { FAKE_CHECK: 'malformed' }],
  ])('leaves the live version alone when %s', (_, env) => {
    expect(run(env).status).not.toBe(0);
    expect(image()).toContain('openenvelope:0000000');
    expect(data()).toEqual(expect.arrayContaining([...OLD, ...KEPT]));
    expect(fs.readFileSync(path.join(dir, 'calls'), 'utf8')).not.toContain('compose');
  });

  it('refuses a short commit id', () => {
    expect(run({}, 'abcdef0').status).toBe(2);
    expect(fs.existsSync(path.join(dir, 'calls'))).toBe(false);
  });
});
