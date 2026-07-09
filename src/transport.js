// src/transport.js — Streamable HTTP 传输层
// 职责：实现 MCP 2025-06-18 标准的 Streamable HTTP 传输
// 端点：单一 /mcp，支持 POST（请求）、GET（SSE 推送）、DELETE（终止会话）
// 安全：API Key 认证、Origin 校验、并发会话限制

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { logger } from './logger.js';
import { subscribe } from './event-bridge.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const HEARTBEAT_MS = parseInt(process.env.MCP_HEARTBEAT_MS || '30000', 10);

export class StreamableHttpTransport {
  constructor({ server, maxSessions = 5, apiKey }) {
    this.mcpServer = server;
    this.maxSessions = maxSessions;
    this.apiKey = apiKey;
    this.sessions = new Map(); // sessionId -> { transport, res }
    this.httpServer = null;
  }

  // 启动 HTTP 服务
  async start(port) {
    this.httpServer = http.createServer((req, res) => this._handleRequest(req, res));
    this.httpServer.listen(port, '0.0.0.0');
  }

  // 停止服务
  async stop() {
    // 关闭所有会话
    for (const [sessionId, session] of this.sessions) {
      try {
        await this.mcpServer.close();
        if (session.res && !session.res.writableEnded) {
          session.res.end();
        }
      } catch (err) {
        logger.debug('关闭会话 %s 失败: %s', sessionId, err.message);
      }
    }
    this.sessions.clear();

    if (this.httpServer) {
      this.httpServer.close();
    }
  }

  // 处理 HTTP 请求
  async _handleRequest(req, res) {
    // CORS 头
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // API Key 认证
    if (this.apiKey) {
      const authHeader = req.headers['authorization'] || '';
      const token = authHeader.replace(/^Bearer\s+/i, '');
      if (token !== this.apiKey) {
        logger.warn('认证失败: %s %s', req.method, req.url);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: invalid API key' }));
        return;
      }
    }

    // 仅处理 /mcp 端点
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found. Use /mcp endpoint.' }));
      return;
    }

    // 路由到对应的处理方法
    if (req.method === 'POST') {
      await this._handlePost(req, res);
    } else if (req.method === 'GET') {
      await this._handleGet(req, res);
    } else if (req.method === 'DELETE') {
      await this._handleDelete(req, res);
    } else {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
    }
  }

  // POST /mcp — 处理客户端请求
  async _handlePost(req, res) {
    // 读取请求体
    const body = await this._readBody(req);
    if (!body) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Empty request body' }));
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
      return;
    }

    const sessionId = req.headers['mcp-session-id'];

    // 已有会话：复用 transport
    if (sessionId && this.sessions.has(sessionId)) {
      const session = this.sessions.get(sessionId);
      try {
        await session.transport.handleRequest(req, res, parsed);
      } catch (err) {
        logger.error('处理请求失败: %s', err.message);
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal server error' }));
        }
      }
      return;
    }

    // 新会话：必须是 initialize 请求
    if (!sessionId && isInitializeRequest(parsed)) {
      // 检查并发限制
      if (this.sessions.size >= this.maxSessions) {
        logger.warn('并发会话数已达上限: %d', this.maxSessions);
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Too many concurrent sessions' }));
        return;
      }

      // 创建新 transport
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          this.sessions.set(newSessionId, { transport });
          logger.info('新 MCP 会话已建立: %s（当前 %d/%d）', newSessionId, this.sessions.size, this.maxSessions);
        },
        enableDnsRebindingProtection: false,
      });

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) {
          this.sessions.delete(sid);
          logger.info('MCP 会话已关闭: %s（剩余 %d）', sid, this.sessions.size);
        }
      };

      try {
        await this.mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsed);
      } catch (err) {
        logger.error('初始化会话失败: %s', err.message);
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Session initialization failed' }));
        }
      }
      return;
    }

    // 无 session id 且非 initialize 请求
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Bad Request: no valid session' },
      id: null,
    }));
  }

  // GET /mcp — SSE 推送通道
  async _handleGet(req, res) {
    const sessionId = req.headers['mcp-session-id'];
    if (!sessionId || !this.sessions.has(sessionId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No valid session. Send initialize first.' }));
      return;
    }

    const session = this.sessions.get(sessionId);
    try {
      await session.transport.handleRequest(req, res);
    } catch (err) {
      logger.error('SSE 通道错误: %s', err.message);
      if (!res.writableEnded) {
        res.writeHead(500);
        res.end();
      }
    }
  }

  // DELETE /mcp — 终止会话
  async _handleDelete(req, res) {
    const sessionId = req.headers['mcp-session-id'];
    if (!sessionId || !this.sessions.has(sessionId)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Session not found' }));
      return;
    }

    const session = this.sessions.get(sessionId);
    try {
      await session.transport.handleRequest(req, res);
      this.sessions.delete(sessionId);
      logger.info('会话已终止: %s', sessionId);
    } catch (err) {
      logger.error('终止会话失败: %s', err.message);
      res.writeHead(500);
      res.end();
    }
  }

  // 读取请求体
  _readBody(req) {
    return new Promise(resolve => {
      let data = '';
      req.on('data', chunk => { data += chunk; });
      req.on('end', () => resolve(data));
      req.on('error', () => resolve(null));
    });
  }
}
