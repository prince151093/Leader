'use strict';

const fs = require('fs');
const path = require('path');
const { AuditLogEvent, PermissionFlagsBits } = require('discord.js');

const FILE = path.join(__dirname, 'anti-nuke-settings.json');
const DEFAULTS = Object.freeze({
  enabled: false,
  threshold: 3,
  windowSeconds: 10,
  punishment: 'quarantine',
  timeoutSeconds: 86400,
  alertChannelId: '',
  whitelistUserIds: [],
  protectChannelDelete: true,
  protectChannelCreate: true,
  protectRoleDelete: true,
  protectRoleCreate: true,
  protectBan: true,
  protectKick: true,
  protectWebhook: true,
  protectBotAdd: true,
  protectDangerousPermissions: true,
  protectServerUpdate: true,
  protectEmojiDelete: true
});

let store = {};
try { store = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { store = {}; }
if (!store || typeof store !== 'object' || Array.isArray(store)) store = {};
const counters = new Map();
const recentEntries = new Map();
const recentAlerts = new Map();

function sanitize(input = {}) {
  const s = { ...DEFAULTS, ...(input && typeof input === 'object' ? input : {}) };
  s.enabled = s.enabled === true;
  s.threshold = Math.max(2, Math.min(10, Math.floor(Number(s.threshold) || 3)));
  s.windowSeconds = Math.max(3, Math.min(60, Math.floor(Number(s.windowSeconds) || 10)));
  s.timeoutSeconds = [600, 3600, 21600, 86400, 604800].includes(Number(s.timeoutSeconds)) ? Number(s.timeoutSeconds) : 86400;
  s.punishment = ['quarantine', 'kick', 'ban'].includes(s.punishment) ? s.punishment : 'quarantine';
  s.alertChannelId = typeof s.alertChannelId === 'string' && /^\d{17,20}$/.test(s.alertChannelId) ? s.alertChannelId : '';
  s.whitelistUserIds = Array.isArray(s.whitelistUserIds) ? [...new Set(s.whitelistUserIds.filter(x => /^\d{17,20}$/.test(String(x))).map(String))].slice(0, 100) : [];
  for (const key of Object.keys(DEFAULTS)) if (key.startsWith('protect')) s[key] = s[key] !== false;
  return s;
}
function getSettings(guildId) { return sanitize(store[String(guildId)] || {}); }
function saveSettings(guildId, input) {
  const settings = sanitize(input);
  store[String(guildId)] = settings;
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, FILE);
  return settings;
}
function enabledFor(action, s) {
  const map = {
    ChannelDelete: 'protectChannelDelete', ChannelCreate: 'protectChannelCreate',
    RoleDelete: 'protectRoleDelete', RoleCreate: 'protectRoleCreate',
    MemberBanAdd: 'protectBan', MemberKick: 'protectKick',
    WebhookCreate: 'protectWebhook', WebhookUpdate: 'protectWebhook', WebhookDelete: 'protectWebhook',
    BotAdd: 'protectBotAdd', RoleUpdate: 'protectDangerousPermissions',
    GuildUpdate: 'protectServerUpdate', EmojiDelete: 'protectEmojiDelete'
  };
  return map[action] ? s[map[action]] : false;
}
function targetId(entry) {
  return entry.targetId || entry.target?.id || entry.extra?.channel?.id || null;
}
async function sendAlert(guild, settings, text) {
  const now = Date.now();
  const last = recentAlerts.get(guild.id) || 0;
  if (now - last < 2500) return;
  recentAlerts.set(guild.id, now);
  const channel = settings.alertChannelId ? await guild.channels.fetch(settings.alertChannelId).catch(() => null) : null;
  if (channel?.isTextBased() && channel.send) {
    await channel.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
  } else {
    console.warn(`[ANTI-NUKE] ${guild.name} (${guild.id}): ${text.replace(/\n/g, ' | ')}`);
  }
  if (text.includes('ANTI-NUKE TRIGGERED') || text.includes('Unauthorized bot addition')) {
    const owner = await guild.fetchOwner().catch(() => null);
    if (owner) await owner.send({ content: `**${guild.name} security alert**\n${text}`, allowedMentions: { parse: [] } }).catch(() => {});
  }
}

