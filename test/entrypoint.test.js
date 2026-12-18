'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ENTRYPOINT = path.join(ROOT, 'entrypoint.sh');

test('entrypoint 直接执行传入命令', () => {
  const res = spawnSync('sh', [ENTRYPOINT, 'echo', 'entrypoint-arg-ok'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'entrypoint-arg-ok');
});

test('entrypoint 拒绝未知或缺失的 FRP_ROLE', () => {
  const bad = spawnSync('sh', [ENTRYPOINT], {
    encoding: 'utf8',
    env: { ...process.env, FRP_ROLE: 'unknown' },
  });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /未知 FRP_ROLE/);

  const missing = spawnSync('sh', [ENTRYPOINT], {
    encoding: 'utf8',
    env: { ...process.env, FRP_ROLE: '' },
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /FRP_ROLE/);
});

test('entrypoint 缺少 frp-kit.toml 时启动失败', () => {
  const res = spawnSync('sh', [ENTRYPOINT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FRP_ROLE: 'frpc',
      FRP_KIT_CONFIG: '/nonexistent/frp-kit.toml',
    },
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /配置错误|无法读取配置文件/);
});

test('entrypoint 纯 frpc 配置直接 exec frpc（无需 DDNS supervisor）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-entry-test-'));
  const configFile = path.join(dir, 'frp-kit.toml');
  fs.writeFileSync(configFile, '');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'frpc'), '#!/bin/sh\necho "fake-frpc $*"\n', { mode: 0o755 });
  try {
    const res = spawnSync('sh', [ENTRYPOINT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        FRP_ROLE: 'frpc',
        FRP_KIT_CONFIG: configFile,
        PATH: `${binDir}:${process.env.PATH}`,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /fake-frpc -c \/etc\/frp\/frpc\.toml/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
