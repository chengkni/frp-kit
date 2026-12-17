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
const fs = require('node:fs');
const { extractServerAddr, buildRuntimeConfig, absolutizeIncludes, normalizeIp, parseAccessKeyFile } = require('./lib');

function defaultLog(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

/** 连续查询失败时的指数退避延迟（毫秒），上限 maxMs。 */
function backoffDelay(failures, baseMs, maxMs) {
  if (failures <= 0) return baseMs;
  return Math.min(baseMs * 2 ** Math.max(0, failures - 1), maxMs);
}

function createSupervisor(options = {}) {
  const {
    configPath = '/etc/frp/frpc.toml',
    runtimeConfigPath = '/run/frp/frpc.toml',
    frpBinary = '/usr/local/bin/frpc',
    provider,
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

  if (!provider || typeof provider.lookup !== 'function') {
    throw new Error('createSupervisor 需要 provider.lookup(hostname)');
  }

  const providerLabel = provider.name === 'aliyun' ? 'aliyun（阿里云只读 DNS）' : provider.name;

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

  async function tick() {
    if (stopping || !hostname) return 'skipped';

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
    } else {
      log(`DDNS 辅助已启用：provider=${providerLabel}，目标=${hostname}，轮询间隔=${interval}ms`);
    }
    spawnChild(configPath);
    if (hostname) scheduleNext(0);
  }

  async function stop() {
    stopping = true;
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
  const providerName = String(process.env.DDNS_PROVIDER || 'aliyun').trim().toLowerCase();
  if (providerName !== 'aliyun') {
    console.error(`[配置错误] 不支持的 DDNS_PROVIDER=${providerName}`);
    process.exit(2);
  }

  let provider;
  try {
    const { createAliyunProvider } = require('./providers/aliyun');
    let accessKeyId = process.env.ALIYUN_ACCESS_KEY_ID;
    let accessKeySecret = process.env.ALIYUN_ACCESS_KEY_SECRET;
    const keyFile = process.env.ALIYUN_ACCESS_KEY_FILE;
    if ((!accessKeyId || !accessKeySecret) && keyFile) {
      let content;
      try {
        content = fs.readFileSync(keyFile, 'utf8');
      } catch (error) {
        throw new Error(`无法读取 ALIYUN_ACCESS_KEY_FILE=${keyFile}：${error.message}`);
      }
      const creds = parseAccessKeyFile(content);
      accessKeyId = creds.id;
      accessKeySecret = creds.secret;
      defaultLog(`已从凭据文件读取阿里云只读 AccessKey：${keyFile}`);
    }
    provider = createAliyunProvider({
      accessKeyId,
      accessKeySecret,
      timeoutMs: Number.parseInt(process.env.DDNS_TIMEOUT_MS, 10) || 10_000,
    });
  } catch (error) {
    console.error(`[配置错误] ${error.message}`);
    process.exit(2);
  }

  const pollSeconds = Math.max(1, Number.parseInt(process.env.DDNS_POLL_SECONDS, 10) || 5);
  const rawConfirm = Number.parseInt(process.env.DDNS_CONFIRM_POLLS, 10);
  const confirmPolls = Number.isFinite(rawConfirm) && rawConfirm >= 1 ? rawConfirm : 2;
  const logQueries = ['1', 'true', 'yes', 'on'].includes(String(process.env.DDNS_LOG_QUERIES || '').toLowerCase());
  const supervisor = createSupervisor({
    configPath: process.env.FRP_CONFIG_PATH || '/etc/frp/frpc.toml',
    runtimeConfigPath: process.env.DDNS_RUNTIME_CONFIG || '/run/frp/frpc.toml',
    frpBinary: process.env.FRPC_BIN || '/usr/local/bin/frpc',
    provider,
    pollMs: pollSeconds * 1000,
    confirmPolls,
    logQueries,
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
