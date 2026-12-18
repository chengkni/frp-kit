'use strict';

/**
 * frp-kit TOML 配置加载、默认值合并与角色校验。
 * 配置只来自 frp-kit.toml；缺失即报错（一刀切）。
 */

const fs = require('node:fs');
const { parse: parseToml } = require('smol-toml');

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const DEFAULT_CONFIG_PATH = '/etc/frp/frp-kit.toml';

const DEFAULT_CONFIG = {
  tls: {
    dataDir: '/var/lib/frp-kit',
    server: {
      certFile: '',
      keyFile: '',
      san: ['DNS:localhost', 'IP:127.0.0.1', 'IP:::1'],
      minVersion: 'TLSv1.2',
      clientCaFile: '',
    },
    client: {
      caFile: '',
      serverName: '',
      certFile: '',
      keyFile: '',
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
    },
  },
  ddns: {
    provider: 'off',
    pollSeconds: 5,
    confirmPolls: 2,
    staleSeconds: 30,
    logQueries: false,
    aliyun: {
      accessKeyId: '',
      accessKeySecret: '',
      timeoutMs: 10000,
    },
    gateway: {
      url: '',
      token: '',
      timeoutMs: 2000,
      failThreshold: 2,
      pollFallbackSeconds: 5,
      recoverStableSeconds: 5,
      heartbeatTimeoutMs: 30000,
    },
  },
  gateway: {
    listen: '127.0.0.1:7443',
    hosts: [],
    tokens: [],
  },
};

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function cleanObject(value) {
  if (Array.isArray(value)) return value.map(cleanObject);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = cleanObject(val);
    return out;
  }
  return value;
}

function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = deepClone(val);
    return out;
  }
  return value;
}

function assertKnownKeys(obj, allowed, pathLabel) {
  if (!isPlainObject(obj)) return;
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      const full = pathLabel ? `${pathLabel}.${key}` : key;
      throw new ConfigError(`未知配置项：${full}`);
    }
  }
}

function expectObject(value, pathLabel) {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new ConfigError(`${pathLabel} 必须是 TOML 表`);
  return value;
}

function expectString(value, pathLabel, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new ConfigError(`${pathLabel} 必须是字符串`);
  return value;
}

function expectBoolean(value, pathLabel, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new ConfigError(`${pathLabel} 必须是布尔值`);
  return value;
}

function expectNumber(value, pathLabel, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigError(`${pathLabel} 必须是数字`);
  }
  if (integer && !Number.isInteger(value)) throw new ConfigError(`${pathLabel} 必须是整数`);
  if (value < min || value > max) throw new ConfigError(`${pathLabel} 超出范围（${min}..${max}）`);
  return value;
}

function expectStringArray(value, pathLabel, fallback) {
  if (value === undefined) return fallback;
  if (!Array.isArray(value)) throw new ConfigError(`${pathLabel} 必须是字符串数组`);
  for (const item of value) {
    if (typeof item !== 'string') throw new ConfigError(`${pathLabel} 必须是字符串数组`);
  }
  return value.slice();
}

function validateMinVersion(value, pathLabel) {
  if (!['TLSv1.2', 'TLSv1.3'].includes(value)) {
    throw new ConfigError(`${pathLabel} 只支持 TLSv1.2 或 TLSv1.3`);
  }
  return value;
}

function validateSanList(list, pathLabel) {
  if (list.length === 0) throw new ConfigError(`${pathLabel} 不能为空`);
  const pattern = /^(DNS:[A-Za-z0-9*._-]+|IP:[0-9a-fA-F:.]+)$/;
  for (const item of list) {
    if (!pattern.test(item)) {
      throw new ConfigError(`${pathLabel} 项必须是 DNS:xxx 或 IP:x.x.x.x 格式：${item}`);
    }
  }
  return list;
}

function validateHostnameList(list, pathLabel) {
  const hostPattern = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;
  for (const host of list) {
    if (!host || host.length > 253 || !hostPattern.test(host)) {
      throw new ConfigError(`${pathLabel} 包含非法 hostname：${host}`);
    }
  }
  return list;
}

