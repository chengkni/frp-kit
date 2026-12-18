'use strict';

/**
 * 阿里云 DNS 只读 provider。
 * 仅调用 DescribeSubDomainRecords（只读），绝不调用任何写入接口。
 */

const {
  default: AlidnsClient,
  DescribeSubDomainRecordsRequest,
} = require('@alicloud/alidns20150109');
const { $OpenApiUtil } = require('@alicloud/openapi-core');
const $dara = require('@darabonba/typescript');
const { selectRecordIp } = require('../lib');

function createAliyunProvider({ accessKeyId, accessKeySecret, timeoutMs = 10_000, client } = {}) {
  if (!client && (!accessKeyId || !accessKeySecret)) {
    throw new Error('缺少阿里云 AccessKey：需要在 frp-kit.toml [ddns.aliyun] 配置 accessKeyId 和 accessKeySecret');
  }

  const alidns =
    client ||
    new AlidnsClient(
      new $OpenApiUtil.Config({
        accessKeyId,
        accessKeySecret,
        protocol: 'HTTPS',
        endpoint: 'alidns.aliyuncs.com',
      }),
    );

  const timeout = Math.max(1000, Number.parseInt(timeoutMs, 10) || 10_000);
  const runtime = new $dara.RuntimeOptions({
    connectTimeout: timeout,
    readTimeout: timeout,
  });

  return {
    name: 'aliyun',

    async lookup(hostname) {
      const subDomain = String(hostname || '').trim();
      if (!subDomain) throw new Error('主机名为空');

      const records = [];
      let pageNumber = 1;
      while (pageNumber <= 20) {
        const request = new DescribeSubDomainRecordsRequest({ subDomain, pageSize: 100, pageNumber });
        const response = await alidns.describeSubDomainRecordsWithOptions(request, runtime);
        const pageRecords = response?.body?.domainRecords?.record || [];
        records.push(...pageRecords);

        const total = Number(response?.body?.totalCount) || records.length;
        if (pageRecords.length === 0 || records.length >= total) break;
        pageNumber += 1;
      }

      const selected = selectRecordIp(records);
      if (!selected) {
        throw new Error(`未找到 ${subDomain} 的公网 A/AAAA 记录`);
      }
      return selected;
    },
  };
}

module.exports = { createAliyunProvider };