async function handleAuditEntry(entry, client) {
  const guild = entry.guild;
  if (!guild || !client.user || !entry.executorId) return;
  const settings = getSettings(guild.id);
  if (!settings.enabled) return;
  const action = AuditLogEvent[entry.action] || String(entry.action);
  if (!enabledFor(action, settings)) return;
  if (action === 'RoleUpdate' && !(entry.changes || []).some(change => change.key === 'permissions')) return;
  const executorId = entry.executorId;
  if (executorId === client.user.id || executorId === guild.ownerId || settings.whitelistUserIds.includes(executorId)) return;

  const entryKey = `${guild.id}:${entry.id}`;
  if (recentEntries.has(entryKey)) return;
  recentEntries.set(entryKey, Date.now());
  if (recentEntries.size > 3000) {
    const cutoff = Date.now() - 120000;
    for (const [key, time] of recentEntries) if (time < cutoff) recentEntries.delete(key);
  }

  const now = Date.now();
  const key = `${guild.id}:${executorId}`;
  const events = (counters.get(key) || []).filter(t => now - t < settings.windowSeconds * 1000);
  events.push(now);
  counters.set(key, events);
  const actor = await guild.members.fetch(executorId).catch(() => null);
  const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const count = events.length;
  if (count < settings.threshold) {
    await sendAlert(guild, settings, `⚠️ **Anti-Nuke activity detected**\nAction: \`${action}\`\nExecutor: <@${executorId}>\nActivity: ${count}/${settings.threshold} in ${settings.windowSeconds}s`);
    return;
  }

  let result = 'No automatic punishment: actor is unavailable or above LEADER in role hierarchy.';
  if (actor && botMember) {
    if (settings.punishment === 'ban' && botMember.permissions.has(PermissionFlagsBits.BanMembers) && actor.bannable) {
      await actor.ban({ reason: `LEADER Anti-Nuke: ${count} suspicious administrative actions in ${settings.windowSeconds}s` }).then(() => { result = 'Banned'; }).catch(() => {});
    } else if (settings.punishment === 'kick' && botMember.permissions.has(PermissionFlagsBits.KickMembers) && actor.kickable) {
      await actor.kick('LEADER Anti-Nuke: suspicious administrative activity').then(() => { result = 'Kicked'; }).catch(() => {});
    } else if (botMember.permissions.has(PermissionFlagsBits.ModerateMembers) && actor.moderatable) {
      await actor.timeout(settings.timeoutSeconds * 1000, `LEADER Anti-Nuke: ${count} suspicious administrative actions`).then(() => { result = `Quarantined with timeout (${settings.timeoutSeconds}s)`; }).catch(() => {});
    }
  }
  counters.delete(key);
  await sendAlert(guild, settings, `🚨 **ANTI-NUKE TRIGGERED**\nExecutor: <@${executorId}>\nDetected action: \`${action}\`\nThreshold: ${count}/${settings.threshold} in ${settings.windowSeconds}s\nResponse: **${result}**\n\nReview the Discord Audit Log immediately. LEADER cannot undo every destructive action.`);
}

function attach(client) {
  client.on('guildAuditLogEntryCreate', entry => {
    handleAuditEntry(entry, client).catch(error => console.error('[ANTI-NUKE] Audit handler failed:', error));
  });
  client.on('guildMemberAdd', async member => {
    if (!member.user?.bot) return;
    const s = getSettings(member.guild.id);
    if (!s.enabled || !s.protectBotAdd || member.id === client.user?.id) return;
    try {
      const logs = await member.guild.fetchAuditLogs({ type: AuditLogEvent.BotAdd, limit: 5 });
      const row = logs.entries.find(e => e.targetId === member.id && Date.now() - e.createdTimestamp < 15000);
      const executorId = row?.executorId;
      if (!executorId || executorId === member.guild.ownerId || s.whitelistUserIds.includes(executorId)) return;
      const botMember = member.guild.members.me || await member.guild.members.fetchMe().catch(() => null);
      if (botMember?.permissions.has(PermissionFlagsBits.KickMembers) && member.kickable) await member.kick('LEADER Anti-Nuke: unauthorized bot addition').catch(() => {});
      await sendAlert(member.guild, s, `🚨 **Unauthorized bot addition detected**\nAdded bot: <@${member.id}>\nAdded by: <@${executorId}>\nLEADER attempted to remove the bot. Review the audit log.`);
    } catch (error) { console.error('[ANTI-NUKE] Bot-add check failed:', error); }
  });
}

module.exports = { attach, getSettings, saveSettings, sanitize };
