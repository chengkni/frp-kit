'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { createGatewaySource } = require('../ddns/sources/gateway');
const { prepareServerTls } = require('../ddns/tls');

const HOST = 'home.example.com';

function makeConfig(dir, port, overrides = {}) {
  const base = {
    tls: {
      dataDir: dir,
      server: {
        certFile: '',
        keyFile: '',
        san: ['DNS:localhost', 'IP:127.0.0.1'],
        minVersion: 'TLSv1.2',
        clientCaFile: '',
      },
      client: {
        caFile: path.join(dir, 'tls', 'ca.pem'),
        serverName: '',
        certFile: '',
        keyFile: '',
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
      },
    },
    ddns: {
      provider: 'gateway',
      pollSeconds: 5,
      confirmPolls: 2,
      staleSeconds: 30,
      logQueries: false,
      aliyun: { accessKeyId: '', accessKeySecret: '', timeoutMs: 5000 },
      gateway: {
        url: `https://127.0.0.1:${port}`,
        token: 'client-token',
        timeoutMs: 500,
        failThreshold: 2,
        pollFallbackSeconds: 0.05,
        recoverStableSeconds: 5,
        heartbeatTimeoutMs: 30000,
      },
    },
    gateway: { listen: '127.0.0.1:0', hosts: [HOST], tokens: ['client-token'] },
  };
  return { ...base, ...overrides };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeout = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = fn();
    if (result) return result;
    await wait(10);
  }
  throw new Error('waitFor timeout');
}

function startFakeServer(handler) {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-source-test-'));
    const config = makeConfig(dir, 1);
    const tls = prepareServerTls({ config });
    const server = https.createServer(tls.options, handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        dir,
        port,
        caFile: tls.caFile,
        close: () =>
          new Promise((res) => {
            server.close(() => res());
            if (server.closeAllConnections) server.closeAllConnections();
          }).then(() => fs.rmSync(dir, { recursive: true, force: true })),
      });
    });
  });
}

