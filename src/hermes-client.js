// src/hermes-client.js — Hermes HTTP API 客户端
// 职责：通过内网回环与 Hermes Dashboard/API 通信，认证使用 Gateway Token
// 设计：所有请求走 127.0.0.1:9119（内网），不经过公网

import { logger } from './logger.js';

const HERMES_API_URL = process.env.HERMES_API_URL || 'http://127.0.0.1:9119';
const HERMES_GATEWAY_TOKEN = process.env.HERMES_GATEWAY_TOKEN || '';
const REQUEST_TIMEOUT_MS = 10000;

// 内部缓存（减少重复请求）
const cache = new Map();
const CACHE_TTL_MS = 60000; // 60 秒缓存

// 带超时的 fetch 请求
async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Hermes-Gateway-Token': HERMES_GATEWAY_TOKEN,
        ...options.headers,
      },
    });
    return response;
  } finally {
    clearTimeout(timer);
  }
}

// 带缓存的 GET 请求
async function cachedGet(path) {
  const now = Date.now();
  const cached = cache.get(path);
  if (cached && now - cached.timestamp < CACHE_TTL_MS) {
    logger.debug('缓存命中: %s', path);
    return cached.data;
  }

  const url = `${HERMES_API_URL}${path}`;
  logger.debug('GET %s', url);
  const response = await fetchWithTimeout(url);
  if (!response.ok) {
    throw new Error(`Hermes API ${path} 返回 ${response.status}`);
  }
  const data = await response.json();
  cache.set(path, { data, timestamp: now });
  return data;
}

// Hermes API 客户端
export const hermesClient = {
  // 获取 Hermes 运行状态（免鉴权端点）
  async getStatus() {
    return cachedGet('/api/status');
  },

  // 获取系统统计信息（需鉴权）
  async getSystemStats() {
    const url = `${HERMES_API_URL}/api/system/stats`;
    const response = await fetchWithTimeout(url);
    if (!response.ok) throw new Error(`系统统计返回 ${response.status}`);
    return response.json();
  },

  // 发送消息到平台（通过 Hermes API）
  async sendMessage(target, message) {
    const url = `${HERMES_API_URL}/api/chat/send`;
    const response = await fetchWithTimeout(url, {
      method: 'POST',
      body: JSON.stringify({ target, message }),
    });
    if (!response.ok) {
      const error = await response.text();
      throw new Error(`发送消息失败: ${response.status} ${error}`);
    }
    return response.json();
  },

  // 响应审批请求
  async respondToApproval(approvalId, decision) {
    const url = `${HERMES_API_URL}/api/approvals/respond`;
    const response = await fetchWithTimeout(url, {
      method: 'POST',
      body: JSON.stringify({ approval_id: approvalId, decision }),
    });
    if (!response.ok) throw new Error(`审批响应失败: ${response.status}`);
    return response.json();
  },

  // 获取文件内容
  async fetchAttachment(filePath) {
    const url = `${HERMES_API_URL}/api/files/download?path=${encodeURIComponent(filePath)}`;
    const response = await fetchWithTimeout(url);
    if (!response.ok) throw new Error(`获取附件失败: ${response.status}`);
    return response.arrayBuffer();
  },

  // 清除缓存
  clearCache() {
    cache.clear();
  },
};
