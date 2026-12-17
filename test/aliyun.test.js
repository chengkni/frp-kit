'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAliyunProvider } = require('../ddns/providers/aliyun');

test('createAliyunProvider 缺少凭据且无注入 client 时抛错', () => {
  assert.throws(() => createAliyunProvider({}), /AccessKey/);
  assert.throws(() => createAliyunProvider({ accessKeyId: 'id' }), /AccessKey/);
});

test('aliyun provider 用完整主机名调用只读 DescribeSubDomainRecords 并返回公网 IP', async () => {
  let captured = null;
  const fakeClient = {
    async describeSubDomainRecordsWithOptions(request, runtime) {
      captured = { request, runtime };
      return {
        body: {
          domainRecords: {
            record: [
              { type: 'A', value: '10.0.0.8', status: 'ENABLE' },
              { type: 'A', value: '203.0.113.10', status: 'ENABLE' },
            ],
          },
        },
      };
    },
  };

  const provider = createAliyunProvider({
    accessKeyId: 'id',
    accessKeySecret: 'secret',
    client: fakeClient,
  });

  assert.equal(provider.name, 'aliyun');
  const result = await provider.lookup('frp.example.com');
  assert.deepEqual(result, { ip: '203.0.113.10', type: 'A' });
  assert.equal(captured.request.subDomain, 'frp.example.com');
  assert.ok(captured.runtime);
});

test('aliyun provider 查不到合法公网记录时抛错', async () => {
  const fakeClient = {
    async describeSubDomainRecordsWithOptions() {
      return {
        body: {
          domainRecords: {
            record: [{ type: 'A', value: '192.168.1.2', status: 'ENABLE' }],
          },
        },
      };
    },
  };
  const provider = createAliyunProvider({ accessKeyId: 'id', accessKeySecret: 'secret', client: fakeClient });
  await assert.rejects(() => provider.lookup('frp.example.com'), /frp\.example\.com/);
});

test('aliyun provider lookup 空主机名抛错', async () => {
  const provider = createAliyunProvider({
    accessKeyId: 'id',
    accessKeySecret: 'secret',
    client: { async describeSubDomainRecordsWithOptions() { throw new Error('should not call'); } },
  });
  await assert.rejects(() => provider.lookup(''), /主机名/);
});

test('aliyun provider 分页拉取全部记录', async () => {
  const requests = [];
  const fakeClient = {
    async describeSubDomainRecordsWithOptions(request) {
      requests.push(request);
      if (request.pageNumber === 1) {
        return {
          body: {
            totalCount: 2,
            domainRecords: { record: [{ type: 'A', value: '10.0.0.1', status: 'ENABLE' }] },
          },
        };
      }
      return {
        body: {
          totalCount: 2,
          domainRecords: { record: [{ type: 'A', value: '203.0.113.10', status: 'ENABLE' }] },
        },
      };
    },
  };
  const provider = createAliyunProvider({ accessKeyId: 'id', accessKeySecret: 'secret', client: fakeClient });
  const result = await provider.lookup('frp.example.com');
  assert.deepEqual(result, { ip: '203.0.113.10', type: 'A' });
  assert.deepEqual(requests.map((r) => r.pageNumber), [1, 2]);
});
