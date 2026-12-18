'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareRole } = require('../ddns/entry');

function tmpDir(prefix = 'frp-entry-role-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeConfig(dir, text) {
  const file = path.join(dir, 'frp-kit.toml');
  fs.writeFileSync(file, text);
  return file;
}

test('prepareRole frpc 根据 provider 返回 plain 或 supervisor', async () => {
  const dir = tmpDir();
  try {
    const plain = writeConfig(dir, '');
    assert.equal(await prepareRole({ role: 'frpc', configPath: plain }), 'plain');

    const gateway = writeConfig(
      dir,
      `[ddns]\nprovider = "gateway"\n[ddns.gateway]\nurl = "https://gateway.lan:7443"\ntoken = "t"\n`,
    );
    assert.equal(await prepareRole({ role: 'frpc', configPath: gateway }), 'supervisor');

    await assert.rejects(
      () => prepareRole({ role: 'frpc', configPath: writeConfig(dir, '[ddns]\nprovider = "aliyun"\n') }),
      /accessKeyId/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareRole gateway 校验配置并初始化 TLS', async () => {
  const dir = tmpDir();
  try {
    const configPath = writeConfig(
      dir,
      `[tls]\ndataDir = "${dir}"\n[gateway]\nhosts = ["home.example.com"]\ntokens = ["t"]\n[ddns.aliyun]\naccessKeyId = "id"\naccessKeySecret = "secret"\n`,
    );
    assert.equal(await prepareRole({ role: 'gateway', configPath }), 'ok');
    assert.ok(fs.existsSync(path.join(dir, 'tls', 'server-chain.pem')));

    const bad = writeConfig(dir, '[gateway]\nhosts = ["home.example.com"]\n');
    await assert.rejects(() => prepareRole({ role: 'gateway', configPath: bad }), /tokens/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareRole frps 无 webServer 用原配置，有 webServer 生成运行时 TLS 配置', async () => {
  const dir = tmpDir();
  try {
    const frpsNoWeb = path.join(dir, 'frps-noweb.toml');
    fs.writeFileSync(frpsNoWeb, 'bindPort = 7000\n');
    const configPath = writeConfig(dir, `[tls]\ndataDir = "${dir}"\n`);
    const resNoWeb = await prepareRole({
      role: 'frps',
      configPath,
      frpsConfigPath: frpsNoWeb,
      runtimeDir: path.join(dir, 'run'),
    });
    assert.equal(resNoWeb, frpsNoWeb);

    const frpsWeb = path.join(dir, 'frps-web.toml');
    const original = 'bindPort = 7000\nwebServer.addr = "0.0.0.0"\nwebServer.port = 7500\n';
    fs.writeFileSync(frpsWeb, original);
    const runtimeDir = path.join(dir, 'run');
    const runtimePath = await prepareRole({
      role: 'frps',
      configPath,
      frpsConfigPath: frpsWeb,
      runtimeDir,
    });
    assert.equal(runtimePath, path.join(runtimeDir, 'frps.toml'));
    const runtimeText = fs.readFileSync(runtimePath, 'utf8');
    assert.match(runtimeText, /webServer\.tls\.certFile = /);
    assert.match(runtimeText, /webServer\.tls\.keyFile = /);
    assert.equal(fs.readFileSync(frpsWeb, 'utf8'), original);

    const frpsConflict = path.join(dir, 'frps-conflict.toml');
    fs.writeFileSync(frpsConflict, 'webServer.port = 7500\nwebServer.tls.certFile = "/old.pem"\n');
    await assert.rejects(
      () => prepareRole({ role: 'frps', configPath, frpsConfigPath: frpsConflict, runtimeDir }),
      /webServer\.tls/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareRole 拒绝未知角色', async () => {
  await assert.rejects(() => prepareRole({ role: 'bad' }), /未知角色/);
});