function validateListen(value, pathLabel) {
  const match = /^(\[[0-9a-fA-F:]+\]|[^:\s]+):(\d+)$/.exec(value);
  if (!match) throw new ConfigError(`${pathLabel} 必须是 host:port 格式：${value}`);
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`${pathLabel} 端口范围非法：${value}`);
  }
  return value;
}

function mergeTls(raw) {
  assertKnownKeys(raw, ['dataDir', 'server', 'client'], 'tls');
  const server = expectObject(raw.server, 'tls.server');
  assertKnownKeys(server, ['certFile', 'keyFile', 'san', 'minVersion', 'clientCaFile'], 'tls.server');
  const client = expectObject(raw.client, 'tls.client');
  assertKnownKeys(client, ['caFile', 'serverName', 'certFile', 'keyFile', 'minVersion'], 'tls.client');

  const tls = {
    dataDir: expectString(raw.dataDir, 'tls.dataDir', DEFAULT_CONFIG.tls.dataDir),
    server: {
      certFile: expectString(server.certFile, 'tls.server.certFile', DEFAULT_CONFIG.tls.server.certFile),
      keyFile: expectString(server.keyFile, 'tls.server.keyFile', DEFAULT_CONFIG.tls.server.keyFile),
      san: validateSanList(
        expectStringArray(server.san, 'tls.server.san', DEFAULT_CONFIG.tls.server.san),
        'tls.server.san',
      ),
      minVersion: validateMinVersion(
        expectString(server.minVersion, 'tls.server.minVersion', DEFAULT_CONFIG.tls.server.minVersion),
        'tls.server.minVersion',
      ),
      clientCaFile: expectString(
        server.clientCaFile,
        'tls.server.clientCaFile',
        DEFAULT_CONFIG.tls.server.clientCaFile,
      ),
    },
    client: {
      caFile: expectString(client.caFile, 'tls.client.caFile', DEFAULT_CONFIG.tls.client.caFile),
      serverName: expectString(
        client.serverName,
        'tls.client.serverName',
        DEFAULT_CONFIG.tls.client.serverName,
      ),
      certFile: expectString(
        client.certFile,
        'tls.client.certFile',
        DEFAULT_CONFIG.tls.client.certFile,
      ),
      keyFile: expectString(client.keyFile, 'tls.client.keyFile', DEFAULT_CONFIG.tls.client.keyFile),
      minVersion: validateMinVersion(
        expectString(client.minVersion, 'tls.client.minVersion', DEFAULT_CONFIG.tls.client.minVersion),
        'tls.client.minVersion',
      ),
      rejectUnauthorized: true,
    },
  };

  if (!tls.dataDir) throw new ConfigError('tls.dataDir 不能为空');
  if (Boolean(tls.server.certFile) !== Boolean(tls.server.keyFile)) {
    throw new ConfigError('tls.server.certFile 与 keyFile 必须同时配置或同时留空');
  }
  if (Boolean(tls.client.certFile) !== Boolean(tls.client.keyFile)) {
    throw new ConfigError('tls.client.certFile 与 keyFile 必须同时配置或同时留空');
  }
  return tls;
}

