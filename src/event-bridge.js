// src/event-bridge.js — Hermes 事件桥接器
// 职责：轮询 state.db 检测新消息/事件，维护内存事件队列，支持 SSE 主动推送
// 设计参考：Hermes mcp_serve.py 的 EventBridge 类，使用 mtime 短路优化

import Database from 'better-sqlite3';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from './logger.js';

const HERMES_HOME = process.env.HERMES_HOME || '/home/admin/.hermes';
const STATE_DB_PATH = process.env.HERMES_STATE_DB || join(HERMES_HOME, 'state.db');
const CHANNEL_DIR_PATH = process.env.HERMES_CHANNEL_DIR || join(HERMES_HOME, 'channel_directory.json');
const POLL_INTERVAL_MS = parseInt(process.env.MCP_POLL_INTERVAL_MS || '200', 10);
const QUEUE_LIMIT = 500;
const EVENT_CONTENT_LIMIT = 500; // 事件内容截断长度

// SSE 订阅者回调集合（用于主动推送）
const subscribers = new Set();

// 注册 SSE 推送回调
export function subscribe(callback) {
  subscribers.add(callback);
  logger.debug('SSE 订阅者已注册，当前总数: %d', subscribers.size);
  return () => {
    subscribers.delete(callback);
    logger.debug('SSE 订阅者已注销，当前总数: %d', subscribers.size);
  };
}

// 通知所有 SSE 订阅者
function notifySubscribers(event) {
  for (const callback of subscribers) {
    try {
      callback(event);
    } catch (err) {
      logger.debug('SSE 推送失败: %s', err.message);
    }
  }
}

// 事件队列项
class QueueEvent {
  constructor(type, sessionKey, data) {
    this.cursor = 0;
    this.type = type;
    this.sessionKey = sessionKey || '';
    this.data = data || {};
  }
}

// EventBridge 类
export class EventBridge {
  constructor() {
    this._queue = [];
    this._cursor = 0;
    this._running = false;
    this._lastPollTimestamps = new Map(); // sessionKey -> 最新时间戳
    this._pendingApprovals = new Map();
    this._stateDbMtime = 0.0;
    this._cachedSessionsIndex = null;
    this._db = null;
    this._pollTimer = null;
  }

  // 启动轮询
  start() {
    if (this._running) return;
    this._running = true;

    // 打开 SQLite 数据库（只读模式）
    try {
      this._db = new Database(STATE_DB_PATH, { readonly: true, fileMustExist: true });
      this._db.pragma('journal_mode = WAL');
      logger.info('已连接 state.db: %s', STATE_DB_PATH);
    } catch (err) {
      logger.error('无法打开 state.db: %s', err.message);
      this._running = false;
      return;
    }

    // 启动轮询定时器
    this._pollTimer = setInterval(() => this._pollOnce(), POLL_INTERVAL_MS);
    logger.debug('EventBridge 轮询已启动，间隔: %dms', POLL_INTERVAL_MS);
  }

