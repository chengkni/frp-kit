'use strict';

/**
 * 公共 TLS 模块：服务端证书校验/自动签发，客户端 TLS 选项，frps 管理页 TLS 注入。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const LEAF_DAYS = 90;
const CA_DAYS = 3650;
const RENEW_BEFORE_MS = 7 * 24 * 3600 * 1000;

function readTextFile(filePath, label) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`无法读取${label} ${filePath}：${error.message}`);
  }
}

function splitCertificates(pem) {
  const matches = String(pem).match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  return matches || [];
}

function parseCertificatePem(pem, sourceLabel) {
  const blocks = splitCertificates(pem);
  if (blocks.length === 0) throw new Error(`${sourceLabel} 不包含 PEM 证书`);
  try {
    return blocks.map((block) => new crypto.X509Certificate(block));
  } catch (error) {
    throw new Error(`${sourceLabel} 证书解析失败：${error.message}`);
  }
}

function parsePrivateKeyPem(keyPem, sourceLabel) {
  try {
    return crypto.createPrivateKey(keyPem);
  } catch (error) {
    throw new Error(`${sourceLabel} 私钥解析失败：${error.message}`);
  }
}

function assertCertTimeValid(cert, label, now) {
  const notBefore = Date.parse(cert.validFrom);
  const notAfter = Date.parse(cert.validTo);
  if (Number.isFinite(notAfter) && now > notAfter) {
    throw new Error(`${label} 已过期（validTo=${cert.validTo}）`);
  }
  if (Number.isFinite(notBefore) && now < notBefore) {
    throw new Error(`${label} 尚未生效（validFrom=${cert.validFrom}）`);
  }
}

function loadCertPair({ certFile, keyFile, now = Date.now(), label = '证书' }) {
  if (!certFile) throw new Error(`${label} certFile 为空`);
  if (!keyFile) throw new Error(`${label} keyFile 为空`);
  const certPem = readTextFile(certFile, `${label}文件`);
  const keyPem = readTextFile(keyFile, `${label}私钥文件`);
  const certs = parseCertificatePem(certPem, `${label}文件 ${certFile}`);
  const leaf = certs[0];
  assertCertTimeValid(leaf, `${label} ${certFile}`, now);
  const privateKey = parsePrivateKeyPem(keyPem, `${label}私钥文件 ${keyFile}`);
  if (!leaf.checkPrivateKey(privateKey)) {
    throw new Error(`${label}与私钥不匹配：${certFile} / ${keyFile}`);
  }
  return {
    certPem,
    keyPem,
    leaf,
    chainCount: certs.length,
    san: leaf.subjectAltName || '',
    notAfter: leaf.validTo,
    notBefore: leaf.validFrom,
  };
}

function validateCustomCert({ certFile, keyFile, now = Date.now() }) {
  return loadCertPair({ certFile, keyFile, now, label: '证书' });
}

function sha256Text(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function runOpenSsl(args, cwd) {
  try {
    return execFileSync('openssl', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const detail = error.stderr ? String(error.stderr).trim() : error.message;
    throw new Error(`openssl 执行失败（${args[0]}）：${detail}`);
  }
}

function writeFileMode(filePath, content, mode) {
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
}

function certificateFingerprint(certFile) {
  const text = fs.readFileSync(certFile, 'utf8');
  return new crypto.X509Certificate(splitCertificates(text)[0]).fingerprint256;
}

function generateCa(tempDir) {
  runOpenSsl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca-key.pem', '-out', 'ca.pem', '-days', String(CA_DAYS),
    '-subj', '/CN=frp-kit local CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ], tempDir);
  fs.chmodSync(path.join(tempDir, 'ca-key.pem'), 0o600);
  fs.chmodSync(path.join(tempDir, 'ca.pem'), 0o644);
}

function generateLeaf(tempDir, { san, caCertFile, caKeyFile }) {
  runOpenSsl(['genrsa', '-out', 'server-key.pem', '2048'], tempDir);
  fs.chmodSync(path.join(tempDir, 'server-key.pem'), 0o600);

  const firstDns = san.find((item) => item.startsWith('DNS:'));
  const cn = firstDns ? firstDns.slice(4) : 'frp-kit';
  runOpenSsl([
    'req', '-new', '-key', 'server-key.pem', '-subj', `/CN=${cn}`, '-out', 'server.csr',
  ], tempDir);

  const extFile = path.join(tempDir, 'san.cnf');
  fs.writeFileSync(
    extFile,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=${san.join(',')}`,
      '',
    ].join('\n'),
  );
  runOpenSsl([
    'x509', '-req', '-in', 'server.csr',
    '-CA', caCertFile, '-CAkey', caKeyFile, '-CAcreateserial',
    '-out', 'server-chain.pem', '-days', String(LEAF_DAYS), '-sha256',
    '-extfile', extFile,
  ], tempDir);
  fs.chmodSync(path.join(tempDir, 'server-chain.pem'), 0o644);
}

function buildState({ configHash, san, minVersion, caFile, leafFile, now }) {
  const ca = new crypto.X509Certificate(fs.readFileSync(caFile, 'utf8'));
  const leaf = new crypto.X509Certificate(fs.readFileSync(leafFile, 'utf8'));
  return {
    auto: true,
    configHash,
    san: san.slice(),
    minVersion,
    caFingerprint: ca.fingerprint256,
    caNotAfter: ca.validTo,
    leafFingerprint: leaf.fingerprint256,
    leafNotAfter: leaf.validTo,
    issuedAt: new Date(now).toISOString(),
  };
}

function autoPaths(dataDir) {
  const dir = path.join(dataDir, 'tls');
  return {
    dir,
    caFile: path.join(dir, 'ca.pem'),
    caKeyFile: path.join(dir, 'ca-key.pem'),
    certFile: path.join(dir, 'server-chain.pem'),
    keyFile: path.join(dir, 'server-key.pem'),
    stateFile: path.join(dir, 'state.json'),
  };
}

function ensureAutoCert({ dataDir, san, minVersion = 'TLSv1.2', now = Date.now() }) {
  if (!dataDir) throw new Error('tls.dataDir 不能为空');
  if (!Array.isArray(san) || san.length === 0) throw new Error('tls.server.san 不能为空');
  const p = autoPaths(dataDir);
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(p.dir, 0o700);
  } catch {
    // 某些挂载卷不允许 chmod，忽略
  }

  const files = [p.caFile, p.caKeyFile, p.certFile, p.keyFile, p.stateFile];
  const existing = files.filter((f) => fs.existsSync(f));
  const configHash = sha256Text(JSON.stringify({ san, minVersion }));

  if (existing.length === 0) {
    const tmp = fs.mkdtempSync(path.join(p.dir, '.tmp-'));
    try {
      generateCa(tmp);
      generateLeaf(tmp, {
        san,
        caCertFile: path.join(tmp, 'ca.pem'),
        caKeyFile: path.join(tmp, 'ca-key.pem'),
      });
      const state = buildState({
        configHash,
        san,
        minVersion,
        caFile: path.join(tmp, 'ca.pem'),
        leafFile: path.join(tmp, 'server-chain.pem'),
        now,
      });
      writeFileMode(path.join(tmp, 'state.json'), JSON.stringify(state, null, 2), 0o644);
      for (const name of ['ca.pem', 'ca-key.pem', 'server-chain.pem', 'server-key.pem', 'state.json']) {
        fs.renameSync(path.join(tmp, name), path.join(p.dir, name));
      }
      return { ...p, state, renewed: true, caDir: p.dir };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (existing.length !== files.length) {
    throw new Error(`自动生成的 TLS 文件不完整或 state.json 缺失，请检查 ${p.dir}`);
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(p.stateFile, 'utf8'));
  } catch (error) {
    throw new Error(`TLS 状态文件损坏 ${p.stateFile}：${error.message}`);
  }
  if (!state || state.auto !== true) {
    throw new Error(`TLS 状态文件格式无效：${p.stateFile}`);
  }

  // 校验 CA 与叶证书/key
  const caPair = loadCertPair({
    certFile: p.caFile,
    keyFile: p.caKeyFile,
    now,
    label: '自动生成 CA',
  });
  const leafPair = loadCertPair({
    certFile: p.certFile,
    keyFile: p.keyFile,
    now,
    label: '自动生成服务端证书',
  });
  const caFp = caPair.leaf.fingerprint256;
  if (state.caFingerprint && state.caFingerprint !== caFp) {
    throw new Error(`TLS 状态与 CA 证书不匹配：${p.caFile}`);
  }
  if (state.leafFingerprint && state.leafFingerprint !== leafPair.leaf.fingerprint256) {
    throw new Error(`TLS 状态与叶证书不匹配：${p.certFile}`);
  }

  const notAfter = Date.parse(leafPair.leaf.validTo);
  const needsRenew =
    state.configHash !== configHash ||
    (Number.isFinite(notAfter) && notAfter - now < RENEW_BEFORE_MS);

  if (!needsRenew) {
    return { ...p, state, renewed: false, caDir: p.dir };
  }

  const tmp = fs.mkdtempSync(path.join(p.dir, '.tmp-'));
  try {
    generateLeaf(tmp, {
      san,
      caCertFile: p.caFile,
      caKeyFile: p.caKeyFile,
    });
    const newState = buildState({
      configHash,
      san,
      minVersion,
      caFile: p.caFile,
      leafFile: path.join(tmp, 'server-chain.pem'),
      now,
    });
    fs.renameSync(path.join(tmp, 'server-chain.pem'), p.certFile);
    fs.renameSync(path.join(tmp, 'server-key.pem'), p.keyFile);
    writeFileMode(p.stateFile, JSON.stringify(newState, null, 2), 0o644);
    return { ...p, state: newState, renewed: true, caDir: p.dir };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function prepareServerTls({ config, dataDir, now = Date.now() }) {
  const server = config.tls.server;
  const dir = dataDir || config.tls.dataDir;
  let certFile;
  let keyFile;
  let caFile = '';

  if (server.certFile || server.keyFile) {
    validateCustomCert({ certFile: server.certFile, keyFile: server.keyFile, now });
    certFile = server.certFile;
    keyFile = server.keyFile;
  } else {
    const generated = ensureAutoCert({
      dataDir: dir,
      san: server.san,
      minVersion: server.minVersion,
      now,
    });
    certFile = generated.certFile;
    keyFile = generated.keyFile;
    caFile = generated.caFile;
  }

  const cert = readTextFile(certFile, '服务端证书文件');
  const key = readTextFile(keyFile, '服务端私钥文件');
  const options = { cert, key, minVersion: server.minVersion };
  let caPem;
  if (server.clientCaFile) {
    caPem = readTextFile(server.clientCaFile, '客户端 CA 文件');
    options.ca = caPem;
    options.requestCert = true;
    options.rejectUnauthorized = true;
  }

  return { certFile, keyFile, caFile, caPem, options };
}

function buildClientTlsOptions({ tlsClient, urlHost }) {
  const options = {
    minVersion: tlsClient.minVersion || 'TLSv1.2',
    rejectUnauthorized: true,
  };
  if (tlsClient.caFile) {
    options.ca = readTextFile(tlsClient.caFile, '客户端 CA 文件');
  }
  if (tlsClient.certFile && tlsClient.keyFile) {
    options.cert = readTextFile(tlsClient.certFile, '客户端证书文件');
    options.key = readTextFile(tlsClient.keyFile, '客户端私钥文件');
  }
  if (tlsClient.serverName) {
    options.servername = tlsClient.serverName;
  } else if (urlHost) {
    const host = String(urlHost).replace(/^\[|\]$/g, '');
    if (!require('node:net').isIP(host)) options.servername = host;
  }
  return options;
}

function analyzeFrpsConfig(tomlText) {
  const lines = String(tomlText).split(/\r?\n/);
  let inTable = null;
  let hasWebServer = false;
  let hasNativeTls = false;
  let hasWebServerTlsTable = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const header = line.replace(/\s+#.*$/, '').trim();
      inTable = header.slice(1, -1).trim().toLowerCase();
      if (inTable === 'webserver' || inTable === 'webserver.tls') hasWebServer = true;
      if (inTable === 'webserver.tls') hasWebServerTlsTable = true;
      continue;
    }
    const key = line.split('=', 1)[0].trim();
    if (inTable === null) {
      if (/^webServer(\.[A-Za-z0-9_]+)*\s*$/.test(key)) {
        hasWebServer = true;
        if (/^webServer\.tls\.(certFile|keyFile)$/.test(key)) hasNativeTls = true;
      }
    } else if (inTable === 'webserver') {
      if (/^tls\.(certFile|keyFile)$/.test(key)) hasNativeTls = true;
    } else if (inTable === 'webserver.tls') {
      if (/^(certFile|keyFile)$/.test(key)) hasNativeTls = true;
    }
  }

  return { hasWebServer, hasNativeTls, hasWebServerTlsTable };
}

async function writeFrpsRuntimeConfig({ configPath, runtimePath, certFile, keyFile }) {
  const text = readTextFile(configPath, 'frps 配置');
  const analysis = analyzeFrpsConfig(text);
  if (!analysis.hasWebServer) {
    return { injected: false, configPath };
  }
  if (analysis.hasNativeTls) {
    throw new Error(
      `frps.toml 中已配置 webServer.tls.*，与 frp-kit 统一 TLS 冲突；请移除原生 TLS 配置并改到 frp-kit.toml [tls]`,
    );
  }

  const lines = text.split(/\r?\n/);
  const tlsHeaderIndex = lines.findIndex((line) => /^\s*\[webServer\.tls\]\s*(#.*)?$/.test(line));
  const headerIndex = lines.findIndex((line) => /^\s*\[webServer\]\s*(#.*)?$/.test(line));

  let injectedText;
  if (tlsHeaderIndex !== -1) {
    // 已有空 [webServer.tls] 表时，必须把键写入该表，避免与顶层 dotted key 重复定义
    lines.splice(
      tlsHeaderIndex + 1,
      0,
      `certFile = ${JSON.stringify(certFile)}`,
      `keyFile = ${JSON.stringify(keyFile)}`,
    );
    injectedText = lines.join('\n');
  } else if (headerIndex !== -1) {
    lines.splice(
      headerIndex + 1,
      0,
      `tls.certFile = ${JSON.stringify(certFile)}`,
      `tls.keyFile = ${JSON.stringify(keyFile)}`,
    );
    injectedText = lines.join('\n');
  } else {
    injectedText = [
      `webServer.tls.certFile = ${JSON.stringify(certFile)}`,
      `webServer.tls.keyFile = ${JSON.stringify(keyFile)}`,
      text,
    ].join('\n');
  }

  const dir = path.dirname(runtimePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileMode(runtimePath, injectedText, 0o600);
  return { injected: true, configPath: runtimePath };
}

module.exports = {
  validateCustomCert,
  ensureAutoCert,
  prepareServerTls,
  buildClientTlsOptions,
  analyzeFrpsConfig,
  writeFrpsRuntimeConfig,
  autoPaths,
};