function mergeDdns(raw) {
  assertKnownKeys(raw, [
    'provider',
    'pollSeconds',
    'confirmPolls',
    'staleSeconds',
    'logQueries',
    'aliyun',
    'gateway',
  ], 'ddns');
  const provider = expectString(raw.provider, 'ddns.provider', DEFAULT_CONFIG.ddns.provider);
  if (!['gateway', 'aliyun', 'off'].includes(provider)) {
    throw new ConfigError('ddns.provider 只支持 gateway / aliyun / off');
  }

  const aliyunRaw = expectObject(raw.aliyun, 'ddns.aliyun');
  assertKnownKeys(aliyunRaw, ['accessKeyId', 'accessKeySecret', 'timeoutMs'], 'ddns.aliyun');
  const gatewayRaw = expectObject(raw.gateway, 'ddns.gateway');
  assertKnownKeys(gatewayRaw, [
    'url',
    'token',
    'timeoutMs',
    'failThreshold',
    'pollFallbackSeconds',
    'recoverStableSeconds',
    'heartbeatTimeoutMs',
  ], 'ddns.gateway');

  return {
    provider,
    pollSeconds: expectNumber(raw.pollSeconds, 'ddns.pollSeconds', DEFAULT_CONFIG.ddns.pollSeconds, {
      min: 1,
    }),
    confirmPolls: expectNumber(raw.confirmPolls, 'ddns.confirmPolls', DEFAULT_CONFIG.ddns.confirmPolls, {
      min: 1,
      integer: true,
    }),
    staleSeconds: expectNumber(raw.staleSeconds, 'ddns.staleSeconds', DEFAULT_CONFIG.ddns.staleSeconds, {
      min: 1,
    }),
    logQueries: expectBoolean(raw.logQueries, 'ddns.logQueries', DEFAULT_CONFIG.ddns.logQueries),
    aliyun: {
      accessKeyId: expectString(
        aliyunRaw.accessKeyId,
        'ddns.aliyun.accessKeyId',
        DEFAULT_CONFIG.ddns.aliyun.accessKeyId,
      ),
      accessKeySecret: expectString(
        aliyunRaw.accessKeySecret,
        'ddns.aliyun.accessKeySecret',
        DEFAULT_CONFIG.ddns.aliyun.accessKeySecret,
      ),
      timeoutMs: expectNumber(
        aliyunRaw.timeoutMs,
        'ddns.aliyun.timeoutMs',
        DEFAULT_CONFIG.ddns.aliyun.timeoutMs,
        { min: 100 },
      ),
    },
    gateway: {
      url: expectString(gatewayRaw.url, 'ddns.gateway.url', DEFAULT_CONFIG.ddns.gateway.url),
      token: expectString(gatewayRaw.token, 'ddns.gateway.token', DEFAULT_CONFIG.ddns.gateway.token),
      timeoutMs: expectNumber(
        gatewayRaw.timeoutMs,
        'ddns.gateway.timeoutMs',
        DEFAULT_CONFIG.ddns.gateway.timeoutMs,
        { min: 100 },
      ),
      failThreshold: expectNumber(
        gatewayRaw.failThreshold,
        'ddns.gateway.failThreshold',
        DEFAULT_CONFIG.ddns.gateway.failThreshold,
        { min: 1, integer: true },
      ),
      pollFallbackSeconds: expectNumber(
        gatewayRaw.pollFallbackSeconds,
        'ddns.gateway.pollFallbackSeconds',
        DEFAULT_CONFIG.ddns.gateway.pollFallbackSeconds,
        { min: 0.05 },
      ),
      recoverStableSeconds: expectNumber(
        gatewayRaw.recoverStableSeconds,
        'ddns.gateway.recoverStableSeconds',
        DEFAULT_CONFIG.ddns.gateway.recoverStableSeconds,
        { min: 0 },
      ),
      heartbeatTimeoutMs: expectNumber(
        gatewayRaw.heartbeatTimeoutMs,
        'ddns.gateway.heartbeatTimeoutMs',
        DEFAULT_CONFIG.ddns.gateway.heartbeatTimeoutMs,
        { min: 100 },
      ),
    },
  };
}

function mergeGateway(raw) {
  assertKnownKeys(raw, ['listen', 'hosts', 'tokens'], 'gateway');
  const listen = validateListen(
    expectString(raw.listen, 'gateway.listen', DEFAULT_CONFIG.gateway.listen),
    'gateway.listen',
  );
  const hosts = validateHostnameList(
    expectStringArray(raw.hosts, 'gateway.hosts', DEFAULT_CONFIG.gateway.hosts),
    'gateway.hosts',
  );
  const tokens = expectStringArray(raw.tokens, 'gateway.tokens', DEFAULT_CONFIG.gateway.tokens);
  for (const token of tokens) {
    if (!token) throw new ConfigError('gateway.tokens 不能包含空字符串');
  }
  return { listen, hosts, tokens };
}

