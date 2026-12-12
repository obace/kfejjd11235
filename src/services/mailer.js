const crypto = require('crypto');
const nodemailer = require('nodemailer');
const db = require('./database');
const logger = require('./logger');
const { decrypt } = require('../utils/crypto');
const { isValidEmail } = require('../utils/validators');

const DEFAULT_FROM_NAME = 'CD.SD 安全中心';

let _cachedKey = '';
let _cachedTransporter = null;

function toBool(v, fallback = false) {
  if (v === 'true') return true;
  if (v === 'false') return false;
  return fallback;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textToSimpleHtml(text) {
  const raw = String(text || '').trim();
  if (!raw) return undefined;
  const paragraphs = raw
    .split(/\n{2,}/)
    .map((block) => `<p style="margin:0 0 12px;font-size:14px;color:#374151;line-height:1.6;">${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:20px auto;padding:24px;border:1px solid #e5e7eb;border-radius:8px;color:#111827;">${paragraphs}</div>`;
}

function getConfig() {
  const rawPort = db.getSetting('smtp_port');
  const parsedPort = parseInt(rawPort || '587', 10);
  const cfg = {
    enabled: toBool(db.getSetting('smtp_enabled'), false),
    host: (db.getSetting('smtp_host') || '').trim(),
    port: Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 587,
    secure: toBool(db.getSetting('smtp_secure'), false),
    user: (db.getSetting('smtp_user') || '').trim(),
    pass: decrypt(db.getSetting('smtp_pass')) || '',
    fromName: (db.getSetting('smtp_from_name') || DEFAULT_FROM_NAME).trim() || DEFAULT_FROM_NAME,
    fromEmail: (db.getSetting('smtp_from_email') || '').trim(),
  };
  return cfg;
}

function buildCacheKey(cfg) {
  return [
    cfg.enabled ? '1' : '0',
    cfg.host,
    cfg.port,
    cfg.secure ? '1' : '0',
    cfg.user,
    cfg.pass,
    cfg.fromEmail,
    cfg.fromName,
  ].join('|');
}

function getTransporter() {
  const cfg = getConfig();
  if (!cfg.enabled) return null;
  if (!cfg.host || !cfg.user || !cfg.pass) return null;

  const key = buildCacheKey(cfg);
  if (_cachedTransporter && _cachedKey === key) return _cachedTransporter;

  if (_cachedTransporter) {
    _cachedTransporter.close();
  }
  _cachedKey = key;
  // 用发件域名作为 EHLO 标识，避免使用默认的机器 hostname（可能是 localhost）
  const fromDomain = (cfg.fromEmail || cfg.user || '').split('@')[1] || cfg.host;
  _cachedTransporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
    name: fromDomain,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000,
  });
  return _cachedTransporter;
}

function resolveFromAddress(cfg) {
  return (cfg.fromEmail || cfg.user || '').trim();
}

function resolveFromObject(cfg) {
  const address = resolveFromAddress(cfg);
  if (!address) return '';
  return cfg.fromName ? { name: cfg.fromName, address } : address;
}

function resolveFrom(cfg) {
  const address = resolveFromAddress(cfg);
  if (!address) return '';
  return cfg.fromName ? `${cfg.fromName} <${address}>` : address;
}

function buildMessageId(fromAddress) {
  const domain = String(fromAddress || '').split('@')[1] || '';
  if (!domain) return undefined;
  return `<${crypto.randomUUID()}@${domain}>`;
}

async function verifyConnection() {
  const cfg = getConfig();
  const transporter = getTransporter();
  if (!transporter) {
    throw new Error('SMTP 未启用或配置不完整');
  }
  await transporter.verify();
  return { ok: true, from: resolveFrom(cfg) };
}

async function sendMail({ to, subject, text, html, replyTo, headers = {} }) {
  const cfg = getConfig();
  const transporter = getTransporter();
  if (!transporter) {
    logger.debug('SMTP 未启用或配置不完整，跳过邮件发送');
    return { skipped: true };
  }
  const fromAddress = resolveFromAddress(cfg);
  if (!fromAddress) {
    throw new Error('SMTP 发件人未配置');
  }
  if (!isValidEmail(fromAddress)) {
    throw new Error('SMTP 发件邮箱格式不合法');
  }
  const recipient = String(to || '').trim();
  if (!isValidEmail(recipient)) {
    throw new Error('收件邮箱格式不合法');
  }

  const from = resolveFromObject(cfg);
  const messageId = buildMessageId(fromAddress);
  const resolvedReplyTo = String(replyTo || fromAddress).trim();
  const resolvedText = String(text || '');
  const resolvedHtml = html ? String(html) : textToSimpleHtml(resolvedText);

  return transporter.sendMail({
    from,
    to: recipient,
    replyTo: resolvedReplyTo,
    messageId,
    subject: String(subject || '').trim(),
    text: resolvedText,
    html: resolvedHtml,
    headers: { ...headers },
  });
}

module.exports = {
  DEFAULT_FROM_NAME,
  escapeHtml,
  getConfig,
  verifyConnection,
  sendMail,
  buildCacheKey,
  resolveFromAddress,
  resolveFromObject,
  buildMessageId,
  textToSimpleHtml,
};
