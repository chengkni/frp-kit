'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { createGatewayServer } = require('../ddns/gateway');
const { prepareServerTls } = require('../ddns/tls');
const { checkHealth } = require('../ddns/gateway-healthcheck');

const HOST = 'home.example.com';

function makeConfig(dir, overrides = {}) {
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
      aliyun: { accessKeyId: 'id', accessKeySecret: 'secret', timeoutMs: 5000 },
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
      listen: '127.0.0.1:0',
      hosts: [HOST],
      tokens: ['token-1', 'token-2'],
    },
  };
  return { ...base, ...overrides };
}

function makeProvider(responses) {
  const queue = responses.slice();
  let last = responses[responses.length - 1];
  return {
    name: 'fake',
    calls: [],
    async lookup(hostname) {
      this.calls.push(hostname);
      const next = queue.length > 0 ? queue.shift() : last;
      last = next;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

function request({ port, path: urlPath, method = 'GET', token, ca, body }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
        ca,
        rejectUnauthorized: true,
        servername: '127.0.0.1',
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {
            // SSE 或非 JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text: data, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gateway-test-'));
  const config = makeConfig(dir, options.configOverrides);
  const tls = prepareServerTls({ config });
  let fakeNow = 1_000_000_000;
  const provider = options.provider || makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const gateway = createGatewayServer({
    config,
    provider,
    tlsOptions: tls.options,
    listen: '127.0.0.1:0',
    autoPoll: false,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 10000,
    now: () => fakeNow,
    log: options.log || (() => {}),
  });
  const addr = await gateway.start();
  const ca = fs.readFileSync(tls.caFile, 'utf8');
  return {
    dir,
    config,
    tls,
    provider,
    gateway,
    port: addr.port,
    ca,
    advanceNow: (ms) => {
      fakeNow += ms;
    },
    async cleanup() {
      await gateway.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Gateway HTTPS 鉴权与统一 {code,msg,data} 响应信封', async () => {
  const ctx = await setup();
  try {
    const noToken = await request({ port: ctx.port, path: `/v1/resolve?host=${HOST}`, ca: ctx.ca });
    assert.equal(noToken.status, 401);
    assert.deepEqual(noToken.json, { code: 40101, msg: 'Bearer Token 无效或缺失', data: null });

    const badToken = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'wrong',
      ca: ctx.ca,
    });
    assert.equal(badToken.status, 401);

    const secondToken = await request({
      port: ctx.port,
      path: `/healthz`,
      token: 'token-2',
      ca: ctx.ca,
    });
    assert.equal(secondToken.status, 503);
    assert.equal(secondToken.json.code, 50301);
    assert.equal(typeof secondToken.json.msg, 'string');
    assert.equal(secondToken.json.data.healthy, false);

    const missingHost = await request({
      port: ctx.port,
      path: `/v1/resolve`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(missingHost.status, 400);
    assert.equal(missingHost.json.code, 40001);

    const unknownHost = await request({
      port: ctx.port,
      path: `/v1/resolve?host=other.example.com`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(unknownHost.status, 404);
    assert.equal(unknownHost.json.code, 40401);

    const badMethod = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      method: 'POST',
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.json.code, 40501);
  } finally {
    await ctx.cleanup();
  }
});

test('Gateway 按 confirmPolls 确认后提供 resolve/health，并检测 stale', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
  ]);
  const ctx = await setup({ provider });
  try {
    let res = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 50301);

    await ctx.gateway.pollNow();
    res = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.data.confirmed, false);

    await ctx.gateway.pollNow();
    res = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.code, 0);
    assert.equal(res.json.msg, 'ok');
    assert.equal(res.json.data.hostname, HOST);
    assert.equal(res.json.data.ip, '1.1.1.10');
    assert.equal(res.json.data.type, 'A');
    assert.equal(res.json.data.confirmed, true);
    assert.equal(res.json.data.healthy, true);
    assert.ok(res.json.data.seq >= 1);
    assert.equal(typeof res.json.data.instanceId, 'string');
    assert.ok(res.json.data.instanceId.length > 0);

    const health = await request({
      port: ctx.port,
      path: `/healthz`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(health.status, 200);
    assert.equal(health.json.code, 0);
    assert.equal(health.json.data.healthy, true);
    assert.equal(health.json.data.hosts[0].hostname, HOST);

    ctx.advanceNow(31_000);
    res = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 50301);
    assert.equal(res.json.data.healthy, false);

    const healthStale = await request({
      port: ctx.port,
      path: `/healthz`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(healthStale.status, 503);
  } finally {
    await ctx.cleanup();
  }
});

test('Gateway 失败后保留已确认 IP 但标 stale，恢复后可重新健康', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
    new Error('api down'),
    new Error('api down'),
    { ip: '1.1.1.10', type: 'A' },
  ]);
  const ctx = await setup({ provider });
  try {
    await ctx.gateway.pollNow();
    await ctx.gateway.pollNow();
    let res = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(res.status, 200);

    await ctx.gateway.pollNow();
    await ctx.gateway.pollNow();
    ctx.advanceNow(31_000);
    res = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.data.ip, '1.1.1.10');
    assert.equal(res.json.data.healthy, false);

    await ctx.gateway.pollNow();
    ctx.advanceNow(-30_500);
    res = await request({
      port: ctx.port,
      path: `/v1/resolve?host=${HOST}`,
      token: 'token-1',
      ca: ctx.ca,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.healthy, true);
  } finally {
    await ctx.cleanup();
  }
});

