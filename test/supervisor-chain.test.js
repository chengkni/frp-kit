'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSupervisor } = require('../ddns/supervisor');

const BASE_CONFIG = 'serverAddr = "home.example.com"\nserverPort = 7000\n';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeout = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = fn();
    if (result) return result;
    await wait(5);
  }
  throw new Error('waitFor timeout');
}

function makeFakeFs(initial = { '/etc/frp/frpc.toml': BASE_CONFIG }) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    async readFile(path) {
      if (!files.has(path)) throw new Error(`ENOENT ${path}`);
      return files.get(path);
    },
    async mkdir() {},
    async writeFile(path, content) {
      files.set(path, content);
    },
    async rename(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
}

function makeFakeSpawn() {
  const children = [];
  function spawn(bin, args) {
    const child = new EventEmitter();
    child.bin = bin;
    child.args = args;
    child.kills = [];
    child.kill = (sig) => {
      child.kills.push(sig);
      setImmediate(() => child.emit('exit', null, sig));
      return true;
    };
    children.push(child);
    return child;
  }
  return { spawn, children };
}

class FakeGateway extends EventEmitter {
  constructor() {
    super();
    this.lastRecord = null;
  }
  start() {}
  stop() {}
  async resolveOnce() {
    return this.lastRecord;
  }
  getLastRecord() {
    return this.lastRecord;
  }
  pushRecord(rec) {
    this.lastRecord = rec;
    this.emit('record', rec);
  }
  pushHealthy() {
    this.emit('healthy', this.lastRecord);
  }
  pushUnhealthy(reason) {
    this.emit('unhealthy', reason);
  }
}

function makeDirect(responses) {
  let i = 0;
  return {
    name: 'aliyun',
    async lookup() {
      const next = responses[Math.min(i, responses.length - 1)];
      i += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

function build({ gatewaySource, directProvider, sourceOptions = {} }) {
  const fs = makeFakeFs();
  const spawner = makeFakeSpawn();
  const logs = [];
  const supervisor = createSupervisor({
    configPath: '/etc/frp/frpc.toml',
    runtimeConfigPath: '/run/frp/frpc.toml',
    frpBinary: '/usr/local/bin/frpc',
    gatewaySource,
    directProvider,
    sourceOptions,
    autoPoll: false,
    restartDelayMs: 5,
    log: (...args) => logs.push(args.join(' ')),
    spawn: spawner.spawn,
    fs,
  });
  return { supervisor, fs, spawner, logs };
}

test('Supervisor 来源链：Gateway 推送、同 IP 去重、降级 original、稳定后切回', async () => {
  const gateway = new FakeGateway();
  const ctx = build({
    gatewaySource: gateway,
    sourceOptions: { pollMs: 15, confirmPolls: 1, failThreshold: 1, recoverStableMs: 20 },
  });
  await ctx.supervisor.start();
  assert.deepEqual(ctx.spawner.children[0].args, ['-c', '/etc/frp/frpc.toml']);

  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  await waitFor(() => ctx.spawner.children.length === 2);
  assert.deepEqual(ctx.spawner.children[1].args, ['-c', '/run/frp/frpc.toml']);
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.10"/);

  // 相同 IP 的推送丢弃，不重启 frpc
  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 2, source: 'gateway' });
  await wait(30);
  assert.equal(ctx.spawner.children.length, 2);

  // Gateway 不健康且无直连 -> original
  gateway.pushUnhealthy('gateway down');
  await waitFor(() => ctx.spawner.children.length === 3);
  assert.deepEqual(ctx.spawner.children[2].args, ['-c', '/etc/frp/frpc.toml']);
  assert.equal(ctx.supervisor.getState().runtimeActive, false);

  // 恢复需要稳定时间，新 IP 切回运行时配置
  gateway.pushRecord({ ip: '1.1.1.20', type: 'A', seq: 3, source: 'gateway' });
  gateway.pushHealthy();
  await waitFor(() => ctx.spawner.children.length === 4);
  assert.deepEqual(ctx.spawner.children[3].args, ['-c', '/run/frp/frpc.toml']);
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.20"/);

  await ctx.supervisor.stop();
});

test('Supervisor 来源链：Gateway 不健康时优先直连，直连失败再降级 original', async () => {
  const gateway = new FakeGateway();
  const direct = makeDirect([
    { ip: '1.1.1.30', type: 'A' },
    new Error('ali api down'),
  ]);
  const ctx = build({
    gatewaySource: gateway,
    directProvider: direct,
    sourceOptions: { pollMs: 15, confirmPolls: 1, failThreshold: 1, recoverStableMs: 20 },
  });
  await ctx.supervisor.start();

  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  await waitFor(() => ctx.spawner.children.length === 2);

  gateway.pushUnhealthy('gateway down');
  await waitFor(() => {
    const content = ctx.fs.files.get('/run/frp/frpc.toml');
    return content && content.includes('serverAddr = "1.1.1.30"');
  });
  assert.equal(ctx.spawner.children.length, 3);
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.30"/);

  await waitFor(() => ctx.spawner.children.length === 4);
  assert.deepEqual(ctx.spawner.children[3].args, ['-c', '/etc/frp/frpc.toml']);
  assert.equal(ctx.supervisor.getState().runtimeActive, false);

  await ctx.supervisor.stop();
});

test('Supervisor 来源链：降级 original 后同 IP 恢复不重启 frpc，IP 变化才切回运行时配置', async () => {
  const gateway = new FakeGateway();
  const ctx = build({
    gatewaySource: gateway,
    sourceOptions: { pollMs: 15, confirmPolls: 1, failThreshold: 1, recoverStableMs: 20 },
  });
  await ctx.supervisor.start();
  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  await waitFor(() => ctx.spawner.children.length === 2);
  assert.deepEqual(ctx.spawner.children[1].args, ['-c', '/run/frp/frpc.toml']);

  gateway.pushUnhealthy('gateway down');
  await waitFor(() => ctx.spawner.children.length === 3);
  assert.deepEqual(ctx.spawner.children[2].args, ['-c', '/etc/frp/frpc.toml']);
  assert.equal(ctx.supervisor.getState().runtimeActive, false);

  // 恢复时 IP 相同：不重启 frpc
  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 2, source: 'gateway' });
  gateway.pushHealthy();
  await waitFor(() => ctx.logs.join('\n').includes('切回 Gateway 来源'));
  await wait(40);
  assert.equal(ctx.spawner.children.length, 3);
  assert.match(ctx.logs.join('\n'), /继续使用原始配置，无需重启 frpc/);

  // 之后 IP 变化：切回运行时配置并重启
  gateway.pushRecord({ ip: '1.1.1.20', type: 'A', seq: 3, source: 'gateway' });
  await waitFor(() => ctx.spawner.children.length === 4);
  assert.deepEqual(ctx.spawner.children[3].args, ['-c', '/run/frp/frpc.toml']);
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.20"/);

  await ctx.supervisor.stop();
});
