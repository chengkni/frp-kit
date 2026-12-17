'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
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

test('entrypoint 设置 ALIYUN_ACCESS_KEY_FILE 时自动启用 aliyun 辅助并传递文件路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-entry-secret-'));
  const appDir = path.join(dir, 'app');
  fs.mkdirSync(path.join(appDir, 'ddns'), { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'ddns', 'supervisor.js'),
    "console.log(JSON.stringify({provider:process.env.DDNS_PROVIDER,file:process.env.ALIYUN_ACCESS_KEY_FILE,id:process.env.ALIYUN_ACCESS_KEY_ID}));\n",
  );

  const res = spawnSync('sh', [ENTRYPOINT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FRP_ROLE: 'frpc',
      DDNS_APP_DIR: appDir,
      ALIYUN_ACCESS_KEY_ID: '',
      ALIYUN_ACCESS_KEY_SECRET: '',
      ALIYUN_ACCESS_KEY_FILE: '/run/secrets/aliyun_access_key.csv',
    },
  });
  try {
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), {
      provider: 'aliyun',
      file: '/run/secrets/aliyun_access_key.csv',
      id: '',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('entrypoint 显式 aliyun 但没有任何凭据时报配置错误', () => {
  const res = spawnSync('sh', [ENTRYPOINT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FRP_ROLE: 'frpc',
      DDNS_PROVIDER: 'aliyun',
      ALIYUN_ACCESS_KEY_ID: '',
      ALIYUN_ACCESS_KEY_SECRET: '',
      ALIYUN_ACCESS_KEY_FILE: '',
    },
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /ALIYUN_ACCESS_KEY_FILE/);
});
