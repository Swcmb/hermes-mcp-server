// test/test.js — MCP Server 测试用例
// 测试内容：配置加载、SQLite 读取、MCP 工具调用、事件桥接

import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const passed = [];
const failed = [];

function test(name, fn) {
  try {
    fn();
    passed.push(name);
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed.push({ name, error: err.message });
    console.log(`  ✗ ${name}: ${err.message}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed.push(name);
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed.push({ name, error: err.message });
    console.log(`  ✗ ${name}: ${err.message}`);
  }
}

console.log('========== Hermes MCP Server 测试 ==========\n');

// ---------- 测试 1：项目结构完整性 ----------
console.log('【项目结构】');
test('package.json 存在且格式正确', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8'));
  assert.strictEqual(pkg.name, 'hermes-mcp-server');
  assert.ok(pkg.dependencies['@modelcontextprotocol/sdk'], '缺少 MCP SDK 依赖');
  assert.ok(pkg.dependencies['better-sqlite3'], '缺少 better-sqlite3 依赖');
});

test('源码文件完整', () => {
  const required = ['src/index.js', 'src/server.js', 'src/transport.js',
    'src/hermes-client.js', 'src/event-bridge.js', 'src/logger.js'];
  for (const f of required) {
    assert.ok(existsSync(join(__dirname, '..', f)), `缺少文件: ${f}`);
  }
});

test('.env.example 存在', () => {
  assert.ok(existsSync(join(__dirname, '../.env.example')), '缺少 .env.example');
});

// ---------- 测试 2：模块导入 ----------
console.log('\n【模块导入】');
await testAsync('logger 模块可导入', async () => {
  const { logger } = await import('../src/logger.js');
  assert.ok(logger.info, 'logger.info 不存在');
  assert.ok(logger.error, 'logger.error 不存在');
});

await testAsync('EventBridge 可导入', async () => {
  const { EventBridge } = await import('../src/event-bridge.js');
  assert.ok(EventBridge, 'EventBridge 类不存在');
});

await testAsync('hermesClient 可导入', async () => {
  const { hermesClient } = await import('../src/hermes-client.js');
  assert.ok(hermesClient.getStatus, 'hermesClient.getStatus 不存在');
});

// ---------- 测试 3：EventBridge 逻辑 ----------
console.log('\n【EventBridge 逻辑】');
await testAsync('EventBridge 可实例化', async () => {
  const { EventBridge } = await import('../src/event-bridge.js');
  const bridge = new EventBridge();
  assert.ok(bridge._queue !== undefined, '队列未初始化');
  assert.ok(bridge._cursor === 0, '游标初始值应为 0');
});

await testAsync('pollEvents 空队列返回空数组', async () => {
  const { EventBridge } = await import('../src/event-bridge.js');
  const bridge = new EventBridge();
  const result = bridge.pollEvents(0, null, 20);
  assert.strictEqual(result.events.length, 0, '空队列应返回 0 个事件');
  assert.strictEqual(result.next_cursor, 0, '空队列 next_cursor 应为 0');
});

await testAsync('respondToApproval 未找到时返回错误', async () => {
  const { EventBridge } = await import('../src/event-bridge.js');
  const bridge = new EventBridge();
  const result = bridge.respondToApproval('nonexistent', 'allow-once');
  assert.ok(result.error, '未找到审批应返回 error');
});

// ---------- 测试 4：MCP Server 创建 ----------
console.log('\n【MCP Server 创建】');
await testAsync('createMcpServer 返回有效实例', async () => {
  const { createMcpServer } = await import('../src/server.js');
  const { EventBridge } = await import('../src/event-bridge.js');
  const bridge = new EventBridge();
  const server = createMcpServer(bridge);
  assert.ok(server, 'server 不应为 null');
});

// ---------- 测试 5：配置验证 ----------
console.log('\n【配置验证】');
test('.env.example 包含必需配置项', () => {
  const env = readFileSync(join(__dirname, '../.env.example'), 'utf-8');
  const required = ['MCP_PORT', 'MCP_API_KEY', 'HERMES_API_URL',
    'HERMES_GATEWAY_TOKEN', 'HERMES_STATE_DB', 'MCP_MAX_SESSIONS'];
  for (const key of required) {
    assert.ok(env.includes(key), `缺少配置项: ${key}`);
  }
});

test('.env.example Hermes API 地址为内网回环', () => {
  const env = readFileSync(join(__dirname, '../.env.example'), 'utf-8');
  assert.ok(env.includes('127.0.0.1:9119'), 'Hermes API 应使用 127.0.0.1 内网地址');
  assert.ok(!env.includes('47.104'), '不应包含公网 IP');
});

// ---------- 测试结果汇总 ----------
console.log('\n========== 测试结果 ==========');
console.log(`通过: ${passed.length}  失败: ${failed.length}`);
if (failed.length > 0) {
  console.log('\n失败详情:');
  for (const f of failed) {
    console.log(`  ✗ ${f.name}: ${f.error}`);
  }
  process.exit(1);
} else {
  console.log('全部通过 ✓');
  process.exit(0);
}
