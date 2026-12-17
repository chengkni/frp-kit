'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSupervisor, backoffDelay } = require('../ddns/supervisor');

const BASE_CONFIG = 'serverAddr = "frp.example.com"\nserverPort = 7000\n';

function makeFakeFs(initial = { '/etc/frp/frpc.toml': BASE_CONFIG }) {
  const files = new Map(Object.entries(initial));
  const ops = [];
  return {
    files,
    ops,
    async readFile(path) {
      if (!files.has(path)) throw new Error(`ENOENT ${path}`);
      return files.get(path);
    },
    async mkdir(path) {
      ops.push(['mkdir', path]);
    },
    async writeFile(path, content) {
      ops.push(['writeFile', path]);
      files.set(path, content);
    },
    async rename(from, to) {
      ops.push(['rename', from, to]);
      if (!files.has(from)) throw new Error(`ENOENT ${from}`);
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
}

function makeFakeSpawn() {
  const children = [];
  function spawn(bin, args, opts) {
    const child = new EventEmitter();
    child.bin = bin;
    child.args = args;
    child.opts = opts;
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

function makeProvider(responses) {
  let i = 0;
  return {
    name: 'fake',
    calls: [],
    async lookup(hostname) {
      this.calls.push(hostname);
      const next = responses[Math.min(i, responses.length - 1)];
      i += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function build(options = {}) {
  const fs = options.fs || makeFakeFs();
  const spawner = options.spawner || makeFakeSpawn();
  const logs = [];
  const provider = options.provider;
  const supervisor = createSupervisor({
    configPath: '/etc/frp/frpc.toml',
    runtimeConfigPath: '/run/frp/frpc.toml',
    frpBinary: '/usr/bin/frpc',
    provider,
    pollMs: 50,
    autoPoll: options.autoPoll ?? false,
    logQueries: options.logQueries ?? false,
    confirmPolls: options.confirmPolls ?? 1,
    restartDelayMs: options.restartDelayMs ?? 5,
    log: (...args) => logs.push(args.join(' ')),
    spawn: spawner.spawn,
    fs,
  });
  return { supervisor, fs, spawner, logs, provider };
}

test('supervisor 先用原配置启动 frpc，首次查询成功后写入运行时配置并切换', async () => {
  const provider = makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const ctx = build({ provider });

  await ctx.supervisor.start();
  assert.equal(ctx.spawner.children.length, 1);
  assert.deepEqual(ctx.spawner.children[0].args, ['-c', '/etc/frp/frpc.toml']);

  const result = await ctx.supervisor.tick();
  assert.equal(result, 'updated');
  const runtime = ctx.fs.files.get('/run/frp/frpc.toml');
  assert.match(runtime, /^serverAddr = "1\.1\.1\.10"$/m);
  assert.match(runtime, /^transport\.tls\.serverName = "frp\.example\.com"$/m);

  // 原子写：先写临时文件再 rename
  const writes = ctx.fs.ops.filter(([op]) => op === 'writeFile');
  assert.equal(writes.length, 1);
  assert.match(writes[0][1], /^\/run\/frp\/frpc\.toml\.tmp/);
  assert.deepEqual(ctx.fs.ops.find(([op]) => op === 'rename'), ['rename', writes[0][1], '/run/frp/frpc.toml']);

  // 原配置未被修改
  assert.equal(ctx.fs.files.get('/etc/frp/frpc.toml'), BASE_CONFIG);

  assert.equal(ctx.spawner.children.length, 2);
  assert.deepEqual(ctx.spawner.children[0].kills, ['SIGTERM']);
  assert.deepEqual(ctx.spawner.children[1].args, ['-c', '/run/frp/frpc.toml']);
  assert.deepEqual(ctx.supervisor.getState(), {
    hostname: 'frp.example.com',
    ip: '1.1.1.10',
    runtimeActive: true,
    running: true,
  });

  await ctx.supervisor.stop();
});

test('supervisor IP 不变时不重写不重启，IP 变化时重写并重启', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
  ]);
  const ctx = build({ provider });
  await ctx.supervisor.start();

  assert.equal(await ctx.supervisor.tick(), 'updated');
  const afterFirst = ctx.spawner.children.length;
  const writesAfterFirst = ctx.fs.ops.filter(([op]) => op === 'writeFile').length;

  assert.equal(await ctx.supervisor.tick(), 'unchanged');
  assert.equal(ctx.spawner.children.length, afterFirst);
  assert.equal(ctx.fs.ops.filter(([op]) => op === 'writeFile').length, writesAfterFirst);

  assert.equal(await ctx.supervisor.tick(), 'updated');
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.20"/);
  assert.equal(ctx.spawner.children.length, afterFirst + 1);

  await ctx.supervisor.stop();
});

test('supervisor 查询失败时保持现状并返回 skipped', async () => {
  const provider = makeProvider([new Error('network down')]);
  const ctx = build({ provider });
  await ctx.supervisor.start();
  const spawnCount = ctx.spawner.children.length;

  assert.equal(await ctx.supervisor.tick(), 'skipped');
  assert.equal(ctx.fs.ops.filter(([op]) => op === 'writeFile').length, 0);
  assert.equal(ctx.spawner.children.length, spawnCount);
  assert.match(ctx.logs.join('\n'), /查询 frp\.example\.com 失败/);

  await ctx.supervisor.stop();
});

test('supervisor 在 frpc 异常退出后自动拉起', async () => {
  const provider = makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const ctx = build({ provider, restartDelayMs: 5 });
  await ctx.supervisor.start();
  assert.equal(ctx.spawner.children.length, 1);

  ctx.spawner.children[0].emit('exit', 1, null);
  await wait(30);

  assert.equal(ctx.spawner.children.length, 2);
  assert.deepEqual(ctx.spawner.children[1].args, ['-c', '/etc/frp/frpc.toml']);

  await ctx.supervisor.stop();
});

test('supervisor stop() 终止子进程并阻止后续查询', async () => {
  const provider = makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const ctx = build({ provider });
  await ctx.supervisor.start();
  await ctx.supervisor.tick();

  await ctx.supervisor.stop();
  const active = ctx.spawner.children[ctx.spawner.children.length - 1];
  assert.deepEqual(active.kills, ['SIGTERM']);
  assert.equal(ctx.supervisor.getState().running, false);

  const callsBefore = provider.calls.length;
  assert.equal(await ctx.supervisor.tick(), 'skipped');
  assert.equal(provider.calls.length, callsBefore);
});

test('supervisor 默认不重复打印成功查询，开启 logQueries 后每次轮询都记录', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
  ]);
  const ctx = build({ provider });
  await ctx.supervisor.start();
  await ctx.supervisor.tick();
  const quietCount = ctx.logs.length;
  await ctx.supervisor.tick();
  assert.equal(ctx.logs.length, quietCount);

  const verbose = build({ provider: makeProvider([{ ip: '1.1.1.10', type: 'A' }]), logQueries: true });
  await verbose.supervisor.start();
  await verbose.supervisor.tick();
  assert.match(verbose.logs.join('\n'), /查询 frp\.example\.com（provider=fake）成功：1\.1\.1\.10（A）/);

  await ctx.supervisor.stop();
  await verbose.supervisor.stop();
});

test('supervisor refresh() 立即刷新权威记录，不等下一次轮询', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
  ]);
  const ctx = build({ provider });
  await ctx.supervisor.start();
  await ctx.supervisor.tick();
  const spawnCount = ctx.spawner.children.length;

  const result = await ctx.supervisor.refresh();
  assert.equal(result, 'updated');
  assert.equal(ctx.spawner.children.length, spawnCount + 1);
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.20"/);
  assert.equal(ctx.supervisor.getState().ip, '1.1.1.20');

  await ctx.supervisor.stop();
});

