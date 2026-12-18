'use strict';

/**
 * Gateway 角色：HTTPS 权威 IP 缓存服务 + Bearer Token 鉴权 + SSE 推送。
 */

const crypto = require('node:crypto');
const https = require('node:https');
const { backoffDelay } = require('./backoff');
const { prepareServerTls } = require('./tls');
const { loadConfig, validateForRole } = require('./config');

const CODE = {
  OK: 0,
  BAD_REQUEST: 40001,
  UNAUTHORIZED: 40101,
  NOT_FOUND: 40401,
  METHOD_NOT_ALLOWED: 40501,
  SERVICE_UNAVAILABLE: 50301,
  INTERNAL: 50001,
};

function okEnvelope(data) {
  return { code: CODE.OK, msg: 'ok', data };
}

function errorEnvelope(code, msg, data = null) {
  return { code, msg, data };
}

function snapshotEnvelope(snapshot) {
  if (snapshot.healthy) return okEnvelope(snapshot);
  return errorEnvelope(CODE.SERVICE_UNAVAILABLE, 'host 未就绪或数据已过期', snapshot);
}

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase().replace(/\.$/, '');
}

class HostTracker {
  constructor({ hostname, provider, confirmPolls = 2 }) {
    this.hostname = hostname;
    this.provider = provider;
    this.confirmPolls = Math.max(1, Number(confirmPolls) || 1);
    this.current = null;
    this.seq = 0;
    this.lastAttemptAt = null;
    this.lastSuccessAt = null;
    this.lastError = null;
    this.failureStreak = 0;
    this.pendingIp = null;
    this.pendingCount = 0;
  }

  resetPending() {
    this.pendingIp = null;
    this.pendingCount = 0;
  }

  publicSnapshot(now, staleSeconds) {
    const ageSeconds = this.lastSuccessAt === null ? null : Math.max(0, (now - this.lastSuccessAt) / 1000);
    const healthy = Boolean(
      this.current && this.lastSuccessAt !== null && ageSeconds !== null && ageSeconds <= staleSeconds,
    );
    return {
      hostname: this.hostname,
      ip: this.current ? this.current.ip : null,
      type: this.current ? this.current.type : null,
      confirmed: Boolean(this.current),
      healthy,
      seq: this.seq,
      lastSuccessAt: this.lastSuccessAt === null ? null : new Date(this.lastSuccessAt).toISOString(),
      ageSeconds: ageSeconds === null ? null : Number(ageSeconds.toFixed(3)),
      staleSeconds,
    };
  }

  publicStatus(now, staleSeconds) {
    const data = this.publicSnapshot(now, staleSeconds);
    data.lastError = this.lastError;
    data.failureStreak = this.failureStreak;
    return data;
  }

  async poll(now) {
    this.lastAttemptAt = now;
    let result;
    try {
      result = await this.provider.lookup(this.hostname);
    } catch (error) {
      this.failureStreak += 1;
      this.lastError = error?.message || String(error);
      this.resetPending();
      return { result: 'failed', error: this.lastError };
    }

    const ip = result?.ip || (typeof result === 'string' ? result : null);
    if (!ip) {
      this.failureStreak += 1;
      this.lastError = 'provider 返回空 IP';
      this.resetPending();
      return { result: 'failed', error: this.lastError };
    }

    this.failureStreak = 0;
    this.lastError = null;
    this.lastSuccessAt = now;
    const type = result?.type || 'A';

    if (this.current && this.current.ip === ip) {
      this.resetPending();
      return { result: 'unchanged', ip, type };
    }

    if (this.confirmPolls > 1) {
      if (this.pendingIp === ip) this.pendingCount += 1;
      else {
        this.pendingIp = ip;
        this.pendingCount = 1;
      }
      if (this.pendingCount < this.confirmPolls) {
        return { result: 'pending', ip, type };
      }
    }

    this.current = { ip, type, confirmedAt: now };
    this.seq += 1;
    this.resetPending();
    return { result: 'confirmed', ip, type };
  }
}

