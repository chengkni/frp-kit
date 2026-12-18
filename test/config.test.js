'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ConfigError,
  resolveConfigPath,
  loadConfig,
  validateForRole,
} = require('../ddns/config');

function writeConfig(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-config-test-'));
  const file = path.join(dir, 'frp-kit.toml');
  fs.writeFileSync(file, text);
  return { dir, file };
}

test('resolveConfigPath 使用 FRP_KIT_CONFIG 或默认路径', () => {
  assert.equal(resolveConfigPath({}), '/etc/frp/frp-kit.toml');
  assert.equal(resolveConfigPath({ FRP_KIT_CONFIG: '/tmp/a.toml' }), '/tmp/a.toml');
});

test('缺省配置解析默认值并严格校验未知字段', () => {
  const { dir, file } = writeConfig('');
  try {
    const config = loadConfig({ configPath: file });
    assert.equal(config.tls.dataDir, '/var/lib/frp-kit');
    assert.deepEqual(config.tls.server.san, ['DNS:localhost', 'IP:127.0.0.1', 'IP:::1']);
    assert.equal(config.tls.server.minVersion, 'TLSv1.2');
    assert.equal(config.tls.client.rejectUnauthorized, true);
    assert.equal(config.ddns.provider, 'off');
    assert.equal(config.ddns.pollSeconds, 5);
    assert.equal(config.ddns.confirmPolls, 2);
    assert.equal(config.ddns.staleSeconds, 30);
    assert.equal(config.ddns.gateway.timeoutMs, 2000);
    assert.equal(config.ddns.gateway.failThreshold, 2);
    assert.equal(config.ddns.gateway.pollFallbackSeconds, 5);
    assert.equal(config.ddns.gateway.recoverStableSeconds, 5);
    assert.equal(config.ddns.gateway.heartbeatTimeoutMs, 30000);
    assert.equal(config.gateway.listen, '127.0.0.1:7443');
    assert.deepEqual(config.gateway.hosts, []);
    assert.deepEqual(config.gateway.tokens, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('配置文件不存在或 TOML 语法错误时抛 ConfigError', () => {
  assert.throws(() => loadConfig({ configPath: '/nonexistent/frp-kit.toml' }), ConfigError);
  const { dir, file } = writeConfig('[tls\nbad');
  try {
    assert.throws(() => loadConfig({ configPath: file }), (err) => err instanceof ConfigError && /解析失败/.test(err.message));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('完整 TOML 配置解析与类型校验', () => {
  const { dir, file } = writeConfig(`
[tls]
dataDir = "/tmp/frp-kit"

[tls.server]
certFile = ""
keyFile = ""
san = ["DNS:gateway.lan", "IP:192.168.1.20"]
minVersion = "TLSv1.3"
clientCaFile = "/etc/frp/tls/client-ca.pem"

[tls.client]
caFile = "/etc/frp/tls/ca.pem"
serverName = "gateway.lan"
minVersion = "TLSv1.2"

[ddns]
provider = "gateway"
pollSeconds = 3
confirmPolls = 2
staleSeconds = 20
logQueries = true

[ddns.aliyun]
accessKeyId = "id"
accessKeySecret = "secret"
timeoutMs = 5000

[ddns.gateway]
url = "https://gateway.lan:7443"
token = "client-token"
timeoutMs = 1500
failThreshold = 3
pollFallbackSeconds = 4
recoverStableSeconds = 2
heartbeatTimeoutMs = 15000

[gateway]
listen = "0.0.0.0:7443"
hosts = ["home.example.com", "frp.example.com"]
tokens = ["t1", "t2"]
`);
  try {
    const config = loadConfig({ configPath: file });
    assert.equal(config.tls.server.san[1], 'IP:192.168.1.20');
    assert.equal(config.ddns.provider, 'gateway');
    assert.equal(config.ddns.aliyun.accessKeyId, 'id');
    assert.equal(config.ddns.gateway.token, 'client-token');
    assert.deepEqual(config.gateway.hosts, ['home.example.com', 'frp.example.com']);
    assert.deepEqual(config.gateway.tokens, ['t1', 't2']);
    validateForRole(config, 'frpc');
    validateForRole(config, 'gateway');
    validateForRole(config, 'frps');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('严格拒绝未知配置项与类型错误', () => {
  const { dir, file } = writeConfig('[ddns]\nprovider = "gateway"\nunknownKey = 1\n');
  try {
    assert.throws(() => loadConfig({ configPath: file }), /未知配置项/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const second = writeConfig('[gateway]\ntokens = "not-array"\n');
  try {
    assert.throws(() => loadConfig({ configPath: second.file }), /gateway\.tokens/);
  } finally {
    fs.rmSync(second.dir, { recursive: true, force: true });
  }
});

test('TLS server/client 证书与私钥必须同时配置', () => {
  const a = writeConfig('[tls.server]\ncertFile = "/x/cert.pem"\n');
  try {
    assert.throws(() => loadConfig({ configPath: a.file }), /certFile/);
  } finally {
    fs.rmSync(a.dir, { recursive: true, force: true });
  }
  const b = writeConfig('[tls.client]\nkeyFile = "/x/key.pem"\n');
  try {
    assert.throws(() => loadConfig({ configPath: b.file }), /keyFile/);
  } finally {
    fs.rmSync(b.dir, { recursive: true, force: true });
  }
});

test('validateForRole 按角色校验必填项', () => {
  const { dir, file } = writeConfig('[ddns]\nprovider = "gateway"\n');
  try {
    const config = loadConfig({ configPath: file });
    assert.throws(() => validateForRole(config, 'frpc'), /ddns\.gateway\.url/);
    assert.throws(() => validateForRole(config, 'gateway'), /gateway\.hosts|gateway\.tokens|ddns\.aliyun/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const aliyun = writeConfig('[ddns]\nprovider = "aliyun"\n[ddns.aliyun]\naccessKeyId = "id"\n');
  try {
    const config = loadConfig({ configPath: aliyun.file });
    assert.throws(() => validateForRole(config, 'frpc'), /accessKeySecret/);
  } finally {
    fs.rmSync(aliyun.dir, { recursive: true, force: true });
  }

  const off = writeConfig('');
  try {
    const config = loadConfig({ configPath: off.file });
    validateForRole(config, 'frpc');
    validateForRole(config, 'frps');
    assert.throws(() => validateForRole(loadConfig({ configPath: off.file }), 'gateway'), /gateway\.hosts/);
    assert.throws(() => validateForRole(config, 'unknown'), /未知角色/);
  } finally {
    fs.rmSync(off.dir, { recursive: true, force: true });
  }
});

test('gateway host/token/url/listen 与 TLS 枚举校验', () => {
  const badHost = writeConfig('[gateway]\nhosts = ["bad host!"]\n');
  try {
    assert.throws(() => loadConfig({ configPath: badHost.file }), /gateway\.hosts/);
  } finally {
    fs.rmSync(badHost.dir, { recursive: true, force: true });
  }
  const badListen = writeConfig('[gateway]\nlisten = "not-a-listen"\n');
  try {
    assert.throws(() => loadConfig({ configPath: badListen.file }), /gateway\.listen/);
  } finally {
    fs.rmSync(badListen.dir, { recursive: true, force: true });
  }
  const badMin = writeConfig('[tls]\n[tls.server]\nminVersion = "TLSv1.0"\n');
  try {
    assert.throws(() => loadConfig({ configPath: badMin.file }), /minVersion/);
  } finally {
    fs.rmSync(badMin.dir, { recursive: true, force: true });
  }
  const badUrl = writeConfig('[ddns]\nprovider = "gateway"\n[ddns.gateway]\nurl = "http://gateway.lan"\ntoken = "t"\n');
  try {
    const config = loadConfig({ configPath: badUrl.file });
    assert.throws(() => validateForRole(config, 'frpc'), /https/);
  } finally {
    fs.rmSync(badUrl.dir, { recursive: true, force: true });
  }
  const pathUrl = writeConfig('[ddns]\nprovider = "gateway"\n[ddns.gateway]\nurl = "https://gateway.lan/prefix"\ntoken = "t"\n');
  try {
    const config = loadConfig({ configPath: pathUrl.file });
    assert.throws(() => validateForRole(config, 'frpc'), /路径|path/);
  } finally {
    fs.rmSync(pathUrl.dir, { recursive: true, force: true });
  }
});