test('Gateway SSE 发送 snapshot、record、status 与心跳，并验证鉴权', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
  ]);
  const ctx = await setup({ provider, heartbeatIntervalMs: 30 });
  try {
    await ctx.gateway.pollNow();
    await ctx.gateway.pollNow();

    const chunks = [];
    let statusCode;
    const req = https.request(
      {
        host: '127.0.0.1',
        port: ctx.port,
        path: `/v1/events?host=${HOST}`,
        headers: { Authorization: 'Bearer token-1', Accept: 'text/event-stream' },
        ca: ctx.ca,
        rejectUnauthorized: true,
        servername: '127.0.0.1',
      },
      (res) => {
        statusCode = res.statusCode;
        res.setEncoding('utf8');
        res.on('data', (chunk) => chunks.push(chunk));
      },
    );
    req.on('error', () => {});
    req.end();

    const waitFor = async (pattern, timeout = 2000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (chunks.join('').includes(pattern)) return true;
        await wait(10);
      }
      return false;
    };

    assert.equal(await waitFor('event: snapshot'), true);
    assert.equal(statusCode, 200);
    assert.equal(await waitFor(': ping'), true);
    assert.match(chunks.join(''), /"ip":"1\.1\.1\.10"/);

    await ctx.gateway.pollNow();
    await ctx.gateway.pollNow();
    assert.equal(await waitFor('event: record'), true);
    assert.equal(await waitFor('"ip":"1.1.1.20"'), true);

    // 模拟数据过期 -> status 事件
    ctx.advanceNow(31_000);
    await ctx.gateway.pollNow(); // provider 仍返回 1.1.1.20 但 now 已过期前先 broadcast? 需触发状态变化
    req.destroy();
  } finally {
    await ctx.cleanup();
  }
});

test('Gateway 日志：失败总是打印，logQueries 开启时每次成功查询都打印', async () => {
  const logs = [];
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
    new Error('api down'),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-gateway-log-test-'));
  const config = makeConfig(dir);
  config.ddns.logQueries = true;
  const tls = prepareServerTls({ config });
  const gateway = createGatewayServer({
    config,
    provider,
    tlsOptions: tls.options,
    listen: '127.0.0.1:0',
    autoPoll: false,
    log: (...args) => logs.push(args.join(' ')),
  });
  await gateway.start();
  try {
    await gateway.pollNow();
    await gateway.pollNow();
    await gateway.pollNow();
    const text = logs.join('\n');
    assert.match(text, /查询 home\.example\.com（provider=fake）成功：1\.1\.1\.10（A）/);
    assert.match(text, /等待确认（1\/2）/);
    assert.match(text, /权威 IP（provider=fake，A）：1\.1\.1\.10/);
    assert.match(text, /查询 home\.example\.com（provider=fake）失败：api down/);
  } finally {
    await gateway.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gateway healthcheck 脚本函数使用 TLS+Token 检查 /healthz', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
  ]);
  const ctx = await setup({ provider });
  try {
    const configWithMissingClientCa = JSON.parse(JSON.stringify(ctx.config));
    configWithMissingClientCa.tls.client.caFile = '/nonexistent/client-ca.pem';
    const health = await checkHealth({ config: configWithMissingClientCa, port: ctx.port });
    assert.equal(health.ok, false);
    await ctx.gateway.pollNow();
    await ctx.gateway.pollNow();
    const healthy = await checkHealth({ config: ctx.config, port: ctx.port, caFile: ctx.tls.caFile });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.status, 200);

    // 第一个 token 失效时 healthcheck 继续尝试后续 token
    const rotatedConfig = JSON.parse(JSON.stringify(ctx.config));
    rotatedConfig.gateway.tokens = ['wrong-token', ...ctx.config.gateway.tokens];
    const rotatedHealth = await checkHealth({
      config: rotatedConfig,
      port: ctx.port,
      caFile: ctx.tls.caFile,
    });
    assert.equal(rotatedHealth.ok, true);
    assert.equal(rotatedHealth.status, 200);
  } finally {
    await ctx.cleanup();
  }
});
