'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ENTRYPOINT = path.join(ROOT, 'entrypoint.sh');

test('entrypoint 直接执行传入命令（便于 docker run image sh / frpc -v 调试）', () => {
  const res = spawnSync('sh', [ENTRYPOINT, 'echo', 'entrypoint-arg-ok'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'entrypoint-arg-ok');
});

test('entrypoint 拒绝未知 FRP_ROLE', () => {
  const res = spawnSync('sh', [ENTRYPOINT], {
    encoding: 'utf8',
    env: { ...process.env, FRP_ROLE: 'unknown' },
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /未知 FRP_ROLE/);
});