function resolveConfigPath(env = process.env) {
  return env && env.FRP_KIT_CONFIG ? env.FRP_KIT_CONFIG : DEFAULT_CONFIG_PATH;
}

function loadConfig({ configPath, env = process.env } = {}) {
  const resolvedPath = configPath || resolveConfigPath(env);
  let text;
  try {
    text = fs.readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    throw new ConfigError(`无法读取配置文件 ${resolvedPath}：${error.message}`);
  }

  let parsed;
  try {
    parsed = cleanObject(parseToml(text));
  } catch (error) {
    throw new ConfigError(`配置文件解析失败（${resolvedPath}）：${error.message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new ConfigError(`配置文件格式错误（${resolvedPath}）：根必须是 TOML 表`);
  }

  assertKnownKeys(parsed, ['tls', 'ddns', 'gateway'], '');

  const config = {
    tls: mergeTls(expectObject(parsed.tls, 'tls')),
    ddns: mergeDdns(expectObject(parsed.ddns, 'ddns')),
    gateway: mergeGateway(expectObject(parsed.gateway, 'gateway')),
  };

  return config;
}

function validateForRole(config, role) {
  if (!['frps', 'frpc', 'gateway'].includes(role)) {
    throw new ConfigError(`未知角色：${role}`);
  }

  const { ddns, gateway } = config;

  if (role === 'gateway') {
    if (gateway.hosts.length === 0) throw new ConfigError('gateway.hosts 不能为空');
    if (gateway.tokens.length === 0) throw new ConfigError('gateway.tokens 不能为空');
    if (!ddns.aliyun.accessKeyId || !ddns.aliyun.accessKeySecret) {
      throw new ConfigError('gateway 角色需要 [ddns.aliyun] 的 accessKeyId 与 accessKeySecret');
    }
  }

  if (role === 'frpc') {
    if (ddns.provider === 'gateway') {
      if (!ddns.gateway.url) throw new ConfigError('provider=gateway 时需要配置 ddns.gateway.url');
      let parsedUrl;
      try {
        parsedUrl = new URL(ddns.gateway.url);
      } catch {
        throw new ConfigError(`ddns.gateway.url 不是合法 URL：${ddns.gateway.url}`);
      }
      if (parsedUrl.protocol !== 'https:') {
        throw new ConfigError('ddns.gateway.url 必须使用 https://');
      }
      if (parsedUrl.username || parsedUrl.password) {
        throw new ConfigError('ddns.gateway.url 不支持内嵌用户名/密码');
      }
      if ((parsedUrl.pathname && parsedUrl.pathname !== '/') || parsedUrl.search || parsedUrl.hash) {
        throw new ConfigError('ddns.gateway.url 只支持 https://host[:port]，不支持路径、查询参数或片段');
      }
      if (!ddns.gateway.token) throw new ConfigError('provider=gateway 时需要配置 ddns.gateway.token');
      const hasId = Boolean(ddns.aliyun.accessKeyId);
      const hasSecret = Boolean(ddns.aliyun.accessKeySecret);
      if (hasId !== hasSecret) {
        throw new ConfigError('ddns.aliyun 的 accessKeyId 与 accessKeySecret 必须同时配置或同时留空');
      }
    }
    if (ddns.provider === 'aliyun') {
      if (!ddns.aliyun.accessKeyId || !ddns.aliyun.accessKeySecret) {
        throw new ConfigError('provider=aliyun 时需要配置 ddns.aliyun.accessKeyId 与 accessKeySecret');
      }
    }
  }

  return config;
}

module.exports = {
  ConfigError,
  DEFAULT_CONFIG,
  DEFAULT_CONFIG_PATH,
  resolveConfigPath,
  loadConfig,
  validateForRole,
};
