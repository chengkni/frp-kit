'use strict';

/**
 * frpc 侧的 Gateway 来源：HTTPS SSE 主通道 + /v1/resolve 降级轮询。
 */

const https = require('node:https');
const { EventEmitter } = require('node:events');
const { buildClientTlsOptions } = require('../tls');

function defaultLog(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

class GatewaySource extends EventEmitter {
  constructor(options = {}) {
    super();
    const {
      config,
      log = defaultLog,
      reconnectBaseMs,
      pollFallbackMs,
      heartbeatTimeoutMs,
      requestTimeoutMs,
      logQueries = Boolean(config?.ddns?.logQueries),
    } = options;
    if (!config) throw new Error('createGatewaySource 需要 config');
    this.config = config;
    this.log = log;
    this.url = new URL(config.ddns.gateway.url);
    this.token = config.ddns.gateway.token;
    this.staleSeconds = config.ddns.staleSeconds;
    this.failThreshold = Math.max(1, Number(config.ddns.gateway.failThreshold) || 1);
    this.requestTimeoutMs = requestTimeoutMs ?? config.ddns.gateway.timeoutMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs ?? config.ddns.gateway.heartbeatTimeoutMs;
    this.pollFallbackMs =
      pollFallbackMs ?? Math.max(50, (config.ddns.gateway.pollFallbackSeconds || 0) * 1000);
    this.reconnectBaseMs = reconnectBaseMs ?? 1000;
    this.logQueries = Boolean(logQueries);
    this._pollingLogged = false;

    this.hostname = null;
    this.stopped = true;
    this.healthy = false;
    this.lastError = null;
    this.consecutiveFailures = 0;
    this.lastSeq = -1;
    this.lastRecord = null;
    this.instanceId = null;

    this.sseReq = null;
    this.sseRes = null;
    this.sseConnected = false;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.pollTimer = null;
    this.reconnectAttempt = 0;
    this.finishSse = null;
  }

  _requestOptions(pathname, accept) {
    const tlsOptions = buildClientTlsOptions({
      tlsClient: this.config.tls.client,
      urlHost: this.url.hostname,
    });
    const hostname = this.url.hostname.replace(/^\[|\]$/g, '');
    return {
      hostname,
      port: this.url.port ? Number(this.url.port) : 443,
      path: pathname,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
      },
      ...tlsOptions,
      rejectUnauthorized: true,
    };
  }

  _acceptRecord(data) {
    if (!data || typeof data.ip !== 'string' || !data.ip) return false;
    if (data.instanceId && data.instanceId !== this.instanceId) {
      // Gateway 进程重启后 instanceId 变化，seq 会重新从 1 开始；重置序列跟踪并接受新快照
      this.instanceId = data.instanceId;
      this.lastSeq = -1;
    }
    const seq = Number.isFinite(data.seq) ? data.seq : 0;
    if (seq <= this.lastSeq) return false;
    this.lastSeq = seq;
    const record = {
      ip: data.ip,
      type: data.type || 'A',
      confirmed: true,
      seq,
      source: 'gateway',
      observedAt: data.lastSuccessAt || null,
    };
    this.lastRecord = record;
    this.emit('record', record);
    return true;
  }

  _markHealthy(data, origin = 'SSE') {
    this.consecutiveFailures = 0;
    this.lastError = null;
    if (this.logQueries && data && data.ip && !(origin === 'resolve' && this.sseConnected)) {
      this.log(
        `查询 ${this.hostname}（provider=gateway，${origin}）成功：${data.ip}（${data.type || 'A'}）`,
      );
    }
    this._acceptRecord(data);
    if (!this.healthy) {
      this.healthy = true;
      this.emit('healthy', this.lastRecord);
    }
  }

  _markFailure(reason, { immediate = false } = {}) {
    this.consecutiveFailures += 1;
    this.lastError = reason;
    if (this.consecutiveFailures === 1) {
      this.log(`${this.hostname} Gateway 连接失败：${reason}`);
    }
    if (immediate || this.consecutiveFailures >= this.failThreshold) {
      if (this.healthy || !this._unhealthyNotified) {
        this._unhealthyNotified = true;
        this.healthy = false;
        this.emit('unhealthy', reason);
      }
    }
  }

  _resetHeartbeat() {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.stopped || !this.sseConnected) return;
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      if (this.finishSse) {
        const finish = this.finishSse;
        finish('SSE 心跳超时');
      }
    }, this.heartbeatTimeoutMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  _handleSseEvent(event, dataText) {
    let payload;
    try {
      payload = JSON.parse(dataText);
    } catch {
      this._markFailure('SSE 数据解析失败');
      return;
    }
    if (!payload || typeof payload.code !== 'number') {
      this._markFailure('SSE 响应格式非法');
      return;
    }
    if (payload.code !== 0 || !payload.data || payload.data.healthy !== true) {
      const reason = payload.msg || 'gateway 返回不健康';
      const immediate =
        event === 'status' || payload.code === 50301 || payload.code === 40101 || payload.code === 401;
      this._markFailure(reason, { immediate });
      return;
    }
    const data = payload.data;
    if (typeof data.ageSeconds === 'number' && data.ageSeconds > this.staleSeconds) {
      this._markFailure('gateway 数据已过期', { immediate: true });
      return;
    }
    this._markHealthy(data);
  }

  _consumeSseBlock(block) {
    const lines = block.split(/\r?\n/);
    let event = 'message';
    let id = null;
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
      else if (field === 'id') id = value;
    }
    if (dataLines.length === 0) return;
    this._handleSseEvent(event, dataLines.join('\n'), id);
  }

  _connectSse() {
    if (this.stopped || !this.hostname) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    let requestOptions;
    try {
      requestOptions = this._requestOptions(
        `/v1/events?host=${encodeURIComponent(this.hostname)}`,
        'text/event-stream',
      );
    } catch (error) {
      this._markFailure(error.message);
      this._scheduleReconnect();
      this._startPollingIfConfigured();
      return;
    }

    let finished = false;
    let connectTimer = null;

    const finish = (reason) => {
      if (finished) return;
      finished = true;
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = null;
      this._stopHeartbeat();
      this.finishSse = null;
      const wasCurrent = this.sseReq === req;
      this.sseReq = null;
      this.sseRes = null;
      this.sseConnected = false;
      if (wasCurrent) {
        try {
          req.destroy();
        } catch {
          // ignore
        }
      }
      if (this.stopped) return;
      this._markFailure(reason);
      this._scheduleReconnect();
      this._startPollingIfConfigured();
    };

    const req = https.request(requestOptions, (res) => {
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = null;
      this.sseReq = req;
      this.sseRes = res;

      if (res.statusCode !== 200) {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 1000) body += chunk;
        });
        res.on('end', () => {
          let detail = '';
          try {
            const parsed = JSON.parse(body);
            if (parsed && parsed.msg) detail = `: ${parsed.msg}`;
          } catch {
            // ignore
          }
          finish(`HTTP ${res.statusCode}${detail}`);
        });
        res.on('error', () => finish(`HTTP ${res.statusCode}`));
        return;
      }

      this.sseConnected = true;
      this.reconnectAttempt = 0;
      this._pollingLogged = false;
      this._stopPolling();
      this._resetHeartbeat();
      this.log(`${this.hostname} Gateway SSE 已连接：${this.url.origin}`);

      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        this._resetHeartbeat();
        buffer += chunk;
        let boundary;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const match = /\r?\n\r?\n/.exec(buffer.slice(boundary));
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + match[0].length);
          if (block.trim()) this._consumeSseBlock(block);
        }
      });
      res.on('end', () => finish('SSE 连接关闭'));
      res.on('error', (error) => finish(error.message || 'SSE 连接错误'));
      res.on('close', () => finish('SSE 连接关闭'));
    });

    this.sseReq = req;
    this.finishSse = finish;
    connectTimer = setTimeout(() => {
      if (!finished) req.destroy(new Error('连接超时'));
    }, this.requestTimeoutMs);
    if (typeof connectTimer.unref === 'function') connectTimer.unref();

    req.on('error', (error) => finish(error?.message || 'SSE 请求失败'));
    req.end();
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = Math.min(this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempt, 5), 30000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this._connectSse();
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  _stopPolling() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  _triggerSseReconnect() {
    if (this.stopped || this.sseConnected || this.sseReq) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this._connectSse();
  }

  _startPollingIfConfigured() {
    if (this.stopped || this.pollFallbackMs <= 0 || this.sseConnected) return;
    if (this.pollTimer) return;
    if (!this._pollingLogged) {
      this._pollingLogged = true;
      this.log(`${this.hostname} Gateway SSE 不可用，进入 /v1/resolve 降级轮询`);
    }
    const schedule = (delay) => {
      if (this.stopped || this.sseConnected) return;
      this.pollTimer = setTimeout(async () => {
        this.pollTimer = null;
        if (this.stopped || this.sseConnected) return;
        try {
          await this.resolveOnce();
        } catch {
          // resolveOnce 已上报失败
        }
        if (!this.stopped && !this.sseConnected) schedule(this.pollFallbackMs);
      }, delay);
      if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
    };
    schedule(0);
  }

  resolveOnce() {
    if (this.stopped || !this.hostname) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      let requestOptions;
      try {
        requestOptions = this._requestOptions(
          `/v1/resolve?host=${encodeURIComponent(this.hostname)}`,
          'application/json',
        );
      } catch (error) {
        if (!this.sseConnected) this._markFailure(error.message);
        reject(error);
        return;
      }

      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        if (!this.sseConnected) this._markFailure(error.message);
        reject(error);
      };

      const req = https.request(requestOptions, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          if (settled) return;
          let payload = null;
          try {
            payload = JSON.parse(text);
          } catch {
            fail(new Error('resolve 响应不是合法 JSON'));
            return;
          }
          if (res.statusCode !== 200 || !payload || payload.code !== 0 || !payload.data) {
            const reason = payload?.msg || `HTTP ${res.statusCode}`;
            fail(new Error(reason));
            return;
          }
          if (payload.data.healthy !== true) {
            fail(new Error(payload.msg || 'gateway 返回不健康'));
            return;
          }
          if (typeof payload.data.ageSeconds === 'number' && payload.data.ageSeconds > this.staleSeconds) {
            fail(new Error('gateway 数据已过期'));
            return;
          }
          settled = true;
          this._markHealthy(payload.data, 'resolve');
          // resolve 轮询已经证明 Gateway 恢复，立即触发一次 SSE 重连并重置退避
          this._triggerSseReconnect();
          resolve(this.lastRecord || payload.data);
        });
        res.on('error', (error) => fail(error));
      });
      req.setTimeout(this.requestTimeoutMs, () => {
        req.destroy(new Error('resolve 请求超时'));
      });
      req.on('error', (error) => fail(error));
      req.end();
    });
  }

  start(hostname) {
    if (!hostname) throw new Error('GatewaySource.start 需要 hostname');
    this.stop();
    this.hostname = hostname;
    this.stopped = false;
    this.healthy = false;
    this._unhealthyNotified = false;
    this.lastError = null;
    this.consecutiveFailures = 0;
    this.lastSeq = -1;
    this.lastRecord = null;
    this.instanceId = null;
    this.reconnectAttempt = 0;
    this._connectSse();
  }

  stop() {
    this.stopped = true;
    this.sseConnected = false;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    const finish = this.finishSse;
    this.finishSse = null;
    if (finish) finish('已停止');
    const req = this.sseReq;
    const res = this.sseRes;
    this.sseReq = null;
    this.sseRes = null;
    if (res) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
    if (req) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
  }

  getLastRecord() {
    return this.lastRecord;
  }

  getState() {
    return {
      hostname: this.hostname,
      healthy: this.healthy,
      lastRecord: this.lastRecord,
      lastSeq: this.lastSeq,
      consecutiveFailures: this.consecutiveFailures,
      sseConnected: this.sseConnected,
      polling: Boolean(this.pollTimer),
      lastError: this.lastError,
    };
  }
}

function createGatewaySource(options) {
  return new GatewaySource(options);
}

module.exports = { GatewaySource, createGatewaySource };
