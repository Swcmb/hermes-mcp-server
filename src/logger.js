// src/logger.js — 轻量级日志工具，支持级别过滤
// 避免额外依赖，直接输出到 stderr（不干扰 MCP 的 stdout 通信）

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = LEVELS[process.env.MCP_LOG_LEVEL || 'info'] ?? LEVELS.info;

function formatMsg(level, msg, ...args) {
  const ts = new Date().toISOString();
  const formatted = args.length > 0 ? msg.replace(/%[sdj]/g, () => String(args.shift())) : msg;
  return `[${ts}] [${level.toUpperCase()}] ${formatted}`;
}

export const logger = {
  debug(msg, ...args) {
    if (currentLevel <= LEVELS.debug) process.stderr.write(formatMsg('debug', msg, ...args) + '\n');
  },
  info(msg, ...args) {
    if (currentLevel <= LEVELS.info) process.stderr.write(formatMsg('info', msg, ...args) + '\n');
  },
  warn(msg, ...args) {
    if (currentLevel <= LEVELS.warn) process.stderr.write(formatMsg('warn', msg, ...args) + '\n');
  },
  error(msg, ...args) {
    if (currentLevel <= LEVELS.error) process.stderr.write(formatMsg('error', msg, ...args) + '\n');
  },
};
