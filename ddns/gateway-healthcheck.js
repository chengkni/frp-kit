'use strict';

/**
 * Gateway 容器健康检查：使用配置的 TLS/Token 访问 https://<localhost>:port/healthz。
 */

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { buildClientTlsOptions } = require('./tls');
const { loadConfig, validateForRole } = require('./config');

function parseListen(listen) {
  const value = String(listen || '');
  const index = value.lastIndexOf(':');
  if (index === -1) throw new Error(`gateway.listen 格式错误：${value}`);
  let host = value.slice(0, index);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return { host, port: Number(value.slice(index + 1)) };
}

async function checkHealth({ config, port, caFile, timeoutMs = 3000 }) {
  const { host, port: cfgPort } = parseListen(config.gateway.listen);
  const targetHost = host === '0.0.0.0' || host === '::' || host === '[::]' ? '127.0.0.1' : host;
  const targetPort = port ?? cfgPort;
  const tokens = (config.gateway.tokens || []).filter(Boolean);
  if (tokens.length === 0) return { ok: false, status: 0, error: '未配置 gateway.tokens' };

  let tlsOptions;
  try {
    const autoCa = caFile || path.join(config.tls.dataDir, 'tls', 'ca.pem');
    const tlsClient = { ...config.tls.client };
    if (fs.existsSync(autoCa)) {
      // Gateway 自身健康检查优先信任本地自动生成的 CA，避免 [tls.client].caFile 是给远端客户端用的路径
      tlsClient.caFile = autoCa;
    }
    tlsOptions = buildClientTlsOptions({ tlsClient, urlHost: targetHost });
  } catch (error) {
    return { ok: false, status: 0, error: error.message };
  }

  const attempt = (token) =>
    new Promise((resolve) => {
      const req = https.request(
        {
          host: targetHost,
          port: targetPort,
          path: '/healthz',
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          ...tlsOptions,
          rejectUnauthorized: true,
          timeout: timeoutMs,
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => {
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              // ignore parse error
            }
            const ok = res.statusCode === 200 && json && json.code === 0;
            resolve({
              ok: Boolean(ok),
              status: res.statusCode || 0,
              envelope: json,
              error: ok ? null : json?.msg || `HTTP ${res.statusCode}`,
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('健康检查超时')));
      req.on('error', (error) => resolve({ ok: false, status: 0, error: error.message }));
      req.end();
    });

  let last = null;
  for (const token of tokens) {
    const result = await attempt(token);
    if (result.ok) return result;
    last = result;
    // 只有 401/403 才继续尝试下一个 token；503 等说明 token 已通过但服务未就绪
    if (result.status !== 401 && result.status !== 403) return result;
  }
  return last || { ok: false, status: 0, error: '没有可用的 gateway.tokens' };
}

async function main() {
  try {
    const config = loadConfig();
    validateForRole(config, 'gateway');
    const result = await checkHealth({ config });
    if (result.ok) {
      console.log('gateway healthy');
      process.exit(0);
    }
    console.error(`gateway unhealthy: ${result.error}`);
    process.exit(1);
  } catch (error) {
    console.error(`gateway healthcheck error: ${error?.message || error}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { checkHealth, parseListen };
