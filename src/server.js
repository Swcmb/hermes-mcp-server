// src/server.js — MCP Server 实例与工具注册
// 职责：创建 McpServer 实例，注册 10 个工具、3 个资源、2 个提示词
// 工具对齐 Hermes mcp_serve.py 的接口定义

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { hermesClient } from './hermes-client.js';
import { logger } from './logger.js';

// 创建 MCP Server 实例并注册所有能力
export function createMcpServer(eventBridge) {
  const server = new McpServer({
    name: 'hermes-mcp-server',
    version: '1.0.0',
  }, {
    instructions: 'Hermes Agent 消息桥接器。通过这些工具与跨平台会话交互（Telegram、Discord、Slack、WhatsApp、QQ 等）。',
  });

  // ========== 工具注册 ==========

  // 1. conversations_list — 列出所有会话
  server.tool(
    'conversations_list',
    '列出所有活跃的消息会话，支持按平台和关键词过滤',
    {
      platform: z.string().optional().describe('过滤平台名称（如 telegram、discord、qqbot）'),
      limit: z.number().int().min(1).max(200).default(50).describe('返回数量上限'),
      search: z.string().optional().describe('搜索关键词（匹配会话名称）'),
    },
    async ({ platform, limit, search }) => {
      try {
        const entries = eventBridge.getSessionsIndex();
        const conversations = [];

        for (const [key, entry] of Object.entries(entries)) {
          const entryPlatform = entry.platform || entry.origin?.platform || '';

          // 平台过滤
          if (platform && entryPlatform.toLowerCase() !== platform.toLowerCase()) continue;

          const displayName = entry.display_name || '';
          const chatName = entry.origin?.chat_name || '';

          // 搜索过滤
          if (search) {
            const s = search.toLowerCase();
            if (!displayName.toLowerCase().includes(s) &&
                !chatName.toLowerCase().includes(s) &&
                !key.toLowerCase().includes(s)) continue;
          }

          conversations.push({
            session_key: key,
            session_id: entry.session_id || '',
            platform: entryPlatform,
            chat_type: entry.chat_type || entry.origin?.chat_type || '',
            display_name: displayName,
            chat_name: chatName,
            user_name: entry.origin?.user_name || '',
            updated_at: entry.updated_at || '',
          });
        }

        conversations.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
        const result = conversations.slice(0, limit);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ count: result.length, conversations: result }, null, 2),
          }],
        };
      } catch (err) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }
  );

  // 2. conversation_get — 获取会话详情
  server.tool(
    'conversation_get',
    '按 session_key 获取单个会话的详细信息',
    {
      session_key: z.string().describe('会话标识符'),
    },
    async ({ session_key }) => {
      try {
        const entries = eventBridge.getSessionsIndex();
        const entry = entries[session_key];
        if (!entry) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `Conversation not found: ${session_key}` }) }] };
        }

        const origin = entry.origin || {};
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              session_key,
              session_id: entry.session_id || '',
              platform: entry.platform || origin.platform || '',
              chat_type: entry.chat_type || origin.chat_type || '',
              display_name: entry.display_name || '',
              user_name: origin.user_name || '',
              chat_name: origin.chat_name || '',
              chat_id: origin.chat_id || '',
              thread_id: origin.thread_id || null,
              updated_at: entry.updated_at || '',
              created_at: entry.created_at || '',
              input_tokens: entry.input_tokens || 0,
              output_tokens: entry.output_tokens || 0,
              total_tokens: (entry.input_tokens || 0) + (entry.output_tokens || 0),
            }, null, 2),
          }],
        };
      } catch (err) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }
  );

  // 3. messages_read — 读取消息历史
  server.tool(
    'messages_read',
    '读取指定会话的最近消息',
    {
      session_key: z.string().describe('会话标识符'),
      limit: z.number().int().min(1).max(200).default(50).describe('返回消息数量上限'),
    },
    async ({ session_key, limit }) => {
      try {
        const entries = eventBridge.getSessionsIndex();
        const entry = entries[session_key];
        if (!entry) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `Conversation not found: ${session_key}` }) }] };
        }

        const sessionId = entry.session_id;
        if (!sessionId) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'No session ID for this conversation' }) }] };
        }

        const db = eventBridge.getDb();
        if (!db) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Session database unavailable' }) }] };
        }

        const messages = db.prepare(
          'SELECT id, role, content, timestamp FROM messages WHERE session_id = ? AND role IN (?, ?) AND active = 1 ORDER BY timestamp ASC'
        ).all(sessionId, 'user', 'assistant');

        const filtered = [];
        for (const msg of messages) {
          let content = msg.content || '';
          // 尝试解析 JSON 格式的 content
          try {
            const parsed = JSON.parse(content);
            if (parsed.text) content = parsed.text;
          } catch { /* 非 JSON，使用原始文本 */ }

          if (content) {
            filtered.push({
              id: String(msg.id || ''),
              role: msg.role,
              content: content.substring(0, 2000),
              timestamp: String(msg.timestamp || ''),
            });
          }
        }

        const result = filtered.slice(-limit);

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              session_key,
              count: result.length,
              total_in_session: filtered.length,
              messages: result,
            }, null, 2),
          }],
        };
      } catch (err) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }
  );

  // 4. attachments_fetch — 获取附件
  server.tool(
    'attachments_fetch',
    '获取指定消息的非文本附件（图片、文件等）',
    {
      session_key: z.string().describe('会话标识符'),
      message_id: z.string().describe('消息 ID'),
    },
    async ({ session_key, message_id }) => {
      try {
        const entries = eventBridge.getSessionsIndex();
        const entry = entries[session_key];
        if (!entry) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `Conversation not found: ${session_key}` }) }] };
        }

        const db = eventBridge.getDb();
        if (!db) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Database unavailable' }) }] };
        }

        // 查询消息中的工具调用（可能包含附件信息）
        const msg = db.prepare(
          'SELECT id, role, content, tool_calls, tool_name FROM messages WHERE id = ? AND session_id = ?'
        ).get(parseInt(message_id), entry.session_id);

        if (!msg) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `Message not found: ${message_id}` }) }] };
        }

        const attachments = [];
        // 检查 tool_calls 中是否有附件
        if (msg.tool_calls) {
          try {
            const calls = JSON.parse(msg.tool_calls);
            for (const call of Array.isArray(calls) ? calls : [calls]) {
              if (call.image || call.file || call.attachment) {
                attachments.push({ type: 'tool_attachment', data: call });
              }
            }
          } catch { /* 非 JSON */ }
        }

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              session_key,
              message_id,
              count: attachments.length,
              attachments,
            }, null, 2),
          }],
        };
      } catch (err) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }
  );

  // 5. events_poll — 轮询新事件
  server.tool(
    'events_poll',
    '轮询指定游标之后的新事件（消息、审批请求等）',
    {
      after_cursor: z.number().int().min(0).default(0).describe('游标位置（从 0 开始）'),
      session_key: z.string().optional().describe('过滤特定会话'),
      limit: z.number().int().min(1).max(200).default(20).describe('返回事件数量上限'),
    },
    async ({ after_cursor, session_key, limit }) => {
      const result = eventBridge.pollEvents(after_cursor, session_key, limit);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // 6. events_wait — 等待事件（长轮询）
  server.tool(
    'events_wait',
    '阻塞等待下一个事件（长轮询，超时返回空）',
    {
      after_cursor: z.number().int().min(0).default(0).describe('游标位置'),
      session_key: z.string().optional().describe('过滤特定会话'),
      timeout_ms: z.number().int().min(0).max(300000).default(30000).describe('超时时间（毫秒）'),
    },
    async ({ after_cursor, session_key, timeout_ms }) => {
      const event = await eventBridge.waitForEvent(after_cursor, session_key, timeout_ms);
      if (event) {
        return { content: [{ type: 'text', text: JSON.stringify({ event }, null, 2) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ event: null, reason: 'timeout' }, null, 2) }] };
    }
  );

  // 7. messages_send — 发送消息
  server.tool(
    'messages_send',
    '向平台会话发送消息。target 格式为 "platform:chat_id"',
    {
      target: z.string().describe('目标地址，格式 "platform:chat_id"（如 qqbot:AC6557CF43ED1A86EA5C1A17C72B5B6D）'),
      message: z.string().describe('消息内容'),
    },
    async ({ target, message }) => {
      if (!target || !message) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: 'Both target and message are required' }) }] };
      }

      try {
        // 尝试通过 Hermes API 发送
        const result = await hermesClient.sendMessage(target, message);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        // API 发送失败时提供明确错误
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Send failed: ${err.message}` }) }] };
      }
    }
  );

  // 8. channels_list — 列出可用频道
  server.tool(
    'channels_list',
    '列出所有可发送消息的频道和目标',
    {
      platform: z.string().optional().describe('过滤特定平台'),
    },
    async ({ platform }) => {
      const directory = eventBridge.loadChannelDirectory();

      if (!directory) {
        // 回退：从会话索引中提取
        const entries = eventBridge.getSessionsIndex();
        const targets = [];
        const seen = new Set();

        for (const [key, entry] of Object.entries(entries)) {
          const p = entry.platform || entry.origin?.platform || '';
          const chatId = entry.origin?.chat_id || '';
          if (!p || !chatId) continue;
          if (platform && p.toLowerCase() !== platform.toLowerCase()) continue;

          const targetStr = `${p}:${chatId}`;
          if (seen.has(targetStr)) continue;
          seen.add(targetStr);

          targets.push({
            target: targetStr,
            platform: p,
            name: entry.display_name || entry.origin?.chat_name || '',
            chat_type: entry.chat_type || entry.origin?.chat_type || '',
          });
        }

        return { content: [{ type: 'text', text: JSON.stringify({ count: targets.length, channels: targets }, null, 2) }] };
      }

      // 使用 channel_directory.json
      const channels = [];
      for (const [plat, entriesList] of Object.entries(directory.platforms || {})) {
        if (platform && plat.toLowerCase() !== platform.toLowerCase()) continue;
        if (!Array.isArray(entriesList)) continue;

        for (const ch of entriesList) {
          if (!ch || typeof ch !== 'object') continue;
          const chatId = ch.id || ch.chat_id || '';
          channels.push({
            target: chatId ? `${plat}:${chatId}` : plat,
            platform: plat,
            name: ch.name || ch.display_name || '',
            chat_type: ch.type || '',
          });
        }
      }

      return { content: [{ type: 'text', text: JSON.stringify({ count: channels.length, channels }, null, 2) }] };
    }
  );

  // 9. permissions_list_open — 列出待审批
  server.tool(
    'permissions_list_open',
    '列出所有待审批的请求',
    {},
    async () => {
      const approvals = eventBridge.listPendingApprovals();
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ count: approvals.length, approvals }, null, 2),
        }],
      };
    }
  );

  // 10. permissions_respond — 响应审批
  server.tool(
    'permissions_respond',
    '响应待审批请求（allow-once / allow-always / deny）',
    {
      id: z.string().describe('审批请求 ID'),
      decision: z.enum(['allow-once', 'allow-always', 'deny']).describe('审批决定'),
    },
    async ({ id, decision }) => {
      const result = eventBridge.respondToApproval(id, decision);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ========== 资源注册 ==========

  // hermes://status — Hermes 运行状态
  server.resource(
    'status',
    'hermes://status',
    { description: 'Hermes Agent 运行状态（版本、gateway 状态、平台连接状态）' },
    async () => {
      try {
        const status = await hermesClient.getStatus();
        return {
          contents: [{
            uri: 'hermes://status',
            mimeType: 'application/json',
            text: JSON.stringify(status, null, 2),
          }],
        };
      } catch (err) {
        return {
          contents: [{
            uri: 'hermes://status',
            mimeType: 'application/json',
            text: JSON.stringify({ error: err.message }),
          }],
        };
      }
    }
  );

  // hermes://channels — 频道列表
  server.resource(
    'channels',
    'hermes://channels',
    { description: '已连接的消息平台频道列表' },
    async () => {
      const directory = eventBridge.loadChannelDirectory();
      return {
        contents: [{
          uri: 'hermes://channels',
          mimeType: 'application/json',
          text: JSON.stringify(directory || { error: 'Channel directory not available' }, null, 2),
        }],
      };
    }
  );

  // hermes://sessions — 会话列表
  server.resource(
    'sessions',
    'hermes://sessions',
    { description: '活跃会话列表' },
    async () => {
      const entries = eventBridge.getSessionsIndex();
      const sessions = Object.entries(entries).map(([key, entry]) => ({
        session_key: key,
        session_id: entry.session_id,
        platform: entry.platform,
        display_name: entry.display_name,
        updated_at: entry.updated_at,
      }));
      return {
        contents: [{
          uri: 'hermes://sessions',
          mimeType: 'application/json',
          text: JSON.stringify({ count: sessions.length, sessions }, null, 2),
        }],
      };
    }
  );

  // ========== 提示词注册 ==========

  server.prompt(
    'summarize-conversations',
    '总结所有活跃会话的最新状态',
    {},
    async () => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: '请使用 conversations_list 工具获取所有活跃会话，然后对每个有最近消息的会话使用 messages_read 读取最近 5 条消息，最后生成一份简洁的会话状态总结报告。',
        },
      }],
    })
  );

  server.prompt(
    'check-health',
    '检查 Hermes 服务健康状态',
    {},
    async () => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: '请使用 hermes://status 资源获取 Hermes 运行状态，检查 gateway 是否正常运行、各平台连接是否正常，然后报告健康状态。',
        },
      }],
    })
  );

  logger.info('MCP Server 已注册: 10 个工具, 3 个资源, 2 个提示词');
  return server;
}