test('supervisor 支持 DDNS_CONFIRM_POLLS：新 IP 连续多次一致才切换', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
  ]);
  const ctx = build({ provider, confirmPolls: 2 });
  await ctx.supervisor.start();

  assert.equal(await ctx.supervisor.tick(), 'pending');
  assert.equal(ctx.spawner.children.length, 1);
  assert.match(ctx.logs.join('\n'), /等待确认（1\/2）/);

  assert.equal(await ctx.supervisor.tick(), 'updated');
  assert.equal(ctx.spawner.children.length, 2);
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.10"/);

  await ctx.supervisor.stop();
});

test('supervisor 拒绝把 IP 类型的 serverAddr 当作域名去查阿里云', async () => {
  const provider = makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const ctx = build({
    provider,
    fs: makeFakeFs({ '/etc/frp/frpc.toml': 'serverAddr = "0.0.0.0"\nserverPort = 7001\n' }),
  });
  await ctx.supervisor.start();

  assert.equal(await ctx.supervisor.tick(), 'skipped');
  assert.equal(provider.calls.length, 0);
  assert.match(ctx.logs.join('\n'), /是 IP 地址/);
  await ctx.supervisor.stop();
});

test('查询失败时指数退避并设上限，成功后重置', () => {
  assert.equal(backoffDelay(0, 5000, 30000), 5000);
  assert.equal(backoffDelay(1, 5000, 30000), 5000);
  assert.equal(backoffDelay(2, 5000, 30000), 10000);
  assert.equal(backoffDelay(3, 5000, 30000), 20000);
  assert.equal(backoffDelay(4, 5000, 30000), 30000);
  assert.equal(backoffDelay(10, 5000, 30000), 30000);
});

