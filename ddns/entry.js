'use strict';

/**
 * 角色入口初始化（由 entrypoint.sh 调用）：
 * - frps: 校验 frp-kit.toml，若有 webServer 管理页则准备 TLS 并输出运行时配置路径
 * - frpc: 校验配置并输出 plain / supervisor
 * - gateway: 校验配置并预初始化/校验 TLS
 */

const fs = require('node:fs');
const path = require('node:path');
const { ConfigError, loadConfig, validateForRole } = require('./config');
const { prepareServerTls, analyzeFrpsConfig, writeFrpsRuntimeConfig } = require('./tls');

const DEFAULT_FRPS_CONFIG = '/etc/frp/frps.toml';
const DEFAULT_RUNTIME_DIR = '/run/frp';

async function prepareRole(options = {}) {
  const {
    role,
    configPath,
    env = process.env,
    frpsConfigPath = DEFAULT_FRPS_CONFIG,
    runtimeDir = DEFAULT_RUNTIME_DIR,
  } = options;

  if (!['frps', 'frpc', 'gateway'].includes(role)) {
    throw new ConfigError(`未知角色：${role}（支持 frps / frpc / gateway）`);
  }

  const config = loadConfig({ configPath, env });
  validateForRole(config, role);

  if (role === 'frps') {
    let frpsText;
    try {
      frpsText = fs.readFileSync(frpsConfigPath, 'utf8');
    } catch (error) {
      throw new ConfigError(`无法读取 frps 配置 ${frpsConfigPath}：${error.message}`);
    }
    const analysis = analyzeFrpsConfig(frpsText);
    if (!analysis.hasWebServer) {
      return frpsConfigPath;
    }
    const tls = prepareServerTls({ config });
    const runtimePath = path.join(runtimeDir, 'frps.toml');
    const result = await writeFrpsRuntimeConfig({
      configPath: frpsConfigPath,
      runtimePath,
      certFile: tls.certFile,
      keyFile: tls.keyFile,
    });
    return result.configPath;
  }

  if (role === 'frpc') {
    return config.ddns.provider === 'off' ? 'plain' : 'supervisor';
  }

  // gateway
  prepareServerTls({ config });
  return 'ok';
}

async function main() {
  const role = process.argv[2];
  try {
    const result = await prepareRole({ role });
    process.stdout.write(`${result}\n`);
  } catch (error) {
    console.error(`[配置错误] ${error?.message || error}`);
    process.exit(2);
  }
}

if (require.main === module) {
  main();
}

module.exports = { prepareRole };
