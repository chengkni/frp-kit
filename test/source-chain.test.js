'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSourceChain } = require('../ddns/source-chain');

const HOST = 'home.example.com';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeout = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = fn();
    if (result) return result;
    await wait(5);
  }
  throw new Error('waitFor timeout');
}

class FakeGateway extends EventEmitter {
  constructor() {
    super();
    this.startedHostname = null;
    this.lastRecord = null;
    this.resolveCalls = 0;
  }
  start(hostname) {
    this.startedHostname = hostname;
  }
  stop() {}
  getLastRecord() {
    return this.lastRecord;
  }
  async resolveOnce() {
    this.resolveCalls += 1;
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
  let index = 0;
  return {
    name: 'aliyun',
    calls: [],
    async lookup(hostname) {
      this.calls.push(hostname);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

function collect(chain) {
  const records = [];
  const originals = [];
  chain.on('record', (rec) => records.push(rec));
  chain.on('original', (reason) => originals.push(reason));
  return { records, originals };
}

test('SourceChain：初始 Gateway 记录立即生效，healthy 不重复切换', () => {
  const gateway = new FakeGateway();
  const chain = createSourceChain({
    hostname: HOST,
    gatewaySource: gateway,
    pollMs: 20,
    confirmPolls: 1,
    failThreshold: 2,
    recoverStableMs: 20,
    log: () => {},
  });
  const { records, originals } = collect(chain);
  chain.start();
  assert.equal(gateway.startedHostname, HOST);

  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  assert.equal(records.length, 1);
  assert.equal(records[0].source, 'gateway');
  assert.equal(records[0].ip, '1.1.1.10');
  assert.equal(originals.length, 0);
  assert.equal(chain.getState().currentSource, 'gateway');
  chain.stop();
});

test('SourceChain：Gateway 不健康且无直连时降级 original；恢复需稳定时间', async () => {
  const gateway = new FakeGateway();
  const chain = createSourceChain({
    hostname: HOST,
    gatewaySource: gateway,
    pollMs: 20,
    confirmPolls: 1,
    failThreshold: 2,
    recoverStableMs: 30,
    log: () => {},
  });
  const { records, originals } = collect(chain);
  chain.start();
  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  gateway.pushUnhealthy('gateway down');
  assert.equal(originals.length, 1);
  assert.match(originals[0], /gateway down/);
  assert.equal(chain.getState().currentSource, 'original');

  gateway.pushHealthy();
  await wait(10);
  assert.equal(chain.getState().currentSource, 'original');
  await waitFor(() => records.some((r) => r.ip === '1.1.1.10' && records.length >= 2));
  assert.equal(chain.getState().currentSource, 'gateway');

  // 恢复计时中再次不健康会取消恢复
  gateway.pushUnhealthy('down again');
  gateway.pushHealthy();
  await wait(10);
  gateway.pushUnhealthy('down again 2');
  await wait(50);
  assert.equal(chain.getState().currentSource, 'original');
  chain.stop();
});

test('SourceChain：Gateway 不健康时优先直连阿里云，直连失败再降级 original', async () => {
  const gateway = new FakeGateway();
  const direct = makeDirect([
    { ip: '1.1.1.20', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
    new Error('ali api down'),
    new Error('ali api down'),
  ]);
  const chain = createSourceChain({
    hostname: HOST,
    gatewaySource: gateway,
    directProvider: direct,
    pollMs: 15,
    confirmPolls: 1,
    failThreshold: 2,
    recoverStableMs: 20,
    log: () => {},
  });
  const { records, originals } = collect(chain);
  chain.start();
  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  assert.equal(records[0].source, 'gateway');

  gateway.pushUnhealthy('gateway down');
  await waitFor(() => records.some((r) => r.source === 'direct'));
  assert.equal(records.find((r) => r.source === 'direct').ip, '1.1.1.20');
  assert.equal(chain.getState().currentSource, 'direct');

  await waitFor(() => originals.length >= 1);
  assert.equal(chain.getState().currentSource, 'original');
  chain.stop();
});

test('SourceChain：直连确认防抖需要连续 confirmPolls 次一致', async () => {
  const direct = makeDirect([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
  ]);
  const chain = createSourceChain({
    hostname: HOST,
    directProvider: direct,
    pollMs: 10,
    confirmPolls: 2,
    failThreshold: 2,
    log: () => {},
  });
  const { records } = collect(chain);
  chain.start();
  await waitFor(() => records.length >= 1);
  assert.equal(records[0].source, 'direct');
  assert.equal(records[0].ip, '1.1.1.10');
  assert.ok(direct.calls.length >= 2);
  chain.stop();
});

test('SourceChain：Gateway 恢复后自动切回并停止直连轮询', async () => {
  const gateway = new FakeGateway();
  const direct = makeDirect([
    { ip: '1.1.1.20', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
  ]);
  const chain = createSourceChain({
    hostname: HOST,
    gatewaySource: gateway,
    directProvider: direct,
    pollMs: 20,
    confirmPolls: 1,
    failThreshold: 2,
    recoverStableMs: 20,
    log: () => {},
  });
  const { records } = collect(chain);
  chain.start();
  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  gateway.pushUnhealthy('gateway down');
  await waitFor(() => records.some((r) => r.source === 'direct'));

  gateway.pushRecord({ ip: '1.1.1.30', type: 'A', seq: 2, source: 'gateway' });
  gateway.pushHealthy();
  await waitFor(() => records.some((r) => r.ip === '1.1.1.30'));
  assert.equal(chain.getState().currentSource, 'gateway');
  assert.equal(chain.getState().directPolling, false);
  const calls = direct.calls.length;
  await wait(60);
  assert.equal(direct.calls.length, calls);
  chain.stop();
});

test('SourceChain 日志：降级/恢复/查询过程清晰，logQueries 控制每次成功查询日志', async () => {
  const logs = [];
  const gateway = new FakeGateway();
  const direct = makeDirect([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
  ]);
  const chain = createSourceChain({
    hostname: HOST,
    gatewaySource: gateway,
    directProvider: direct,
    pollMs: 15,
    confirmPolls: 1,
    failThreshold: 2,
    recoverStableMs: 15,
    logQueries: true,
    log: (...args) => logs.push(args.join(' ')),
  });
  const { records } = collect(chain);
  chain.start();
  gateway.pushRecord({ ip: '1.1.1.10', type: 'A', seq: 1, source: 'gateway' });
  gateway.pushHealthy();
  gateway.pushUnhealthy('connect ECONNREFUSED');
  await waitFor(() => records.some((r) => r.source === 'direct'));
  assert.match(logs.join('\n'), /Gateway 不健康：connect ECONNREFUSED/);
  assert.match(logs.join('\n'), /降级到直连阿里云权威查询/);
  assert.match(logs.join('\n'), /查询 home\.example\.com（provider=aliyun）成功：1\.1\.1\.10（A）/);
  assert.match(logs.join('\n'), /解析来源=direct，权威 IP：1\.1\.1\.10/);
  gateway.pushHealthy();
  await waitFor(() => logs.join('\n').includes('切回 Gateway 来源'));
  assert.match(logs.join('\n'), /Gateway 已恢复，等待 15ms 稳定后切回/);
  chain.stop();
});
