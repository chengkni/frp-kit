'use strict';

/**
 * frpc 解析来源链状态机：Gateway → 直连阿里云 → 原始 frpc.toml。
 * 只负责来源健康/降级/恢复和发出 record/original 事件，不直接管理 frpc 进程。
 */

const { EventEmitter } = require('node:events');
const { backoffDelay } = require('./backoff');

function defaultLog(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

class SourceChain extends EventEmitter {
  constructor(options = {}) {
    super();
    const {
      hostname,
      gatewaySource,
      directProvider,
      pollMs = 5000,
      confirmPolls = 2,
      failThreshold = 2,
      recoverStableMs = 5000,
      maxBackoffMs = 30000,
      logQueries = false,
      log = defaultLog,
    } = options;
    if (!hostname) throw new Error('createSourceChain 需要 hostname');
    this.hostname = hostname;
    this.gatewaySource = gatewaySource || null;
    this.directProvider = directProvider || null;
    this.pollMs = Math.max(50, Number(pollMs) || 5000);
    this.confirmPolls = Math.max(1, Number(confirmPolls) || 1);
    this.failThreshold = Math.max(1, Number(failThreshold) || 1);
    this.recoverStableMs = Math.max(0, Number(recoverStableMs) || 0);
    this.maxBackoffMs = Math.max(this.pollMs, Number(maxBackoffMs) || 30000);
    this.logQueries = Boolean(logQueries);
    this.log = log;

    this.stopped = true;
    this.currentSource = 'original';
    this.gatewayHealthy = false;
    this.gatewayHadFailure = false;
    this.gatewayLastRecord = null;
    this.directRecord = null;
    this.directFailures = 0;
    this.directPolling = false;
    this.directTimer = null;
    this.directPendingIp = null;
    this.directPendingCount = 0;
    this.recoveryTimer = null;

    this._onGatewayRecord = (record) => this.handleGatewayRecord(record);
    this._onGatewayHealthy = (record) => this.handleGatewayHealthy(record);
    this._onGatewayUnhealthy = (reason) => this.handleGatewayUnhealthy(reason);
  }

  _emitRecord(record) {
    const payload = {
      ip: record.ip,
      type: record.type || 'A',
      source: record.source,
      confirmed: true,
      seq: record.seq,
    };
    this.log(`${this.hostname} 解析来源=${record.source}，权威 IP：${record.ip}`);
    this.emit('record', payload);
  }

  _emitOriginal(reason) {
    this.currentSource = 'original';
    this.log(`${this.hostname} 降级到原始配置：${reason}`);
    this.emit('original', reason);
  }

  handleGatewayRecord(record) {
    if (this.stopped || !record || !record.ip) return;
    this.gatewayLastRecord = record;
    if (this.currentSource === 'gateway') {
      this._emitRecord({ ...record, source: 'gateway' });
      return;
    }
    if (!this.gatewayHadFailure && !this.recoveryTimer) {
      this.currentSource = 'gateway';
      this._stopDirectPolling();
      this._emitRecord({ ...record, source: 'gateway' });
    }
  }

  handleGatewayHealthy(record) {
    if (this.stopped) return;
    const latest = record || this.gatewayLastRecord || this.gatewaySource?.getLastRecord?.();
    if (latest) this.gatewayLastRecord = latest;
    this.gatewayHealthy = true;
    if (this.currentSource === 'gateway') return;

    if (!this.gatewayHadFailure) {
      this.currentSource = 'gateway';
      this._stopDirectPolling();
      if (latest) this._emitRecord({ ...latest, source: 'gateway' });
      return;
    }

    if (this.recoveryTimer) return;
    this.log(`${this.hostname} Gateway 已恢复，等待 ${this.recoverStableMs}ms 稳定后切回`);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (this.stopped || !this.gatewayHealthy) return;
      this.currentSource = 'gateway';
      this._stopDirectPolling();
      this.log(`${this.hostname} Gateway 恢复稳定，切回 Gateway 来源`);
      const current = this.gatewayLastRecord || this.gatewaySource?.getLastRecord?.();
      if (current) this._emitRecord({ ...current, source: 'gateway' });
    }, this.recoverStableMs);
    if (typeof this.recoveryTimer.unref === 'function') this.recoveryTimer.unref();
  }

  handleGatewayUnhealthy(reason) {
    if (this.stopped) return;
    const wasHealthy = this.gatewayHealthy;
    this.gatewayHealthy = false;
    this.gatewayHadFailure = true;
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    this.log(`${this.hostname} Gateway 不健康：${reason}`);
    if (this.currentSource === 'gateway') {
      if (this.directProvider) {
        this.log(`${this.hostname} 降级到直连阿里云权威查询`);
        this._startDirectPolling({ immediate: true });
      } else {
        this._emitOriginal(`Gateway 不健康：${reason}`);
      }
    } else if (this.currentSource === 'original' && this.directProvider && !this.directPolling) {
      // 启动阶段 Gateway 尚未成功就失败，也尝试直连降级
      this.log(`${this.hostname} Gateway 不可用，启动直连阿里云降级查询`);
      this._startDirectPolling({ immediate: true });
    } else if (!wasHealthy && !this.directProvider && this.currentSource === 'original') {
      // 已经在原始配置运行，保留原始配置
      this.log(`${this.hostname} 保持原始 frpc.toml 域名解析链路`);
    }
  }

  _resetDirectPending() {
    this.directPendingIp = null;
    this.directPendingCount = 0;
  }

  _startDirectPolling({ immediate = false } = {}) {
    if (this.stopped || !this.directProvider || this.directPolling) return;
    this.directPolling = true;
    this.directFailures = 0;
    this._resetDirectPending();
    this._scheduleDirectPoll(immediate ? 0 : this.pollMs);
  }

  _stopDirectPolling() {
    this.directPolling = false;
    if (this.directTimer) clearTimeout(this.directTimer);
    this.directTimer = null;
    this._resetDirectPending();
  }

  _scheduleDirectPoll(delay) {
    if (this.stopped || !this.directPolling) return;
    if (this.directTimer) clearTimeout(this.directTimer);
    this.directTimer = setTimeout(async () => {
      this.directTimer = null;
      if (this.stopped || !this.directPolling) return;
      await this.pollDirectOnce();
      if (this.stopped || !this.directPolling) return;
      this._scheduleDirectPoll(backoffDelay(this.directFailures, this.pollMs, this.maxBackoffMs));
    }, delay);
    if (typeof this.directTimer.unref === 'function') this.directTimer.unref();
  }

  async pollDirectOnce() {
    if (this.stopped || !this.directProvider) return 'skipped';
    let result;
    try {
      result = await this.directProvider.lookup(this.hostname);
    } catch (error) {
      this.directFailures += 1;
      this._resetDirectPending();
      this.log(`直连阿里云查询 ${this.hostname} 失败：${error?.message || error}`);
      if (this.directFailures >= this.failThreshold && this.currentSource !== 'original') {
        this._emitOriginal(`直连查询连续失败 ${this.directFailures} 次`);
      }
      return 'failed';
    }

    const ip = result?.ip || (typeof result === 'string' ? result : null);
    if (!ip) {
      this.directFailures += 1;
      this._resetDirectPending();
      if (this.directFailures >= this.failThreshold && this.currentSource !== 'original') {
        this._emitOriginal('直连查询返回空 IP');
      }
      return 'failed';
    }
    this.directFailures = 0;
    const type = result?.type || 'A';
    if (this.logQueries) {
      this.log(`查询 ${this.hostname}（provider=${this.directProvider.name || 'aliyun'}）成功：${ip}（${type}）`);
    }

    if (this.directRecord && this.directRecord.ip === ip) {
      this._resetDirectPending();
      if (!this.gatewayHealthy && this.currentSource !== 'direct') {
        this.currentSource = 'direct';
        this._emitRecord({ ip, type, source: 'direct' });
      }
      return 'unchanged';
    }

    if (this.confirmPolls > 1) {
      if (this.directPendingIp === ip) this.directPendingCount += 1;
      else {
        this.directPendingIp = ip;
        this.directPendingCount = 1;
      }
      if (this.directPendingCount < this.confirmPolls) {
        this.log(
          `${this.hostname} 检测到直连权威 IP（provider=${this.directProvider.name || 'aliyun'}）：${ip}，等待确认（${this.directPendingCount}/${this.confirmPolls}）`,
        );
        return 'pending';
      }
    }
    this._resetDirectPending();
    this.directRecord = { ip, type };
    if (!this.gatewayHealthy) {
      this.currentSource = 'direct';
      this._emitRecord({ ip, type, source: 'direct' });
    }
    return 'confirmed';
  }

  start() {
    this.stop();
    this.stopped = false;
    if (this.gatewaySource) {
      this.gatewaySource.on('record', this._onGatewayRecord);
      this.gatewaySource.on('healthy', this._onGatewayHealthy);
      this.gatewaySource.on('unhealthy', this._onGatewayUnhealthy);
      this.gatewaySource.start(this.hostname);
    } else if (this.directProvider) {
      this._startDirectPolling({ immediate: true });
    }
  }

  stop() {
    this.stopped = true;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this._stopDirectPolling();
    if (this.gatewaySource) {
      this.gatewaySource.off('record', this._onGatewayRecord);
      this.gatewaySource.off('healthy', this._onGatewayHealthy);
      this.gatewaySource.off('unhealthy', this._onGatewayUnhealthy);
      if (typeof this.gatewaySource.stop === 'function') this.gatewaySource.stop();
    }
  }

  async refresh() {
    if (this.stopped) return;
    if (this.gatewaySource && (this.currentSource === 'gateway' || !this.gatewayHadFailure)) {
      try {
        await this.gatewaySource.resolveOnce();
      } catch (error) {
        this.log(`刷新 Gateway 失败：${error?.message || error}`);
      }
    }
    if (this.directPolling) {
      if (this.directTimer) {
        clearTimeout(this.directTimer);
        this.directTimer = null;
      }
      await this.pollDirectOnce();
      if (!this.stopped && this.directPolling) {
        this._scheduleDirectPoll(backoffDelay(this.directFailures, this.pollMs, this.maxBackoffMs));
      }
    }
  }

  getState() {
    return {
      currentSource: this.currentSource,
      gatewayHealthy: this.gatewayHealthy,
      gatewayHadFailure: this.gatewayHadFailure,
      gatewayLastRecord: this.gatewayLastRecord,
      directRecord: this.directRecord,
      directFailures: this.directFailures,
      directPolling: this.directPolling,
    };
  }
}

function createSourceChain(options) {
  return new SourceChain(options);
}

module.exports = { SourceChain, createSourceChain };