test('supervisor 配置缺少 serverAddr 时仍启动 frpc 但跳过查询', async () => {
  const provider = makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const ctx = build({
    provider,
    fs: makeFakeFs({ '/etc/frp/frpc.toml': 'serverPort = 7000\n' }),
  });
  await ctx.supervisor.start();

  assert.equal(await ctx.supervisor.tick(), 'skipped');
  assert.equal(provider.calls.length, 0);
  assert.equal(ctx.spawner.children.length, 1);
  assert.match(ctx.logs.join('\n'), /serverAddr/);

  await ctx.supervisor.stop();
});

test('supervisor 生成运行时配置时把相对 includes 改写为基于原配置目录的绝对路径', async () => {
  const provider = makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const config = 'serverAddr = "frp.example.com"\nincludes = ["./conf.d/*.toml", "/abs/*.toml"]\n';
  const ctx = build({ provider, fs: makeFakeFs({ '/etc/frp/frpc.toml': config }) });
  await ctx.supervisor.start();
  await ctx.supervisor.tick();

  const runtime = ctx.fs.files.get('/run/frp/frpc.toml');
  assert.match(runtime, /includes = \["\/etc\/frp\/conf\.d\/\*\.toml", "\/abs\/\*\.toml"\]/);
  await ctx.supervisor.stop();
});

test('supervisor 运行时配置连续快速退出后退避并回退到原始配置，直到 IP 变化再重试', async () => {
  const provider = makeProvider([
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.10', type: 'A' },
    { ip: '1.1.1.20', type: 'A' },
  ]);
  const ctx = build({ provider, restartDelayMs: 5, fallbackAfter: 3 });
  await ctx.supervisor.start();
  await ctx.supervisor.tick();
  assert.equal(ctx.spawner.children.length, 2); // 原始配置 + 运行时配置

  ctx.spawner.children[1].emit('exit', 1, null);
  await wait(25);
  assert.equal(ctx.spawner.children.length, 3);
  assert.deepEqual(ctx.spawner.children[2].args, ['-c', '/run/frp/frpc.toml']);

  ctx.spawner.children[2].emit('exit', 1, null);
  await wait(35);
  assert.equal(ctx.spawner.children.length, 4);
  assert.deepEqual(ctx.spawner.children[3].args, ['-c', '/run/frp/frpc.toml']);

  ctx.spawner.children[3].emit('exit', 1, null);
  await wait(70);
  assert.equal(ctx.spawner.children.length, 5);
  assert.deepEqual(ctx.spawner.children[4].args, ['-c', '/etc/frp/frpc.toml']);
  assert.equal(ctx.supervisor.getState().runtimeActive, false);
  assert.match(ctx.logs.join('\n'), /回退到原始配置/);

  // 同一 IP 不再反复尝试损坏的运行时配置
  const before = ctx.spawner.children.length;
  assert.equal(await ctx.supervisor.tick(), 'unchanged');
  assert.equal(ctx.spawner.children.length, before);

  // IP 变化后重新切回运行时配置
  assert.equal(await ctx.supervisor.tick(), 'updated');
  assert.match(ctx.fs.files.get('/run/frp/frpc.toml'), /serverAddr = "1\.1\.1\.20"/);
  assert.deepEqual(ctx.spawner.children[ctx.spawner.children.length - 1].args, ['-c', '/run/frp/frpc.toml']);

  await ctx.supervisor.stop();
});

test('supervisor 在 spawn 触发 error 事件时记录日志并自动拉起', async () => {
  const provider = makeProvider([{ ip: '1.1.1.10', type: 'A' }]);
  const ctx = build({ provider, restartDelayMs: 5 });
  await ctx.supervisor.start();
  assert.equal(ctx.spawner.children.length, 1);

  ctx.spawner.children[0].emit('error', new Error('ENOENT /usr/local/bin/frpc'));
  await wait(30);

  assert.equal(ctx.spawner.children.length, 2);
  assert.match(ctx.logs.join('\n'), /error=ENOENT/);

  await ctx.supervisor.stop();
});