function parseListen(listen) {
  const value = String(listen || '');
  const index = value.lastIndexOf(':');
  if (index === -1) throw new Error(`GATEWAY_LISTEN 格式错误：${value}`);
  let host = value.slice(0, index);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const port = Number(value.slice(index + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`GATEWAY_LISTEN 端口错误：${value}`);
  }
  return { host, port };
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function tokenAccepted(providedToken, tokens) {
  if (!providedToken || !Array.isArray(tokens) || tokens.length === 0) return false;
  const provided = sha256(providedToken);
  let matched = false;
  for (const token of tokens) {
    if (!token) continue;
    const expected = sha256(token);
    if (crypto.timingSafeEqual(provided, expected)) matched = true;
  }
  return matched;
}

function extractBearer(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return match ? match[1].trim() : null;
}

function createGatewayServer(options = {}) {
  const {
    config,
    provider,
    tlsOptions: providedTlsOptions,
    listen: listenOverride,
    autoPoll = true,
    heartbeatIntervalMs = 10000,
    maxBackoffMs = 30000,
    now = Date.now,
    instanceId = crypto.randomUUID(),
    log = (...args) => console.log(`[${new Date().toISOString()}]`, ...args),
  } = options;

  if (!config || !config.gateway) throw new Error('createGatewayServer 需要 config');
  if (!provider || typeof provider.lookup !== 'function') {
    throw new Error('createGatewayServer 需要 provider.lookup(hostname)');
  }

  const gatewayInstanceId = instanceId || crypto.randomUUID();
  const withInstance = (snapshot) => ({ ...snapshot, instanceId: gatewayInstanceId });
  const tlsOptions = providedTlsOptions || prepareServerTls({ config }).options;
  const staleSeconds = config.ddns?.staleSeconds ?? 30;
  const pollMs = Math.max(50, (config.ddns?.pollSeconds ?? 5) * 1000);
  const confirmPolls = config.ddns?.confirmPolls ?? 2;
  const logQueries = Boolean(config.ddns?.logQueries);
  const tokens = config.gateway.tokens || [];
  const hosts = (config.gateway.hosts || []).map(normalizeHost);
  const hostSet = new Set(hosts);

  const trackers = new Map();
  for (const hostname of hosts) {
    trackers.set(hostname, new HostTracker({ hostname, provider, confirmPolls }));
  }

  const subscribers = new Map(); // hostname -> Set of subscriber records
  const pollTimers = new Map();
  let server = null;
  let stopped = false;

  function tx() {
    return now();
  }

  function sendSseEvent(subscriber, event, envelope, id) {
    const { res } = subscriber;
    if (res.writableEnded || res.destroyed) return false;
    try {
      let payload = `event: ${event}\n`;
      if (id !== undefined && id !== null) payload += `id: ${id}\n`;
      payload += `data: ${JSON.stringify(envelope)}\n\n`;
      res.write(payload);
      return true;
    } catch {
      return false;
    }
  }

  function removeSubscriber(hostname, subscriber) {
    const set = subscribers.get(hostname);
    if (!set) return;
    set.delete(subscriber);
    if (subscriber.heartbeatTimer) clearInterval(subscriber.heartbeatTimer);
    if (set.size === 0) subscribers.delete(hostname);
  }

  function broadcast(hostname, event, envelope, id) {
    const set = subscribers.get(hostname);
    if (!set) return;
    for (const subscriber of [...set]) {
      if (!sendSseEvent(subscriber, event, envelope, id)) {
        removeSubscriber(hostname, subscriber);
        try {
          subscriber.res.end();
        } catch {
          // ignore
        }
      }
    }
  }

  async function pollHost(hostname) {
    const tracker = trackers.get(hostname);
    if (!tracker) return null;
    const time = tx();
    const before = withInstance(tracker.publicSnapshot(time, staleSeconds));
    const wasHealthy = before.healthy;
    const previousIp = tracker.current ? tracker.current.ip : null;
    const result = await tracker.poll(time);
    const after = withInstance(tracker.publicSnapshot(time, staleSeconds));

    if (result.result === 'failed') {
      log(`查询 ${hostname}（provider=${provider.name}）失败：${result.error || tracker.lastError}`);
    } else if (result.result === 'pending') {
      log(
        `${hostname} 检测到权威 IP（provider=${provider.name}）：${result.ip}，等待确认（${tracker.pendingCount}/${tracker.confirmPolls}）`,
      );
    } else {
      if (logQueries) {
        log(`查询 ${hostname}（provider=${provider.name}）成功：${result.ip}（${result.type}）`);
      }
      if (result.result === 'confirmed') {
        if (previousIp && previousIp !== result.ip) {
          log(`${hostname} 权威 IP 变更（provider=${provider.name}）：${previousIp} -> ${result.ip}`);
        } else {
          log(`${hostname} 权威 IP（provider=${provider.name}，${result.type}）：${result.ip}，Gateway 已就绪`);
        }
      }
    }

    if (after.seq !== before.seq) {
      broadcast(hostname, 'record', okEnvelope(after), after.seq);
    }
    if (after.healthy !== wasHealthy) {
      log(`${hostname} 状态：${after.healthy ? '健康' : '未就绪或数据过期'}`);
      broadcast(hostname, 'status', snapshotEnvelope({ ...after, lastError: tracker.lastError }), after.seq);
    }
    return after;
  }

  async function pollNow() {
    const result = {};
    for (const hostname of hosts) {
      result[hostname] = await pollHost(hostname);
    }
    return result;
  }

  function scheduleNext(hostname, delay) {
    if (!autoPoll || stopped) return;
    if (pollTimers.has(hostname)) clearTimeout(pollTimers.get(hostname));
    const timer = setTimeout(async () => {
      pollTimers.delete(hostname);
      if (stopped) return;
      await pollHost(hostname);
      const tracker = trackers.get(hostname);
      const failures = tracker ? tracker.failureStreak : 0;
      scheduleNext(hostname, backoffDelay(failures, pollMs, maxBackoffMs));
    }, delay);
    pollTimers.set(hostname, timer);
  }

  function checkAuth(req) {
    const token = extractBearer(req.headers.authorization);
    return tokenAccepted(token, tokens);
  }

  function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, 'https://gateway.local');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(errorEnvelope(CODE.BAD_REQUEST, '请求 URL 非法')));
      return;
    }

    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(errorEnvelope(CODE.UNAUTHORIZED, 'Bearer Token 无效或缺失')));
      return;
    }

    const pathname = url.pathname;
    const allowedPaths = ['/healthz', '/v1/resolve', '/v1/events'];
    if (!allowedPaths.includes(pathname)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(errorEnvelope(CODE.NOT_FOUND, '未知接口')));
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' });
      res.end(JSON.stringify(errorEnvelope(CODE.METHOD_NOT_ALLOWED, '仅支持 GET')));
      return;
    }

    if (pathname === '/healthz') {
      const time = tx();
      const hostStates = hosts.map((hostname) =>
        withInstance(trackers.get(hostname).publicStatus(time, staleSeconds)),
      );
      const healthy = hostStates.length > 0 && hostStates.every((item) => item.healthy);
      if (healthy) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(okEnvelope({ healthy: true, instanceId: gatewayInstanceId, hosts: hostStates })));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify(
            errorEnvelope(CODE.SERVICE_UNAVAILABLE, '部分 host 未就绪或数据已过期', {
              healthy: false,
              instanceId: gatewayInstanceId,
              hosts: hostStates,
            }),
          ),
        );
      }
      return;
    }

    const rawHost = url.searchParams.get('host');
    if (!rawHost) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(errorEnvelope(CODE.BAD_REQUEST, '缺少 host 参数')));
      return;
    }
    const hostname = normalizeHost(rawHost);
    if (!hostSet.has(hostname)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(errorEnvelope(CODE.NOT_FOUND, 'host 未在 Gateway 白名单配置')));
      return;
    }
    const tracker = trackers.get(hostname);
    const time = tx();
    const snapshot = withInstance(tracker.publicSnapshot(time, staleSeconds));

    if (pathname === '/v1/resolve') {
      if (snapshot.healthy) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(okEnvelope(snapshot)));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify(
            errorEnvelope(CODE.SERVICE_UNAVAILABLE, 'host 未就绪或数据已过期', {
              ...snapshot,
              lastError: tracker.lastError,
            }),
          ),
        );
      }
      return;
    }

    // /v1/events SSE
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write('retry: 1000\n\n');

    const subscriber = { res, token: extractBearer(req.headers.authorization), heartbeatTimer: null };
    if (!subscribers.has(hostname)) subscribers.set(hostname, new Set());
    subscribers.get(hostname).add(subscriber);

    sendSseEvent(subscriber, 'snapshot', snapshotEnvelope(snapshot), snapshot.seq);

    subscriber.heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        removeSubscriber(hostname, subscriber);
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        removeSubscriber(hostname, subscriber);
      }
    }, heartbeatIntervalMs);
    if (typeof subscriber.heartbeatTimer.unref === 'function') subscriber.heartbeatTimer.unref();

    const cleanup = () => removeSubscriber(hostname, subscriber);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function start() {
    stopped = false;
    if (!server) {
      server = https.createServer(tlsOptions, handleRequest);
    }
    const listen = listenOverride || config.gateway.listen;
    const { host, port } = parseListen(listen);
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    if (autoPoll) {
      for (const hostname of hosts) scheduleNext(hostname, 0);
    }
    return server.address();
  }

  async function stop() {
    stopped = true;
    for (const timer of pollTimers.values()) clearTimeout(timer);
    pollTimers.clear();
    for (const set of subscribers.values()) {
      for (const subscriber of set) {
        if (subscriber.heartbeatTimer) clearInterval(subscriber.heartbeatTimer);
        try {
          subscriber.res.end();
        } catch {
          // ignore
        }
      }
    }
    subscribers.clear();
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    server = null;
  }

  function address() {
    return server ? server.address() : null;
  }

  function getState() {
    const time = tx();
    const result = {};
    for (const hostname of hosts) {
      result[hostname] = trackers.get(hostname).publicStatus(time, staleSeconds);
    }
    return result;
  }

  return { start, stop, pollNow, address, getState };
}

