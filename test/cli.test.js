import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseArgs } from '../src/cli.js';

test('默认启动参数', () => {
  assert.deepEqual(parseArgs([]), {
    port: 3789,
    dataDir: undefined,
    publicDir: undefined,
    openBrowser: true,
  });
});

test('解析 --port、--data-dir、--public-dir 与 --no-open', () => {
  const options = parseArgs([
    '--port',
    '4567',
    '--data-dir',
    '/tmp/mailite',
    '--public-dir',
    '/tmp/public',
    '--no-open',
  ]);
  assert.deepEqual(options, {
    port: 4567,
    dataDir: '/tmp/mailite',
    publicDir: '/tmp/public',
    openBrowser: false,
  });
});

test('支持 --port= 与 --data-dir= 形式', () => {
  const options = parseArgs(['--port=4000', '--data-dir=/tmp/x']);
  assert.equal(options.port, 4000);
  assert.equal(options.dataDir, '/tmp/x');
});

test('--public-dir 缺少路径时抛出中文错误', () => {
  assert.throws(() => parseArgs(['--public-dir']), /--public-dir/);
});

test('非法端口抛出中文错误', () => {
  assert.throws(() => parseArgs(['--port', 'abc']), /--port/);
  assert.throws(() => parseArgs(['--port', '70000']), /--port/);
});