  // 停止轮询
  stop() {
    this._running = false;
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._db) {
      this._db.close();
      this._db = null;
    }
    logger.debug('EventBridge 已停止');
  }

  // 轮询新事件
  pollEvents(afterCursor = 0, sessionKey = null, limit = 20) {
    const events = this._queue
      .filter(e => e.cursor > afterCursor && (!sessionKey || e.sessionKey === sessionKey))
      .slice(0, limit);
    const nextCursor = events.length > 0 ? events[events.length - 1].cursor : afterCursor;
    return {
      events: events.map(e => ({
        cursor: e.cursor,
        type: e.type,
        session_key: e.sessionKey,
        ...e.data,
      })),
      next_cursor: nextCursor,
    };
  }

  // 等待事件（长轮询，阻塞直到有事件或超时）
  waitForEvent(afterCursor = 0, sessionKey = null, timeoutMs = 30000) {
    return new Promise(resolve => {
      const startTime = Date.now();

      const check = () => {
        const events = this._queue
          .filter(e => e.cursor > afterCursor && (!sessionKey || e.sessionKey === sessionKey));

        if (events.length > 0) {
          const event = events[0];
          resolve({
            cursor: event.cursor,
            type: event.type,
            session_key: event.sessionKey,
            ...event.data,
          });
          return;
        }

        if (Date.now() - startTime >= timeoutMs) {
          resolve(null);
          return;
        }

        setTimeout(check, Math.min(POLL_INTERVAL_MS, 1000));
      };

      check();
    });
  }

  // 列出待审批请求
  listPendingApprovals() {
    return Array.from(this._pendingApprovals.values()).sort((a, b) =>
      (a.created_at || '').localeCompare(b.created_at || '')
    );
  }

  // 响应审批
  respondToApproval(approvalId, decision) {
    const approval = this._pendingApprovals.get(approvalId);
    if (!approval) {
      return { error: `Approval not found: ${approvalId}` };
    }
    this._pendingApprovals.delete(approvalId);
    this._enqueue('approval_resolved', approval.session_key || '', {
      approval_id: approvalId,
      decision,
    });
    return { resolved: true, approval_id: approvalId, decision };
  }

  // 内部：入队事件
  _enqueue(type, sessionKey, data) {
    this._cursor++;
    const event = new QueueEvent(type, sessionKey, data);
    event.cursor = this._cursor;
    this._queue.push(event);

    // 队列限长
    while (this._queue.length > QUEUE_LIMIT) {
      this._queue.shift();
    }

    // 推送给 SSE 订阅者
    notifySubscribers({
      cursor: event.cursor,
      type: event.type,
      session_key: event.sessionKey,
      ...event.data,
    });
  }

  // 内部：执行一次轮询
  _pollOnce() {
    try {
      // mtime 短路优化：state.db 未变化则跳过
      if (!existsSync(STATE_DB_PATH)) return;
      const mtime = statSync(STATE_DB_PATH).mtimeMs;
      if (mtime === this._stateDbMtime) return; // 无变化

      this._stateDbMtime = mtime;
      this._cachedSessionsIndex = this._loadSessionsIndex();
      const entries = this._cachedSessionsIndex;

      // 遍历会话，检测新消息
      for (const [sessionKey, entry] of Object.entries(entries)) {
        const sessionId = entry.session_id;
        if (!sessionId) continue;

        const lastSeen = this._lastPollTimestamps.get(sessionKey) || 0;

        // 查询该会话的消息
        const messages = this._db.prepare(
          'SELECT id, role, content, timestamp FROM messages WHERE session_id = ? AND role IN (?, ?) ORDER BY timestamp ASC'
        ).all(sessionId, 'user', 'assistant');

        if (!messages || messages.length === 0) continue;

        // 提取时间戳数值
        const toTs = (ts) => {
          if (typeof ts === 'number') return ts;
          if (typeof ts === 'string' && ts) {
            const n = parseFloat(ts);
            if (!isNaN(n)) return n;
          }
          return 0;
        };

        // 检测新消息
        const newMessages = messages.filter(msg => toTs(msg.timestamp) > lastSeen);
        for (const msg of newMessages) {
          let content = msg.content || '';
          // 尝试解析 JSON 格式的 content
          try {
            const parsed = JSON.parse(content);
            if (parsed.text) content = parsed.text;
          } catch { /* 非 JSON，直接使用原始文本 */ }

          if (content) {
            this._enqueue('message', sessionKey, {
              role: msg.role,
              content: content.substring(0, EVENT_CONTENT_LIMIT),
              timestamp: String(msg.timestamp || ''),
              message_id: String(msg.id || ''),
            });
          }
        }

        // 更新最新时间戳
        const allTs = messages.map(m => toTs(m.timestamp));
        if (allTs.length > 0) {
          const latest = Math.max(...allTs);
          if (latest > lastSeen) {
            this._lastPollTimestamps.set(sessionKey, latest);
          }
        }
      }
    } catch (err) {
      logger.debug('EventBridge 轮询错误: %s', err.message);
    }
  }

  // 加载会话索引（从 state.db 查询 sessions 表）
  _loadSessionsIndex() {
    if (!this._db) return {};

    try {
      const rows = this._db.prepare(
        `SELECT id, source, session_key, chat_id, chat_type, thread_id,
                display_name, model, started_at, ended_at, message_count,
                input_tokens, output_tokens, archived
         FROM sessions WHERE archived = 0 ORDER BY started_at DESC LIMIT 200`
      ).all();

      const entries = {};
      for (const row of rows) {
        const key = row.session_key || row.id;
        entries[key] = {
          session_id: row.id,
          session_key: row.session_key,
          platform: row.source,
          chat_type: row.chat_type,
          display_name: row.display_name || '',
          chat_id: row.chat_id || '',
          thread_id: row.thread_id,
          updated_at: String(row.started_at || ''),
          created_at: String(row.started_at || ''),
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          total_tokens: (row.input_tokens || 0) + (row.output_tokens || 0),
          origin: {
            platform: row.source,
            chat_id: row.chat_id || '',
            chat_name: row.display_name || '',
            chat_type: row.chat_type || '',
          },
        };
      }
      return entries;
    } catch (err) {
      logger.debug('加载会话索引失败: %s', err.message);
      return {};
    }
  }

  // 获取会话索引（供工具调用使用）
  getSessionsIndex() {
    if (this._cachedSessionsIndex) return this._cachedSessionsIndex;
    this._cachedSessionsIndex = this._loadSessionsIndex();
    return this._cachedSessionsIndex;
  }

  // 获取数据库连接（供工具调用使用）
  getDb() {
    return this._db;
  }

  // 加载频道目录
  loadChannelDirectory() {
    try {
      if (!existsSync(CHANNEL_DIR_PATH)) return null;
      const content = readFileSync(CHANNEL_DIR_PATH, 'utf-8');
      return JSON.parse(content);
    } catch (err) {
      logger.debug('加载频道目录失败: %s', err.message);
      return null;
    }
  }
}