async function main() {
  const config = loadConfig();
  validateForRole(config, 'gateway');
  const { createAliyunProvider } = require('./providers/aliyun');
  const provider = createAliyunProvider({
    accessKeyId: config.ddns.aliyun.accessKeyId,
    accessKeySecret: config.ddns.aliyun.accessKeySecret,
    timeoutMs: config.ddns.aliyun.timeoutMs,
  });
  const tls = prepareServerTls({ config });
  const gateway = createGatewayServer({
    config,
    provider,
    tlsOptions: tls.options,
  });
  const addr = await gateway.start();
  const hostname = addr.address === '::' || addr.address === '0.0.0.0' ? '0.0.0.0' : addr.address;
  console.log(
    `[${new Date().toISOString()}] Gateway 已启动：https://${hostname}:${addr.port}，hosts=${config.gateway.hosts.join(',')}，${
      tls.caFile ? `自动证书 CA=${tls.caFile}` : `自定义证书=${tls.certFile}`
    }`,
  );

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[${new Date().toISOString()}] 收到 ${signal}，停止 Gateway`);
    await gateway.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[启动错误] ${error?.message || error}`);
    process.exit(1);
  });
}

module.exports = {
  CODE,
  okEnvelope,
  errorEnvelope,
  snapshotEnvelope,
  tokenAccepted,
  extractBearer,
  HostTracker,
  createGatewayServer,
};
