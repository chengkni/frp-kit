'use strict';

/**
 * frpc 托管 + DDNS 权威解析辅助。
 *
 * 流程：
 *   1. 先用原始 frpc.toml 启动 frpc（不阻塞启动）；
 *   2. 定时通过 provider 查询 serverAddr 的权威 IP；
 *   3. 生成运行时配置（serverAddr=IP + transport.tls.serverName=原域名），原子写入；
 *   4. 重启 frpc 使用运行时配置；IP 变化时重复 3-4。
 *
 * provider 接口：{ name, lookup(hostname) -> Promise<{ ip, type }> }。
 */

const path = require('node:path');
const net = require('node:net');
const defaultFs = require('node:fs/promises');
const { spawn: nodeSpawn } = require('node:child_process');
const { extractServerAddr, buildRuntimeConfig, absolutizeIncludes, normalizeIp } = require('./lib');
const { backoffDelay } = require('./backoff');
const { createSourceChain } = require('./source-chain');
const { loadConfig, validateForRole } = require('./config');

function defaultLog(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function createSupervisor(options = {}) {
  const {
    configPath = '/etc/frp/frpc.toml',
    runtimeConfigPath = '/run/frp/frpc.toml',
    frpBinary = '/usr/local/bin/frpc',
    provider,
    gatewaySource,
    directProvider,
    sourceOptions = {},
    pollMs = 5000,
    logQueries = false,
    confirmPolls = 2,
    maxBackoffMs = 30000,
    restartDelayMs = 1000,
    maxRestartDelayMs = 30000,
    fallbackAfter = 3,
    stableRunMs = 10000,
    killTimeoutMs = 5000,
    autoPoll = true,
    log = defaultLog,
    spawn = nodeSpawn,
    fs = defaultFs,
  } = options;

  const chainMode = Boolean(gatewaySource || directProvider);
  if (!chainMode && (!provider || typeof provider.lookup !== 'function')) {
    throw new Error('createSupervisor 需要 provider.lookup(hostname) 或 gatewaySource/directProvider');
  }

  const providerName = chainMode
    ? gatewaySource
      ? 'gateway'
      : directProvider?.name || 'aliyun'
    : provider.name;
  const providerLabel =
    providerName === 'aliyun'
      ? 'aliyun（阿里云只读 DNS）'
      : providerName === 'gateway'
        ? 'gateway（Gateway SSE/HTTPS）'
        : providerName;

  const interval = Math.max(50, Number.parseInt(pollMs, 10) || 5000);
  let configText = null;
  let hostname = null;
  let currentIp = null;
  let runtimeActive = false;
  let child = null;
  let stopping = false;
  let pollTimer = null;
  let respawnTimer = null;
  let tickPromise = null;
  let rapidExits = 0;
  let runtimeSuppressedIp = null;
  let pendingIp = null;
  let pendingCount = 0;
  let lookupFailures = 0;
  let chain = null;
  let applyQueue = Promise.resolve();

  function resetPending() {
    pendingIp = null;
    pendingCount = 0;
  }

  function spawnChild(configFile) {
    const thisChild = spawn(frpBinary, ['-c', configFile], { stdio: 'inherit' });
    child = thisChild;
    const startedAt = Date.now();
    log(`启动 frpc：${frpBinary} -c ${configFile}`);

    let ended = false;
    const onEnd = (reason) => {
      if (ended || stopping || child !== thisChild) return;
      ended = true;
      child = null;

      if (Date.now() - startedAt < stableRunMs) rapidExits += 1;
      else rapidExits = 0;

      let nextConfig = runtimeActive ? runtimeConfigPath : configPath;
      if (runtimeActive && rapidExits >= fallbackAfter) {
        log(`frpc 连续 ${rapidExits} 次快速退出，回退到原始配置 ${configPath}`);
        runtimeActive = false;
        runtimeSuppressedIp = currentIp;
        nextConfig = configPath;
      }

      const delay = Math.min(restartDelayMs * 2 ** Math.max(0, rapidExits - 1), maxRestartDelayMs);
      log(`frpc 异常退出（${reason}），${delay}ms 后拉起`);
      if (respawnTimer) clearTimeout(respawnTimer);
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        if (stopping) return;
        spawnChild(nextConfig);
      }, delay);
    };

    thisChild.on('exit', (code, signal) => onEnd(`code=${code}, signal=${signal}`));
    thisChild.on('error', (error) => onEnd(`error=${error?.message || error}`));
  }

  async function stopChild() {
    const old = child;
    if (!old) return;
    child = null;
    await new Promise((resolve) => {
      let settled = false;
      let timer;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      old.once('exit', done);
      timer = setTimeout(() => {
        try {
          old.kill('SIGKILL');
        } catch {
          // 进程已经不存在
        }
        done();
      }, killTimeoutMs);
      try {
        old.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }

  async function writeRuntimeConfig(ip) {
    const withIncludes = absolutizeIncludes(configText, path.posix.dirname(configPath));
    const content = buildRuntimeConfig(withIncludes, ip, hostname);
    const dir = path.dirname(runtimeConfigPath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${runtimeConfigPath}.tmp-${process.pid}`;
    await fs.writeFile(tmpPath, content);
    await fs.rename(tmpPath, runtimeConfigPath);
  }

  async function restartWithRuntimeConfig() {
    await stopChild();
    if (stopping) return;
    rapidExits = 0;
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
    }
    spawnChild(runtimeConfigPath);
  }

  function enqueueApply(task) {
    applyQueue = applyQueue
      .then(task)
      .catch((error) => log(`应用解析结果失败：${error?.message || error}`));
    return applyQueue;
  }

  function applyChainRecord(record) {
    return enqueueApply(async () => {
      if (stopping || !record || !record.ip) return;
      const ip = record.ip;
      if (runtimeSuppressedIp && ip === runtimeSuppressedIp) {
        log(`${hostname} 权威 IP 仍为之前导致回退的 ${ip}，保持原始配置`);
        return;
      }
      if (runtimeSuppressedIp) runtimeSuppressedIp = null;
      if (currentIp === ip && child) {
        if (runtimeActive) {
          log(`${hostname} 当前权威 IP 未变化（来源=${record.source}，IP=${ip}），无需重启 frpc`);
        } else {
          log(`${hostname} 当前权威 IP 未变化（来源=${record.source}，IP=${ip}），继续使用原始配置，无需重启 frpc`);
        }
        return;
      }
      try {
        await writeRuntimeConfig(ip);
      } catch (error) {
        log(`写入运行时配置失败：${error?.message || error}`);
        return;
      }
      const previous = currentIp;
      currentIp = ip;
      runtimeActive = true;
      const sourceLabel = record.source || providerName;
      const recordType = record.type || 'A';
      if (previous && previous !== ip) {
        log(`${hostname} 权威 IP 变更（source=${sourceLabel}）：${previous} -> ${ip}，重启 frpc`);
      } else {
        log(`${hostname} 权威 IP（source=${sourceLabel}，${recordType}）：${ip}，切换 frpc 到运行时配置`);
      }
      await restartWithRuntimeConfig();
    });
  }

  function applyChainOriginal(reason) {
    return enqueueApply(async () => {
      if (stopping) return;
      if (!runtimeActive && child) {
        log(`${hostname} 已在原始配置运行（${reason}）`);
        return;
      }
      log(`${hostname} 切换到原始配置（${reason}）`);
      if (respawnTimer) {
        clearTimeout(respawnTimer);
        respawnTimer = null;
      }
      await stopChild();
      if (stopping) return;
      runtimeActive = false;
      // 保留 currentIp 作为上次成功应用的运行时 IP，Gateway 恢复同 IP 时无需无谓重启 frpc
      rapidExits = 0;
      runtimeSuppressedIp = null;
      spawnChild(configPath);
    });
  }

  async function tick() {
    if (stopping || !hostname || !provider) return 'skipped';

    let result;
    try {
      result = await provider.lookup(hostname);
    } catch (error) {
      lookupFailures += 1;
      resetPending();
      log(`查询 ${hostname} 失败：${error?.message || error}`);
      return 'skipped';
    }

    const ip = result?.ip || (typeof result === 'string' ? result : null);
    if (!ip) {
      lookupFailures += 1;
      resetPending();
      log(`查询 ${hostname} 返回空 IP，跳过`);
      return 'skipped';
    }
    lookupFailures = 0;
    const recordType = result?.type || 'A';

    if (logQueries) {
      log(`查询 ${hostname}（provider=${provider.name}）成功：${ip}（${recordType}）`);
    }

    if (runtimeSuppressedIp && ip === runtimeSuppressedIp) {
      resetPending();
      return 'unchanged';
    }
    if (runtimeSuppressedIp) runtimeSuppressedIp = null;
    if (runtimeActive && ip === currentIp) {
      resetPending();
      return 'unchanged';
    }

    // 新 IP 需连续 confirmPolls 次一致才切换，过滤短暂的错误权威记录
    if (confirmPolls > 1) {
      if (pendingIp === ip) {
        pendingCount += 1;
      } else {
        pendingIp = ip;
        pendingCount = 1;
      }
      if (pendingCount < confirmPolls) {
        log(`${hostname} 检测到权威 IP（provider=${provider.name}）：${ip}，等待确认（${pendingCount}/${confirmPolls}）`);
        return 'pending';
      }
    }
    resetPending();

    try {
      await writeRuntimeConfig(ip);
    } catch (error) {
      log(`写入运行时配置失败：${error?.message || error}`);
      return 'skipped';
    }

    const previous = currentIp;
    currentIp = ip;
    runtimeActive = true;
    if (previous && previous !== ip) {
      log(`${hostname} 权威 IP 变更（provider=${provider.name}）：${previous} -> ${ip}，重启 frpc`);
    } else {
      log(`${hostname} 权威 IP（provider=${provider.name}，${recordType}）：${ip}，切换 frpc 到运行时配置`);
    }
    await restartWithRuntimeConfig();
    return 'updated';
  }

  function runTick() {
    if (stopping) return Promise.resolve('skipped');
    if (tickPromise) return tickPromise;
    tickPromise = Promise.resolve()
      .then(() => tick())
      .catch((error) => {
        log(`轮询异常：${error?.message || error}`);
        return 'skipped';
      })
      .finally(() => {
        tickPromise = null;
      });
    return tickPromise;
  }

  function scheduleNext(delay) {
    if (!autoPoll || stopping) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (stopping) return;
      await runTick();
      scheduleNext(backoffDelay(lookupFailures, interval, maxBackoffMs));
    }, delay);
  }

  async function refresh() {
    if (stopping) return 'skipped';
    if (chain) return chain.refresh();
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const result = await runTick();
    scheduleNext(backoffDelay(lookupFailures, interval, maxBackoffMs));
    return result;
  }

  async function start() {
    stopping = false;
    configText = await fs.readFile(configPath, 'utf8');
    hostname = extractServerAddr(configText, process.env);
    if (hostname && net.isIP(normalizeIp(hostname))) {
      log(`serverAddr=${hostname} 是 IP 地址，DDNS 辅助跳过解析`);
      hostname = null;
    } else if (!hostname) {
      log(`配置 ${configPath} 中没有可用的顶层 serverAddr，DDNS 辅助跳过解析`);
    } else if (chainMode) {
      const fallback = directProvider ? 'aliyun 直连 + 原始 frpc.toml' : '原始 frpc.toml';
      log(`DDNS 辅助已启用：provider=${providerLabel}，目标=${hostname}，降级=${fallback}`);
    } else {
      log(`DDNS 辅助已启用：provider=${providerLabel}，目标=${hostname}，轮询间隔=${interval}ms`);
    }
    spawnChild(configPath);
    if (hostname) {
      if (chainMode) {
        chain = createSourceChain({
          hostname,
          gatewaySource,
          directProvider,
          pollMs: sourceOptions.pollMs ?? interval,
          confirmPolls: sourceOptions.confirmPolls ?? confirmPolls,
          failThreshold: sourceOptions.failThreshold ?? 2,
          recoverStableMs: sourceOptions.recoverStableMs ?? 5000,
          maxBackoffMs: sourceOptions.maxBackoffMs ?? maxBackoffMs,
          logQueries: sourceOptions.logQueries ?? logQueries,
          log,
        });
        chain.on('record', (record) => applyChainRecord(record));
        chain.on('original', (reason) => applyChainOriginal(reason));
        chain.start();
      } else {
        scheduleNext(0);
      }
    }
  }

  async function stop() {
    stopping = true;
    if (chain) {
      chain.stop();
      chain = null;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
    }
    await stopChild();
  }

  function getState() {
    return {
      hostname,
      ip: currentIp,
      runtimeActive,
      running: Boolean(child),
    };
  }

  return { start, stop, tick, refresh, getState };
}

async function main() {
  let config;
  try {
    config = loadConfig();
    validateForRole(config, 'frpc');
  } catch (error) {
    console.error(`[配置错误] ${error.message}`);
    process.exit(2);
  }

  if (config.ddns.provider === 'off') {
    console.error('[配置错误] ddns.provider=off，不应启动 supervisor');
    process.exit(2);
  }

  let gatewaySource = null;
  let directProvider = null;
  try {
    if (config.ddns.provider === 'gateway') {
      const { createGatewaySource } = require('./sources/gateway');
      gatewaySource = createGatewaySource({ config });
      if (config.ddns.aliyun.accessKeyId && config.ddns.aliyun.accessKeySecret) {
        const { createAliyunProvider } = require('./providers/aliyun');
        directProvider = createAliyunProvider({
          accessKeyId: config.ddns.aliyun.accessKeyId,
          accessKeySecret: config.ddns.aliyun.accessKeySecret,
          timeoutMs: config.ddns.aliyun.timeoutMs,
        });
      }
    } else if (config.ddns.provider === 'aliyun') {
      const { createAliyunProvider } = require('./providers/aliyun');
      directProvider = createAliyunProvider({
        accessKeyId: config.ddns.aliyun.accessKeyId,
        accessKeySecret: config.ddns.aliyun.accessKeySecret,
        timeoutMs: config.ddns.aliyun.timeoutMs,
      });
    }
  } catch (error) {
    console.error(`[配置错误] ${error.message}`);
    process.exit(2);
  }

  const supervisor = createSupervisor({
    configPath: '/etc/frp/frpc.toml',
    runtimeConfigPath: '/run/frp/frpc.toml',
    frpBinary: '/usr/local/bin/frpc',
    gatewaySource,
    directProvider,
    sourceOptions: {
      pollMs: config.ddns.pollSeconds * 1000,
      confirmPolls: config.ddns.confirmPolls,
      failThreshold: config.ddns.gateway.failThreshold,
      recoverStableMs: config.ddns.gateway.recoverStableSeconds * 1000,
    },
    logQueries: config.ddns.logQueries,
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    defaultLog(`收到 ${signal}，停止辅助层与 frpc`);
    await supervisor.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGHUP', () => {
    defaultLog('收到 SIGHUP，立即刷新权威记录');
    supervisor.refresh().catch((error) => defaultLog(`立即刷新失败：${error?.message || error}`));
  });

  try {
    await supervisor.start();
  } catch (error) {
    console.error(`[致命错误] ${error?.stack || error}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[致命错误] ${error?.stack || error}`);
    process.exit(1);
  });
}

module.exports = { createSupervisor, backoffDelay };
