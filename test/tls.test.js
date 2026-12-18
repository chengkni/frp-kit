'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parse: parseToml } = require('smol-toml');
const {
  validateCustomCert,
  ensureAutoCert,
  prepareServerTls,
  buildClientTlsOptions,
  analyzeFrpsConfig,
  writeFrpsRuntimeConfig,
} = require('../ddns/tls');

function tmpDir(prefix = 'frp-tls-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCustomCert(dir) {
  const keyFile = path.join(dir, 'server-key.pem');
  const certFile = path.join(dir, 'server-chain.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyFile, '-out', certFile, '-days', '30',
    '-subj', '/CN=example.test',
    '-addext', 'subjectAltName=DNS:example.test,IP:127.0.0.1',
  ], { stdio: 'pipe' });
  return { certFile, keyFile };
}

test('validateCustomCert 校验合法证书并拒绝缺失/非法/不匹配/过期', () => {
  const dir = tmpDir();
  try {
    const { certFile, keyFile } = makeCustomCert(dir);
    const res = validateCustomCert({ certFile, keyFile });
    assert.match(res.san, /DNS:example\.test/);
    assert.ok(res.notAfter);

    assert.throws(() => validateCustomCert({ certFile: path.join(dir, 'missing'), keyFile }), /证书/);
    const bad = path.join(dir, 'bad.pem');
    fs.writeFileSync(bad, 'not a certificate');
    assert.throws(() => validateCustomCert({ certFile: bad, keyFile }), /PEM|解析/);

    const otherKey = path.join(dir, 'other-key.pem');
    execFileSync('openssl', ['genrsa', '-out', otherKey, '2048'], { stdio: 'pipe' });
    assert.throws(() => validateCustomCert({ certFile, keyFile: otherKey }), /私钥不匹配/);

    const future = Date.parse(res.notAfter) + 86400000;
    assert.throws(() => validateCustomCert({ certFile, keyFile, now: future }), /过期/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureAutoCert 首次生成 CA+叶证书、复用、SAN 变化重签叶证书且保留 CA', () => {
  const dir = tmpDir();
  try {
    const first = ensureAutoCert({
      dataDir: dir,
      san: ['DNS:gateway.lan'],
      minVersion: 'TLSv1.2',
    });
    for (const f of ['ca.pem', 'ca-key.pem', 'server-chain.pem', 'server-key.pem', 'state.json']) {
      assert.ok(fs.existsSync(path.join(dir, 'tls', f)), f);
    }
    const ca = new crypto.X509Certificate(fs.readFileSync(first.caFile));
    const leaf1 = new crypto.X509Certificate(fs.readFileSync(first.certFile));
    assert.match(leaf1.subjectAltName, /DNS:gateway\.lan/);
    assert.equal(first.renewed, true);

    const second = ensureAutoCert({
      dataDir: dir,
      san: ['DNS:gateway.lan'],
      minVersion: 'TLSv1.2',
    });
    assert.equal(second.renewed, false);
    assert.equal(
      new crypto.X509Certificate(fs.readFileSync(second.certFile)).fingerprint256,
      leaf1.fingerprint256,
    );

    const third = ensureAutoCert({
      dataDir: dir,
      san: ['DNS:gateway.lan', 'IP:192.168.1.20'],
      minVersion: 'TLSv1.2',
    });
    assert.equal(third.renewed, true);
    const ca3 = new crypto.X509Certificate(fs.readFileSync(third.caFile));
    const leaf3 = new crypto.X509Certificate(fs.readFileSync(third.certFile));
    assert.equal(ca3.fingerprint256, ca.fingerprint256);
    assert.notEqual(leaf3.fingerprint256, leaf1.fingerprint256);
    assert.match(leaf3.subjectAltName, /IP Address:192\.168\.1\.20/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureAutoCert 损坏文件/不完整状态时报错且不覆盖', () => {
  const dir = tmpDir();
  try {
    ensureAutoCert({ dataDir: dir, san: ['DNS:gateway.lan'], minVersion: 'TLSv1.2' });
    const chain = path.join(dir, 'tls', 'server-chain.pem');
    fs.writeFileSync(chain, 'broken');
    assert.throws(
      () => ensureAutoCert({ dataDir: dir, san: ['DNS:gateway.lan'], minVersion: 'TLSv1.2' }),
      /TLS|证书|解析/,
    );
    assert.equal(fs.readFileSync(chain, 'utf8'), 'broken');

    const dir2 = tmpDir();
    try {
      fs.mkdirSync(path.join(dir2, 'tls'), { recursive: true });
      fs.writeFileSync(path.join(dir2, 'tls', 'ca.pem'), 'only-one-file');
      assert.throws(
        () => ensureAutoCert({ dataDir: dir2, san: ['DNS:gateway.lan'], minVersion: 'TLSv1.2' }),
        /不完整|缺失/,
      );
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareServerTls 使用自动证书或自定义证书，并支持客户端 CA', () => {
  const dir = tmpDir();
  try {
    const autoConfig = {
      tls: {
        dataDir: dir,
        server: {
          certFile: '',
          keyFile: '',
          san: ['DNS:gateway.lan'],
          minVersion: 'TLSv1.2',
          clientCaFile: '',
        },
      },
    };
    const auto = prepareServerTls({ config: autoConfig });
    assert.match(auto.options.cert, /BEGIN CERTIFICATE/);
    assert.match(auto.options.key, /BEGIN PRIVATE KEY/);
    assert.equal(auto.options.minVersion, 'TLSv1.2');
    assert.equal(auto.options.requestCert, undefined);

    const { certFile, keyFile } = makeCustomCert(dir);
    const customConfig = {
      tls: {
        dataDir: dir,
        server: { certFile, keyFile, san: [], minVersion: 'TLSv1.3', clientCaFile: certFile },
      },
    };
    const custom = prepareServerTls({ config: customConfig });
    assert.equal(custom.certFile, certFile);
    assert.equal(custom.options.minVersion, 'TLSv1.3');
    assert.equal(custom.options.requestCert, true);
    assert.equal(custom.options.rejectUnauthorized, true);
    assert.match(custom.options.ca, /BEGIN CERTIFICATE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildClientTlsOptions 强制校验证书并支持 caFile/serverName/mTLS', () => {
  const dir = tmpDir();
  try {
    const { certFile, keyFile } = makeCustomCert(dir);
    const opts = buildClientTlsOptions({
      tlsClient: {
        caFile: certFile,
        serverName: 'example.test',
        certFile,
        keyFile,
        minVersion: 'TLSv1.2',
      },
      urlHost: '127.0.0.1',
    });
    assert.equal(opts.rejectUnauthorized, true);
    assert.equal(opts.servername, 'example.test');
    assert.match(opts.ca, /BEGIN CERTIFICATE/);
    assert.match(opts.cert, /BEGIN CERTIFICATE/);
    assert.match(opts.key, /BEGIN PRIVATE KEY/);
    const noServerName = buildClientTlsOptions({
      tlsClient: { caFile: '', serverName: '', certFile: '', keyFile: '', minVersion: 'TLSv1.2' },
      urlHost: 'gateway.lan',
    });
    assert.equal(noServerName.servername, 'gateway.lan');
    assert.equal(noServerName.ca, undefined);
    assert.equal(noServerName.rejectUnauthorized, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeFrpsRuntimeConfig 只在有 webServer 时注入 TLS，冲突原生 TLS 报错', async () => {
  const dir = tmpDir();
  try {
    const noWeb = path.join(dir, 'noweb.toml');
    fs.writeFileSync(noWeb, 'bindPort = 7000\n');
    const r0 = await writeFrpsRuntimeConfig({
      configPath: noWeb,
      runtimePath: path.join(dir, 'run0.toml'),
      certFile: '/tls/cert.pem',
      keyFile: '/tls/key.pem',
    });
    assert.equal(r0.injected, false);
    assert.equal(r0.configPath, noWeb);

    const topWeb = path.join(dir, 'topweb.toml');
    const original = 'bindPort = 7000\nwebServer.addr = "0.0.0.0"\nwebServer.port = 7500\nwebServer.user = "admin"\n';
    fs.writeFileSync(topWeb, original);
    const runtime = path.join(dir, 'run.toml');
    const r1 = await writeFrpsRuntimeConfig({
      configPath: topWeb,
      runtimePath: runtime,
      certFile: '/tls/cert.pem',
      keyFile: '/tls/key.pem',
    });
    assert.equal(r1.injected, true);
    assert.equal(r1.configPath, runtime);
    assert.match(fs.readFileSync(runtime, 'utf8'), /webServer\.tls\.certFile = "\/tls\/cert\.pem"/);
    assert.match(fs.readFileSync(runtime, 'utf8'), /webServer\.tls\.keyFile = "\/tls\/key\.pem"/);
    assert.equal(fs.readFileSync(topWeb, 'utf8'), original);

    const tableWeb = path.join(dir, 'tableweb.toml');
    fs.writeFileSync(tableWeb, 'bindPort = 7000\n\n[webServer]\naddr = "0.0.0.0"\nport = 7500\n');
    const runtime2 = path.join(dir, 'run2.toml');
    await writeFrpsRuntimeConfig({
      configPath: tableWeb,
      runtimePath: runtime2,
      certFile: '/tls/cert.pem',
      keyFile: '/tls/key.pem',
    });
    const text2 = fs.readFileSync(runtime2, 'utf8');
    assert.match(text2, /\[webServer\]\ntls\.certFile = "\/tls\/cert\.pem"/);

    const tlsTable = path.join(dir, 'tlstable.toml');
    fs.writeFileSync(tlsTable, 'bindPort = 7000\n\n[webServer]\nport = 7500\n\n[webServer.tls]\nminVersion = "TLSv1.2"\n');
    const runtimeTls = path.join(dir, 'run-tlstable.toml');
    await writeFrpsRuntimeConfig({
      configPath: tlsTable,
      runtimePath: runtimeTls,
      certFile: '/tls/cert.pem',
      keyFile: '/tls/key.pem',
    });
    const textTls = fs.readFileSync(runtimeTls, 'utf8');
    assert.match(textTls, /\[webServer\.tls\]\ncertFile = "\/tls\/cert\.pem"/);
    assert.doesNotMatch(textTls, /^webServer\.tls\.certFile/m);
    const parsedTls = parseToml(textTls);
    assert.equal(parsedTls.webServer.tls.certFile, '/tls/cert.pem');
    assert.equal(parsedTls.webServer.tls.keyFile, '/tls/key.pem');

    const conflict = path.join(dir, 'conflict.toml');
    fs.writeFileSync(conflict, 'webServer.port = 7500\nwebServer.tls.certFile = "/old/cert.pem"\n');
    await assert.rejects(
      () => writeFrpsRuntimeConfig({
        configPath: conflict,
        runtimePath: path.join(dir, 'run3.toml'),
        certFile: '/tls/cert.pem',
        keyFile: '/tls/key.pem',
      }),
      /webServer\.tls/,
    );
    assert.equal(analyzeFrpsConfig('bindPort = 7000\n').hasWebServer, false);
    assert.equal(analyzeFrpsConfig('webServer.port = 7500\n').hasWebServer, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