test('Gateway 来源：TLS 校验、snapshot/record 事件与 seq 去重', async () => {
  let activeRes = null;
  const server = await startFakeServer((req, res) => {
    if (req.url.startsWith('/v1/events')) {
      if (req.headers.authorization !== 'Bearer client-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 40101, msg: 'unauthorized', data: null }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      activeRes = res;
      const snapshot = {
        code: 0,
        msg: 'ok',
        data: { hostname: HOST, ip: '1.1.1.10', type: 'A', confirmed: true, healthy: true, seq: 1, ageSeconds: 0 },
      };
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    }
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-source-cfg-'));
  try {
    const config = makeConfig(dir, server.port);
    config.tls.client.caFile = server.caFile;
    const source = createGatewaySource({
      config,
      log: () => {},
      reconnectBaseMs: 20,
      pollFallbackMs: 0,
    });
    const records = [];
    const healthy = [];
    const unhealthy = [];
    source.on('record', (rec) => records.push(rec));
    source.on('healthy', () => healthy.push(true));
    source.on('unhealthy', (reason) => unhealthy.push(reason));
    source.start(HOST);
    await waitFor(() => records.length >= 1);
    assert.equal(records[0].ip, '1.1.1.10');
    assert.equal(records[0].source, 'gateway');
    assert.equal(healthy.length, 1);

    activeRes.write(
      `event: record\ndata: ${JSON.stringify({
        code: 0,
        msg: 'ok',
        data: { hostname: HOST, ip: '1.1.1.20', type: 'A', confirmed: true, healthy: true, seq: 2, ageSeconds: 0 },
      })}\n\n`,
    );
    await waitFor(() => records.length >= 2);
    assert.equal(records[1].ip, '1.1.1.20');

    // 相同/旧 seq 被忽略
    activeRes.write(
      `event: record\ndata: ${JSON.stringify({
        code: 0,
        msg: 'ok',
        data: { hostname: HOST, ip: '1.1.1.30', type: 'A', confirmed: true, healthy: true, seq: 1, ageSeconds: 0 },
      })}\n\n`,
    );
    await wait(50);
    assert.equal(records.length, 2);

    // status unhealthy 事件立即触发 unhealthy
    activeRes.write(
      `event: status\ndata: ${JSON.stringify({
        code: 50301,
        msg: 'stale',
        data: { hostname: HOST, ip: '1.1.1.20', healthy: false, seq: 2, ageSeconds: 99 },
      })}\n\n`,
    );
    await waitFor(() => unhealthy.length >= 1);
    assert.match(unhealthy[0], /stale|不健康/);
    source.stop();
    activeRes.end();
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway 来源：SSE 不可用时降级 /v1/resolve 轮询，SSE 恢复后停止轮询', async () => {
  let sseAvailable = false;
  let resolveCalls = 0;
  let sseRes = null;
  const server = await startFakeServer((req, res) => {
    if (req.url.startsWith('/v1/events')) {
      if (!sseAvailable) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 50301, msg: 'unavailable', data: null }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sseRes = res;
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { hostname: HOST, ip: '1.1.1.20', type: 'A', confirmed: true, healthy: true, seq: 2, ageSeconds: 0 },
        })}\n\n`,
      );
      return;
    }
    if (req.url.startsWith('/v1/resolve')) {
      resolveCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { hostname: HOST, ip: '1.1.1.10', type: 'A', confirmed: true, healthy: true, seq: 1, ageSeconds: 0 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-source-cfg-'));
  try {
    const config = makeConfig(dir, server.port);
    config.tls.client.caFile = server.caFile;
    const source = createGatewaySource({
      config,
      log: () => {},
      reconnectBaseMs: 30,
      pollFallbackMs: 30,
    });
    const records = [];
    source.on('record', (rec) => records.push(rec));
    source.start(HOST);
    await waitFor(() => resolveCalls >= 2);
    assert.ok(records.some((r) => r.ip === '1.1.1.10'));

    sseAvailable = true;
    await waitFor(() => records.some((r) => r.ip === '1.1.1.20'));
    const callsAfterSse = resolveCalls;
    await wait(100);
    assert.ok(resolveCalls <= callsAfterSse + 1, 'SSE 恢复后不应继续大量轮询');
    source.stop();
    if (sseRes) sseRes.end();
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway 来源：心跳超时与错误 Token 产生 unhealthy', async () => {
  const server = await startFakeServer((req, res) => {
    if (req.url.startsWith('/v1/events')) {
      if (req.headers.authorization !== 'Bearer client-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 40101, msg: 'unauthorized', data: null }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { hostname: HOST, ip: '1.1.1.10', type: 'A', confirmed: true, healthy: true, seq: 1, ageSeconds: 0 },
        })}\n\n`,
      );
      // 之后不再发送心跳/数据
    }
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-source-cfg-'));
  try {
    const config = makeConfig(dir, server.port);
    config.tls.client.caFile = server.caFile;
    config.ddns.gateway.failThreshold = 1;
    const source = createGatewaySource({
      config,
      log: () => {},
      reconnectBaseMs: 20,
      pollFallbackMs: 0,
      heartbeatTimeoutMs: 60,
    });
    const unhealthy = [];
    source.on('unhealthy', (reason) => unhealthy.push(reason));
    source.start(HOST);
    await waitFor(() => unhealthy.some((r) => /心跳|超时/.test(r)));
    source.stop();

    const badConfig = makeConfig(dir, server.port);
    badConfig.tls.client.caFile = server.caFile;
    badConfig.ddns.gateway.token = 'wrong-token';
    badConfig.ddns.gateway.failThreshold = 1;
    const source2 = createGatewaySource({
      config: badConfig,
      log: () => {},
      reconnectBaseMs: 20,
      pollFallbackMs: 0,
    });
    const unhealthy2 = [];
    source2.on('unhealthy', (reason) => unhealthy2.push(reason));
    source2.start(HOST);
    await waitFor(() => unhealthy2.length >= 1);
    assert.match(unhealthy2[0], /401|unauthorized|无效/);
    source2.stop();
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway 来源：TLS CA 校验失败不会静默降级', async () => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        code: 0,
        msg: 'ok',
        data: { hostname: HOST, ip: '1.1.1.10', type: 'A', confirmed: true, healthy: true, seq: 1, ageSeconds: 0 },
      })}\n\n`,
    );
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-source-cfg-'));
  try {
    const other = prepareServerTls({
      config: makeConfig(fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-other-')), 1),
    });
    const config = makeConfig(dir, server.port);
    config.tls.client.caFile = other.caFile;
    config.ddns.gateway.failThreshold = 1;
    const source = createGatewaySource({
      config,
      log: () => {},
      reconnectBaseMs: 20,
      pollFallbackMs: 0,
    });
    const unhealthy = [];
    source.on('unhealthy', (reason) => unhealthy.push(reason));
    source.start(HOST);
    await waitFor(() => unhealthy.length >= 1);
    assert.ok(unhealthy.some((r) => /证书|self-signed|self signed|unable to verify/i.test(r)));
    source.stop();
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway 来源：resolve 成功后立即重连 SSE，不等待指数退避', async () => {
  let sseAvailable = false;
  let sseConnections = 0;
  const server = await startFakeServer((req, res) => {
    if (req.url.startsWith('/v1/events')) {
      if (!sseAvailable) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 50301, msg: 'unavailable', data: null }));
        return;
      }
      sseConnections += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { hostname: HOST, ip: '1.1.1.10', type: 'A', confirmed: true, healthy: true, seq: 1, ageSeconds: 0 },
        })}\n\n`,
      );
      return;
    }
    if (req.url.startsWith('/v1/resolve')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { hostname: HOST, ip: '1.1.1.10', type: 'A', confirmed: true, healthy: true, seq: 1, ageSeconds: 0 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-source-cfg-'));
  try {
    const config = makeConfig(dir, server.port);
    config.tls.client.caFile = server.caFile;
    const source = createGatewaySource({
      config,
      log: () => {},
      reconnectBaseMs: 5000,
      pollFallbackMs: 50,
    });
    source.start(HOST);
    await waitFor(() => source.getState().healthy === true);
    assert.equal(source.getState().sseConnected, false);

    sseAvailable = true;
    await waitFor(() => source.getState().sseConnected === true, 500);
    assert.ok(sseConnections >= 1);
    source.stop();
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway 来源：Gateway 重启 instanceId 变化后接受低 seq 的新快照', async () => {
  let connections = 0;
  const server = await startFakeServer((req, res) => {
    if (!req.url.startsWith('/v1/events')) {
      res.writeHead(404);
      res.end();
      return;
    }
    connections += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (connections === 1) {
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            hostname: HOST,
            ip: '1.1.1.10',
            type: 'A',
            confirmed: true,
            healthy: true,
            seq: 5,
            instanceId: 'gateway-old',
            ageSeconds: 0,
          },
        })}\n\n`,
      );
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        code: 0,
        msg: 'ok',
        data: {
          hostname: HOST,
          ip: '1.1.1.20',
          type: 'A',
          confirmed: true,
          healthy: true,
          seq: 1,
          instanceId: 'gateway-new',
          ageSeconds: 0,
        },
      })}\n\n`,
    );
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gw-source-cfg-'));
  try {
    const config = makeConfig(dir, server.port);
    config.tls.client.caFile = server.caFile;
    const source = createGatewaySource({
      config,
      log: () => {},
      reconnectBaseMs: 20,
      pollFallbackMs: 0,
    });
    const records = [];
    source.on('record', (rec) => records.push(rec));
    source.start(HOST);
    await waitFor(() => records.length >= 2);
    assert.equal(records[0].ip, '1.1.1.10');
    assert.equal(records[1].ip, '1.1.1.20');
    source.stop();
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
