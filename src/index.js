// src/index.js — MCP Server 入口：启动 Streamable HTTP 服务
// 职责：加载配置、创建 HTTP 服务器、挂载 MCP 传输层

import { createMcpServer } from './server.js';
import { StreamableHttpTransport } from './transport.js';
import { EventBridge } from './event-bridge.js';
import { logger } from './logger.js';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 加载环境变量（从 .env 文件或环境变量读取）
function loadEnv() {
  try {
    const envPath = join(__dirname, '..', '.env');
    if (existsSync(envPath)) {
      const content = readFileSync(envPath, 'utf-8');
      for (const line of content.split('\n')) {
        const match = line.match(/^([A-Z_]+)=(.*)$/);
        if (match && !process.env[match[1]]) {
          process.env[match[1]] = match[2];
        }
      }
    }
  } catch {
    // .env 不存在时忽略，使用环境变量
  }
}

// 启动服务
async function main() {
  loadEnv();

  const port = parseInt(process.env.MCP_PORT || '9120', 10);
  const maxSessions = parseInt(process.env.MCP_MAX_SESSIONS || '5', 10);

  // 创建事件桥接器（轮询 state.db）
  const eventBridge = new EventBridge();
  eventBridge.start();
  logger.info('EventBridge 已启动，轮询间隔: %dms', process.env.MCP_POLL_INTERVAL_MS || 200);

  // 创建 MCP Server 实例
  const mcpServer = createMcpServer(eventBridge);

  // 创建 Streamable HTTP 传输层
  const transport = new StreamableHttpTransport({
    server: mcpServer,
    maxSessions,
    apiKey: process.env.MCP_API_KEY,
  });

  // 启动 HTTP 服务
  await transport.start(port);
  logger.info('Hermes MCP Server 已启动，监听端口: %d', port);
  logger.info('MCP 端点: http://0.0.0.0:%d/mcp', port);

  // 优雅退出
  const shutdown = async () => {
    logger.info('正在关闭服务...');
    eventBridge.stop();
    await transport.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(err => {
  console.error('启动失败:', err);
  process.exit(1);
});
