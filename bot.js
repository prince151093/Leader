if (process.env.LEADER_SETTINGS_RESTORED !== "1") {
  console.error("Do not run bot.js directly. Start with `npm start` so Supabase settings are restored first.");
  process.exit(1);
}

/* Leader - Discord connection diagnostics enabled */
const giveawayCommand = require("./src/commands/giveaway");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  AttachmentBuilder
} = require("discord.js");

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState
} = require("@discordjs/voice");
try {
  const bundledFfmpeg = require("ffmpeg-static");
  if (bundledFfmpeg) process.env.FFMPEG_PATH = process.env.FFMPEG_PATH || bundledFfmpeg;
} catch (err) {
  console.warn("[VC ANNOUNCEMENT] ffmpeg-static is unavailable; audio playback may require system FFmpeg.");
}
const config = require("./config");
const { persistJsonFile, flushPersistentJson, uploadAudioAsset, downloadAudioAsset } = require("./persistent-json");

const specialWelcome = require("./special-welcome");
const antiNuke = require("./anti-nuke");

const {
  getUser,
  addMessage,
  addVcSeconds,
  settleVcSession,
  setVcJoin,
  clearVcJoin,
  topUsers,
  setInstagram,
  removeInstagram,
  close: closeDb,
  init: initDb
} = require("./db");

const {
  initProgression,
  flushProgression,
  recordMessageActivity,
  recordNewMember,
  startVcSession,
  endVcSession,
  restoreVoiceSessions,
  updatePeakOnline,
  getDayStats,
  getProgressionImages,
  setDailyReportRole,
  setProgressViewChannel,
  getProgressSettings,
  getChatLevelConfig,
  recordChatLevelMessage,
  getChatLevelProfile,
  getChatLevelLeaderboard,
  setChatLevelRoles,
  markDailyReportSent,
  wasDailyReportSent,
  previousDayKey,
  dateKey,
  TIME_ZONE
} = require("./progression");

/* =========================
   CONFIG CHECK
========================= */

if (!config.token) {
  console.error("Missing DISCORD_TOKEN environment variable.");
  process.exit(1);
}
if (!config.clientId) {
  console.error("Missing CLIENT_ID environment variable.");
  process.exit(1);
}

/* =========================
   DASHBOARD CONFIG + API
========================= */

const DASHBOARD_SPAM_FILE = path.join(__dirname, "dashboard-antispam.json");
const DASHBOARD_CONFIG_FILE = path.join(__dirname, "dashboard-config.json");
const DASHBOARD_COMMAND_FILE = path.join(__dirname, "dashboard-command-manager.json");
const DASHBOARD_COMMAND_AUDIT_FILE = path.join(__dirname, "dashboard-command-audit.json");
const DASHBOARD_COMMAND_ANALYTICS_FILE = path.join(__dirname, "dashboard-command-analytics.json");
const DASHBOARD_ROLE_ALIASES_FILE = path.join(__dirname, "dashboard-role-command-aliases.json");
let dashboardRoleAliases = loadJson(DASHBOARD_ROLE_ALIASES_FILE, {});
if (!dashboardRoleAliases || typeof dashboardRoleAliases !== "object" || Array.isArray(dashboardRoleAliases)) dashboardRoleAliases = {};
let dashboardConfig = loadJson(DASHBOARD_CONFIG_FILE, {});
let dashboardCommandSettings = loadJson(DASHBOARD_COMMAND_FILE, {});
let dashboardCommandAudit = loadJson(DASHBOARD_COMMAND_AUDIT_FILE, []);
let dashboardCommandAnalytics = loadJson(DASHBOARD_COMMAND_ANALYTICS_FILE, {});
if (!Array.isArray(dashboardCommandAudit)) dashboardCommandAudit = [];
if (!dashboardCommandAnalytics || typeof dashboardCommandAnalytics !== "object" || Array.isArray(dashboardCommandAnalytics)) dashboardCommandAnalytics = {};
// Migrate the older boolean format while retaining existing root-level policies as global defaults.
if (typeof dashboardCommandSettings.giveaway === "boolean") dashboardCommandSettings.giveaway = { enabled: dashboardCommandSettings.giveaway };
const PREFIX_COMMAND_NAMES = [
  "activity", "addinsta", "afk", "autoroles", "ban", "channellog", "clear", "clearautoroles", "commands", "giverole", "insta", "kick", "listas", "lock", "memberlog", "messagelog", "modalertstatus", "modalerttest", "modpdf", "modlogs", "mute", "progress", "rank", "chatrank", "chatleaderboard", "chatlb", "perks", "purge", "removeas", "removeautorole", "removeinsta", "removemedia", "removerole", "resetalert", "rolelog", "setalerttime", "setas", "setasprogressviewchannel", "setautorole", "setchannellog", "setchatmod", "setdailyreportrole", "setmainchannel", "setmedia", "setmemberlog", "setmessagelog", "setminreqchat", "setminreqvc", "setmodalert", "setmodlogs", "setnick", "setrolelog", "setvcmod", "setvoicelog", "slowmode", "timeout", "unban", "undeveloper", "unlock", "unmute", "untimeout", "unwarn", "voicelog", "warn", "warns", "w", "setspecialwelcomechannel"
];
const COMMAND_DEFAULT_DENIAL = "{user}, you don't have permission to use `{command}`.";
const commandCooldowns = new Map();
const commandUsageWindows = new Map();
function getCommandPolicy(name, guildId = "") {
  const guildPolicies = guildId && dashboardCommandSettings[guildId] && typeof dashboardCommandSettings[guildId] === "object" ? dashboardCommandSettings[guildId] : {};
  const raw = guildPolicies[name] && typeof guildPolicies[name] === "object" ? guildPolicies[name] : dashboardCommandSettings[name];
  const policy = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: policy.enabled !== false,
    adminOnly: policy.adminOnly === true,
    allowedRoleIds: Array.isArray(policy.allowedRoleIds) ? policy.allowedRoleIds.filter(x => typeof x === "string").slice(0, 50) : [],
    allowedUserIds: Array.isArray(policy.allowedUserIds) ? policy.allowedUserIds.filter(x => typeof x === "string").slice(0, 50) : [],
    allowedChannelIds: Array.isArray(policy.allowedChannelIds) ? policy.allowedChannelIds.filter(x => typeof x === "string").slice(0, 50) : [],
    cooldownSeconds: Number.isInteger(policy.cooldownSeconds) ? Math.max(0, Math.min(3600, policy.cooldownSeconds)) : 0,
    usageLimitPerHour: Number.isInteger(policy.usageLimitPerHour) ? Math.max(0, Math.min(10000, policy.usageLimitPerHour)) : 0,
    denialMessage: typeof policy.denialMessage === "string" && policy.denialMessage.trim() ? policy.denialMessage.slice(0, 1000) : COMMAND_DEFAULT_DENIAL
  };
}
function sanitizeCommandPolicy(input = {}, previous = {}) {
  const roles = Array.isArray(input.allowedRoleIds) ? input.allowedRoleIds : previous.allowedRoleIds || [];
  const users = Array.isArray(input.allowedUserIds) ? input.allowedUserIds : previous.allowedUserIds || [];
  const channels = Array.isArray(input.allowedChannelIds) ? input.allowedChannelIds : previous.allowedChannelIds || [];
  const cooldown = input.cooldownSeconds === undefined ? previous.cooldownSeconds : Number(input.cooldownSeconds);
  const limit = input.usageLimitPerHour === undefined ? previous.usageLimitPerHour : Number(input.usageLimitPerHour);
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : previous.enabled !== false,
    adminOnly: typeof input.adminOnly === "boolean" ? input.adminOnly : previous.adminOnly === true,
    allowedRoleIds: roles.filter(x => typeof x === "string" && /^\d{17,20}$/.test(x.trim())).map(x => x.trim()).slice(0, 50),
    allowedUserIds: users.filter(x => typeof x === "string" && /^\d{17,20}$/.test(x.trim())).map(x => x.trim()).slice(0, 50),
    allowedChannelIds: channels.filter(x => typeof x === "string" && /^\d{17,20}$/.test(x.trim())).map(x => x.trim()).slice(0, 50),
    cooldownSeconds: Number.isFinite(Number(cooldown)) ? Math.max(0, Math.min(3600, Math.floor(Number(cooldown)))) : 0,
    usageLimitPerHour: Number.isFinite(Number(limit)) ? Math.max(0, Math.min(10000, Math.floor(Number(limit)))) : 0,
    denialMessage: typeof input.denialMessage === "string" ? input.denialMessage.trim().slice(0, 1000) || COMMAND_DEFAULT_DENIAL : previous.denialMessage || COMMAND_DEFAULT_DENIAL
  };
}
function commandCatalog(guildId = "") {
  const names = [{ name: "giveaway", category: "Fun", kind: "slash", description: "Create and manage giveaways" }, ...PREFIX_COMMAND_NAMES.map(name => ({ name, category: /^(ban|kick|mute|timeout|untimeout|unmute|unban|warn|unwarn|warns|lock|unlock|clear|purge|slowmode|giverole|removerole|setnick)$/.test(name) ? "Moderation" : /^(set|remove|clear|autorole|modalert|modlogs|modpdf|commands|activity|progress|listas|setmainchannel|setmedia|removemedia|setas|removeas|setdailyreportrole|setasprogressviewchannel|w|setspecialwelcomechannel)/.test(name) ? "Admin" : "Utility", kind: "prefix", description: `Existing ${name} prefix command` }))];
  return names.map(item => ({ ...item, ...getCommandPolicy(item.name, guildId) }));
}
function recordCommandEvent(guildId, name, status, reason = "") {
  const gid = String(guildId || "global");
  if (!dashboardCommandAnalytics[gid]) dashboardCommandAnalytics[gid] = {};
  if (!dashboardCommandAnalytics[gid][name]) dashboardCommandAnalytics[gid][name] = { total: 0, allowed: 0, blocked: 0, reasons: {}, lastUsed: null };
  const row = dashboardCommandAnalytics[gid][name];
  row.total = (row.total || 0) + 1;
  if (status === "allowed") row.allowed = (row.allowed || 0) + 1;
  else { row.blocked = (row.blocked || 0) + 1; if (reason) row.reasons[reason] = (row.reasons[reason] || 0) + 1; }
  row.lastUsed = new Date().toISOString();
  saveJson(DASHBOARD_COMMAND_ANALYTICS_FILE, dashboardCommandAnalytics);
}
function checkCommandAccess(name, member, userId, permissionBits = null, guildId = "", channelId = "") {
  const policy = getCommandPolicy(name, guildId);
  if (!policy.enabled) return { allowed: false, reason: "disabled", policy, message: `The ${name === "giveaway" ? "/" : "?"}${name} command is currently disabled by the server administrator.` };
  const explicitUser = policy.allowedUserIds.includes(userId);
  const roleIds = member?.roles?.cache ? [...member.roles.cache.keys()] : (Array.isArray(member?.roles) ? member.roles : []);
  if ((policy.allowedRoleIds.length || policy.allowedUserIds.length) && !explicitUser && !policy.allowedRoleIds.some(id => roleIds.includes(id))) return { allowed: false, reason: "permission", policy };
  const perms = permissionBits || member?.permissions;
  if (!explicitUser && policy.adminOnly && !(perms?.has?.(PermissionFlagsBits.Administrator) || perms?.has?.(PermissionFlagsBits.ManageGuild))) return { allowed: false, reason: "permission", policy };
  if (policy.allowedChannelIds.length && !policy.allowedChannelIds.includes(String(channelId))) return { allowed: false, reason: "channel", policy, message: "This command can only be used in the configured channels." };
  const now = Date.now();
  const cooldownKey = `${guildId}:${name}:${userId}`;
  if (policy.cooldownSeconds > 0) {
    const last = commandCooldowns.get(cooldownKey) || 0;
    const waitMs = policy.cooldownSeconds * 1000 - (now - last);
    if (waitMs > 0) return { allowed: false, reason: "cooldown", policy, message: `Please wait ${Math.ceil(waitMs / 1000)} second(s) before using this command again.` };
  }
  if (policy.usageLimitPerHour > 0) {
    const usageKey = `${guildId}:${name}`;
    const recent = (commandUsageWindows.get(usageKey) || []).filter(ts => now - ts < 3600000);
    commandUsageWindows.set(usageKey, recent);
    if (recent.length >= policy.usageLimitPerHour) return { allowed: false, reason: "hourly_limit", policy, message: "This command has reached its configured hourly usage limit." };
    recent.push(now);
    commandUsageWindows.set(usageKey, recent);
  }
  if (policy.cooldownSeconds > 0) commandCooldowns.set(cooldownKey, now);
  return { allowed: true, policy };
}
function formatCommandDenial(message, commandName, user) {
  const template = message || COMMAND_DEFAULT_DENIAL;
  return template.replace(/\{user\}/g, `<@${user.id}>`).replace(/\{username\}/g, user.username || "user").replace(/\{command\}/g, commandName.startsWith("?") || commandName.startsWith("/") ? commandName : `?${commandName}`);
}
const DASHBOARD_API_KEY = String(process.env.DASHBOARD_API_KEY || "");
const VC_ANNOUNCEMENT_FILE = path.join(__dirname, "vc-announcement-config.json");
const VC_ANNOUNCEMENT_AUDIO_DIR = path.join(__dirname, "assets", "vc-announcements");
let vcAnnouncementConfig = loadJson(VC_ANNOUNCEMENT_FILE, {});
const vcAnnouncementQueues = new Map();
function getVcAnnouncementSettings(guildId) {
  const saved = vcAnnouncementConfig[guildId] || {};
  const roleIds = Array.isArray(saved.roleIds) ? saved.roleIds.filter(x => /^\d{17,20}$/.test(String(x))) : [];
  const roleAudios = saved.roleAudios && typeof saved.roleAudios === "object" ? { ...saved.roleAudios } : {};
  // Backward compatibility: copy the old shared audio mapping to selected roles.
  if (saved.audioFile && roleIds.length) {
    for (const roleId of roleIds) {
      if (!roleAudios[roleId]) roleAudios[roleId] = { audioFile: saved.audioFile, audioName: saved.audioName || "Announcement audio" };
    }
  }
  return { enabled: saved.enabled === true, roleIds, roleAudios };
}
function saveVcAnnouncementSettings(guildId, settings) {
  vcAnnouncementConfig[guildId] = settings;
  saveJson(VC_ANNOUNCEMENT_FILE, vcAnnouncementConfig);
}

const DEFAULT_ANTI_SPAM_SETTINGS = Object.freeze({
  enabled: true,
  threshold: 3,
  windowSeconds: 60,
  action: "Warn",
  deleteMessages: false,
  ignoreStaff: true,
  timeoutSeconds: 600,
  warningMessage: "Please avoid sending the same message repeatedly. Further spam may lead to moderation action.",
  exemptRoles: ["Moderator", "Administrator"]
});
let antiSpamStore = loadJson(DASHBOARD_SPAM_FILE, { ...DEFAULT_ANTI_SPAM_SETTINGS });
let antiSpamDefault = { ...DEFAULT_ANTI_SPAM_SETTINGS };
let antiSpamByGuild = {};
if (antiSpamStore && typeof antiSpamStore === "object" && antiSpamStore.guilds && typeof antiSpamStore.guilds === "object") {
  antiSpamDefault = sanitizeAntiSpamSettings(antiSpamStore.default || DEFAULT_ANTI_SPAM_SETTINGS);
  antiSpamByGuild = antiSpamStore.guilds;
} else if (antiSpamStore && typeof antiSpamStore === "object" && Object.prototype.hasOwnProperty.call(antiSpamStore, "threshold")) {
  antiSpamDefault = sanitizeAntiSpamSettings(antiSpamStore);
}

function sanitizeAntiSpamSettings(input = {}) {
  const allowedActions = new Set(["Warn", "Delete + warn", "Timeout", "Delete + timeout"]);
  const threshold = Number(input.threshold);
  const windowSeconds = Number(input.windowSeconds);
  const timeoutSeconds = Number(input.timeoutSeconds);
  return {
    enabled: input.enabled !== false,
    threshold: Number.isFinite(threshold) ? Math.max(2, Math.min(20, Math.floor(threshold))) : DEFAULT_ANTI_SPAM_SETTINGS.threshold,
    windowSeconds: Number.isFinite(windowSeconds) ? Math.max(5, Math.min(600, Math.floor(windowSeconds))) : DEFAULT_ANTI_SPAM_SETTINGS.windowSeconds,
    action: allowedActions.has(input.action) ? input.action : DEFAULT_ANTI_SPAM_SETTINGS.action,
    deleteMessages: input.deleteMessages === true,
    ignoreStaff: input.ignoreStaff !== false,
    timeoutSeconds: [600, 3600, 86400].includes(timeoutSeconds) ? timeoutSeconds : DEFAULT_ANTI_SPAM_SETTINGS.timeoutSeconds,
    warningMessage: typeof input.warningMessage === "string" ? input.warningMessage.slice(0, 1500) : DEFAULT_ANTI_SPAM_SETTINGS.warningMessage,
    exemptRoles: Array.isArray(input.exemptRoles) ? input.exemptRoles.filter(x => typeof x === "string").map(x => x.trim().slice(0, 100)).filter(Boolean).slice(0, 30) : DEFAULT_ANTI_SPAM_SETTINGS.exemptRoles
  };
}
function getAntiSpamSettings(guildId) { return sanitizeAntiSpamSettings(antiSpamByGuild[String(guildId)] || antiSpamDefault); }
function saveAntiSpamSettings(guildId, input) {
  antiSpamByGuild[String(guildId)] = sanitizeAntiSpamSettings(input);
  saveJson(DASHBOARD_SPAM_FILE, { default: antiSpamDefault, guilds: antiSpamByGuild });
  return antiSpamByGuild[String(guildId)];
}
saveJson(DASHBOARD_SPAM_FILE, { default: antiSpamDefault, guilds: antiSpamByGuild });

function isValidDashboardKey(supplied) {
  if (!DASHBOARD_API_KEY || !supplied) return false;
  const a = Buffer.from(String(supplied));
  const b = Buffer.from(DASHBOARD_API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setApiHeaders(res) {
  // Local-file dashboard prototype requires CORS. Keep API key private and use HTTPS in production.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store");
}

function readJsonBody(req, maxBytes = 60000) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); }
      catch { reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 })); }
    });
    req.on("error", reject);
  });
}

/* =========================
   HEALTH SERVER
========================= */

let healthServer = null;
const dashboardApiRateLimits = new Map();

function startHealthServer() {
  const port = Number(process.env.PORT);

  if (!port) return;

  healthServer = http.createServer(async (req, res) => {
    const pathname = String(req.url || "").split("?")[0];
    // Log dashboard API requests without logging secrets or request bodies.
    if (pathname.startsWith("/api/")) {
      console.log(`[DASHBOARD API] ${req.method} ${pathname} origin=${String(req.headers.origin || "none").slice(0, 120)}`);
      if (req.method !== "OPTIONS") {
        const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
        const ip = forwarded || req.socket.remoteAddress || "unknown";
        const now = Date.now();
        const entry = dashboardApiRateLimits.get(ip) || { start: now, count: 0 };
        if (now - entry.start >= 60_000) { entry.start = now; entry.count = 0; }
        entry.count += 1;
        dashboardApiRateLimits.set(ip, entry);
        if (entry.count > 120) {
          res.writeHead(429, { "Content-Type": "application/json; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, error: "Dashboard API rate limit exceeded. Try again in one minute." }));
          return;
        }
        if (dashboardApiRateLimits.size > 2000) {
          for (const [key, value] of dashboardApiRateLimits) if (now - value.start > 120_000) dashboardApiRateLimits.delete(key);
        }
      }
    }
    if (pathname.startsWith("/api/dashboard-stats")) {
      setApiHeaders(res);
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const auth = String(req.headers.authorization || "");
      const suppliedKey = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!isValidDashboardKey(suppliedKey)) {
        res.writeHead(DASHBOARD_API_KEY ? 401 : 503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: DASHBOARD_API_KEY ? "Unauthorized" : "Dashboard API is not configured. Set DASHBOARD_API_KEY in the service environment." }));
        return;
      }
      if (pathname !== "/api/dashboard-stats" || req.method !== "GET") {
        res.writeHead(pathname === "/api/dashboard-stats" ? 405 : 404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: pathname === "/api/dashboard-stats" ? "Method not allowed" : "Not found" }));
        return;
      }
      const requestedGuildId = String(new URL(req.url, "http://localhost").searchParams.get("guildId") || "").trim();
      if (!/^\d{17,20}$/.test(requestedGuildId)) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Enter a valid Discord server ID (17–20 digits)." }));
        return;
      }
      const botActive = client?.isReady?.() === true;
      if (!botActive) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: false, error: "The bot is not connected to Discord yet." }));
        return;
      }
      const guild = await client.guilds.fetch(requestedGuildId).catch(() => null);
      if (!guild) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: false, error: "LEADER is not in that server, or the server ID is invalid." }));
        return;
      }
      // All counts are scoped to the single requested server. Presence counts
      // depend on the privileged Presence Intent and available gateway cache.
      const totalMembers = Number(guild.memberCount) || guild.members.cache.size;
      const onlineMembers = guild.members.cache.filter(member => {
        const status = member.presence?.status;
        return Boolean(status && status !== "offline");
      }).size;
      const vcMembers = guild.voiceStates.cache.filter(state => Boolean(state.channelId)).size;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        ok: true,
        botActive,
        guildId: guild.id,
        guildName: guild.name,
        totalMembers,
        onlineMembers,
        vcMembers,
        updatedAt: new Date().toISOString(),
        presenceIntentRequired: true
      }));
      return;
    }

    if (pathname.startsWith("/api/anti-nuke")) {
      setApiHeaders(res);
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const auth = String(req.headers.authorization || "");
      const suppliedKey = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!isValidDashboardKey(suppliedKey)) {
        res.writeHead(DASHBOARD_API_KEY ? 401 : 503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: DASHBOARD_API_KEY ? "Unauthorized" : "Dashboard API is not configured." }));
        return;
      }
      if (pathname !== "/api/anti-nuke") { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: "Not found" })); return; }
      const guildId = String(new URL(req.url, "http://localhost").searchParams.get("guildId") || "").trim();
      if (!/^\d{17,20}$/.test(guildId)) { res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: false, error: "Choose a valid Discord server." })); return; }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, settings: antiNuke.getSettings(guildId) })); return;
      }
      if (req.method === "PUT") {
        try {
          const body = await readJsonBody(req);
          const settings = antiNuke.saveSettings(guildId, body.settings || body);
          await persistJsonFile(path.join(__dirname, "anti-nuke-settings.json"), JSON.parse(fs.readFileSync(path.join(__dirname, "anti-nuke-settings.json"), "utf8")));
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: true, settings }));
          console.log(`[ANTI-NUKE] Dashboard saved settings for ${guildId}; enabled=${settings.enabled}`);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Could not save Anti-Nuke settings." }));
        }
        return;
      }
      res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: false, error: "Method not allowed" })); return;
    }

    if (pathname.startsWith("/api/anti-spam")) {
      setApiHeaders(res);
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const auth = String(req.headers.authorization || "");
      const suppliedKey = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!isValidDashboardKey(suppliedKey)) {
        console.warn(`[DASHBOARD API] anti-spam authentication failed; configured=${Boolean(DASHBOARD_API_KEY)} supplied=${Boolean(suppliedKey)}`);
        res.writeHead(DASHBOARD_API_KEY ? 401 : 503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: DASHBOARD_API_KEY ? "Unauthorized" : "Dashboard API is not configured. Set DASHBOARD_API_KEY in the service environment." }));
        return;
      }
      if (pathname !== "/api/anti-spam") { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: "Not found" })); return; }
      const guildId = String(new URL(req.url, "http://localhost").searchParams.get("guildId") || "").trim();
      if (!/^\d{17,20}$/.test(guildId)) { res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: false, error: "Choose a valid Discord server." })); return; }
      const guildSettings = getAntiSpamSettings(guildId);
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, settings: guildSettings }));
        return;
      }
      if (req.method === "PUT") {
        try {
          const body = await readJsonBody(req);
          const updatedSettings = saveAntiSpamSettings(guildId, body.settings || body);
          await flushPersistentJson();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: true, settings: updatedSettings }));
          console.log(`Dashboard updated anti-spam settings for ${guildId}: enabled=${updatedSettings.enabled}, threshold=${updatedSettings.threshold}, window=${updatedSettings.windowSeconds}s, action=${updatedSettings.action}`);
        } catch (err) {
          console.error("Anti-spam settings save failed:", err.message);
          const status = err.statusCode || (String(err.message || "").includes("persist") ? 503 : 400);
          res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: status === 413 ? "Request body too large" : status === 503 ? "Settings could not be saved to persistent storage. Please retry." : "Invalid JSON settings" }));
        }
        return;
      }
      res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", Allow: "GET, PUT, OPTIONS" });
      res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
      return;
    }

    if (pathname.startsWith("/api/progression-settings")) {
      setApiHeaders(res);
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const auth = String(req.headers.authorization || "");
      const suppliedKey = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!isValidDashboardKey(suppliedKey)) {
        res.writeHead(DASHBOARD_API_KEY ? 401 : 503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: DASHBOARD_API_KEY ? "Unauthorized" : "Dashboard API is not configured." }));
        return;
      }
      const sendProgressJson = async (status, payload) => {
        if (status >= 200 && status < 300) {
          try { await flushProgression(); await flushPersistentJson(); }
          catch (error) {
            console.error("[PERSISTENCE] Progression settings save failed:", error.message);
            status = 503;
            payload = { ok: false, error: "Progression settings could not be safely saved. Please retry." };
          }
        }
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      const guildId = String(new URL(req.url, "http://localhost").searchParams.get("guildId") || "").trim();
      if (!/^\d{17,20}$/.test(guildId)) return sendProgressJson(400, { ok: false, error: "Choose a valid Discord server." });
      if (!client.isReady()) return sendProgressJson(503, { ok: false, error: "Discord bot is not ready yet." });
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) return sendProgressJson(404, { ok: false, error: "LEADER is not in that server." });
      if (req.method === "GET") return sendProgressJson(200, { ok: true, settings: getProgressSettings(guildId) });
      if (req.method !== "PUT") return sendProgressJson(405, { ok: false, error: "Method not allowed" });
      try {
        const body = await readJsonBody(req, 12000);
        const incoming = body.settings && typeof body.settings === "object" ? body.settings : body;
        if (Object.prototype.hasOwnProperty.call(incoming, "progressViewChannelId")) {
          const channelId = String(incoming.progressViewChannelId || "").trim();
          if (channelId) {
            if (!/^\d{17,20}$/.test(channelId)) return sendProgressJson(400, { ok: false, error: "Choose a valid text channel." });
            const channel = await guild.channels.fetch(channelId).catch(() => null);
            if (!channel || !channel.isTextBased() || typeof channel.send !== "function") return sendProgressJson(400, { ok: false, error: "Choose a sendable text channel in this server." });
          }
          setProgressViewChannel(guildId, channelId);
        }
        if (Object.prototype.hasOwnProperty.call(incoming, "chatLevelRoles")) {
          const roleMap = incoming.chatLevelRoles && typeof incoming.chatLevelRoles === "object" ? incoming.chatLevelRoles : {};
          const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
          if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) return sendProgressJson(403, { ok: false, error: "LEADER needs Manage Roles permission to assign chat-level roles." });
          const validated = {};
          for (const level of [1,5,10,15,20,25,30,35,40,45,50]) {
            const roleId = String(roleMap[String(level)] || "").trim();
            if (!roleId) { validated[String(level)] = ""; continue; }
            if (!/^\d{17,20}$/.test(roleId)) return sendProgressJson(400, { ok: false, error: `Choose a valid Discord role for Level ${level}.` });
            const role = await guild.roles.fetch(roleId).catch(() => null);
            if (!role || role.id === guild.id || role.managed || role.position >= botMember.roles.highest.position) return sendProgressJson(400, { ok: false, error: `LEADER cannot assign the selected role for Level ${level}. Check role existence and role hierarchy.` });
            validated[String(level)] = roleId;
          }
          setChatLevelRoles(guildId, validated);
        }
        return sendProgressJson(200, { ok: true, settings: getProgressSettings(guildId), chatLevel: getChatLevelConfig(guildId) });
      } catch (err) { console.error("Progression/chat-level settings save failed:", err); return sendProgressJson(400, { ok: false, error: "Could not save progression settings or chat-level role mappings." }); }
    }

    // Shared dashboard configuration is stored by the bot process, not only in browser localStorage.
    if (["/api/dashboard-config", "/api/command-manager", "/api/command-manager/audit", "/api/command-manager/analytics", "/api/command-manager/rollback", "/api/send-message", "/api/discord-servers", "/api/discord-server-lookup", "/api/discord-channels", "/api/discord-channel-lookup", "/api/discord-roles", "/api/discord-role", "/api/auto-roles", "/api/role-command-aliases", "/api/special-welcome", "/api/mod-alerts", "/api/moderation-logs", "/api/vc-announcement"].includes(pathname)) {
      setApiHeaders(res);
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      const auth = String(req.headers.authorization || "");
      const suppliedKey = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!isValidDashboardKey(suppliedKey)) {
        res.writeHead(DASHBOARD_API_KEY ? 401 : 503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: DASHBOARD_API_KEY ? "Unauthorized" : "Dashboard API is not configured. Set DASHBOARD_API_KEY in the service environment." }));
        return;
      }
      const sendJson = async (status, payload) => {
        if (status >= 200 && status < 300) {
          try { await flushPersistentJson(); }
          catch (error) {
            console.error("[PERSISTENCE] Dashboard setting save failed:", error.message);
            status = 503;
            payload = { ok: false, error: "Settings could not be safely saved to persistent storage. Please retry; no success was recorded." };
          }
        }
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      if (pathname === "/api/vc-announcement") {
        const parsed = new URL(req.url, "http://localhost");
        const guildId = String(parsed.searchParams.get("guildId") || "").trim();
        if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Choose a valid Discord server." });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        const guild = await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
        if (req.method === "GET") return sendJson(200, { ok: true, settings: getVcAnnouncementSettings(guildId) });
        if (req.method !== "PUT") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 40 * 1024 * 1024);
          const incoming = body.settings && typeof body.settings === "object" ? body.settings : body;
          const current = getVcAnnouncementSettings(guildId);
          const roleIds = Array.isArray(incoming.roleIds) ? [...new Set(incoming.roleIds.map(String).filter(id => /^\d{17,20}$/.test(id)))].slice(0, 30) : current.roleIds;
          for (const roleId of roleIds) {
            const role = await guild.roles.fetch(roleId).catch(() => null);
            if (!role || role.id === guild.id || role.managed) return sendJson(400, { ok: false, error: "One or more selected roles are invalid or managed." });
          }
          const roleAudios = { ...(current.roleAudios || {}) };
          if (incoming.roleAudios && typeof incoming.roleAudios === "object") {
            for (const [roleId, audioInput] of Object.entries(incoming.roleAudios)) {
              if (!roleIds.includes(roleId)) continue;
              const audio = audioInput && typeof audioInput === "object" ? audioInput : {};
              if (audio.removeAudio === true) {
                delete roleAudios[roleId];
                continue;
              }
              if (audio.audioData) {
                const name = String(audio.audioName || "announcement.mp3").slice(0, 120);
                const ext = path.extname(name).toLowerCase();
                if (![".mp3", ".wav", ".ogg"].includes(ext)) return sendJson(400, { ok: false, error: `Invalid audio format for role ${roleId}. Use MP3, WAV or OGG.` });
                const encoded = String(audio.audioData).replace(/^data:[^;]+;base64,/, "");
                if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return sendJson(400, { ok: false, error: "Invalid audio file data." });
                const buffer = Buffer.from(encoded, "base64");
                if (!buffer.length || buffer.length > 10 * 1024 * 1024) return sendJson(413, { ok: false, error: "Each audio file must be between 1 byte and 10 MB." });
                const isMp3 = ext === ".mp3" && (buffer.subarray(0, 3).toString("ascii") === "ID3" || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0));
                const isWav = ext === ".wav" && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WAVE";
                const isOgg = ext === ".ogg" && buffer.subarray(0, 4).toString("ascii") === "OggS";
                if (!(isMp3 || isWav || isOgg)) return sendJson(400, { ok: false, error: `The uploaded file does not contain valid ${ext.slice(1).toUpperCase()} audio data.` });
                await fs.promises.mkdir(VC_ANNOUNCEMENT_AUDIO_DIR, { recursive: true });
                const filename = `${guildId}-${roleId}-${Date.now()}${ext}`;
                const storagePath = `${guildId}/${filename}`;
                const contentType = ext === ".mp3" ? "audio/mpeg" : ext === ".wav" ? "audio/wav" : "audio/ogg";
                await uploadAudioAsset(storagePath, buffer, contentType);
                await fs.promises.writeFile(path.join(VC_ANNOUNCEMENT_AUDIO_DIR, filename), buffer);
                roleAudios[roleId] = { audioFile: filename, storagePath, audioName: name };
              }
            }
          }
          const settings = { enabled: incoming.enabled === true, roleIds, roleAudios };
          saveVcAnnouncementSettings(guildId, settings);
          return sendJson(200, { ok: true, settings });
        } catch (err) {
          console.error("[VC ANNOUNCEMENT] Dashboard save failed:", err?.message || err);
          return sendJson(err.statusCode || 400, { ok: false, error: err.statusCode === 413 ? "Audio upload is too large." : "Could not save VC announcement settings." });
        }
      }
      if (pathname === "/api/moderation-logs") {
        const parsed = new URL(req.url, "http://localhost");
        const guildId = String(parsed.searchParams.get("guildId") || "").trim();
        if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Choose a valid Discord server." });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        const guild = await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
        const keys = ["mod", "message", "voice", "channel", "role", "member"];
        if (req.method === "GET") return sendJson(200, { ok: true, settings: Object.fromEntries(keys.map(k => [k, moderationLogConfig[guildId]?.[k] || ""])) });
        if (req.method !== "PUT") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 5000); const incoming = body.settings && typeof body.settings === "object" ? body.settings : body;
          const next = { ...(moderationLogConfig[guildId] || {}) };
          for (const key of keys) {
            if (incoming[key] === undefined) continue;
            const id = String(incoming[key] || "");
            if (id) {
              if (!/^\d{17,20}$/.test(id)) return sendJson(400, { ok: false, error: `Choose a valid channel for ${key} logs.` });
              const ch = await guild.channels.fetch(id).catch(() => null);
              if (!ch || !ch.isTextBased() || !ch.send) return sendJson(400, { ok: false, error: `The ${key} log channel is not a usable text channel in this server.` });
              const me = guild.members.me || await guild.members.fetchMe().catch(() => null); const perms = me && ch.permissionsFor(me);
              if (!perms || !perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages)) return sendJson(403, { ok: false, error: `LEADER needs View Channel and Send Messages for ${key} logs.` });
            }
            next[key] = id || null;
          }
          moderationLogConfig[guildId] = next; saveJson(MODLOG_CONFIG_FILE, moderationLogConfig);
          return sendJson(200, { ok: true, settings: Object.fromEntries(keys.map(k => [k, next[k] || ""])), message: "Moderation log channels saved to the bot." });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: "Invalid moderation log settings." }); }
      }
      if (pathname === "/api/special-welcome") {
        const parsed = new URL(req.url, "http://localhost");
        const guildId = String(parsed.searchParams.get("guildId") || "").trim();
        if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Choose a valid Discord server." });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        const guild = await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
        if (req.method === "GET") return sendJson(200, { ok: true, config: specialWelcome.getConfig(guildId), templates: ["{user}", "{username}", "{server}", "{memberCount}", "{welcomer}", "{pronoun}"] });
        if (req.method !== "PUT") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 6000);
          const patch = body.config && typeof body.config === "object" ? body.config : body;
          if (typeof patch.channelId === "string" && patch.channelId) {
            if (!/^\d{17,20}$/.test(patch.channelId)) return sendJson(400, { ok: false, error: "Choose a valid text channel." });
            const ch = await guild.channels.fetch(patch.channelId).catch(() => null);
            if (!ch || !ch.isTextBased() || !ch.send) return sendJson(400, { ok: false, error: "The selected channel is not a usable text channel in this server." });
            const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
            const perms = me && ch.permissionsFor(me);
            if (!perms || !perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages)) return sendJson(403, { ok: false, error: "LEADER needs View Channel and Send Messages permissions in that channel." });
          }
          if (patch.joinTemplate !== undefined && (typeof patch.joinTemplate !== "string" || patch.joinTemplate.length > 1500)) return sendJson(400, { ok: false, error: "Join template must be text under 1500 characters." });
          if (patch.welcomeTemplate !== undefined && (typeof patch.welcomeTemplate !== "string" || patch.welcomeTemplate.length > 1500)) return sendJson(400, { ok: false, error: "Welcome template must be text under 1500 characters." });
          if (patch.templateImageUrl !== undefined) {
            if (typeof patch.templateImageUrl !== "string" || patch.templateImageUrl.length > 1000) return sendJson(400, { ok: false, error: "Template image URL must be text under 1000 characters." });
            if (patch.templateImageUrl.trim()) {
              let imageUrl; try { imageUrl = new URL(patch.templateImageUrl.trim()); } catch { return sendJson(400, { ok: false, error: "Enter a valid HTTPS image URL." }); }
              if (imageUrl.protocol !== "https:") return sendJson(400, { ok: false, error: "Template image URL must use HTTPS." });
            }
          }
          const config = specialWelcome.setConfig(guildId, patch);
          return sendJson(200, { ok: true, config, message: "Special welcome settings saved to the bot." });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: "Invalid special welcome settings." }); }
      }
      if (pathname === "/api/mod-alerts") {
        const parsed = new URL(req.url, "http://localhost");
        const guildId = String(parsed.searchParams.get("guildId") || "").trim();
        if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Choose a valid Discord server." });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        const guild = await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
        const st = getModAlertState(guildId);
        const expose = () => ({ channelId: st.channelId || "", alertTime: st.alertTime || "07:30", minVcSeconds: Number(st.minVcSeconds) || 10800, minChatMessages: Number(st.minChatMessages) || 300, vcRoleId: st.vcRoleId || "", chatRoleId: st.chatRoleId || "", lastAlertDate: st.lastAlertDate || null, timeZone: MOD_ALERT_TIME_ZONE });
        if (req.method === "GET") return sendJson(200, { ok: true, config: expose() });
        if (req.method === "POST") {
          const body = await readJsonBody(req, 3000);
          if (body.action !== "test") return sendJson(400, { ok: false, error: "Unknown action." });
          const sent = await sendDailyModAlert(guild, true);
          return sent ? sendJson(200, { ok: true, message: "Test moderator alert sent." }) : sendJson(400, { ok: false, error: "Set a valid alert channel and check LEADER's send/embed permissions first." });
        }
        if (req.method !== "PUT") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 5000); const input = body.config && typeof body.config === "object" ? body.config : body;
          if (input.channelId !== undefined && input.channelId !== "") {
            if (!/^\d{17,20}$/.test(String(input.channelId))) return sendJson(400, { ok: false, error: "Choose a valid alert channel." });
            const ch = await guild.channels.fetch(String(input.channelId)).catch(() => null);
            if (!ch || !ch.isTextBased() || !ch.send) return sendJson(400, { ok: false, error: "Alert channel not found in this server." });
            const me = guild.members.me || await guild.members.fetchMe().catch(() => null); const perms = me && ch.permissionsFor(me);
            if (!perms || !perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages) || !perms.has(PermissionFlagsBits.EmbedLinks)) return sendJson(403, { ok: false, error: "LEADER needs View Channel, Send Messages and Embed Links in the alert channel." });
            st.channelId = String(input.channelId);
          } else if (input.channelId === "") st.channelId = null;
          if (input.alertTime !== undefined) { const parsedTime = parseAlertTime(String(input.alertTime)); if (!parsedTime) return sendJson(400, { ok: false, error: "Use a valid alert time, e.g. 07:30 or 7:30am." }); st.alertTime = parsedTime; }
          if (input.minVcSeconds !== undefined) { const n = Number(input.minVcSeconds); if (!Number.isInteger(n) || n < 60 || n > 86400) return sendJson(400, { ok: false, error: "VC requirement must be 60–86400 seconds." }); st.minVcSeconds = n; }
          if (input.minChatMessages !== undefined) { const n = Number(input.minChatMessages); if (!Number.isInteger(n) || n < 1 || n > 100000) return sendJson(400, { ok: false, error: "Chat requirement must be 1–100000 messages." }); st.minChatMessages = n; }
          for (const key of ["vcRoleId", "chatRoleId"]) if (input[key] !== undefined) { const id = String(input[key] || ""); if (id && !/^\d{17,20}$/.test(id)) return sendJson(400, { ok: false, error: "Choose a valid Discord role." }); if (id && !await guild.roles.fetch(id).catch(() => null)) return sendJson(400, { ok: false, error: "Selected role was not found in this server." }); st[key] = id || null; }
          saveModAlertState();
          return sendJson(200, { ok: true, config: expose(), message: "Moderator alert settings saved to the bot." });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: "Invalid moderator alert settings." }); }
      }
      if (pathname === "/api/command-manager") {
        const parsedUrl = new URL(req.url, "http://localhost");
        const guildId = String(parsedUrl.searchParams.get("guildId") || "").trim();
        if (req.method === "GET") {
          if (guildId && !/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Invalid server ID." });
          const commands = commandCatalog(guildId);
          const stats = dashboardCommandAnalytics[guildId] || {};
          return sendJson(200, { ok: true, guildId, commands: commands.map(c => ({ ...c, analytics: stats[c.name] || { total: 0, allowed: 0, blocked: 0, reasons: {}, lastUsed: null } })) });
        }
        if (req.method !== "PUT") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 12000);
          const targetGuild = String(body.guildId || guildId || "").trim();
          const name = String(body.name || "").trim().toLowerCase().replace(/^[/?]/, "");
          const known = name === "giveaway" || PREFIX_COMMAND_NAMES.includes(name);
          if (!/^\d{17,20}$/.test(targetGuild)) return sendJson(400, { ok: false, error: "Choose a valid Discord server before saving command settings." });
          if (!known) return sendJson(400, { ok: false, error: "Unknown command. Only commands implemented in this bot can be managed." });
          const previous = getCommandPolicy(name, targetGuild);
          const input = body.policy && typeof body.policy === "object" ? body.policy : body;
          if (!Object.keys(input).some(k => ["enabled", "adminOnly", "allowedRoleIds", "allowedUserIds", "allowedChannelIds", "cooldownSeconds", "usageLimitPerHour", "denialMessage"].includes(k))) return sendJson(400, { ok: false, error: "Provide a command policy to update." });
          const next = sanitizeCommandPolicy(input, previous);
          if (!dashboardCommandSettings[targetGuild] || typeof dashboardCommandSettings[targetGuild] !== "object") dashboardCommandSettings[targetGuild] = {};
          dashboardCommandSettings[targetGuild][name] = next;
          saveJson(DASHBOARD_COMMAND_FILE, dashboardCommandSettings);
          const audit = { id: crypto.randomUUID(), at: new Date().toISOString(), guildId: targetGuild, command: name, action: "update", before: previous, after: next };
          dashboardCommandAudit.unshift(audit); dashboardCommandAudit = dashboardCommandAudit.slice(0, 500); saveJson(DASHBOARD_COMMAND_AUDIT_FILE, dashboardCommandAudit);
          console.log(`Command Manager updated: guild=${targetGuild} command=${name} enabled=${next.enabled}`);
          return sendJson(200, { ok: true, command: { name, ...next }, commands: commandCatalog(targetGuild), auditId: audit.id });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: err.statusCode === 413 ? "Request body too large" : "Invalid command manager request." }); }
      }
      if (pathname === "/api/command-manager/audit") {
        if (req.method !== "GET") return sendJson(405, { ok: false, error: "Method not allowed" });
        const parsedUrl = new URL(req.url, "http://localhost");
        const guildId = String(parsedUrl.searchParams.get("guildId") || "").trim();
        const command = String(parsedUrl.searchParams.get("command") || "").trim().toLowerCase();
        const rows = dashboardCommandAudit.filter(x => (!guildId || x.guildId === guildId) && (!command || x.command === command)).slice(0, 100);
        return sendJson(200, { ok: true, audit: rows });
      }
      if (pathname === "/api/command-manager/analytics") {
        if (req.method !== "GET") return sendJson(405, { ok: false, error: "Method not allowed" });
        const parsedUrl = new URL(req.url, "http://localhost");
        const guildId = String(parsedUrl.searchParams.get("guildId") || "").trim();
        if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Choose a valid server." });
        return sendJson(200, { ok: true, guildId, analytics: dashboardCommandAnalytics[guildId] || {} });
      }
      if (pathname === "/api/command-manager/rollback") {
        if (req.method !== "POST") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 5000);
          const guildId = String(body.guildId || "").trim();
          const auditId = String(body.auditId || "").trim();
          const entry = dashboardCommandAudit.find(x => x.id === auditId && x.guildId === guildId && x.action === "update");
          if (!/^\d{17,20}$/.test(guildId) || !entry) return sendJson(404, { ok: false, error: "That command change could not be found for this server." });
          if (!dashboardCommandSettings[guildId] || typeof dashboardCommandSettings[guildId] !== "object") dashboardCommandSettings[guildId] = {};
          dashboardCommandSettings[guildId][entry.command] = sanitizeCommandPolicy(entry.before || {}, getCommandPolicy(entry.command, guildId));
          saveJson(DASHBOARD_COMMAND_FILE, dashboardCommandSettings);
          const rollback = { id: crypto.randomUUID(), at: new Date().toISOString(), guildId, command: entry.command, action: "rollback", before: entry.after, after: dashboardCommandSettings[guildId][entry.command], rolledBackAuditId: auditId };
          dashboardCommandAudit.unshift(rollback); dashboardCommandAudit = dashboardCommandAudit.slice(0, 500); saveJson(DASHBOARD_COMMAND_AUDIT_FILE, dashboardCommandAudit);
          return sendJson(200, { ok: true, command: { name: entry.command, ...getCommandPolicy(entry.command, guildId) }, commands: commandCatalog(guildId) });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: "Invalid rollback request." }); }
      }
      if (pathname === "/api/dashboard-config") {
        if (req.method === "GET") return sendJson(200, { ok: true, config: dashboardConfig });
        if (req.method !== "PUT") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 60000);
          const incoming = body.config;
          if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return sendJson(400, { ok: false, error: "config must be an object" });
          // Bound payload size and keep only JSON-serializable configuration data.
          const serialized = JSON.stringify(incoming);
          if (Buffer.byteLength(serialized) > 50000) return sendJson(413, { ok: false, error: "Configuration is too large (50 KB maximum)" });
          dashboardConfig = JSON.parse(serialized);
          saveJson(DASHBOARD_CONFIG_FILE, dashboardConfig);
          console.log("Dashboard configuration saved to bot-side storage.");
          return sendJson(200, { ok: true, config: dashboardConfig });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: err.statusCode === 413 ? "Request body too large" : "Invalid dashboard configuration" }); }
      }
      if (pathname === "/api/discord-servers") {
        if (req.method !== "GET") return sendJson(405, { ok: false, error: "Method not allowed" });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        return sendJson(200, { ok: true, servers: client.guilds.cache.map(g => ({ id: g.id, name: g.name })).sort((a, b) => a.name.localeCompare(b.name)) });
      }
      if (pathname === "/api/discord-server-lookup") {
        if (req.method !== "POST") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 5000);
          const guildId = String(body.guildId || "").trim();
          if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Enter a valid Discord server ID (17–20 digits)." });
          if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
          const guild = await client.guilds.fetch(guildId).catch(() => null);
          if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server, or the server ID is invalid." });
          return sendJson(200, { ok: true, server: { id: guild.id, name: guild.name } });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: "Invalid server lookup request." }); }
      }
      if (pathname === "/api/auto-roles") {
        if (!["GET", "PUT"].includes(req.method)) return sendJson(405, { ok: false, error: "Method not allowed" });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        try {
          let guildId;
          let body = null;
          if (req.method === "GET") {
            guildId = String(new URL(req.url, "http://localhost").searchParams.get("guildId") || "").trim();
          } else {
            body = await readJsonBody(req, 20000);
            guildId = String(body.guildId || "").trim();
          }
          if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Select a valid Discord server first." });
          const guild = await client.guilds.fetch(guildId).catch(() => null);
          if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
          const roles = await guild.roles.fetch().catch(() => null);
          if (!roles) return sendJson(500, { ok: false, error: "Could not fetch roles for this server." });
          const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
          const botTop = botMember ? botMember.roles.highest.position : -1;
          const isAssignable = role => !role.managed && role.id !== guild.id && role.position < botTop;
          if (req.method === "GET") {
            const ids = getAutoRoleIds(guildId);
            return sendJson(200, {
              ok: true,
              guild: { id: guild.id, name: guild.name },
              roleIds: ids.filter(id => roles.has(id)),
              roles: [...roles.values()].sort((a, b) => b.position - a.position).map(role => ({
                id: role.id, name: role.name, color: role.hexColor, position: role.position,
                managed: role.managed, everyone: role.id === guild.id, assignable: isAssignable(role)
              }))
            });
          }
          const requested = Array.isArray(body.roleIds) ? [...new Set(body.roleIds.map(String))] : null;
          if (!requested) return sendJson(400, { ok: false, error: "roleIds must be a list." });
          const bad = requested.filter(id => !roles.has(id) || !isAssignable(roles.get(id)));
          if (bad.length) return sendJson(400, { ok: false, error: "Some roles cannot be assigned (missing, managed, or above LEADER's highest role): " + bad.map(id => roles.get(id)?.name || id).join(", ") });
          if (requested.length) autoRoleConfig[guildId] = requested; else delete autoRoleConfig[guildId];
          await saveAutoRoles();
          return sendJson(200, { ok: true, roleIds: requested, message: requested.length ? `Saved ${requested.length} automatic role${requested.length === 1 ? "" : "s"} for ${guild.name}.` : `Automatic roles cleared for ${guild.name}.` });
        } catch (err) {
          console.error("[DASHBOARD API] auto-roles failed:", err);
          return sendJson(err.statusCode || 500, { ok: false, error: "Auto roles request failed." });
        }
      }
      if (pathname === "/api/role-command-aliases") {
        const parsedUrl = new URL(req.url, "http://localhost");
        const guildId = String((req.method === "GET" ? parsedUrl.searchParams.get("guildId") : "") || "").trim();
        if (req.method === "GET") {
          const requestedGuildId = guildId;
          if (!/^\d{17,20}$/.test(requestedGuildId)) return sendJson(400, { ok: false, error: "Select a valid Discord server first." });
          if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
          const guild = await client.guilds.fetch(requestedGuildId).catch(() => null);
          if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
          return sendJson(200, { ok: true, aliases: Array.isArray(dashboardRoleAliases[requestedGuildId]) ? dashboardRoleAliases[requestedGuildId] : [] });
        }
        if (req.method !== "PUT") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 12000);
          const requestedGuildId = String(body.guildId || "").trim();
          if (!/^\d{17,20}$/.test(requestedGuildId)) return sendJson(400, { ok: false, error: "Select a valid Discord server." });
          if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
          const guild = await client.guilds.fetch(requestedGuildId).catch(() => null);
          if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
          const botMember = await guild.members.fetchMe().catch(() => null);
          if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) return sendJson(403, { ok: false, error: "LEADER needs Manage Roles permission to assign roles." });
          if (!Array.isArray(body.aliases) || body.aliases.length > 100) return sendJson(400, { ok: false, error: "Aliases must be a list of at most 100 shortcuts." });
          const names = new Set();
          const aliases = [];
          const reserved = new Set(PREFIX_COMMAND_NAMES);
          for (const item of body.aliases) {
            const name = String(item?.name || "").trim().toLowerCase().replace(/^\?/, "");
            const roleId = String(item?.roleId || "").trim();
            const action = item?.action === "remove" ? "remove" : "give";
            if (!/^[a-z][a-z0-9_-]{1,31}$/.test(name)) return sendJson(400, { ok: false, error: `Invalid shortcut name: ${name || "(empty)"}.` });
            if (reserved.has(name) || name === "role-command-aliases") return sendJson(400, { ok: false, error: `?${name} conflicts with a built-in command.` });
            if (names.has(name)) return sendJson(400, { ok: false, error: `Duplicate shortcut: ?${name}.` });
            names.add(name);
            if (!/^\d{17,20}$/.test(roleId)) return sendJson(400, { ok: false, error: `Choose a valid role for ?${name}.` });
            const role = await guild.roles.fetch(roleId).catch(() => null);
            if (!role) return sendJson(400, { ok: false, error: `Role for ?${name} was not found.` });
            if (role.managed || role.id === guild.id || role.position >= (botMember.roles.highest?.position ?? -1)) return sendJson(403, { ok: false, error: `LEADER cannot assign the role “${role.name}”. Check role hierarchy.` });
            aliases.push({ name, roleId, action });
          }
          dashboardRoleAliases[requestedGuildId] = aliases;
          saveJson(DASHBOARD_ROLE_ALIASES_FILE, dashboardRoleAliases);
          return sendJson(200, { ok: true, aliases, message: "Role shortcuts saved to the bot." });
        } catch (err) {
          console.error("[DASHBOARD API] role-command-aliases failed:", err);
          return sendJson(500, { ok: false, error: "Could not save role shortcuts. Check bot logs and role permissions." });
        }
      }
      if (pathname === "/api/discord-roles") {
        if (req.method !== "GET") return sendJson(405, { ok: false, error: "Method not allowed" });
        const parsedUrl = new URL(req.url, "http://localhost");
        const guildId = String(parsedUrl.searchParams.get("guildId") || "").trim();
        if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Select a valid Discord server first." });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        const guild = await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
        const roles = await guild.roles.fetch().catch(() => null);
        if (!roles) return sendJson(500, { ok: false, error: "Could not fetch roles for this server." });
        const botMember = await guild.members.fetchMe().catch(() => null);
        const botHighestPosition = botMember?.roles?.highest?.position ?? -1;
        const editableRole = role => !!botMember?.permissions.has(PermissionFlagsBits.ManageRoles) && !role.managed && role.id !== guild.id && role.position < botHighestPosition;
        return sendJson(200, { ok: true, guild: { id: guild.id, name: guild.name }, permissionOptions: [...new Set(Object.keys(PermissionFlagsBits).filter(k => !/^\d+$/.test(k)))], roles: [...roles.values()].sort((a,b) => b.position-a.position).map(role => ({ id: role.id, name: role.name, color: role.hexColor, position: role.position, managed: role.managed, permissions: role.permissions.toArray(), editable: editableRole(role) })) });
      }
      if (pathname === "/api/discord-role") {
        if (!["PUT", "POST", "DELETE"].includes(req.method)) return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 12000);
          const guildId = String(body.guildId || "").trim();
          const roleId = String(body.roleId || "").trim();
          if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Select a valid server." });
          if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
          const guild = await client.guilds.fetch(guildId).catch(() => null);
          if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
          const botMember = await guild.members.fetchMe().catch(() => null);
          if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) return sendJson(403, { ok: false, error: "LEADER needs Manage Roles permission." });
          const valid = new Set(Object.keys(PermissionFlagsBits));
          const perms = Array.isArray(body.permissions) ? [...new Set(body.permissions.filter(x => typeof x === "string" && valid.has(x)))] : [];
          const color = typeof body.color === "string" ? body.color : "#000000";
          if (!/^#[0-9a-fA-F]{6}$/.test(color)) return sendJson(400, { ok: false, error: "Role color must be a six-digit hex color." });
          if (req.method === "POST") {
            const name = String(body.name || "").trim();
            if (!name || name.length > 100) return sendJson(400, { ok: false, error: "Role name must be 1–100 characters." });
            const created = await guild.roles.create({ name, color, permissions: perms, reason: "Role created from LEADER dashboard" });
            return sendJson(201, { ok: true, role: { id: created.id, name: created.name, color: created.hexColor, position: created.position, managed: created.managed, permissions: created.permissions.toArray(), editable: true } });
          }
          if (!/^\d{17,20}$/.test(roleId)) return sendJson(400, { ok: false, error: "Select a valid role." });
          const role = await guild.roles.fetch(roleId).catch(() => null);
          if (!role) return sendJson(404, { ok: false, error: "That role was not found in the selected server." });
          if (role.managed || role.id === guild.id || role.position >= botMember.roles.highest.position) return sendJson(403, { ok: false, error: "This role is managed by Discord, is @everyone, or is at/above LEADER's highest role." });
          if (req.method === "DELETE") {
            await role.delete("Role deleted from LEADER dashboard");
            return sendJson(200, { ok: true, deleted: true, roleId });
          }
          const changes = {};
          if (typeof body.name === "string") { const name = body.name.trim(); if (!name || name.length > 100) return sendJson(400, { ok: false, error: "Role name must be 1–100 characters." }); changes.name = name; }
          if (Array.isArray(body.permissions)) changes.permissions = perms;
          if (typeof body.color === "string") changes.color = color;
          if (!Object.keys(changes).length) return sendJson(400, { ok: false, error: "No role changes supplied." });
          await role.edit(changes, "Role updated from LEADER dashboard by authorized dashboard key");
          const updated = await guild.roles.fetch(roleId);
          return sendJson(200, { ok: true, role: { id: updated.id, name: updated.name, color: updated.hexColor, position: updated.position, managed: updated.managed, permissions: updated.permissions.toArray(), editable: !updated.managed && updated.id !== guild.id } });
        } catch (err) { console.error("Dashboard role operation error:", err); return sendJson(err.statusCode || 500, { ok: false, error: err.message && err.code ? `Discord API error (${err.code}): ${err.message}` : (err.statusCode === 500 ? "Could not change role. Check LEADER's permissions and role hierarchy." : "Invalid role request.") }); }
      }
      if (pathname === "/api/discord-channels") {
        if (req.method !== "GET") return sendJson(405, { ok: false, error: "Method not allowed" });
        const parsedUrl = new URL(req.url, "http://localhost");
        const guildId = String(parsedUrl.searchParams.get("guildId") || "").trim();
        if (!/^\d{17,20}$/.test(guildId)) return sendJson(400, { ok: false, error: "Enter a valid Discord server ID." });
        if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
        const guild = await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server, or the server ID is invalid." });
        const channels = await guild.channels.fetch().catch(() => null);
        if (!channels) return sendJson(500, { ok: false, error: "Could not fetch channels for this server." });
        const visible = channels.filter(ch => ch && ch.isTextBased() && ch.id && ch.name).map(ch => ({ id: ch.id, name: ch.name, type: ch.type === 0 ? "text" : ch.type === 5 ? "announcement" : ch.type === 15 ? "forum" : "text-based" })).sort((a, b) => a.name.localeCompare(b.name));
        return sendJson(200, { ok: true, channels: visible });
      }
      if (pathname === "/api/discord-channel-lookup") {
        if (req.method !== "POST") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 5000);
          const guildId = String(body.guildId || "").trim();
          const channelId = String(body.channelId || "").trim();
          if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(channelId)) return sendJson(400, { ok: false, error: "Enter valid Discord server and channel IDs (17–20 digits)." });
          if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
          const guild = await client.guilds.fetch(guildId).catch(() => null);
          if (!guild) return sendJson(404, { ok: false, error: "LEADER is not in that server." });
          const channel = await guild.channels.fetch(channelId).catch(() => null);
          if (!channel || !channel.isTextBased() || !channel.name) return sendJson(404, { ok: false, error: "That text channel was not found in the selected server." });
          return sendJson(200, { ok: true, channel: { id: channel.id, name: channel.name, type: channel.type === 0 ? "text" : channel.type === 5 ? "announcement" : channel.type === 15 ? "forum" : "text-based" } });
        } catch (err) { return sendJson(err.statusCode || 400, { ok: false, error: "Invalid channel lookup request." }); }
      }
      if (pathname === "/api/send-message") {
        if (req.method !== "POST") return sendJson(405, { ok: false, error: "Method not allowed" });
        try {
          const body = await readJsonBody(req, 12000);
          const guildId = String(body.guildId || "").trim();
          const channelId = String(body.channelId || "").trim();
          const type = body.type === "plain" ? "plain" : "embed";
          const text = String(body.body || "").slice(0, 2000);
          const title = String(body.title || "").slice(0, 256);
          const footer = String(body.footer || "").slice(0, 2048);
          const colorRaw = String(body.color || "#7296ff");
          if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(channelId)) return sendJson(400, { ok: false, error: "Enter valid Discord server ID and channel ID (17–20 digits)." });
          if (!text.trim()) return sendJson(400, { ok: false, error: "Message body cannot be empty." });
          if (!client.isReady()) return sendJson(503, { ok: false, error: "Discord bot is not ready yet." });
          const guild = await client.guilds.fetch(guildId).catch(() => null);
          if (!guild) return sendJson(404, { ok: false, error: "The bot is not in that server, or the server ID is invalid." });
          const channel = await guild.channels.fetch(channelId).catch(() => null);
          if (!channel || !channel.isTextBased() || !channel.send) return sendJson(404, { ok: false, error: "Text channel not found in that server." });
          const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
          const perms = me && channel.permissionsFor(me);
          if (!perms || !perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages)) return sendJson(403, { ok: false, error: "The bot needs View Channel and Send Messages permissions in the target channel." });
          if (type === "embed" && !perms.has(PermissionFlagsBits.EmbedLinks)) return sendJson(403, { ok: false, error: "The bot also needs Embed Links permission for embeds." });
          if (type === "plain") await channel.send({ content: text, allowedMentions: { parse: [] } });
          else {
            const color = /^#[0-9a-fA-F]{6}$/.test(colorRaw) ? parseInt(colorRaw.slice(1), 16) : 0x7296ff;
            const embed = new EmbedBuilder().setColor(color).setDescription(text);
            if (title) embed.setTitle(title);
            if (footer) embed.setFooter({ text: footer });
            await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
          }
          console.log(`Dashboard sent ${type} message to guild ${guildId}, channel ${channelId}.`);
          return sendJson(200, { ok: true, message: "Message sent successfully." });
        } catch (err) { console.error("Dashboard send-message error:", err); return sendJson(500, { ok: false, error: "Could not send message. Check bot logs and channel permissions." }); }
      }
    }

    if (pathname === "/health" || pathname === "/") {
      // Health checks must be reachable from the dashboard's separate HTTPS origin.
      // Keep API availability separate from Discord Gateway readiness.
      setApiHeaders(res);
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", Allow: "GET, HEAD, OPTIONS" });
        res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
        return;
      }
      const ready = client?.isReady?.() === true;
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify({
        ok: true,
        service: "Leader",
        uptime: Math.round(process.uptime()),
        apiReady: true,
        dashboardApiConfigured: Boolean(DASHBOARD_API_KEY),
        discordReady: ready
      }) + "\n");
      return;
    }

    res.writeHead(404);
    res.end("Not found\n");
  });

  healthServer.listen(port, "0.0.0.0", () => {
    console.log(`Health server listening on port ${port}`);
    if (!DASHBOARD_API_KEY) console.warn("Dashboard API disabled: DASHBOARD_API_KEY is not set.");
  });
}

startHealthServer();

/* =========================
   CHANNEL SHORTCUTS
========================= */

const CHANNEL_SHORTCUTS_FILE = path.join(__dirname, "channel-shortcuts.json");
let channelShortcuts = {};

function loadChannelShortcuts() {
  try {
    if (fs.existsSync(CHANNEL_SHORTCUTS_FILE)) {
      const data = JSON.parse(fs.readFileSync(CHANNEL_SHORTCUTS_FILE, "utf8"));
      channelShortcuts = data && typeof data === "object" ? data : {};
    }
  } catch (err) {
    console.error("Channel shortcut load error:", err);
    channelShortcuts = {};
  }
}

function saveChannelShortcuts() {
  try {
    return saveJson(CHANNEL_SHORTCUTS_FILE, channelShortcuts);
  } catch (err) {
    console.error("Channel shortcut save error:", err);
    return Promise.reject(err);
  }
}

loadChannelShortcuts();
initProgression();

function shortcutName(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function expandChannelShortcuts(content, guildId) {
  const guildShortcuts = channelShortcuts[guildId] || {};
  return String(content).replace(/\?m\s+([a-zA-Z0-9_-]+)/gi, (full, rawName) => {
    const name = shortcutName(rawName);
    const channelId = guildShortcuts[name];
    return channelId ? `<#${channelId}>` : full;
  });
}

/* =========================
   DISCORD CLIENT
========================= */

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildModeration
  ],
  partials: [
    Partials.Channel
  ],
  // Bound REST and gateway handshake waits so a stalled connection reports
  // a useful error instead of silently sitting in startup indefinitely.
  rest: {
    timeout: 20000,
    retries: 3
  },
  ws: {
    handshakeTimeout: 30000
  }
});


antiNuke.attach(client);

/* =========================
   ENVIRONMENT-BASED VC ROLE
   Set VC_ROLE_ID in the hosting environment.
========================= */
const VC_ROLE_ID = String(process.env.VC_ROLE_ID || "").trim();

client.on("voiceStateUpdate", async (oldState, newState) => {
  try {
    if (!VC_ROLE_ID) return; // Feature disabled until VC_ROLE_ID is configured.
    const member = newState.member || oldState.member;
    if (!member || member.user?.bot) return;

    const joinedVoice = !oldState.channelId && Boolean(newState.channelId);
    const leftVoice = Boolean(oldState.channelId) && !newState.channelId;
    if (!joinedVoice && !leftVoice) return; // Do not change role when moving between voice channels.

    const role = await newState.guild.roles.fetch(VC_ROLE_ID).catch(() => null);
    if (!role) {
      console.warn(`[VC ROLE] Role ${VC_ROLE_ID} was not found in guild ${newState.guild.id}. Check VC_ROLE_ID.`);
      return;
    }
    const botMember = newState.guild.members.me || await newState.guild.members.fetchMe().catch(() => null);
    if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageRoles) ||
        role.position >= botMember.roles.highest.position || role.managed) {
      console.warn(`[VC ROLE] Missing Manage Roles permission or VC role is not below the bot's highest role in guild ${newState.guild.id}.`);
      return;
    }

    if (joinedVoice && !member.roles.cache.has(role.id)) {
      await member.roles.add(role, "Automatic voice-channel role (VC_ROLE_ID)");
      console.log(`[VC ROLE] Assigned ${role.id} to ${member.id} on voice join.`);
    } else if (leftVoice && member.roles.cache.has(role.id)) {
      await member.roles.remove(role, "Automatic voice-channel role removed on voice leave (VC_ROLE_ID)");
      console.log(`[VC ROLE] Removed ${role.id} from ${member.id} on voice leave.`);
    }
  } catch (err) {
    console.error("[VC ROLE] Failed to update voice role:", err?.message || err);
  }
});

/* =========================
   DASHBOARD VC ANNOUNCEMENT
========================= */
async function playVcAnnouncement(oldState, newState) {
  const member = newState.member;
  if (!member || member.user?.bot || !newState.channelId || oldState.channelId === newState.channelId) return;
  // If the member moved again while waiting in the per-server queue, skip the stale trigger.
  if (member.voice?.channelId && member.voice.channelId !== newState.channelId) return;
  const settings = getVcAnnouncementSettings(newState.guild.id);
  if (!settings.enabled) return;
  const matchedRoles = settings.roleIds
    .filter(id => member.roles.cache.has(id) && settings.roleAudios?.[id]?.audioFile)
    .map(id => newState.guild.roles.cache.get(id))
    .filter(Boolean)
    .sort((a, b) => b.position - a.position);
  const selectedRole = matchedRoles[0];
  const roleAudio = selectedRole ? settings.roleAudios[selectedRole.id] : null;
  if (!selectedRole || !roleAudio?.audioFile) return;

  const audioPath = path.join(VC_ANNOUNCEMENT_AUDIO_DIR, path.basename(roleAudio.audioFile));
  if (!fs.existsSync(audioPath) && roleAudio.storagePath) {
    try { await downloadAudioAsset(roleAudio.storagePath, audioPath); }
    catch (error) { console.warn(`[VC ANNOUNCEMENT] Could not restore audio for guild ${newState.guild.id}:`, error.message); return; }
  }
  if (!fs.existsSync(audioPath)) {
    console.warn(`[VC ANNOUNCEMENT] Audio file missing for guild ${newState.guild.id}.`);
    return;
  }
  const channel = newState.channel;
  if (!channel || channel.type !== ChannelType.GuildVoice || channel.joinable === false) return;
  const botMember = newState.guild.members.me || await newState.guild.members.fetchMe().catch(() => null);
  if (!botMember || !channel.permissionsFor(botMember)?.has([PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
    console.warn(`[VC ANNOUNCEMENT] Missing Connect/Speak permission in channel ${channel.id}.`);
    return;
  }

  let connection;
  let player;
  try {
    player = createAudioPlayer();
    const resource = createAudioResource(audioPath);
    connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: newState.guild.id,
      adapterCreator: newState.guild.voiceAdapterCreator,
      selfDeaf: true
    });
    connection.subscribe(player);
    await entersState(connection, VoiceConnectionStatus.Ready, 15000);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Audio playback timed out")), 120000);
      player.once(AudioPlayerStatus.Idle, () => { clearTimeout(timeout); resolve(); });
      player.once("error", error => { clearTimeout(timeout); reject(error); });
      player.play(resource);
    });
    console.log(`[VC ANNOUNCEMENT] Played announcement in ${channel.id} for ${member.id}.`);
  } catch (err) {
    console.error("[VC ANNOUNCEMENT] Playback failed:", err?.message || err);
  } finally {
    try { player?.stop(true); } catch {}
    try { connection?.destroy(); } catch {}
  }
}

client.on("voiceStateUpdate", (oldState, newState) => {
  const guildId = newState.guild?.id;
  if (!guildId) return;
  const previous = vcAnnouncementQueues.get(guildId) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => playVcAnnouncement(oldState, newState));
  vcAnnouncementQueues.set(guildId, next);
  next.finally(() => {
    if (vcAnnouncementQueues.get(guildId) === next) vcAnnouncementQueues.delete(guildId);
  }).catch(error => console.error("[VC ANNOUNCEMENT] Queue error:", error.message));
});

/* =========================
   DISCORD DIAGNOSTICS
========================= */

client.on("error", error => {
  console.error("DISCORD CLIENT ERROR:", error);
});

client.on("warn", warning => {
  console.warn("DISCORD CLIENT WARNING:", warning);
});

// Report Discord REST rate limits without exposing request headers or credentials.
client.rest.on("rateLimited", info => {
  console.error("DISCORD REST RATE LIMITED:", {
    route: info?.route || "unknown",
    method: info?.method || "unknown",
    timeToReset: info?.timeToReset ?? "unknown",
    limit: info?.limit ?? "unknown",
    global: info?.global === true
  });
});

let discordReadyWatchdog = null;
let discordLoginStarted = false;
let discordReady = false;

client.on("debug", message => {
  // Discord.js can emit the token in a "Provided token:" debug message.
  // Redact that form and other credential-like values before writing logs.
  const msg = String(message)
    .replace(/(provided\s+token\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/(authorization\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/(token\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]");
  console.log("DISCORD DEBUG:", msg);
});

client.on("shardError", (error, shardId) => {
  console.error(
    `DISCORD SHARD ERROR: shard=${shardId} name=${error?.name || "Error"} code=${error?.code || "unknown"} message=${error?.message || error}`
  );
});

// Gateway lifecycle diagnostics
client.on("shardCreate", shard => {
  console.log(`DISCORD SHARD CREATED: shard=${shard.id}`);
});

client.on("shardReady", (id, unavailableGuilds) => {
  console.log(
    `DISCORD SHARD READY: shard=${id} unavailableGuilds=${unavailableGuilds ? unavailableGuilds.size : 0}`
  );
});

client.on("shardReconnecting", id => {
  console.log(`DISCORD SHARD RECONNECTING: shard=${id}`);
});

client.on("shardDisconnect", (closeEvent, id) => {
  console.error(
    `DISCORD SHARD DISCONNECT: shard=${id} code=${closeEvent?.code ?? "unknown"} reason=${closeEvent?.reason || "unknown"}`
  );
});

client.on("shardResume", (id, replayedEvents) => {
  console.log(
    `DISCORD SHARD RESUMED: shard=${id} replayedEvents=${replayedEvents}`
  );
});

client.on("invalidated", () => {
  console.error("DISCORD SESSION INVALIDATED: Discord invalidated the gateway session.");
});

/* =========================
   SLASH COMMANDS
========================= */

const commands = [
  giveawayCommand.data
].map(command => command.toJSON());

/* =========================
   DEPLOY COMMANDS
========================= */

async function deployCommands() {
  const rest = new REST({
    version: "10"
  }).setToken(config.token);

  if (config.guildId) {
    await rest.put(
      Routes.applicationGuildCommands(
        config.clientId,
        config.guildId
      ),
      {
        body: commands
      }
    );

    console.log("Guild slash commands registered.");
  } else {
    await rest.put(
      Routes.applicationCommands(config.clientId),
      {
        body: commands
      }
    );

    console.log("Global slash commands registered.");
  }
}


/* =========================
   MODERATION LOGS + WARNINGS
========================= */

const MODLOG_CONFIG_FILE = path.join(__dirname, "moderation-logs.json");
const WARNINGS_FILE = path.join(__dirname, "moderation-warnings.json");
let moderationLogConfig = loadJson(MODLOG_CONFIG_FILE, {});
let moderationWarnings = loadJson(WARNINGS_FILE, {});

// Automatic roles for new members. Configure with ?setautorole @role ...
const AUTOROLE_CONFIG_FILE = path.join(__dirname, "autoroles.json");
let autoRoleConfig = loadJson(AUTOROLE_CONFIG_FILE, {});
const pendingAutoRoleAssignments = new Map();

// Migrate the older format ({ guildId: channelId }) to the new per-category
// format without breaking existing installations.
for (const [guildId, value] of Object.entries(moderationLogConfig)) {
  if (typeof value === "string") {
    moderationLogConfig[guildId] = {
      mod: value,
      message: value,
      voice: value,
      channel: value,
      role: value,
      member: value
    };
  } else if (!value || typeof value !== "object") {
    moderationLogConfig[guildId] = {};
  }
}
saveJson(MODLOG_CONFIG_FILE, moderationLogConfig);
const antiSpamState = new Map();
const progressCommandCooldowns = new Map();
const MEDIA_ONLY_FILE = path.join(__dirname, "media-only.json");
const mediaOnlyChannels = new Set(Object.keys(loadJson(MEDIA_ONLY_FILE, {})));
const mediaBotTriggerUntil = new Map();
const afkUsers = new Map();

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : fallback;
  } catch (err) {
    console.error(`Could not load ${file}:`, err);
    return fallback;
  }
}

function saveJson(file, value) {
  try {
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
    fs.renameSync(temp, file);
    return persistJsonFile(file, value);
  } catch (err) {
    console.error(`Could not write local cache ${file}:`, err);
  }
  try {
    return persistJsonFile(file, value);
  } catch (err) {
    console.error(`Could not queue persistent save for ${file}:`, err);
    return Promise.reject(err);
  }
}

function getAutoRoleIds(guildId) {
  const value = autoRoleConfig[guildId];
  return Array.isArray(value) ? value.filter(Boolean) : [];
}

function saveAutoRoles() {
  return saveJson(AUTOROLE_CONFIG_FILE, autoRoleConfig);
}

function formatRoleMentions(guild, roleIds) {
  return roleIds.map(id => guild.roles.cache.get(id)).filter(Boolean).map(role => `<@&${role.id}>`).join(" ");
}

function normalizeSpamText(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function warningKey(guildId, userId) { return `${guildId}:${userId}`; }

function pruneWarnings(guildId, userId) {
  const key = warningKey(guildId, userId);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const list = Array.isArray(moderationWarnings[key]) ? moderationWarnings[key] : [];
  const fresh = list.filter(w => Number(w.timestamp) > cutoff);
  moderationWarnings[key] = fresh;
  return fresh;
}

function addWarning(guildId, userId, data) {
  const key = warningKey(guildId, userId);
  const list = pruneWarnings(guildId, userId);
  const caseId = `${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const entry = { caseId, timestamp: Date.now(), ...data };
  list.push(entry);
  moderationWarnings[key] = list;
  saveJson(WARNINGS_FILE, moderationWarnings);
  return entry;
}

function removeLatestWarning(guildId, userId) {
  const key = warningKey(guildId, userId);
  const list = pruneWarnings(guildId, userId);
  if (!list.length) return null;
  const removed = list.pop();
  moderationWarnings[key] = list;
  saveJson(WARNINGS_FILE, moderationWarnings);
  return removed;
}

function getWarnings(guildId, userId) {
  return pruneWarnings(guildId, userId);
}

function logCategoryForType(type) {
  if (["messageDelete", "messageEdit"].includes(type)) return "message";
  if (["voice"].includes(type)) return "voice";
  if (["channel"].includes(type)) return "channel";
  if (["role"].includes(type)) return "role";
  if (["memberJoin", "memberLeave", "memberUpdate"].includes(type)) return "member";
  return "mod";
}

function configuredLogChannel(guild, category) {
  const settings = moderationLogConfig[guild.id];
  if (!settings || typeof settings !== "object") return null;
  const id = settings[category];
  const channel = id ? guild.channels.cache.get(id) : null;
  return channel?.isTextBased() ? channel : null;
}

function modLogChannel(guild) {
  return configuredLogChannel(guild, "mod");
}

async function sendModerationLog(guild, type, data = {}) {
  const channel = configuredLogChannel(guild, logCategoryForType(type));
  if (!channel) return;
  const colors = {
    messageDelete: 0xE74C3C, messageEdit: 0xF1C40F, memberJoin: 0x2ECC71, memberLeave: 0x95A5A6,
    ban: 0xC0392B, unban: 0x27AE60, kick: 0xE67E22, timeout: 0xE67E22, unmute: 0x2ECC71, role: 0x9B59B6, channel: 0x3498DB,
    voice: 0x5865F2, warning: 0xF39C12, unwarning: 0x2ECC71, purge: 0xE67E22
  };
  const titles = {
    messageDelete: "🗑️ Message Deleted", messageEdit: "✏️ Message Edited", memberJoin: "📥 Member Joined",
    memberLeave: "📤 Member Left", ban: "🔨 Member Banned", unban: "🔓 Member Unbanned", kick: "👢 Member Kicked", timeout: "🔇 Member Timed Out", unmute: "🔊 Timeout Removed",
    role: "🎭 Role Updated", channel: "📺 Channel Updated", voice: "🔊 Voice Activity", warning: "⚠️ Warning Issued",
    unwarning: "✅ Warning Removed", purge: "🧹 Messages Purged"
  };
  const embed = new EmbedBuilder()
    .setTitle(titles[type] || "🛡️ Moderation Log")
    .setColor(colors[type] || 0x5865F2)
    .setTimestamp();
  if (data.user) embed.addFields({ name: "Member", value: `${data.user}`, inline: true });
  if (data.channel) embed.addFields({ name: "Channel", value: `${data.channel}`, inline: true });
  if (data.moderator) embed.addFields({ name: "Moderator", value: `${data.moderator}`, inline: true });
  if (data.action) embed.addFields({ name: "Action", value: String(data.action), inline: true });
  if (data.reason) embed.addFields({ name: "Reason", value: String(data.reason).slice(0, 1024), inline: false });
  if (data.content) embed.addFields({ name: "Content", value: String(data.content).slice(0, 1024), inline: false });
  if (data.before) embed.addFields({ name: "Before", value: String(data.before).slice(0, 1024), inline: false });
  if (data.after) embed.addFields({ name: "After", value: String(data.after).slice(0, 1024), inline: false });
  if (data.caseId) embed.addFields({ name: "Case ID", value: `\`${data.caseId}\``, inline: true });
  if (data.details) embed.setDescription(String(data.details).slice(0, 4096));
  embed.setFooter({ text: "Leader • Moderation Logs" });
  await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(err => console.error("Moderation log send error:", err));
}

async function auditExecutor(guild, type, targetId) {
  try {
    const logs = await guild.fetchAuditLogs({ type, limit: 5 });
    const now = Date.now();
    const entry = logs.entries.find(e => e.target?.id === targetId && now - e.createdTimestamp < 10000);
    return entry?.executor || null;
  } catch { return null; }
}

async function issueWarning(guild, targetMember, moderator, reason, automatic = false, notifyChannel = null) {
  const entry = addWarning(guild.id, targetMember.id, {
    reason, moderatorId: moderator?.id || null, automatic
  });
  const count = getWarnings(guild.id, targetMember.id).length;
  const warningEmbed = new EmbedBuilder()
    .setTitle(`⚠️ WARNING ${count}/3`)
    .setColor(0xF39C12)
    .setDescription(`${targetMember} has received a warning.`)
    .addFields(
      { name: "Reason", value: String(reason).slice(0, 1024), inline: false },
      { name: "Issued By", value: moderator ? `${moderator}` : "🤖 Leader • Automatic Anti-Spam", inline: true },
      { name: "Warning Count", value: `**${count}/3** today`, inline: true },
      { name: "Case ID", value: `\`${entry.caseId}\``, inline: true }
    )
    .setFooter({ text: count >= 3 ? "3 warnings reached • 1-hour timeout will be applied" : "Further warnings may lead to strict action" })
    .setTimestamp();

  await sendModerationLog(guild, "warning", {
    user: `${targetMember}`, moderator: moderator ? `${moderator}` : "Leader (automatic)", reason, caseId: entry.caseId,
    details: `${automatic ? "Automatic anti-spam warning" : "Manual moderator warning"}\nDaily warnings: **${count}/3**`
  });

  if (notifyChannel?.isTextBased()) {
    await notifyChannel.send({ embeds: [warningEmbed] }).catch(() => {});
  } else {
    await targetMember.send({ embeds: [warningEmbed] }).catch(() => {});
  }

  if (count >= 3) {
    await targetMember.timeout(60 * 60 * 1000, "3 warnings in one day").catch(() => {});
    await sendModerationLog(guild, "timeout", {
      user: `${targetMember}`, moderator: "Leader (automatic)", reason: "3 warnings in one day", caseId: entry.caseId,
      details: "Automatic 1-hour timeout triggered by the daily warning threshold."
    });
    if (notifyChannel?.isTextBased()) {
      const timeoutEmbed = new EmbedBuilder()
        .setTitle("🔇 3 WARNINGS REACHED")
        .setColor(0xC0392B)
        .setDescription(`${targetMember} has reached **3 warnings today** and has been timed out for **1 hour**.`)
        .addFields({ name: "Action", value: "⏱️ 1-hour timeout", inline: true }, { name: "Case ID", value: `\`${entry.caseId}\``, inline: true })
        .setTimestamp();
      await notifyChannel.send({ embeds: [timeoutEmbed] }).catch(() => {});
    }
  }
  return entry;
}

async function processAntiSpam(message) {
  if (!message.guild || !message.content.trim()) return;
  const antiSpamSettings = getAntiSpamSettings(message.guild.id);
  if (!antiSpamSettings.enabled) return;
  const member = message.member;
  if (!member) return;
  if (antiSpamSettings.ignoreStaff && [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ModerateMembers].some(permission => member.permissions.has(permission))) return;
  if (antiSpamSettings.exemptRoles?.length) {
    const exemptNames = new Set(antiSpamSettings.exemptRoles.map(name => name.toLowerCase()));
    if (member.roles.cache.some(role => exemptNames.has(role.name.toLowerCase()))) return;
  }

  const key = `${message.guild.id}:${message.author.id}`;
  const normalized = normalizeSpamText(message.content);
  const now = Date.now();
  const state = antiSpamState.get(key);
  if (!state || state.text !== normalized || now - state.firstAt > antiSpamSettings.windowSeconds * 1000) {
    antiSpamState.set(key, { text: normalized, count: 1, firstAt: now, lastAt: now, warned: false });
    return;
  }
  state.count += 1;
  state.lastAt = now;
  if (state.count < antiSpamSettings.threshold || state.warned) return;
  state.warned = true;

  const shouldDelete = antiSpamSettings.deleteMessages || antiSpamSettings.action.startsWith("Delete +");
  const shouldTimeout = antiSpamSettings.action === "Timeout" || antiSpamSettings.action === "Delete + timeout";
  if (shouldDelete) await message.delete().catch(err => console.warn("Anti-spam could not delete message:", err.message));

  if (antiSpamSettings.action === "Warn" || antiSpamSettings.action === "Delete + warn" || shouldTimeout) {
    const reason = antiSpamSettings.warningMessage || `Repeated the same message ${antiSpamSettings.threshold} times within ${antiSpamSettings.windowSeconds} seconds.`;
    if (shouldTimeout) {
      await member.timeout(antiSpamSettings.timeoutSeconds * 1000, "Repeated-message anti-spam rule").catch(err => console.warn("Anti-spam timeout failed:", err.message));
      await message.channel.send({ content: `${member}, ${reason}`, allowedMentions: { users: [member.id] } }).catch(() => {});
      await sendModerationLog(message.guild, "timeout", { user: `${member}`, moderator: "Leader (automatic)", reason: `Repeated-message anti-spam: ${antiSpamSettings.threshold} messages/${antiSpamSettings.windowSeconds}s`, details: `Configured dashboard action: ${antiSpamSettings.action}` });
    } else {
      await issueWarning(message.guild, member, null, `Repeated-message anti-spam: ${antiSpamSettings.threshold} messages within ${antiSpamSettings.windowSeconds}s. ${reason}`, true, message.channel);
    }
  }
}

/* =========================
   DAILY MODERATOR ALERTS
========================= */

const MOD_ALERT_FILE = path.join(__dirname, "moderator-alerts.json");
const MOD_ALERT_TIME_ZONE = "Asia/Kolkata";
const modAlertState = loadJson(MOD_ALERT_FILE, {});
const activeModVoice = new Map();

function modAlertDefault() {
  return {
    channelId: null,
    alertTime: "07:30",
    minVcSeconds: 10800,
    minChatMessages: 300,
    vcRoleId: null,
    chatRoleId: null,
    activity: {},
    lastAlertDate: null
  };
}

function getModAlertState(guildId) {
  if (!modAlertState[guildId]) modAlertState[guildId] = modAlertDefault();
  return modAlertState[guildId];
}

let modAlertSaveTimer = null;
function saveModAlertState(immediate = true) {
  if (!immediate) {
    if (modAlertSaveTimer) return Promise.resolve();
    modAlertSaveTimer = setTimeout(() => {
      modAlertSaveTimer = null;
      saveJson(MOD_ALERT_FILE, modAlertState).catch(error => console.error("Moderator activity persistence failed:", error.message));
    }, 1500);
    modAlertSaveTimer.unref?.();
    return Promise.resolve();
  }
  if (modAlertSaveTimer) {
    clearTimeout(modAlertSaveTimer);
    modAlertSaveTimer = null;
  }
  return saveJson(MOD_ALERT_FILE, modAlertState);
}

function alertDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: MOD_ALERT_TIME_ZONE,
    year: "numeric", month: "2-digit", day: "2-digit"
  }).format(date);
}

function alertClock(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: MOD_ALERT_TIME_ZONE,
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  return `${parts.find(p => p.type === "hour")?.value || "00"}:${parts.find(p => p.type === "minute")?.value || "00"}`;
}

function parseAlertTime(value) {
  const m = String(value || "").trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] || 0);
  if (minute > 59) return null;
  if (m[3]) {
    if (hour < 1 || hour > 12) return null;
    if (m[3] === "am" && hour === 12) hour = 0;
    if (m[3] === "pm" && hour !== 12) hour += 12;
  }
  if (hour > 23) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseVcRequirement(value) {
  const raw = String(value || "").trim().toLowerCase();
  let m = raw.match(/^(\d+(?:\.\d+)?)h$/);
  if (m) return Math.round(Number(m[1]) * 3600);
  m = raw.match(/^(\d+)\s*:\s*(\d+)h$/);
  if (m) {
    const hours = Number(m[1]);
    const minutes = Number(m[2]);
    if (minutes > 59) return null;
    return hours * 3600 + minutes * 60;
  }
  return null;
}

function formatDurationShort(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${h}h ${m}m`;
}

function modActivity(guildId, userId) {
  const st = getModAlertState(guildId);
  const day = alertDateKey();
  st.activity[day] ??= {};
  st.activity[day][userId] ??= { messages: 0, vcSeconds: 0 };
  return st.activity[day][userId];
}

function recordModChatActivity(message) {
  const st = getModAlertState(message.guild.id);
  if (!st.chatRoleId || !message.member?.roles.cache.has(st.chatRoleId)) return;
  modActivity(message.guild.id, message.author.id).messages += 1;
  saveModAlertState(false);
}

function startModVoiceTracking(oldState, newState) {
  const member = newState.member || oldState.member;
  const st = getModAlertState(newState.guild.id);
  if (!member || member.user.bot || !st.vcRoleId || !newState.channelId || !member.roles.cache.has(st.vcRoleId)) return;
  activeModVoice.set(`${newState.guild.id}:${member.id}`, Date.now());
}

function endModVoiceTracking(state) {
  const key = `${state.guild.id}:${state.id}`;
  const started = activeModVoice.get(key);
  if (!started) return;
  const seconds = Math.floor((Date.now() - started) / 1000);
  if (seconds > 0) modActivity(state.guild.id, state.id).vcSeconds += seconds;
  activeModVoice.delete(key);
  saveModAlertState(false);
}

function updateActiveModVoice() {
  const now = Date.now();
  for (const [key, started] of activeModVoice) {
    const [guildId, userId] = key.split(":");
    const seconds = Math.floor((now - started) / 1000);
    if (seconds > 0) {
      modActivity(guildId, userId).vcSeconds += seconds;
      activeModVoice.set(key, now);
    }
  }
}

async function requireAlertPassword(message) {
  // Legacy name retained; Manage Server permission is the authorization gate.
  return Boolean(message.member?.permissions?.has(PermissionFlagsBits.ManageGuild));
}

async function sendDailyModAlert(guild, force = false) {
  const st = getModAlertState(guild.id);
  if (!st.channelId) return false;
  const channel = guild.channels.cache.get(st.channelId);
  if (!channel?.isTextBased()) return false;

  const today = alertDateKey();
  if (!force && st.lastAlertDate === today) return false;

  await guild.members.fetch().catch(() => null);
  updateActiveModVoice();

  const vcMissing = [];
  const chatMissing = [];
  const vcRequired = Number(st.minVcSeconds) || 0;
  const chatRequired = Number(st.minChatMessages) || 0;

  for (const member of guild.members.cache.values()) {
    if (member.user.bot) continue;
    const activity = modActivity(guild.id, member.id);

    if (st.vcRoleId && member.roles.cache.has(st.vcRoleId) && Number(activity.vcSeconds) < vcRequired) {
      const done = Math.min(Number(activity.vcSeconds) || 0, vcRequired);
      vcMissing.push({ mention: `${member}`, id: member.id, done, remaining: Math.max(0, vcRequired - done) });
    }
    if (st.chatRoleId && member.roles.cache.has(st.chatRoleId) && Number(activity.messages) < chatRequired) {
      const done = Math.min(Number(activity.messages) || 0, chatRequired);
      chatMissing.push({ mention: `${member}`, id: member.id, done, remaining: Math.max(0, chatRequired - done) });
    }
  }

  const vcSection = vcMissing.length
    ? vcMissing.map(x => `${x.mention} — **${formatDurationShort(x.done)} / ${formatDurationShort(vcRequired)}**\n↳ Missing: **${formatDurationShort(x.remaining)}**`).join("\n\n")
    : "All VC moderators met the daily VC requirement.";
  const chatSection = chatMissing.length
    ? chatMissing.map(x => `${x.mention} — **${x.done} / ${chatRequired} messages**\n↳ Missing: **${x.remaining} messages**`).join("\n\n")
    : "All Chat moderators met the daily message requirement.";

  const strictNotice = (vcMissing.length || chatMissing.length)
    ? "⚠️ **REQUIREMENT NOTICE**\nCOMPLETE YOUR REQUIREMENTS OTHERWISE STRICT ACTION CAN BE TAKEN."
    : "✅ **ALL DAILY REQUIREMENTS COMPLETED**";

  const embed = new EmbedBuilder()
    .setTitle("🚨 DAILY MODERATOR REQUIREMENT ALERT")
    .setColor((vcMissing.length || chatMissing.length) ? 0xC0392B : 0x2ECC71)
    .setDescription(strictNotice)
    .addFields(
      { name: "🎙️ VC MODERATORS", value: `${vcSection}\n\nRequired: **${formatDurationShort(vcRequired)} VC time**`, inline: false },
      { name: "💬 CHAT MODERATORS", value: `${chatSection}\n\nRequired: **${chatRequired} messages**`, inline: false },
      { name: "⚠️ ENFORCEMENT NOTICE", value: "Failure to complete the configured daily requirements may result in strict staff action according to server rules.", inline: false }
    )
    .setFooter({ text: `Leader • Daily requirements • ${MOD_ALERT_TIME_ZONE}` })
    .setTimestamp();

  await channel.send({
    content: [...vcMissing, ...chatMissing].map(x => `<@${x.id}>`).join(" ") || undefined,
    embeds: [embed],
    allowedMentions: { users: [...new Set([...vcMissing, ...chatMissing].map(x => x.id))] }
  }).catch(err => console.error("Daily moderator alert error:", err));

  if (!force) {
    st.lastAlertDate = today;
    await saveModAlertState();
  }
  return true;
}

setInterval(() => {
  updateActiveModVoice();
  const now = new Date();
  const current = alertClock(now);
  for (const guild of client.guilds.cache.values()) {
    const st = getModAlertState(guild.id);
    if (!st.channelId || st.lastAlertDate === alertDateKey(now)) continue;
    if (current >= (st.alertTime || "07:30")) {
      sendDailyModAlert(guild).catch(err => console.error("Moderator alert scheduler error:", err));
    }
  }
}, 15000);

/* =========================
   RESTORE VC SESSIONS
========================= */

function restoreActiveVoiceSessions() {
  let restored = 0;

  for (
    const guild of client.guilds.cache.values()
  ) {
    for (
      const state of guild.voiceStates.cache.values()
    ) {
      if (!state.channelId) {
        continue;
      }

      const member = state.member;

      if (member?.user?.bot) {
        continue;
      }

      const user = getUser(
        state.id,
        guild.id
      );

      if (
        user.last_vc_join === null ||
        user.last_vc_join === undefined
      ) {
        setVcJoin(
          state.id,
          guild.id,
          Date.now()
        );

        restored++;
      }
    }
  }

  console.log(
    `Restored ${restored} active VC session(s).`
  );
}

/* =========================
   DAILY SERVER PROGRESSION REPORT
========================= */

function updatePeakOnlineForAllGuilds() {
  for (const guild of client.guilds.cache.values()) {
    try {
      updatePeakOnline(guild);
    } catch (err) {
      console.error(`Peak-online update error for ${guild.id}:`, err);
    }
  }
}

async function sendDailyProgressReport(guild, reportDayKey) {
  const settings = getProgressSettings(guild.id);
  if (!settings.progressViewChannelId) return false;
  if (wasDailyReportSent(guild.id, reportDayKey)) return false;

  const channel = guild.channels.cache.get(settings.progressViewChannelId)
    || await guild.channels.fetch(settings.progressViewChannelId).catch(() => null);
  if (!channel?.isTextBased() || typeof channel.send !== "function") return false;

  const stats = getDayStats(guild.id, reportDayKey);
  const images = await getProgressionImages(guild.id, 7, reportDayKey);
  const role = settings.dailyReportRoleId ? guild.roles.cache.get(settings.dailyReportRoleId) : null;
  const mention = role ? `<@&${role.id}>` : "";

  await channel.send({
    content: [
      mention,
      `📊 **DAILY SERVER REPORT — ${reportDayKey}**`,
      "",
      `💬 **MEMBERS TEXTED:** ${stats.textedMembers}`,
      `🎙️ **MEMBERS IN VC:** ${stats.vcMembers}`,
      `💬 **TOTAL MESSAGES:** ${stats.messages.toLocaleString("en-US")}`,
      `⏱️ **TOTAL VOICE TIME:** ${formatReportDuration(stats.vcSeconds)}`,
      `👋 **NEW MEMBERS:** ${stats.newMembers}`,
      `🟢 **PEAK ONLINE:** ${stats.peakOnline}`
    ].filter(Boolean).join("\n")
  });

  await channel.send({ files: [images[0]] });
  await channel.send({ files: [images[1]] });

  markDailyReportSent(guild.id, reportDayKey);
  return true;
}

function formatReportDuration(seconds) {
  seconds = Math.round(Number(seconds) || 0);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

async function runDailyProgressReports() {
  const reportDayKey = previousDayKey();
  for (const guild of client.guilds.cache.values()) {
    try {
      await sendDailyProgressReport(guild, reportDayKey);
    } catch (err) {
      console.error(`Daily progression report error for ${guild.id}:`, err);
    }
  }
}

let lastDailyCheckKey = null;
setInterval(() => {
  const currentKey = dateKey();
  if (lastDailyCheckKey === currentKey) return;
  lastDailyCheckKey = currentKey;
  runDailyProgressReports().catch(err => console.error("Daily progression report loop error:", err));
}, 15000);

/* =========================
   BOT READY
========================= */

client.once("clientReady", async () => {
  discordReady = true;
  if (discordReadyWatchdog) {
    clearTimeout(discordReadyWatchdog);
    discordReadyWatchdog = null;
  }
  console.log(
    `DISCORD READY: Logged in as ${client.user.tag}`
  );
  console.log(
    `DISCORD READY DETAILS: userId=${client.user.id} guilds=${client.guilds.cache.size}`
  );

  try {
    await deployCommands();

    console.log(
      "Leader is online."
    );

    restoreActiveVoiceSessions();
    restoreVoiceSessions(client);
    updatePeakOnlineForAllGuilds();
    runDailyProgressReports().catch(err => console.error("Initial daily progress report error:", err));

  } catch (err) {
    console.error(
      "Slash-command registration failed:",
      err
    );
  }
});


/* =========================
   COMMUNITY ACTIVITY SYSTEM
========================= */

const activityConfig = new Map();
const activityState = new Map();

const ACTIVITY_DEFAULTS = {
  enabled: true,
  inactivityMs: 10 * 60 * 1000,
  cooldownMs: 30 * 60 * 1000,
  tagCount: 5,
  category: "all",
  quietStart: null,
  quietEnd: null,
  channelId: null
};

// Community Activity settings are persisted per server so they do not reset
// when the bot restarts. The file is kept next to the bot's main entry file.
const ACTIVITY_CONFIG_FILE = path.join(__dirname, "activity-config.json");

function loadActivityConfigs() {
  try {
    if (!fs.existsSync(ACTIVITY_CONFIG_FILE)) return;
    const raw = fs.readFileSync(ACTIVITY_CONFIG_FILE, "utf8");
    const saved = JSON.parse(raw);

    if (!saved || typeof saved !== "object") return;

    for (const [guildId, value] of Object.entries(saved)) {
      if (!value || typeof value !== "object") continue;

      activityConfig.set(guildId, {
        ...ACTIVITY_DEFAULTS,
        ...value
      });
    }

    console.log(`Loaded community activity settings for ${activityConfig.size} server(s).`);
  } catch (err) {
    console.error("Failed to load activity settings:", err);
  }
}

function saveActivityConfigs() {
  try {
    const data = Object.fromEntries(activityConfig.entries());
    return saveJson(ACTIVITY_CONFIG_FILE, data);
  } catch (err) {
    console.error("Failed to save activity settings:", err);
    return Promise.reject(err);
  }
}

loadActivityConfigs();

const activityQuestions = {
  gaming: [
    "Agar abhi unlimited gaming time mil jaaye, kaunsa game sabse pehle kheloge? 🎮",
    "Tumhara all-time favourite game kaunsa hai aur kyun? 👀",
    "Rank push better hai ya chill gaming? 😂",
    "Agar ek game ka developer tumhe ek feature add karne bole, kya add karoge? 🔥"
  ],
  cars: [
    "Dream car kaunsi hai? Budget ki tension nahi hai 👀🚗",
    "BMW, Audi ya Mercedes — ek choose karo. 😈",
    "Agar ₹10 lakh mil jaaye car ke liye, kya loge? 🚘",
    "Sports car ya luxury SUV? Batao apna pick 🔥"
  ],
  funny: [
    "Agar tum 24 hours invisible ho jao, sabse pehle kya karoge? 😂",
    "Phone mein sabse zyada useless app kaunsi hai? 😭",
    "Agar tumhare life ka meme banega, caption kya hoga? 😂",
    "Sabse weird cheez jo tumne kabhi online search ki hai? 👀"
  ],
  troll: [
    "Sach sach batao — tum log server mein chat karne aaye ho ya bas online dikhne? 😂",
    "Aaj kiski beizzati pending hai? Tag nahi karna, bas naam batao 😭",
    "Tumhari sabse dangerous gaming habit kya hai? 😈",
    "Agar tumhe 1 din ke liye server owner bana diya, sabse pehle kya todoge? 😂"
  ],
  "hot-takes": [
    "Hot take 🔥 — chai coffee se better hai. Agree ya fight? 😂",
    "Late-night gaming > daytime gaming? 👀",
    "Voice chat better hai ya text chat? 🔥",
    "Solo gaming ya squad — ek choose karo."
  ],
  brain: [
    "Quick brain test 🧠: 1 minute mein kitne countries ke naam yaad aa sakte hain?",
    "Aisi kaunsi cheez hai jo jitni zyada dry hoti hai, utni hi zyada wet karti hai? 👀",
    "Agar kal se time travel possible ho, past ya future? Why? 🧠"
  ],
  life: [
    "Agar life mein ek skill instantly master kar sakte ho, kya choose karoge? 👀",
    "Tumhari life ka abhi tak ka best decision kya raha?",
    "Dream destination kaunsi hai? ✈️",
    "Agar ek year ka free time mil jaaye, kya karoge?"
  ],
  friendship: [
    "Good friend ki sabse important quality kya hoti hai? ❤️",
    "Online friendship ya real-life friendship — difference kya lagta hai? 👀",
    "Dost ke saath sabse funny memory kya hai? 😂"
  ],
  music: [
    "Abhi tumhare headphones mein kaunsa song chal raha hai? 🎵",
    "One artist you can listen to all day? 👀",
    "Sad songs ya hype songs?"
  ],
  movies: [
    "Ek movie jo tum baar-baar dekh sakte ho? 🎬",
    "Movie night: comedy, action ya horror? 👀",
    "Agar kisi movie universe mein rehna ho, kaunsa choose karoge?"
  ],
  desi: [
    "Desi debate 🔥 — chai ke saath biscuit dip karna valid hai ya crime? 😂",
    "Ghar ka khana ya street food? 🍕",
    "Delhi, Mumbai ya Goa — weekend trip ke liye kya choose karoge? 🇮🇳"
  ],
  money: [
    "Agar ₹10 lakh mil jaaye aur spend karna compulsory ho, sabse pehle kya loge? 💰",
    "Money ya free time — ek choose karo. 👀",
    "Agar ek business start karna ho, kya start karoge?"
  ],
  travel: [
    "Free flight anywhere in the world — kahan jaoge? ✈️",
    "Mountains ya beach? 🏔️🏖️",
    "Dream road trip route kya hai? 🚗"
  ],
  food: [
    "Pizza ya biryani? No 'both' allowed 😂",
    "Spicy food kitna handle kar sakte ho? 🌶️",
    "Favourite street food? 👀"
  ],
  server: [
    "Agar server mein ek naya feature add kar sakte ho, kya add karoge? 👀",
    "Server ka favourite channel kaunsa hai? 😂",
    "Agar 1 day ke liye owner ban jao, sabse pehle kya change karoge? 🔥"
  ],
  random: [
    "Agar tumhe ek superpower mil jaaye, kya choose karoge? ⚡",
    "Morning person ya night owl? 🌙",
    "Ek word mein apna mood batao. 👀",
    "Aaj ka rating out of 10? 😂",
    "Agar tumhari life ek game hoti, current level kya hota? 🎮"
  ]
};

const activityStyles = [
  (mentions, q) => `👀 ${mentions}\n**CHAT DEAD ALERT** 🚨\n10 min se chat shaant hai 😂\n\n${q}`,
  (mentions, q) => `🎲 ${mentions}\n**Random question:**\n${q}`,
  (mentions, q) => `🔥 ${mentions}\n**Quick debate!**\n${q}`,
  (mentions, q) => `😈 ${mentions}\nOye tum 5 log... ek important sawaal hai 👀\n${q}`,
  (mentions, q) => `💬 ${mentions}\nChalo thodi chat revive karte hain 😂\n${q}`
];

function getActivityConfig(guildId) {
  if (!activityConfig.has(guildId)) {
    activityConfig.set(guildId, { ...ACTIVITY_DEFAULTS });
    saveActivityConfigs();
  }
  return activityConfig.get(guildId);
}

function getActivityState(guildId) {
  if (!activityState.has(guildId)) {
    activityState.set(guildId, {
      lastHumanAt: Date.now(),
      lastPromptAt: 0,
      taggedRecently: new Map(),
      pending: null
    });
  }
  return activityState.get(guildId);
}

function parseDuration(value) {
  const match = String(value || "").trim().toLowerCase().match(/^(\d+)(s|m|h)$/);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const multiplier = match[2] === "s" ? 1000 : match[2] === "m" ? 60000 : 3600000;
  return n * multiplier;
}

function parseHour(value) {
  const m = String(value || "").trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?(am|pm)$/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] || 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  if (m[3] === "am" && hour === 12) hour = 0;
  if (m[3] === "pm" && hour !== 12) hour += 12;
  return hour * 60 + minute;
}

function isQuietTime(config) {
  if (config.quietStart === null || config.quietEnd === null) return false;
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (config.quietStart === config.quietEnd) return true;
  if (config.quietStart < config.quietEnd) {
    return minutes >= config.quietStart && minutes < config.quietEnd;
  }
  return minutes >= config.quietStart || minutes < config.quietEnd;
}

function normalizeCategory(value) {
  const v = String(value || "").trim().toLowerCase().replace(/_/g, "-");
  if (v === "all") return "all";
  if (v === "hot" || v === "hottakes" || v === "hot-take") return "hot-takes";
  if (v === "brain-teaser" || v === "brains") return "brain";
  return Object.prototype.hasOwnProperty.call(activityQuestions, v) ? v : null;
}

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function pickActivityQuestion(category) {
  const pool = category === "all"
    ? Object.values(activityQuestions).flat()
    : activityQuestions[category];
  return randomItem(pool);
}

async function selectActivityMembers(channel, count, state) {
  const members = await channel.guild.members.fetch().catch(() => null);
  if (!members) return [];

  const eligible = members.filter(member => {
    if (member.user.bot) return false;
    if (!member.permissionsIn(channel).has(PermissionFlagsBits.ViewChannel)) return false;
    const lastTagged = state.taggedRecently.get(member.id) || 0;
    return Date.now() - lastTagged >= 60 * 60 * 1000;
  });

  let pool = Array.from(eligible.values());

  // If the rotation pool is too small, allow older tagged users as a fallback.
  if (pool.length < count) {
    pool = Array.from(members.values()).filter(member =>
      !member.user.bot && member.permissionsIn(channel).has(PermissionFlagsBits.ViewChannel)
    );
  }

  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  return pool.slice(0, Math.min(count, pool.length));
}

async function triggerActivityPrompt(channel, config, state) {
  const members = await selectActivityMembers(channel, config.tagCount, state);
  if (!members.length) return;

  const mentions = members.map(member => `<@${member.id}>`).join(" ");
  const question = pickActivityQuestion(config.category);
  const style = randomItem(activityStyles);

  const sent = await channel.send(style(mentions, question)).catch(err => {
    console.error("Activity prompt error:", err);
    return null;
  });

  if (!sent) return;

  const now = Date.now();
  for (const member of members) state.taggedRecently.set(member.id, now);
  state.lastPromptAt = now;
  state.pending = {
    messageId: sent.id,
    channelId: channel.id,
    taggedIds: new Set(members.map(member => member.id)),
    respondedIds: new Set(),
    followUpSent: false,
    createdAt: now
  };
}

async function handleActivityMessage(message) {
  const config = getActivityConfig(message.guild.id);
  const state = getActivityState(message.guild.id);

  if (message.channel.id !== config.channelId) return;

  state.lastHumanAt = Date.now();

  // A couple of tagged members replying means the conversation is alive.
  if (state.pending && !state.pending.followUpSent && state.pending.channelId === message.channel.id &&
      Date.now() - state.pending.createdAt <= 10 * 60 * 1000 && state.pending.taggedIds.has(message.author.id)) {
    state.pending.respondedIds.add(message.author.id);
    if (state.pending.respondedIds.size >= 2) {
      state.pending.followUpSent = true;
      const replies = Array.from(state.pending.respondedIds).slice(0, 2).map(id => `<@${id}>`).join(" ");
      await message.channel.send(`👀 ${replies} ne answer de diya... baaki log kaha ho? 😂`).catch(() => {});
    }
  }
}

async function runActivityLoop() {
  for (const [guildId, config] of activityConfig) {
    if (!config.enabled || !config.channelId || isQuietTime(config)) continue;
    const state = getActivityState(guildId);
    if (Date.now() - state.lastHumanAt < config.inactivityMs) continue;
    if (Date.now() - state.lastPromptAt < config.cooldownMs) continue;

    const guild = client.guilds.cache.get(guildId);
    const channel = guild?.channels.cache.get(config.channelId);
    if (!channel || !channel.isTextBased()) continue;

    // Re-check the channel's latest message so the timer remains accurate after restarts/cache changes.
    const latest = await channel.messages.fetch({ limit: 1 }).catch(() => null);
    if (latest?.first() && latest.first().createdTimestamp > state.lastHumanAt) {
      state.lastHumanAt = latest.first().createdTimestamp;
      continue;
    }

    await triggerActivityPrompt(channel, config, state);
  }
}

setInterval(() => {
  runActivityLoop().catch(err => console.error("Activity loop error:", err));
}, 15000);

function activityHelp() {
  return [
    "**Community Activity Commands**",
    "`?setmainchannel #channel` — set the monitored channel",
    "`?lock` — lock the current channel (members can read only)",
    "`?unlock` — unlock the current channel",
    "`?activity on` / `?activity off` — enable/disable",
    "`?activity status` — show current settings",
    "`?activity test` — trigger a prompt now",
    "`?activity reset` — reset settings",
    "`?activity cooldown 30m` — set prompt cooldown",
    "`?activity tags 5` — set number of tagged users",
    "`?activity quiet 12am-7am` — set quiet hours",
    "`?activity quiet off` — disable quiet hours",
    "`?activity category gaming` — choose question category",
    "`?activity category all` — use all categories"
  ].join("\n");
}

async function handleActivityCommand(message) {
  const content = message.content.trim();
  const lower = content.toLowerCase();
  const isCommand = name => lower === name || lower.startsWith(name + " ");
  const manage = message.member.permissions.has(PermissionFlagsBits.ManageGuild);

  if (lower === "?lock") {
    if (!message.member.permissions.has(PermissionFlagsBits.ManageChannels)) return message.reply("❌ You need **Manage Channels** permission.");
    if (!message.channel.permissionOverwrites) return message.reply("❌ This channel cannot be locked.");
    try {
      await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: false });
      return message.channel.send("🔒 **Channel locked.** Members can read the channel, but cannot send messages.");
    } catch (err) {
      console.error("Channel lock error:", err);
      return message.reply("❌ I couldn't lock this channel. Make sure I have **Manage Channels** permission.");
    }
  }

  if (lower === "?unlock") {
    if (!message.member.permissions.has(PermissionFlagsBits.ManageChannels)) return message.reply("❌ You need **Manage Channels** permission.");
    if (!message.channel.permissionOverwrites) return message.reply("❌ This channel cannot be unlocked.");
    try {
      await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: null });
      return message.channel.send("🔓 **Channel unlocked.** Members can send messages again.");
    } catch (err) {
      console.error("Channel unlock error:", err);
      return message.reply("❌ I couldn't unlock this channel. Make sure I have **Manage Channels** permission.");
    }
  }

  if (isCommand("?setmainchannel")) {
    if (!manage) return message.reply("❌ You need **Manage Server** permission.");
    const channel = message.mentions.channels.first();
    if (!channel || !channel.isTextBased()) return message.reply("❌ Use `?setmainchannel #channel`");
    const config = getActivityConfig(message.guild.id);
    config.channelId = channel.id;
    config.enabled = true;
    await saveActivityConfigs();
    const state = getActivityState(message.guild.id);
    state.lastHumanAt = Date.now();
    return message.reply(`✅ Main activity channel set to ${channel}.`);
  }

  if (!isCommand("?activity")) return false;
  if (!manage) return message.reply("❌ You need **Manage Server** permission.");

  const args = content.split(/\s+/).slice(1);
  const action = (args[0] || "help").toLowerCase();
  const config = getActivityConfig(message.guild.id);
  const state = getActivityState(message.guild.id);

  if (action === "help") return message.reply(activityHelp());
  if (action === "on") {
    config.enabled = true;
    state.lastHumanAt = Date.now();
    await saveActivityConfigs();
    return message.reply("🟢 Community Activity is **ON**.");
  }
  if (action === "off") {
    config.enabled = false;
    await saveActivityConfigs();
    return message.reply("🔴 Community Activity is **OFF**.");
  }
  if (action === "reset") {
    activityConfig.set(message.guild.id, { ...ACTIVITY_DEFAULTS });
    activityState.set(message.guild.id, { lastHumanAt: Date.now(), lastPromptAt: 0, taggedRecently: new Map(), pending: null });
    await saveActivityConfigs();
    return message.reply("♻️ Activity settings reset.");
  }
  if (action === "test") {
    if (!config.channelId) return message.reply("❌ Set a main channel first with `?setmainchannel #channel`.");
    const channel = message.guild.channels.cache.get(config.channelId);
    if (!channel?.isTextBased()) return message.reply("❌ The configured channel is unavailable.");
    await triggerActivityPrompt(channel, config, state);
    return message.reply("🧪 Activity test triggered.");
  }
  if (action === "status") {
    const quiet = config.quietStart === null ? "Disabled" : `${Math.floor(config.quietStart / 60)}:${String(config.quietStart % 60).padStart(2, "0")} → ${Math.floor(config.quietEnd / 60)}:${String(config.quietEnd % 60).padStart(2, "0")}`;
    const last = state.lastHumanAt ? `<t:${Math.floor(state.lastHumanAt / 1000)}:R>` : "unknown";
    return message.reply([
      "**COMMUNITY ACTIVITY**",
      `🟢 Status: **${config.enabled ? "Enabled" : "Disabled"}**`,
      `💬 Main Channel: ${config.channelId ? `<#${config.channelId}>` : "Not set"}`,
      `⏱️ Inactivity: **${Math.round(config.inactivityMs / 60000)} minutes**`,
      `👥 Tags: **${config.tagCount}**`,
      `🔄 Cooldown: **${Math.round(config.cooldownMs / 60000)} minutes**`,
      `🧠 Category: **${config.category}**`,
      `🌙 Quiet Hours: **${quiet}**`,
      `💬 Last human message: ${last}`
    ].join("\n"));
  }
  if (action === "cooldown") {
    const ms = parseDuration(args[1]);
    if (!ms) return message.reply("❌ Example: `?activity cooldown 30m`");
    config.cooldownMs = ms;
    await saveActivityConfigs();
    return message.reply(`✅ Activity cooldown set to **${args[1]}**.`);
  }
  if (action === "tags") {
    const n = Number(args[1]);
    if (!Number.isInteger(n) || n < 1 || n > 10) return message.reply("❌ Tags must be between **1 and 10**.");
    config.tagCount = n;
    await saveActivityConfigs();
    return message.reply(`✅ The bot will tag **${n} users**.`);
  }
  if (action === "category") {
    const category = normalizeCategory(args[1]);
    if (!category) return message.reply(`❌ Unknown category. Use: ${Object.keys(activityQuestions).join(", ")}, or \`all\`.`);
    config.category = category;
    await saveActivityConfigs();
    return message.reply(`✅ Question category set to **${category}**.`);
  }
  if (action === "quiet") {
    if ((args[1] || "").toLowerCase() === "off") {
      config.quietStart = null;
      config.quietEnd = null;
      await saveActivityConfigs();
      return message.reply("🌙 Quiet hours disabled.");
    }
    const range = args[1] || "";
    const parts = range.split("-");
    const start = parseHour(parts[0]);
    const end = parseHour(parts[1]);
    if (start === null || end === null) return message.reply("❌ Example: `?activity quiet 12am-7am`");
    config.quietStart = start;
    config.quietEnd = end;
    await saveActivityConfigs();
    return message.reply(`🌙 Quiet hours set to **${parts[0]}-${parts[1]}**.`);
  }
  return message.reply(activityHelp());
}


// Keyword moderation: strikes reset after a rolling 24-hour window per member/server.
const KEYWORD_STRIKES_FILE = path.join(__dirname, "keyword-moderation-strikes.json");
let keywordStrikes = loadJson(KEYWORD_STRIKES_FILE, {});
if (!keywordStrikes || typeof keywordStrikes !== "object" || Array.isArray(keywordStrikes)) keywordStrikes = {};
const KEYWORD_TERMS = [
"madarchod","maderchod","madarchodd","madarch0d","madarchood","madharchod",
"bhenchod","behenchod","bhenchodd","behnchod","bhench0d","bhosdike","bhosdiwale","bhosadike","bhosdika","bhosdi",
"chutiya","chutiye","chutiyapa","chutiyaa","gaand","gandu","ganduu","gandwe","gandmara","lund","lauda","laude","lodu","lode","lawde","lawda","lavde","lavda",
"harami","haramkhor","kamina","kamine","kameena","saala","saali","randi","randwa","bakchod","bakchodi","gadha","kutte","kutta","kutti",
"bsdk","bkl","mkc","mkl","gndu","gnd","fuck","fucking","motherfucker","bitch","bastard","asshole","dickhead","dumbass","jackass","bullshit","stfu","gtfo",
"porn","hentai","nudes","blowjob","handjob","masturbation","orgasm","dildo",
"rape kar dunga","rape karunga","teri maa ko chodunga","teri behen ko chodunga","nanga kar dunga","photo leak kar dunga","private photo leak","address leak kar dunga","jaan se maar dunga","maar daalunga"
];
function normalizeKeywordText(value) {
  return String(value || "").normalize("NFKC").toLowerCase()
    .replace(/[૦-૯]/g, c => String("૦૧૨૩૪૫૬૭૮૯".indexOf(c)))
    .replace(/[@]/g, "a").replace(/[0]/g, "o").replace(/[1!|]/g, "i").replace(/[$]/g, "s")
    .replace(/[*_.\-]+/g, " ").replace(/\s+/g, " ").trim();
}
function containsBlockedKeyword(content) {
  const normalized = normalizeKeywordText(content);
  if (!normalized) return false;
  return KEYWORD_TERMS.some(term => {
    const t = normalizeKeywordText(term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(^|[^a-z0-9])" + t.replace(/\s+/g, "\\s+") + "($|[^a-z0-9])", "i").test(normalized);
  });
}
function saveKeywordStrikes() {
  try { saveJson(KEYWORD_STRIKES_FILE, keywordStrikes); }
  catch (e) { console.error("Could not save keyword moderation strikes:", e.message); }
}
async function moderateBlockedKeyword(message) {
  if (!message.guild || message.author.bot || !message.member || !containsBlockedKeyword(message.content)) return false;
  if (message.member.permissions.has(PermissionFlagsBits.Administrator) || message.member.permissions.has(PermissionFlagsBits.ManageMessages)) return false;
  const key = `${message.guild.id}:${message.author.id}`;
  const now = Date.now();
  let record = keywordStrikes[key];
  if (!record || now - Number(record.startedAt || 0) >= 24 * 60 * 60 * 1000) record = { startedAt: now, count: 0 };
  record.count = Math.min(4, Number(record.count || 0) + 1);
  keywordStrikes[key] = record;
  saveKeywordStrikes();
  await message.delete().catch(() => {});
  const durations = [0, 5 * 60, 60 * 60, 24 * 60 * 60];
  let result;
  if (record.count === 1) {
    result = "⚠️ Please keep the chat respectful. This is your warning for using abusive or inappropriate language. Further violations within 24 hours will result in a timeout.";
  } else {
    const seconds = record.count === 2 ? 5 * 60 : record.count === 3 ? 60 * 60 : 24 * 60 * 60;
    const member = message.member;
    try {
      await member.timeout(seconds * 1000, "Repeated abusive/inappropriate keyword use (within 24 hours)");
      result = `⏱️ Your message was removed. This is strike ${record.count}/4; you have been timed out for ${seconds === 300 ? "5 minutes" : seconds === 3600 ? "1 hour" : "1 day"}. Strikes reset after 24 hours.`;
    } catch (err) {
      result = "⚠️ Your message was removed, but I couldn't apply the timeout. Please notify a moderator to check my Moderate Members permission and role position.";
      console.error("Keyword moderation timeout failed:", err.message);
    }
  }
  const notice = await message.channel.send({ content: `${message.author} ${result}`, allowedMentions: { users: [message.author.id] } }).catch(() => null);
  if (notice) setTimeout(() => notice.delete().catch(() => {}), 10000);
  return true;
}

/* =========================
   MESSAGE COMMANDS
========================= */

client.on(
  "messageCreate",
  async message => {

    if (!message.guild) return;

    // In media-only channels, remove responses from other bots shortly after a
    // user runs a command. This prevents bots such as OwO from posting command
    // responses in a media-only channel.
    if (message.author.bot) {
      if (mediaOnlyChannels.has(message.channel.id) && message.author.id !== client.user?.id) {
        const until = mediaBotTriggerUntil.get(message.channel.id) || 0;
        if (Date.now() <= until) {
          await message.delete().catch(() => {});
        }
      }
      return;
    }

    if (await moderateBlockedKeyword(message)) return;

    const content = message.content.trim();
    const lowerContent = content.toLowerCase();
    const isCommand = name => lowerContent === name || lowerContent.startsWith(name + " ");
    const manageGuild = message.member?.permissions.has(PermissionFlagsBits.ManageGuild) ?? false;

    // Enforce Command Manager policies before any prefix-command handler runs.
    if (lowerContent.startsWith("?")) {
      const prefixName = lowerContent.split(/\s+/)[0].slice(1).replace(/[^a-z0-9_-]/g, "");
      if (prefixName && (PREFIX_COMMAND_NAMES.includes(prefixName) || Object.prototype.hasOwnProperty.call(dashboardCommandSettings, prefixName))) {
        const access = checkCommandAccess(prefixName, message.member, message.author.id, null, message.guild.id, message.channel.id);
        recordCommandEvent(message.guild.id, prefixName, access.allowed ? "allowed" : "blocked", access.reason || "");
        if (!access.allowed) {
          const denial = formatCommandDenial(access.policy?.denialMessage, `?${prefixName}`, message.author);
          await message.reply({ content: denial, allowedMentions: { users: [message.author.id] } }).catch(() => {});
          return;
        }
      }
    }

    // Built-in shortcut: ?undeveloper @user removes the Developer role.
    if (message.guild && lowerContent.split(/\s+/)[0] === "?undeveloper") {
      const access = checkCommandAccess("giverole", message.member, message.author.id, null, message.guild.id, message.channel.id);
      if (!access.allowed) return message.reply({ content: formatCommandDenial(access.policy?.denialMessage, "?undeveloper", message.author), allowedMentions: { users: [message.author.id] } }).catch(() => {});
      if (!message.member.permissions.has(PermissionFlagsBits.ManageRoles)) return message.reply("❌ You need Manage Roles permission to use this shortcut.");
      const target = message.mentions.members.first();
      if (!target) return message.reply("❌ Usage: ?undeveloper @user");
      const role = message.guild.roles.cache.find(r => r.name.toLocaleLowerCase() === "developer");
      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      if (!role) return message.reply("❌ The Developer role was not found in this server.");
      if (role.managed || role.id === message.guild.id || !botMember || role.position >= botMember.roles.highest.position) return message.reply("❌ LEADER cannot manage the Developer role. Move LEADER's highest role above Developer.");
      if (message.guild.ownerId !== message.author.id && role.position >= message.member.roles.highest.position) return message.reply("❌ You cannot remove a role equal to or higher than your highest role.");
      if (target.id !== message.author.id && message.member.roles.highest.position <= target.roles.highest.position && message.guild.ownerId !== message.author.id) return message.reply("❌ You cannot manage a member whose highest role is equal to or higher than yours.");
      try {
        if (!target.roles.cache.has(role.id)) return message.reply(`ℹ️ ${target} does not have the Developer role.`);
        await target.roles.remove(role, `Role shortcut ?undeveloper used by ${message.author.tag}`);
        return message.reply(`✅ Removed **${role.name}** from ${target}.`);
      } catch (err) {
        console.error("?undeveloper role removal failed:", err);
        return message.reply("❌ Could not remove the Developer role. Check LEADER's role hierarchy and permissions.");
      }
    }

    // Configurable role shortcuts (for example ?member @user) saved by the dashboard.
    if (message.guild && lowerContent.startsWith("?")) {
      const shortcutName = lowerContent.split(/\s+/)[0].slice(1).replace(/[^a-z0-9_-]/g, "");
      const shortcut = (Array.isArray(dashboardRoleAliases[message.guild.id]) ? dashboardRoleAliases[message.guild.id] : []).find(a => a.name === shortcutName);
      if (shortcut) {
        const access = checkCommandAccess("giverole", message.member, message.author.id, null, message.guild.id, message.channel.id);
        if (!access.allowed) return message.reply({ content: formatCommandDenial(access.policy?.denialMessage, `?${shortcutName}`, message.author), allowedMentions: { users: [message.author.id] } }).catch(() => {});
        if (!message.member.permissions.has(PermissionFlagsBits.ManageRoles)) return message.reply("❌ You need Manage Roles permission to use this shortcut.");
        const target = message.mentions.members.first();
        if (!target) return message.reply(`❌ Usage: ?${shortcutName} @user`);
        const role = await message.guild.roles.fetch(shortcut.roleId).catch(() => null);
        const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
        if (!role || role.managed || role.id === message.guild.id || !botMember || role.position >= botMember.roles.highest.position) return message.reply("❌ This shortcut's role is missing or cannot be assigned. Update it in the dashboard.");
        if (message.guild.ownerId !== message.author.id && role.position >= message.member.roles.highest.position) return message.reply("❌ You cannot assign or remove a role equal to or higher than your highest role.");
        if (target.id !== message.author.id && message.member.roles.highest.position <= target.roles.highest.position && message.guild.ownerId !== message.author.id) return message.reply("❌ You cannot manage a member whose highest role is equal to or higher than yours.");
        try {
          if (shortcut.action === "remove") {
            if (!target.roles.cache.has(role.id)) return message.reply(`ℹ️ ${target} does not have the **${role.name}** role.`);
            await target.roles.remove(role, `Role shortcut ?${shortcutName} used by ${message.author.tag}`);
            return message.reply(`✅ Removed **${role.name}** from ${target}.`);
          }
          if (target.roles.cache.has(role.id)) return message.reply(`ℹ️ ${target} already has the **${role.name}** role.`);
          await target.roles.add(role, `Role shortcut ?${shortcutName} used by ${message.author.tag}`);
          return message.reply(`✅ Added **${role.name}** to ${target}.`);
        } catch (err) {
          console.error(`Role shortcut ?${shortcutName} failed:`, err);
          return message.reply(`❌ Could not ${shortcut.action === "remove" ? "remove" : "assign"} that role. Check LEADER's role hierarchy and permissions.`);
        }
      }
    }

    // Run special-welcome prefix handlers only after command permissions have passed.
    const specialWelcomeHandled = await specialWelcome.handleMessage(message);
    if (specialWelcomeHandled) return;

    // Send the command reference PDF by DM.
    if (["?modpdf", "?commands"].includes(lowerContent)) {
      try {
        await message.reply("Check your DM ✅");

        const commandsPdfPath = path.join(__dirname, "Leader-Commands.pdf");
        if (!fs.existsSync(commandsPdfPath)) {
          console.error("commands.pdf not found:", commandsPdfPath);
          return message.author.send(
            "❌ I couldn't find the command guide PDF on the bot server."
          ).catch(() => {});
        }

        const commandsPdf = new AttachmentBuilder(commandsPdfPath, {
          name: "Leader-Commands.pdf"
        });

        await message.author.send({
          content: "📘 **Leader Bot — Command Reference**\n\nHere is the complete command guide:",
          files: [commandsPdf]
        });
      } catch (err) {
        console.error("Could not send command PDF DM:", err);
        // If the user's DMs are closed, send a helpful message in the server.
        await message.channel.send(
          `${message.author} ❌ I couldn't send you the PDF. Please enable DMs from server members and try \`?modpdf\` again.`
        ).catch(() => {});
      }
      return;
    }

    // Existing server activity analytics remain unchanged.
    recordMessageActivity(message.guild.id, message.author.id);
    recordModChatActivity(message);

    // Chat-level progression: one eligible message per member every 10 seconds.
    // Ignore empty/one-character messages and spam-like content; all role IDs are
    // selected by the owner in the dashboard and are never created by the bot.
    const chatText = String(message.content || "").trim();
    if (chatText.length >= 2) {
      const levelResult = recordChatLevelMessage(message.guild.id, message.author.id);
      if (levelResult?.milestone) {
        const config = getChatLevelConfig(message.guild.id);
        const targetRoleId = config.roles[String(levelResult.milestone.level)] || "";
        const mappedRoleIds = Object.values(config.roles).filter(Boolean);
        if (targetRoleId) {
          const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
          const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
          const targetRole = await message.guild.roles.fetch(targetRoleId).catch(() => null);
          if (member && targetRole && botMember?.permissions.has(PermissionFlagsBits.ManageRoles) && targetRole.position < botMember.roles.highest.position && !targetRole.managed) {
            const removeIds = mappedRoleIds.filter(id => id !== targetRoleId && member.roles.cache.has(id));
            if (removeIds.length) await member.roles.remove(removeIds, `Chat rank advanced to Level ${levelResult.milestone.level}`).catch(err => console.error("Chat rank old-role removal failed:", err.message));
            if (!member.roles.cache.has(targetRoleId)) await member.roles.add(targetRole, `Unlocked chat rank Level ${levelResult.milestone.level}`).catch(err => console.error("Chat rank role assignment failed:", err.message));
          }
        }
        const reward = levelResult.milestone.level === 40
          ? "\n\n🎮 **Milestone perk unlocked:** Gameplay with **CTC KING LIVE** in Free Fire. Contact the server team to arrange it."
          : levelResult.milestone.level === 50
            ? "\n\n🔥 **Milestone perk unlocked:** A Free Fire friend request from **CTC KING LIVE**. Coordinate the request with the server team."
            : "";
        // Level 1 is assigned silently; announcements begin from Level 5 onward.
        if (levelResult.milestone.level > 1) {
          await message.channel.send({ embeds: [new EmbedBuilder().setColor(0x8B78FF).setTitle("🏆 Chat Rank Unlocked!").setDescription(`${message.author} reached **Level ${levelResult.milestone.level} – ${levelResult.milestone.title}**!\nTotal eligible messages: **${levelResult.messages.toLocaleString("en-US")}**.${reward}`).setFooter({ text: "LEADER • Chat Reputation" }).setTimestamp()], allowedMentions: { users: [message.author.id] } }).catch(err => console.error("Chat rank announcement failed:", err.message));
        }
      }
    }

    if (lowerContent === "?rank" || lowerContent === "?chatrank") {
      const profile = getChatLevelProfile(message.guild.id, message.author.id);
      const nextLine = profile.nextLevel ? `\nNext milestone: **Level ${profile.nextLevel} – ${profile.nextTitle}**\nEligible messages remaining: **${profile.messagesToNext.toLocaleString("en-US")}**` : "\n🏆 You have reached the maximum chat level.";
      const embed = new EmbedBuilder().setColor(0x8B78FF).setTitle("🏆 Chat Rank • " + message.author.username).setDescription(`**${profile.title}**\nLevel **${profile.level}/50**\nEligible messages: **${profile.messages.toLocaleString("en-US")}**${nextLine}`).setThumbnail(message.author.displayAvatarURL({ size: 256 })).setFooter({ text: "LEADER • Chat Reputation" });
      await message.reply({ embeds: [embed], allowedMentions: { repliedUser: false } }).catch(() => {});
      return;
    }
    if (lowerContent === "?chatleaderboard" || lowerContent === "?chatlb") {
      const leaders = getChatLevelLeaderboard(message.guild.id, 10);
      if (!leaders.length) { await message.reply("No chat-level activity has been recorded yet.").catch(() => {}); return; }
      const lines = await Promise.all(leaders.map(async (entry, index) => {
        const user = await client.users.fetch(entry.userId).catch(() => null);
        return `**${index + 1}.** ${user ? user.username : "Unknown member"} — Level **${entry.level} ${entry.title}** · ${entry.messages.toLocaleString("en-US")} messages`;
      }));
      await message.reply({ embeds: [new EmbedBuilder().setColor(0x8B78FF).setTitle("🏆 Chat Level Leaderboard").setDescription(lines.join("\n")).setFooter({ text: "LEADER • Top 10 members" })] }).catch(() => {});
      return;
    }

    if (lowerContent === "?perks") {
      const profile = getChatLevelProfile(message.guild.id, message.author.id);
      const perks = [
        { level: 1, title: "Newcomer", messages: 0, reward: "Chat rank profile" },
        { level: 5, title: "Active Member", messages: 150, reward: "Custom rank colour" },
        { level: 10, title: "Regular", messages: 400, reward: "Exclusive chat badge" },
        { level: 15, title: "Contributor", messages: 850, reward: "Access to exclusive lounge" },
        { level: 20, title: "Established Member", messages: 1400, reward: "Custom nickname colour" },
        { level: 25, title: "Veteran", messages: 2150, reward: "Veteran badge + priority in community activities" },
        { level: 30, title: "Elite Member", messages: 3150, reward: "Elite lounge + exclusive profile frame" },
        { level: 35, title: "Distinguished Member", messages: 4400, reward: "Special announcement recognition" },
        { level: 40, title: "Executive", messages: 6000, reward: "Gameplay with CTC KING LIVE in Free Fire" },
        { level: 45, title: "Icon", messages: 7850, reward: "Icon badge + special community recognition" },
        { level: 50, title: "Legend", messages: 10000, reward: "Free Fire friend request from CTC KING LIVE" }
      ];
      const unlocked = perks.filter(item => profile.messages >= item.messages);
      const locked = perks.filter(item => profile.messages < item.messages);
      const makeEmbed = view => {
        const visible = view === "unlocked" ? unlocked : view === "locked" ? locked : perks;
        const heading = view === "unlocked" ? "Unlocked Perks" : view === "locked" ? "Locked Perks" : "All Chat Level Perks";
        const body = visible.map(item => {
          const isUnlocked = profile.messages >= item.messages;
          const state = isUnlocked ? "🟢 **UNLOCKED**" : "🔒 **LOCKED**";
          return `${state} · **Level ${item.level} — ${item.title}**\n${item.reward}\nRequired: **${item.messages.toLocaleString("en-US")} eligible messages**`;
        }).join("\n\n") || "Nothing to display.";
        return new EmbedBuilder()
          .setColor(view === "unlocked" ? 0x35B779 : view === "locked" ? 0x64748B : 0x8B78FF)
          .setTitle(`🎁 LEADER Rewards Center · ${heading}`)
          .setDescription(`Your progress: **${profile.messages.toLocaleString("en-US")} / 10,000** eligible messages\nCurrent rank: **Level ${profile.level} — ${profile.title}**\n\n${body}`)
          .setFooter({ text: "LEADER • Use ?rank to view your chat progress" });
      };
      const buttons = view => new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`chatperks_all_${message.author.id}`).setLabel("All Perks").setStyle(view === "all" ? ButtonStyle.Primary : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`chatperks_unlocked_${message.author.id}`).setLabel("Unlocked").setStyle(view === "unlocked" ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`chatperks_locked_${message.author.id}`).setLabel("Locked").setStyle(view === "locked" ? ButtonStyle.Danger : ButtonStyle.Secondary)
      );
      const sent = await message.reply({ embeds: [makeEmbed("all")], components: [buttons("all")] }).catch(() => null);
      if (!sent) return;
      const collector = sent.createMessageComponentCollector({ time: 5 * 60 * 1000 });
      collector.on("collect", async interaction => {
        if (interaction.user.id !== message.author.id) {
          await interaction.reply({ content: "These perk controls belong to the member who opened this menu. Use `?perks` to open your own.", ephemeral: true }).catch(() => {});
          return;
        }
        const [, view] = interaction.customId.match(/^chatperks_(all|unlocked|locked)_/) || [];
        if (!view) return interaction.deferUpdate().catch(() => {});
        await interaction.update({ embeds: [makeEmbed(view)], components: [buttons(view)] }).catch(() => {});
      });
      collector.on("end", async () => {
        await sent.edit({ components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`chatperks_expired_${message.author.id}`).setLabel("Menu expired · use ?perks again").setStyle(ButtonStyle.Secondary).setDisabled(true)
        )] }).catch(() => {});
      });
      return;
    }

    // AFK system: any normal message removes the sender's AFK status.
    if (afkUsers.has(message.author.id) && !lowerContent.startsWith("?afk")) {
      const afk = afkUsers.get(message.author.id);
      afkUsers.delete(message.author.id);
      await message.channel.send({
        embeds: [new EmbedBuilder().setTitle("👋 AFK Removed").setColor(0x2ECC71).setDescription(`${message.author} is no longer AFK.`).setTimestamp()]
      }).catch(() => {});
    }

    // Tell users when they mention someone who is AFK.
    const mentionedAfk = message.mentions.users.filter(u => afkUsers.has(u.id));
    if (mentionedAfk.size) {
      const lines = [...mentionedAfk.values()].map(u => {
        const afk = afkUsers.get(u.id);
        return `• ${u} — **AFK**${afk?.reason ? `: ${afk.reason}` : ""}`;
      });
      await message.channel.send({
        embeds: [new EmbedBuilder().setTitle("💤 AFK Notice").setColor(0x5865F2).setDescription(lines.join("\n")).setTimestamp()]
      }).catch(() => {});
    }

    // Consecutive identical-message anti-spam: A -> A -> A warns;
    // A -> B -> A does not. Case and repeated whitespace are normalized.
    await processAntiSpam(message);

    // Media-only channels: text-only messages are removed. Attachments must be
    // images/videos. Bot commands are not treated as media.
    if (mediaOnlyChannels.has(message.channel.id) && !message.author.bot) {
      const hasMedia = message.attachments.some(a => {
        const type = String(a.contentType || "").toLowerCase();
        return type.startsWith("image/") || type.startsWith("video/");
      });
      if (!hasMedia) {
        // Any text command (including commands for other bots such as "OwO daily")
        // starts a short cleanup window for the other bot's response.
        mediaBotTriggerUntil.set(message.channel.id, Date.now() + 30000);
        if (message.content.trim().startsWith("?")) {
          const notice = await message.channel.send({
            content: `${message.author} ❌ This is a **media-only channel**. Commands/text messages are not allowed here.`,
            allowedMentions: { users: [message.author.id] }
          }).catch(() => null);
          await message.delete().catch(() => {});
          if (notice) setTimeout(() => notice.delete().catch(() => {}), 4000);
        } else {
          await message.delete().catch(() => {});
        }
        return;
      }
    }

    if (lowerContent === "?afk" || lowerContent.startsWith("?afk ")) {
      const reason = message.content.trim().split(/\s+/).slice(1).join(" ") || "AFK";
      afkUsers.set(message.author.id, { reason, since: Date.now(), guildId: message.guild.id });
      const embed = new EmbedBuilder().setTitle("💤 AFK Enabled").setColor(0x5865F2).setDescription(`${message.author} is now AFK.\n**Reason:** ${reason}`).setTimestamp();
      return message.channel.send({ embeds: [embed] });
    }

    const activityCommandResult = await handleActivityCommand(message);
    if (activityCommandResult !== false) {
      return;
    }

    /* =========================
       DAILY MODERATOR ALERT COMMANDS
    ========================= */
    const alertConfigCommands = ["?setmodalert", "?setalerttime", "?setminreqvc", "?setminreqchat", "?setvcmod", "?setchatmod"];
    const alertCommand = lowerContent.split(/\s+/)[0];

    if (alertConfigCommands.includes(alertCommand)) {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      

      const st = getModAlertState(message.guild.id);
      const args = content.split(/\s+/);

      if (alertCommand === "?setmodalert") {
        st.channelId = message.channel.id;
        await saveModAlertState();
        return message.channel.send("✅ Daily moderator alert channel configured.");
      }
      if (alertCommand === "?setalerttime") {
        const time = parseAlertTime(args[1]);
        if (!time) return message.channel.send("❌ Invalid time. Example: `?setalerttime 7:30am`");
        st.alertTime = time;
        await saveModAlertState();
        return message.channel.send(`✅ Daily moderator alert time set to **${args[1]}** (${MOD_ALERT_TIME_ZONE}).`);
      }
      if (alertCommand === "?setminreqvc") {
        const seconds = parseVcRequirement(args[1]);
        if (!seconds || seconds < 60) return message.channel.send("❌ Invalid VC requirement. Example: `?setminreqvc 3h` or `2:30h`.");
        st.minVcSeconds = seconds;
        await saveModAlertState();
        return message.channel.send(`✅ Daily VC moderator requirement set to **${formatDurationShort(seconds)}**.`);
      }
      if (alertCommand === "?setminreqchat") {
        const count = Number(args[1]);
        if (!Number.isInteger(count) || count < 1) return message.channel.send("❌ Invalid message requirement. Example: `?setminreqchat 300`.");
        st.minChatMessages = count;
        await saveModAlertState();
        return message.channel.send(`✅ Daily Chat moderator requirement set to **${count} messages**.`);
      }
      if (alertCommand === "?setvcmod") {
        const role = message.mentions.roles.first();
        if (!role) return message.channel.send("❌ Use `?setvcmod @role`.");
        st.vcRoleId = role.id;
        await saveModAlertState();
        return message.channel.send(`✅ VC moderator role configured as ${role}.`);
      }
      if (alertCommand === "?setchatmod") {
        const role = message.mentions.roles.first();
        if (!role) return message.channel.send("❌ Use `?setchatmod @role`.");
        st.chatRoleId = role.id;
        await saveModAlertState();
        return message.channel.send(`✅ Chat moderator role configured as ${role}.`);
      }
    }

    if (lowerContent === "?modalertstatus") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      const st = getModAlertState(message.guild.id);
      return message.reply({
        embeds: [new EmbedBuilder()
          .setTitle("🛡️ Moderator Alert Status")
          .setColor(0x5865F2)
          .addFields(
            { name: "Alert channel", value: st.channelId ? `<#${st.channelId}>` : "Not configured", inline: true },
            { name: "Alert time", value: `${st.alertTime || "Not configured"} (${MOD_ALERT_TIME_ZONE})`, inline: true },
            { name: "VC role", value: st.vcRoleId ? `<@&${st.vcRoleId}>` : "Not configured", inline: true },
            { name: "Chat role", value: st.chatRoleId ? `<@&${st.chatRoleId}>` : "Not configured", inline: true },
            { name: "VC minimum", value: formatDurationShort(st.minVcSeconds), inline: true },
            { name: "Chat minimum", value: `${st.minChatMessages} messages`, inline: true }
          ).setTimestamp()]
      });
    }

    if (lowerContent === "?modalerttest") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      const sent = await sendDailyModAlert(message.guild, true);
      return message.reply(sent ? "✅ Moderator alert test sent." : "❌ Configure `?setmodalert` first.");
    }

    if (lowerContent === "?resetalert") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      const st = getModAlertState(message.guild.id);
      st.lastAlertDate = null;
      await saveModAlertState();
      return message.reply(`✅ Today's moderator-alert sent status was reset. Scheduled alert remains **${st.alertTime}** (${MOD_ALERT_TIME_ZONE}).`);
    }

    /* =========================
       AUTOMATIC NEW-MEMBER ROLES
    ========================= */
    if (isCommand("?setautorole") || lowerContent === "?autoroles" ||
        isCommand("?removeautorole") || lowerContent === "?clearautoroles") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");

      const guildId = message.guild.id;
      const current = getAutoRoleIds(guildId);

      if (lowerContent === "?autoroles") {
        const valid = current.map(id => message.guild.roles.cache.get(id)).filter(Boolean);
        return message.reply(valid.length
          ? `🤖 **Automatic New-Member Roles**\n${valid.map(r => `• ${r}`).join("\n")}`
          : "ℹ️ No automatic roles are configured.");
      }

      if (lowerContent === "?clearautoroles") {
        delete autoRoleConfig[guildId];
        await saveAutoRoles();
        return message.reply("✅ All automatic new-member roles have been cleared.");
      }

      const roles = message.mentions.roles.filter(role => role.id !== guildId);
      if (!roles.size) {
        return message.reply("❌ Use `?setautorole @role1 @role2 @role3`.");
      }

      if (isCommand("?removeautorole")) {
        const removeIds = new Set(roles.map(r => r.id));
        const next = current.filter(id => !removeIds.has(id));
        autoRoleConfig[guildId] = next;
        await saveAutoRoles();
        return message.reply(`✅ Removed automatic role(s): ${roles.map(r => `${r}`).join(" ")}`);
      }

      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      const unassignable = roles.filter(role => botMember && (role.managed || role.position >= botMember.roles.highest.position));
      if (unassignable.size) {
        return message.reply(`❌ I cannot automatically give ${unassignable.map(r => `${r}`).join(" ")}. Move those roles below my highest role and try again.`);
      }

      const next = [...new Set([...current, ...roles.map(r => r.id)])];
      autoRoleConfig[guildId] = next;
      await saveAutoRoles();
      return message.reply(`✅ New members will automatically receive: ${formatRoleMentions(message.guild, next)}\nUse \`?autoroles\` to view them.`);
    }

    /* =========================
       MODERATION LOG CONFIG
    ========================= */
    if (lowerContent === "?modlogs" || isCommand("?setmodlogs") ||
        isCommand("?setmessagelog") || lowerContent === "?messagelog" ||
        isCommand("?setvoicelog") || lowerContent === "?voicelog" ||
        isCommand("?setchannellog") || lowerContent === "?channellog" ||
        isCommand("?setrolelog") || lowerContent === "?rolelog" ||
        isCommand("?setmemberlog") || lowerContent === "?memberlog") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");

      const settings = moderationLogConfig[message.guild.id] || (moderationLogConfig[message.guild.id] = {});
      const save = () => saveJson(MODLOG_CONFIG_FILE, moderationLogConfig);

      if (lowerContent === "?modlogs") {
        const labels = [
          ["mod", "🛡️ Moderation", "Moderation actions"],
          ["message", "💬 Messages", "Message edits/deletions"],
          ["voice", "🔊 Voice", "Voice joins/leaves/changes"],
          ["channel", "📺 Channels", "Channel changes"],
          ["role", "🎭 Roles", "Role creation/deletion/updates"],
          ["member", "👤 Members", "Member joins/leaves/profile/role changes"]
        ];
        const lines = labels.map(([key, label, desc]) =>
          `${label}: ${settings[key] ? `<#${settings[key]}>` : "Not configured"} — ${desc}`
        );
        return message.reply({
          embeds: [new EmbedBuilder()
            .setTitle("🛡️ Leader • Moderation Log Configuration")
            .setColor(0x5865F2)
            .setDescription(lines.join("\n"))
            .setFooter({ text: "Use the set...log commands to configure each category." })
            .setTimestamp()]
        });
      }

      const command = lowerContent.split(/\s+/)[0];
      const category = command === "?setmodlogs" ? "mod" :
        command === "?setmessagelog" ? "message" :
        command === "?setvoicelog" ? "voice" :
        command === "?setchannellog" ? "channel" :
        command === "?setrolelog" ? "role" :
        command === "?setmemberlog" ? "member" : null;

      if (!category) {
        const current = settings[command === "?messagelog" ? "message" : command === "?voicelog" ? "voice" : command === "?channellog" ? "channel" : command === "?memberlog" ? "member" : "role"];
        return message.reply(current ? `📋 Log channel: <#${current}>` : "📋 That log category is not configured.");
      }

      const channel = message.mentions.channels.first();
      if (!channel?.isTextBased()) {
        const examples = {
          mod: "?setmodlogs #mod-logs",
          message: "?setmessagelog #messages-log",
          voice: "?setvoicelog #voice-log",
          channel: "?setchannellog #channel-log",
          role: "?setrolelog #role-log",
          member: "?setmemberlog #member-log"
        };
        return message.reply(`❌ Use \`${examples[category]}\`.`);
      }

      settings[category] = channel.id;
      await save();
      const names = { mod: "Moderation", message: "Message", voice: "Voice", channel: "Channel", role: "Role", member: "Member" };
      return message.reply(`✅ **${names[category]} logs** are now configured for ${channel}.`);
    }

    /* =========================
       MEDIA-ONLY CHANNEL
    ========================= */
    if (lowerContent === "?setmedia") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      mediaOnlyChannels.add(message.channel.id);
      await saveJson(MEDIA_ONLY_FILE, Object.fromEntries([...mediaOnlyChannels].map(id => [id, true])));
      await message.channel.send("📸 **Media-only mode enabled.** Only images and videos are allowed in this channel.");
      return;
    }

    if (lowerContent === "?removemedia") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      mediaOnlyChannels.delete(message.channel.id);
      await saveJson(MEDIA_ONLY_FILE, Object.fromEntries([...mediaOnlyChannels].map(id => [id, true])));
      return message.reply("✅ Media-only mode disabled for this channel.");
    }

    /* =========================
       CHANNEL SHORTCUTS
       ?setas chat -> current channel
       ?m chat inside any message -> channel mention
    ========================= */

    if (isCommand("?setdailyreportrole")) {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      const role = message.mentions.roles.first();
      if (!role) return message.reply("❌ Use `?setdailyreportrole @role`");
      try {
        await setDailyReportRole(message.guild.id, role.id);
        return message.reply(`✅ Daily report role set to ${role}.`);
      } catch (error) {
        console.error("Daily report role save failed:", error.message);
        return message.reply("❌ I could not save this setting to persistent storage. Please try again.");
      }
    }

    if (lowerContent === "?setasprogressviewchannel") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");
      if (!message.channel.isTextBased()) return message.reply("❌ This channel cannot be used.");
      try {
        await setProgressViewChannel(message.guild.id, message.channel.id);
        return message.reply(`✅ Daily progression reports will be sent in ${message.channel}.`);
      } catch (error) {
        console.error("Progression channel save failed:", error.message);
        return message.reply("❌ I could not save this setting to persistent storage. Please try again.");
      }
    }

    // Server-wide progression graphs. No individual-user statistics are shown.
    if (lowerContent === "?progress" || /^\?progress\s+\d+$/.test(lowerContent)) {
      const progressKey = `${message.guild.id}:${message.author.id}`;
      const lastProgressAt = progressCommandCooldowns.get(progressKey) || 0;
      const progressWait = 30_000 - (Date.now() - lastProgressAt);
      if (progressWait > 0) return message.reply(`⏳ Please wait ${Math.ceil(progressWait / 1000)} seconds before generating another progress report.`);
      progressCommandCooldowns.set(progressKey, Date.now());
      if (progressCommandCooldowns.size > 5000) {
        const cutoff = Date.now() - 60_000;
        for (const [key, timestamp] of progressCommandCooldowns) if (timestamp < cutoff) progressCommandCooldowns.delete(key);
      }
      const parts = content.split(/\s+/);
      let days = Number(parts[1] || 7);
      if (!Number.isInteger(days) || days < 2) days = 7;
      days = Math.min(days, 30);

      try {
        const stats = getDayStats(message.guild.id);
        const images = await getProgressionImages(message.guild.id, days);
        await message.channel.send({
          content: [
            `📊 **TODAY'S SERVER PROGRESS REPORT — ${stats.key}**`,
            "",
            `💬 **MEMBERS TEXTED:** ${stats.textedMembers}`,
            `🎙️ **MEMBERS IN VC:** ${stats.vcMembers}`,
            `💬 **TOTAL MESSAGES:** ${stats.messages.toLocaleString("en-US")}`,
            `⏱️ **TOTAL VOICE TIME:** ${formatReportDuration(stats.vcSeconds)}`,
            `👋 **NEW MEMBERS:** ${stats.newMembers}`,
            `🟢 **PEAK ONLINE:** ${stats.peakOnline}`
          ].join("\n")
        });
        await message.channel.send({ files: [images[0]] });
        await message.channel.send({ files: [images[1]] });
      } catch (err) {
        console.error("Progression graph error:", err);
        await message.reply("❌ I couldn't generate the progression graphs. Check the bot logs.");
      }
      return;
    }

    if (isCommand("?setas")) {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");

      const args = content.split(/\s+/);
      const name = shortcutName(args[1]);

      if (!name) {
        return message.reply("❌ Use `?setas chat` to save the current channel as a shortcut.");
      }

      if (name === "m") {
        return message.reply("❌ `m` is reserved for channel shortcuts. Choose another shortcut name.");
      }

      if (!message.channel.isTextBased()) {
        return message.reply("❌ This channel cannot be used as a shortcut.");
      }

      if (!channelShortcuts[message.guild.id]) channelShortcuts[message.guild.id] = {};
      channelShortcuts[message.guild.id][name] = message.channel.id;
      await saveChannelShortcuts();

      return message.reply(`✅ Shortcut **${name}** saved for this channel.`);
    }

    if (isCommand("?removeas")) {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");

      const args = content.split(/\s+/);
      const name = shortcutName(args[1]);
      const guildShortcuts = channelShortcuts[message.guild.id] || {};

      if (!name) return message.reply("❌ Use `?removeas chat`.");
      if (!guildShortcuts[name]) return message.reply("❌ That shortcut is not set.");

      delete guildShortcuts[name];
      await saveChannelShortcuts();
      return message.reply(`✅ Shortcut **${name}** removed.`);
    }

    if (lowerContent === "?listas") {
      if (!manageGuild) return message.reply("❌ You need **Manage Server** permission.");

      const guildShortcuts = channelShortcuts[message.guild.id] || {};
      const entries = Object.entries(guildShortcuts);
      if (!entries.length) return message.reply("ℹ️ No channel shortcuts are set.");

      return message.reply(entries.map(([name, channelId]) => `• **${name}** → <#${channelId}>`).join("\n"));
    }

    // ?m <shortcut> can appear anywhere inside a message.
    // Example: "I AM GOING TO ?m chat" -> "I AM GOING TO #chat".
    // Discord bots cannot edit another user's message, so the original message
    // is left untouched and the bot sends the expanded version as a new message.
    if (/\?m\s+[a-zA-Z0-9_-]+/i.test(content)) {
      loadChannelShortcuts();

      const guildShortcuts = channelShortcuts[message.guild.id] || {};
      let changed = false;
      let missingName = null;

      const expanded = content.replace(/\?m\s+([a-zA-Z0-9_-]+)/gi, (full, rawName) => {
        const name = shortcutName(rawName);
        const channelId = guildShortcuts[name];

        if (!channelId) {
          missingName = name;
          return full;
        }

        changed = true;
        return `<#${channelId}>`;
      });

      if (missingName && !changed) {
        return message.reply(`❌ Shortcut **${missingName}** is not set. Use \`?setas ${missingName}\` first.`);
      }

      if (changed) {
        try {
          await message.channel.send({
            content: expanded
          });
        } catch (err) {
          console.error("Channel shortcut expansion error:", err);
          return message.reply("❌ I couldn't send the expanded message. Check my **View Channel** and **Send Messages** permissions.");
        }

        return;
      }
    }

    await handleActivityMessage(message);

    /* =========================
       MESSAGE TRACKING
    ========================= */

    addMessage(
      message.author.id,
      message.guild.id,
      1
    );


    /* =========================
       MODERATION COMMANDS
       ?kick @user [reason]
       ?ban @user [reason]
       ?unban <userId> [reason]
       ?timeout @user <duration> [reason]
       ?untimeout @user
       ?clear / ?purge <1-100>
       ?slowmode <seconds>
       ?lock / ?unlock
    ========================= */

    const moderationTarget = () => message.mentions.members.first() || null;
    const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);

    function canModerateTarget(target, actionName) {
      if (!target) return `❌ Please mention a user.`;
      if (target.id === message.author.id) return `❌ You cannot ${actionName} yourself.`;
      if (target.id === message.guild.ownerId) return `❌ You cannot ${actionName} the server owner.`;
      if (target.id === botMember?.id) return `❌ You cannot ${actionName} me.`;
      const actorIsOwner = message.author.id === message.guild.ownerId;
      if (!actorIsOwner && target.roles.highest.position >= message.member.roles.highest.position) {
        return `❌ You cannot ${actionName} a member whose highest role is equal to or higher than yours.`;
      }
      if (botMember && target.roles.highest.position >= botMember.roles.highest.position) {
        return `❌ I cannot ${actionName} that user because their highest role is above or equal to mine.`;
      }
      return null;
    }

    function parseDuration(input) {
      const match = String(input || "").trim().toLowerCase().match(/^(\d+(?:\.\d+)?)(s|m|h|d)$/);
      if (!match) return null;
      const value = Number(match[1]);
      const unit = match[2];
      const multiplier = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit];
      const ms = value * multiplier;
      if (!Number.isFinite(ms) || ms <= 0) return null;
      return ms;
    }

    if (isCommand("?kick")) {
      if (!message.member.permissions.has(PermissionFlagsBits.KickMembers)) return message.reply("❌ You don't have permission to kick members.");
      const target = moderationTarget();
      const hierarchyError = canModerateTarget(target, "kick");
      if (hierarchyError) return message.reply(hierarchyError);
      const reason = message.content.split(/\s+/).slice(2).join(" ") || "No reason provided";
      try {
        await target.kick(reason.slice(0, 512));
        await sendModerationLog(message.guild, "kick", { user: `${target}`, moderator: `${message.member}`, reason });
        return message.reply(`👢 ${target.user.tag} has been kicked.`);
      } catch (err) {
        console.error("Kick error:", err);
        return message.reply("❌ I couldn't kick that user. Check my **Kick Members** permission and role hierarchy.");
      }
    }

    if (isCommand("?ban")) {
      if (!message.member.permissions.has(PermissionFlagsBits.BanMembers)) return message.reply("❌ You don't have permission to ban members.");
      const target = moderationTarget();
      const hierarchyError = canModerateTarget(target, "ban");
      if (hierarchyError) return message.reply(hierarchyError);
      const reason = message.content.split(/\s+/).slice(2).join(" ") || "No reason provided";
      try {
        await target.ban({ reason: reason.slice(0, 512), deleteMessageSeconds: 0 });
        await sendModerationLog(message.guild, "ban", { user: `${target}`, moderator: `${message.member}`, reason });
        return message.reply(`🔨 ${target.user.tag} has been banned.`);
      } catch (err) {
        console.error("Ban error:", err);
        return message.reply("❌ I couldn't ban that user. Check my **Ban Members** permission and role hierarchy.");
      }
    }

    if (isCommand("?unban")) {
      if (!message.member.permissions.has(PermissionFlagsBits.BanMembers)) return message.reply("❌ You don't have permission to unban members.");
      const args = message.content.trim().split(/\s+/);
      const userId = args[1];
      if (!/^\d{15,25}$/.test(userId || "")) return message.reply("❌ Use `?unban <userID> [reason]`.");
      const reason = args.slice(2).join(" ") || "No reason provided";
      try {
        await message.guild.members.unban(userId, reason.slice(0, 512));
        await sendModerationLog(message.guild, "unban", { user: `<@${userId}>`, moderator: `${message.member}`, reason });
        return message.reply(`🔓 <@${userId}> has been unbanned.`);
      } catch (err) {
        console.error("Unban error:", err);
        return message.reply("❌ I couldn't unban that user. Check the ID and my **Ban Members** permission.");
      }
    }

    if (isCommand("?timeout") || isCommand("?mute")) {
      if (!message.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return message.reply("❌ You don't have permission to timeout/mute members.");
      const target = moderationTarget();
      const hierarchyError = canModerateTarget(target, "timeout");
      if (hierarchyError) return message.reply(hierarchyError);
      const args = message.content.trim().split(/\s+/);
      const durationToken = args[2];
      const ms = parseDuration(durationToken);
      if (!ms) return message.reply("❌ Use a valid duration such as `30s`, `5m`, `2h`, or `1d`.");
      if (ms > 28 * 24 * 60 * 60 * 1000) return message.reply("❌ Discord allows a maximum timeout of 28 days.");
      const reason = args.slice(3).join(" ") || "No reason provided";
      try {
        await target.timeout(ms, reason.slice(0, 512));
        await sendModerationLog(message.guild, "timeout", { user: `${target}`, moderator: `${message.member}`, reason, details: `Duration: **${durationToken}**` });
        return message.reply(`🔇 ${target.user.tag} has been timed out for **${durationToken}**.`);
      } catch (err) {
        console.error("Timeout error:", err);
        return message.reply("❌ I couldn't timeout that user. Check my **Moderate Members** permission and role hierarchy.");
      }
    }

    if (isCommand("?untimeout") || isCommand("?unmute")) {
      if (!message.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return message.reply("❌ You don't have permission to remove timeouts.");
      const target = moderationTarget();
      const hierarchyError = canModerateTarget(target, "unmute");
      if (hierarchyError) return message.reply(hierarchyError);
      if (!target.isCommunicationDisabled()) return message.reply("ℹ️ That user is not currently timed out/muted.");
      try {
        await target.timeout(null, "Timeout removed by moderator");
        await sendModerationLog(message.guild, "unmute", { user: `${target}`, moderator: `${message.member}`, action: "Timeout removed" });
        return message.reply(`🔊 ${target.user.tag} has been unmuted.`);
      } catch (err) {
        console.error("Unmute error:", err);
        return message.reply("❌ I couldn't unmute that user. Check my **Moderate Members** permission and role hierarchy.");
      }
    }

    if (isCommand("?slowmode")) {
      if (!message.member.permissions.has(PermissionFlagsBits.ManageChannels)) return message.reply("❌ You don't have permission to manage this channel.");
      const seconds = Number(message.content.trim().split(/\s+/)[1]);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 21600) return message.reply("❌ Use `?slowmode <0-21600>` seconds.");
      if (!message.channel.isTextBased() || typeof message.channel.setRateLimitPerUser !== "function") return message.reply("❌ This channel doesn't support slowmode.");
      try {
        await message.channel.setRateLimitPerUser(seconds, `Slowmode changed by ${message.author.tag}`);
        return message.reply(`🐌 Slowmode set to **${seconds}s**.`);
      } catch (err) {
        console.error("Slowmode error:", err);
        return message.reply("❌ I couldn't change slowmode. Check my **Manage Channels** permission.");
      }
    }

    if (lowerContent === "?lock" || lowerContent === "?unlock") {
      if (!message.member.permissions.has(PermissionFlagsBits.ManageChannels)) return message.reply("❌ You don't have permission to manage this channel.");
      if (!message.channel.isTextBased() || !message.channel.permissionOverwrites?.edit) return message.reply("❌ This channel cannot be locked/unlocked.");
      const everyone = message.guild.roles.everyone;
      try {
        if (lowerContent === "?lock") {
          await message.channel.permissionOverwrites.edit(everyone, { SendMessages: false }, { reason: `Locked by ${message.author.tag}` });
          await sendModerationLog(message.guild, "channel", { channel: `${message.channel}`, moderator: `${message.member}`, action: "Locked" });
          return message.reply("🔒 Channel locked. Members cannot send messages here.");
        }
        await message.channel.permissionOverwrites.edit(everyone, { SendMessages: null }, { reason: `Unlocked by ${message.author.tag}` });
        await sendModerationLog(message.guild, "channel", { channel: `${message.channel}`, moderator: `${message.member}`, action: "Unlocked" });
        return message.reply("🔓 Channel unlocked.");
      } catch (err) {
        console.error("Channel lock error:", err);
        return message.reply("❌ I couldn't change the channel lock. Check my **Manage Channels** permission.");
      }
    }

    /* =========================
       PURGE COMMAND
       ?purge 10
    ========================= */

    if (
      isCommand("?purge") ||
      isCommand("?clear")
    ) {

      if (
        !message.member.permissions.has(
          PermissionFlagsBits.ManageMessages
        )
      ) {
        return message.reply(
          "❌ You don't have permission to delete messages."
        );
      }

      const args =
        message.content.trim().split(/\s+/);

      const amount =
        parseInt(args[1], 10);

      if (
        Number.isNaN(amount) ||
        amount < 1 ||
        amount > 100
      ) {
        return message.reply(
          "❌ Usage: `?purge <1-100>` or `?clear <1-100>`"
        );
      }

      try {

        const deleted =
          await message.channel.bulkDelete(
            amount,
            true
          );

        await sendModerationLog(message.guild, "purge", {
          channel: `${message.channel}`,
          moderator: `${message.member}`,
          action: `Purged ${deleted.size} message(s)`,
          details: `Requested amount: **${amount}**`
        });

        await message.delete()
          .catch(() => {});

        const confirmation =
          await message.channel.send(
            `🧹 Successfully deleted **${deleted.size}** messages.`
          );

        setTimeout(() => {
          confirmation
            .delete()
            .catch(() => {});
        }, 3000);

      } catch (err) {

        console.error(
          "Purge error:",
          err
        );

        return message.channel.send(
          "❌ I couldn't delete those messages. Make sure I have **Manage Messages** permission and the messages are eligible for bulk deletion."
        );
      }

      return;
    }

    /* =========================
       WARN / UNWARN / WARNS
    ========================= */
    if (lowerContent === "?warns" || lowerContent.startsWith("?warns ")) {
      if (!message.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return message.reply("❌ You don't have permission to view warnings.");
      const target = message.mentions.members.first();
      if (!target) return message.reply("❌ Use `?warns @user`.");
      const list = getWarnings(message.guild.id, target.id);
      if (!list.length) return message.reply(`✅ **${target.user.tag}** has no warnings in the last 24 hours.`);
      const desc = list.map((w, i) => `**#${i + 1}** • Case \`${w.caseId}\` • <t:${Math.floor(w.timestamp / 1000)}:R>\n${w.automatic ? "🤖 Automatic" : "🛡️ Moderator"} • ${w.reason}`).join("\n\n");
      return message.channel.send({ embeds: [new EmbedBuilder().setTitle(`⚠️ Warnings • ${target.user.tag}`).setColor(0xF39C12).setDescription(desc.slice(0, 4096)).setFooter({ text: `Leader • ${list.length} warning(s) in the last 24 hours` })] });
    }

    if (lowerContent.startsWith("?warn ") || lowerContent === "?warn") {
      if (!message.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return message.reply("❌ You don't have permission to warn members.");
      const target = message.mentions.members.first();
      if (!target) return message.reply("❌ Use `?warn @user [reason]`.");
      const reason = message.content.split(/\s+/).slice(2).join(" ") || "No reason provided";
      await issueWarning(message.guild, target, message.member, reason, false, message.channel);
      return;
    }

    if (isCommand("?unwarn")) {
      if (!message.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return message.reply("❌ You don't have permission to remove warnings.");
      const target = message.mentions.members.first();
      if (!target) return message.reply("❌ Use `?unwarn @user`.");
      const removed = removeLatestWarning(message.guild.id, target.id);
      if (!removed) return message.reply("ℹ️ That member has no warnings in the last 24 hours.");
      await sendModerationLog(message.guild, "unwarning", { user: `${target}`, moderator: `${message.member}`, reason: removed.reason, caseId: removed.caseId });
      return message.channel.send(`✅ Removed warning case \`${removed.caseId}\` from ${target}.`);
    }

    /* =========================
       SET NICKNAME
    ========================= */

    if (
      isCommand("?setnick")
    ) {

      if (
        !message.member.permissions.has(
          PermissionFlagsBits.ManageNicknames
        )
      ) {
        return message.reply(
          "❌ You don't have permission to change nicknames."
        );
      }

      const target =
        message.mentions.members.first();

      if (!target) {
        return message.reply(
          "❌ Please mention the user."
        );
      }

      const nickname =
        message.content
          .split(" ")
          .slice(2)
          .join(" ");

      if (!nickname) {
        return message.reply(
          "❌ Please provide a nickname."
        );
      }

      try {

        await target.setNickname(
          nickname
        );

        return message.channel.send(
          `✅ Changed ${target}'s nickname to **${nickname}**`
        );

      } catch (err) {

        return message.reply(
          "❌ I can't change that user's nickname. Check my role position and permissions."
        );
      }
    }

    /* =========================
       ROLE COMMANDS
    ========================= */

    if (isCommand("?giverole")) {
      if (!message.member.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return message.reply("❌ You don't have permission to manage roles.");
      }

      const target = message.mentions.members.first();
      // The role can be mentioned in the command so Discord resolves it
      // automatically. The bot NEVER mentions the role in its own messages.
      const role = message.mentions.roles.first() || (() => {
        const roleInput = message.content
          .replace(/^\?giverole\s+/i, "")
          .replace(target ? target.toString() : "", "")
          .trim();
        return message.guild.roles.cache.find(
          r => r.id === roleInput || r.name.toLowerCase() === roleInput.toLowerCase()
        );
      })();

      if (!target) {
        return message.reply("❌ Please mention the user.");
      }

      if (!role) {
        return message.reply("❌ Role not found. Mention the role or enter its exact name/ID.");
      }

      if (role.managed) {
        return message.reply("❌ I can't manage this role.");
      }

      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      const actorIsOwner = message.author.id === message.guild.ownerId;
      if (role.position >= (botMember?.roles.highest.position ?? -1)) return message.reply("❌ I can't manage this role because it is above or equal to my highest role.");
      if (!actorIsOwner && role.position >= message.member.roles.highest.position) return message.reply("❌ You cannot assign a role equal to or higher than your highest role.");
      if (!actorIsOwner && target.id !== message.author.id && target.roles.highest.position >= message.member.roles.highest.position) return message.reply("❌ You cannot manage a member whose highest role is equal to or higher than yours.");

      try {
        await target.roles.add(role);

        return message.channel.send({
          content: `✅ Added **${role.name}** to **${target.displayName}**.`,
          allowedMentions: { parse: [] }
        });
      } catch (err) {
        console.error("Give role error:", err);

        return message.reply({
          content: "❌ I couldn't give that role. Check my permissions and role position.",
          allowedMentions: { parse: [] }
        });
      }
    }

    if (isCommand("?removerole")) {
      if (!message.member.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return message.reply("❌ You don't have permission to manage roles.");
      }

      const target = message.mentions.members.first();
      // The role can be mentioned in the command so Discord resolves it
      // automatically. The bot NEVER mentions the role in its own messages.
      const role = message.mentions.roles.first() || (() => {
        const roleInput = message.content
          .replace(/^\?removerole\s+/i, "")
          .replace(target ? target.toString() : "", "")
          .trim();
        return message.guild.roles.cache.find(
          r => r.id === roleInput || r.name.toLowerCase() === roleInput.toLowerCase()
        );
      })();

      if (!target) {
        return message.reply("❌ Please mention the user.");
      }

      if (!role) {
        return message.reply("❌ Role not found. Mention the role or enter its exact name/ID.");
      }

      if (role.managed) {
        return message.reply("❌ I can't manage this role.");
      }

      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      const actorIsOwner = message.author.id === message.guild.ownerId;
      if (role.position >= (botMember?.roles.highest.position ?? -1)) return message.reply("❌ I can't manage this role because it is above or equal to my highest role.");
      if (!actorIsOwner && role.position >= message.member.roles.highest.position) return message.reply("❌ You cannot remove a role equal to or higher than your highest role.");
      if (!actorIsOwner && target.id !== message.author.id && target.roles.highest.position >= message.member.roles.highest.position) return message.reply("❌ You cannot manage a member whose highest role is equal to or higher than yours.");

      try {
        await target.roles.remove(role);

        return message.channel.send({
          content: `✅ Removed **${role.name}** from **${target.displayName}**.`,
          allowedMentions: { parse: [] }
        });
      } catch (err) {
        console.error("Remove role error:", err);

        return message.reply({
          content: "❌ I couldn't remove that role. Check my permissions and role position.",
          allowedMentions: { parse: [] }
        });
      }
    }

    /* =========================
       MUTE
    ========================= */

    if (
      isCommand("?mute")
    ) {

      if (
        !message.member.permissions.has(
          PermissionFlagsBits.ModerateMembers
        )
      ) {
        return message.reply(
          "❌ You don't have permission to mute members."
        );
      }

      const target =
        message.mentions.members.first();

      if (!target) {
        return message.reply(
          "❌ Please mention a user."
        );
      }

      const duration =
        message.content
          .split(" ")[2];

      if (!duration) {
        return message.reply(
          "❌ Please provide a duration (60s, 5m, 4h, 2d)."
        );
      }

      let ms = 0;

      if (duration.endsWith("s")) {
        ms =
          parseInt(duration) *
          1000;

      } else if (duration.endsWith("m")) {
        ms =
          parseInt(duration) *
          60 *
          1000;

      } else if (duration.endsWith("h")) {
        ms =
          parseInt(duration) *
          60 *
          60 *
          1000;

      } else if (duration.endsWith("d")) {
        ms =
          parseInt(duration) *
          24 *
          60 *
          60 *
          1000;

      } else {

        return message.reply(
          "❌ Invalid duration. Use s, m, h, or d."
        );
      }

      if (!Number.isFinite(ms) || ms <= 0) {
        return message.reply(
          "❌ Invalid duration."
        );
      }

      try {

        await target.timeout(ms);

        return message.channel.send(
          `🔇 ${target} has been muted for ${duration}.`
        );

      } catch (err) {

        return message.reply(
          "❌ I can't mute that user. Check my permissions and role position."
        );
      }
    }

    /* =========================
       UNMUTE
    ========================= */

    if (
      isCommand("?unmute")
    ) {

      if (
        !message.member.permissions.has(
          PermissionFlagsBits.ModerateMembers
        )
      ) {
        return message.reply(
          "❌ You don't have permission to unmute members."
        );
      }

      const target =
        message.mentions.members.first();

      if (!target) {
        return message.reply(
          "❌ Please mention a user."
        );
      }

      if (
        !target.isCommunicationDisabled()
      ) {
        return message.reply(
          "❌ That user is not muted."
        );
      }

      try {

        await target.timeout(null);

        return message.channel.send(
          `🔊 ${target} has been unmuted.`
        );

      } catch (err) {

        return message.reply(
          "❌ I can't unmute that user."
        );
      }
    }

    /* =========================
       ADD INSTAGRAM
    ========================= */

    if (
      isCommand("?addinsta")
    ) {

      const username =
        message.content
          .split(" ")[1];

      if (!username) {
        return message.reply(
          "❌ Please provide an Instagram username."
        );
      }

      setInstagram(
        message.author.id,
        message.guild.id,
        username
      );

      const role =
        message.guild.roles.cache.find(
          r =>
            r.name === "Instagram user"
        );

      if (role) {
        await message.member.roles
          .add(role)
          .catch(err =>
            console.error(
              "Instagram role add error:",
              err
            )
          );
      }

      return message.reply(
        `✅ Instagram username set to ${username}`
      );
    }

    /* =========================
       REMOVE INSTAGRAM
    ========================= */

    if (
      isCommand("?removeinsta")
    ) {

      removeInstagram(
        message.author.id,
        message.guild.id
      );

      const role =
        message.guild.roles.cache.find(
          r =>
            r.name === "Instagram user"
        );

      if (!role) {
        return message.reply(
          "❌ Role 'Instagram user' not found."
        );
      }

      try {

        await message.member.roles
          .remove(role);

      } catch (err) {

        console.error(err);

        return message.reply(
          `❌ Role error: ${err.message}`
        );
      }

      return message.reply(
        "✅ Instagram username removed."
      );
    }

    /* =========================
       VIEW INSTAGRAM
    ========================= */

    if (
      isCommand("?insta")
    ) {

      const target =
        message.mentions.users.first() ||
        message.author;

      const user =
        getUser(
          target.id,
          message.guild.id
        );

      if (!user.instagram) {
        return message.reply(
          "❌ No Instagram username set."
        );
      }

      return message.channel.send(
        `📸 ${target.username}'s Instagram:\nhttps://instagram.com/${user.instagram}`
      );
    }
  }
);

/* =========================
   AUTOMATIC MODERATION AUDIT LOGS
========================= */

client.on("messageDelete", async message => {
  if (!message.guild || message.author?.bot) return;
  const executor = await auditExecutor(message.guild, 72, message.author?.id);
  await sendModerationLog(message.guild, "messageDelete", {
    user: message.author ? `${message.author}` : "Unknown user",
    channel: `${message.channel}`,
    moderator: executor ? `${executor}` : "Unknown / self-delete",
    content: message.content || "[content unavailable]"
  });
});

client.on("messageUpdate", async (oldMessage, newMessage) => {
  if (!newMessage.guild || newMessage.author?.bot) return;
  const before = oldMessage.content || "[content unavailable]";
  const after = newMessage.content || "[content unavailable]";
  if (before === after) return;
  await sendModerationLog(newMessage.guild, "messageEdit", { user: `${newMessage.author}`, channel: `${newMessage.channel}`, before, after });
});

client.on("guildBanAdd", async ban => {
  const executor = await auditExecutor(ban.guild, 22, ban.user.id);
  await sendModerationLog(ban.guild, "ban", { user: `${ban.user}`, moderator: executor ? `${executor}` : "Unknown", reason: "See Discord audit log for details" });
});

client.on("guildBanRemove", async ban => {
  const executor = await auditExecutor(ban.guild, 23, ban.user.id);
  await sendModerationLog(ban.guild, "unban", { user: `${ban.user}`, moderator: executor ? `${executor}` : "Unknown" });
});

client.on("channelCreate", async channel => {
  if (!channel.guild) return;
  await sendModerationLog(channel.guild, "channel", { channel: `${channel}`, action: "Created" });
});

client.on("channelDelete", async channel => {
  if (!channel.guild) return;
  await sendModerationLog(channel.guild, "channel", { channel: `#${channel.name || channel.id}`, action: "Deleted" });
});

client.on("roleCreate", async role => {
  await sendModerationLog(role.guild, "role", { action: `Created: ${role.name}`, details: `Role: <@&${role.id}>` });
});

client.on("roleDelete", async role => {
  await sendModerationLog(role.guild, "role", { action: `Deleted: ${role.name}` });
});

client.on("guildMemberAdd", async member => {
  if (member.user?.bot) return;
  await sendModerationLog(member.guild, "memberJoin", { user: `${member}`, details: `Account: <t:${Math.floor(member.user.createdTimestamp / 1000)}:R>` });

  // Automatically assign the configured pre-roles to new members.
  const roleIds = getAutoRoleIds(member.guild.id);

  if (roleIds.length) {
    const roles = roleIds.map(id => member.guild.roles.cache.get(id)).filter(Boolean);
    const botMember = member.guild.members.me || await member.guild.members.fetchMe().catch(() => null);
    const assignable = roles.filter(role => !role.managed && botMember && role.position < botMember.roles.highest.position);

    if (assignable.length) {
      const key = `${member.guild.id}:${member.id}`;
      pendingAutoRoleAssignments.set(key, true);
      try {
        await member.roles.add(assignable, "Automatic new-member roles");
        // The gateway guildMemberUpdate normally produces the grouped role log.
        // If it has not arrived yet, leave the pending marker briefly; it is consumed by that event.
        setTimeout(() => pendingAutoRoleAssignments.delete(key), 10000);
      } catch (err) {
        pendingAutoRoleAssignments.delete(key);
        console.error(`Automatic role assignment failed for ${member.user.tag}:`, err);
      }
    }
  }

  // Announce the join in the configured special-welcome channel. This runs
  // after automatic roles so role-based gender detection can work.
  await specialWelcome.notifyNewMember(member).catch(err =>
    console.error("Special welcome notification failed:", err)
  );
});

client.on("guildMemberRemove", async member => {
  if (member.user?.bot) return;
  const executor = await auditExecutor(member.guild, 20, member.id);
  await sendModerationLog(member.guild, "memberLeave", { user: `${member}`, moderator: executor ? `${executor}` : "Unknown / Left voluntarily" });
});

client.on("guildMemberUpdate", async (oldMember, newMember) => {
  if (oldMember.nickname !== newMember.nickname) {
    const executor = await auditExecutor(newMember.guild, 24, newMember.id);
    await sendModerationLog(newMember.guild, "memberUpdate", {
      user: `${newMember}`,
      action: "Nickname changed",
      moderator: executor ? `${executor}` : "Unknown",
      before: oldMember.nickname || "None",
      after: newMember.nickname || "None"
    });
  }

  // Role changes belong in the ROLE log, not the MEMBER log.
  // Multiple roles changed by one action are intentionally grouped into ONE embed.
  const addedRoles = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id) && r.id !== newMember.guild.id);
  const removedRoles = oldMember.roles.cache.filter(r => !newMember.roles.cache.has(r.id) && r.id !== newMember.guild.id);
  if (!addedRoles.size && !removedRoles.size) return;

  const key = `${newMember.guild.id}:${newMember.id}`;
  const pendingAuto = pendingAutoRoleAssignments.get(key);
  const executor = pendingAuto ? null : await auditExecutor(newMember.guild, 25, newMember.id);
  const moderator = pendingAuto ? "Leader (Automatic Role)" : (executor ? `${executor}` : "Unknown");
  const addedText = addedRoles.size ? `**Added:** ${Array.from(addedRoles.values()).map(r => `<@&${r.id}>`).join(" ")}` : "";
  const removedText = removedRoles.size ? `**Removed:** ${Array.from(removedRoles.values()).map(r => `<@&${r.id}>`).join(" ")}` : "";
  const details = [addedText, removedText].filter(Boolean).join("\n");

  await sendModerationLog(newMember.guild, "role", {
    user: `${newMember}`,
    moderator,
    action: addedRoles.size && removedRoles.size ? "Roles updated" : addedRoles.size ? "Roles added" : "Roles removed",
    details
  });

  if (pendingAuto) {
    pendingAutoRoleAssignments.delete(key);
  }
});

client.on("channelUpdate", async (oldChannel, newChannel) => {
  if (!newChannel.guild) return;
  const changes = [];
  if (oldChannel.name !== newChannel.name) changes.push(`Name: **${oldChannel.name}** → **${newChannel.name}**`);
  if (oldChannel.parentId !== newChannel.parentId) changes.push("Category changed");
  if (oldChannel.type !== newChannel.type) changes.push(`Type: **${oldChannel.type}** → **${newChannel.type}**`);
  if (!changes.length) return;
  const executor = await auditExecutor(newChannel.guild, 11, newChannel.id);
  await sendModerationLog(newChannel.guild, "channel", {
    channel: `${newChannel}`, action: "Channel updated", moderator: executor ? `${executor}` : "Unknown", details: changes.join("\n")
  });
});

client.on("roleUpdate", async (oldRole, newRole) => {
  const changes = [];
  if (oldRole.name !== newRole.name) changes.push(`Name: **${oldRole.name}** → **${newRole.name}**`);
  if (oldRole.color !== newRole.color) changes.push("Color changed");
  if (oldRole.hoist !== newRole.hoist) changes.push("Display separately changed");
  if (oldRole.mentionable !== newRole.mentionable) changes.push("Mentionable setting changed");
  if (!changes.length) return;
  const executor = await auditExecutor(newRole.guild, 31, newRole.id);
  await sendModerationLog(newRole.guild, "role", {
    action: "Role updated", moderator: executor ? `${executor}` : "Unknown", details: `<@&${newRole.id}>\n${changes.join("\n")}`
  });
});

/* =========================
   VOICE TRACKING
========================= */

client.on("guildMemberAdd", member => {
  if (member.user?.bot) return;
  recordNewMember(member.guild.id, member.id);
  updatePeakOnline(member.guild);
});

client.on("guildMemberRemove", member => {
  updatePeakOnline(member.guild);
});

client.on("presenceUpdate", (_oldPresence, newPresence) => {
  if (newPresence?.guild) updatePeakOnline(newPresence.guild);
});

client.on(
  "voiceStateUpdate",
  async (
    oldState,
    newState
  ) => {

    try {

      if (!newState.guild) {
        return;
      }

      const userId =
        newState.id;

      const guildId =
        newState.guild.id;

      const member =
        newState.member ||
        oldState.member;

      if (member?.user?.bot) {
        return;
      }

      const joined =
        !oldState.channelId &&
        !!newState.channelId;

      const left =
        !!oldState.channelId &&
        !newState.channelId;

      const moved =
        !!oldState.channelId &&
        !!newState.channelId &&
        oldState.channelId !== newState.channelId;

      if (moved) {
        await sendModerationLog(newState.guild, "voice", {
          user: `${member}`,
          channel: `${newState.channel}`,
          action: "Moved voice channel",
          details: `${oldState.channel ? oldState.channel.name : "Unknown"} → ${newState.channel ? newState.channel.name : "Unknown"}`
        });
      }

      if (oldState.serverMute !== newState.serverMute) {
        await sendModerationLog(newState.guild, "voice", {
          user: `${member}`, channel: `${newState.channel || oldState.channel}`,
          action: newState.serverMute ? "Server muted" : "Server unmuted"
        });
      }

      if (oldState.serverDeaf !== newState.serverDeaf) {
        await sendModerationLog(newState.guild, "voice", {
          user: `${member}`, channel: `${newState.channel || oldState.channel}`,
          action: newState.serverDeaf ? "Server deafened" : "Server undeafened"
        });
      }

      if (joined) {

        startVcSession(guildId, userId, Date.now());

        const user =
          getUser(
            userId,
            guildId
          );

        if (
          user.last_vc_join === null ||
          user.last_vc_join === undefined
        ) {

          setVcJoin(
            userId,
            guildId,
            Date.now()
          );

          console.log(
            `VC started: ${userId}`
          );
          await sendModerationLog(newState.guild, "voice", { user: `${member}`, channel: `${newState.channel}`, action: "Joined voice channel" });
        }

        return;
      }

      if (left) {

        endVcSession(guildId, userId, Date.now());

        settleVcSession(
          userId,
          guildId
        );

        console.log(
          `VC ended: ${userId}`
        );
        await sendModerationLog(newState.guild, "voice", { user: `${member}`, channel: `${oldState.channel}`, action: "Left voice channel" });

      }

    } catch (err) {

      console.error(
        "voiceStateUpdate error:",
        err
      );
    }
  }
);

/* =========================
   MODERATOR VC ACTIVITY TRACKING
========================= */
client.on("voiceStateUpdate", (oldState, newState) => {
  try {
    if (!newState.guild) return;
    if (!oldState.channelId && newState.channelId) startModVoiceTracking(oldState, newState);
    if (oldState.channelId && !newState.channelId) endModVoiceTracking(newState);
    if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
      endModVoiceTracking(newState);
      startModVoiceTracking(oldState, newState);
    }
  } catch (err) {
    console.error("Moderator VC activity tracking error:", err);
  }
});

/* =========================
   INSTAGRAM ROLE SYNC
========================= */

client.on(
  "guildMemberUpdate",
  async (
    oldMember,
    newMember
  ) => {

    const role =
      newMember.guild.roles.cache.find(
        r =>
          r.name === "Instagram user"
      );

    if (!role) {
      return;
    }

    const hadRole =
      oldMember.roles.cache.has(
        role.id
      );

    const hasRole =
      newMember.roles.cache.has(
        role.id
      );

    if (
      hadRole &&
      !hasRole
    ) {

      removeInstagram(
        newMember.id,
        newMember.guild.id
      );

      console.log(
        `Instagram removed for ${newMember.user.tag} because role was removed`
      );
    }
  }
);

/* =========================
   INTERACTION HANDLER
========================= */

client.on(
  "interactionCreate",
  async interaction => {
    const interactionAgeMs = Date.now() - interaction.createdTimestamp;

    console.log(
      `INTERACTION RECEIVED: type=${interaction.type} command=${interaction.commandName || ""} customId=${interaction.customId || ""} id=${interaction.id} ageMs=${interactionAgeMs}`
    );

    try {

      if (!interaction.guild) {
        return;
      }

      // Apply the same live policy to every registered slash command.
      if (interaction.isChatInputCommand()) {
        const access = checkCommandAccess(interaction.commandName, interaction.member, interaction.user.id, interaction.memberPermissions, interaction.guild.id, interaction.channelId);
        recordCommandEvent(interaction.guild.id, interaction.commandName, access.allowed ? "allowed" : "blocked", access.reason || "");
        if (!access.allowed) {
          const denial = formatCommandDenial(access.policy?.denialMessage, `/${interaction.commandName}`, interaction.user);
          if (!interaction.deferred && !interaction.replied) {
            return interaction.reply({ content: denial, ephemeral: true }).catch(() => {});
          }
          return interaction.editReply({ content: denial }).catch(() => {});
        }
      }

      /*
       * A Discord interaction must be acknowledged within ~3 seconds.
       * Acknowledge normal slash commands immediately, before any command
       * work can consume that window. The giveaway command is excluded
       * because its handler sends its own initial reply().
       */
      if (
        interaction.isChatInputCommand() &&
        interaction.commandName !== "giveaway" &&
        !interaction.deferred &&
        !interaction.replied
      ) {
        try {
          await interaction.deferReply();
        } catch (err) {
          console.error(
            `Interaction acknowledgement failed: command=${interaction.commandName} id=${interaction.id} ageMs=${Date.now() - interaction.createdTimestamp}`,
            err
          );
          return;
        }
      }

      /* =========================
         GIVEAWAY JOIN BUTTON
      ========================= */

      if (
        interaction.isButton() &&
        interaction.customId ===
          "giveaway_join"
      ) {

        const giveaway = giveawayCommand.giveawayEntries?.get(interaction.message.id);
        if (!giveaway || giveaway.finishing || giveaway.endsAt <= Date.now()) {
          return interaction.reply({
            content: "❌ This giveaway is no longer active.",
            ephemeral: true
          });
        }
        const entries = giveaway.entries;
        if (!(entries instanceof Set)) {
          return interaction.reply({ content: "❌ Giveaway data is temporarily unavailable. Please contact an administrator.", ephemeral: true });
        }
        if (entries.has(interaction.user.id)) {
          return interaction.reply({
            content: "⚠️ You are already entered in this giveaway!",
            ephemeral: true
          });
        }

        entries.add(interaction.user.id);
        try {
          await giveawayCommand.saveState(interaction.message.id, giveaway);
        } catch (error) {
          entries.delete(interaction.user.id);
          console.error("Giveaway participant save failed:", error.message);
          return interaction.reply({ content: "❌ Your entry could not be saved. Please try again.", ephemeral: true });
        }

        const oldEmbed =
          interaction.message.embeds[0];

        if (oldEmbed) {

          const oldDescription =
            oldEmbed.description || "";

          const newDescription =
            oldDescription.replace(
              /👥 \*\*Entries:\*\* \d+/,
              `👥 **Entries:** ${entries.size}`
            );

          const updatedEmbed =
            EmbedBuilder
              .from(oldEmbed)
              .setDescription(
                newDescription
              );

          await interaction.message.edit({
            embeds: [updatedEmbed]
          }).catch(error => console.warn("Giveaway entry count display update failed:", error.message));
        }

        return interaction.reply({
          content:
            "🎉 You have successfully entered the giveaway! Good luck! 🍀",
          ephemeral: true
        });
      }

      /* =========================
         SLASH COMMAND CHECK
      ========================= */

      if (
        !interaction.isChatInputCommand()
      ) {
        return;
      }

      /* =========================
         GIVEAWAY SLASH COMMAND
         MUST HAPPEN BEFORE DEFER
      ========================= */

      if (
        interaction.commandName ===
        "giveaway"
      ) {
        try {

          return await giveawayCommand.execute(
            interaction
          );

        } catch (err) {

          console.error(
            "Giveaway command error:",
            err
          );

          if (
            interaction.replied ||
            interaction.deferred
          ) {

            return interaction
              .editReply({
                content:
                  "❌ An error occurred while creating the giveaway."
              })
              .catch(() => {});
          }

          return interaction
            .reply({
              content:
                "❌ An error occurred while creating the giveaway.",
              ephemeral: true
            })
            .catch(() => {});
        }
      }

      // Leader currently exposes only the giveaway slash command.
      return;

    } catch (err) {

      console.error(
        "Interaction error:",
        err
      );

      if (
        interaction.isRepliable()
      ) {

        if (
          interaction.replied ||
          interaction.deferred
        ) {

          await interaction
            .editReply({
              content:
                "❌ Something went wrong while processing this command."
            })
            .catch(() => {});

        } else {

          await interaction
            .reply({
              content:
                "❌ Something went wrong while processing this command.",
              ephemeral: true
            })
            .catch(() => {});
        }
      }
    }
  }
);

/* =========================
   START BOT
========================= */

// Diagnostic-only HTTPS check. This uses the public Discord Gateway discovery
// endpoint and never sends or prints the bot token. A failed probe does not stop
// the bot; it allows the normal discord.js login attempt to continue.
async function probeDiscordApiConnectivity() {
  // Match the authenticated endpoint discord.js uses to discover the bot gateway.
  // Never log the Authorization header, token, or raw response body.
  const endpoint = "https://discord.com/api/v10/gateway/bot";
  console.log("DISCORD NETWORK CHECK: testing authenticated GET /api/v10/gateway/bot ...");

  await new Promise(resolve => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    const request = https.get(endpoint, {
      headers: {
        Authorization: `Bot ${config.token}`,
        "User-Agent": "DiscordBot (https://discord.com, 1.0)"
      }
    }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        if (body.length < 8192) body += chunk;
      });
      response.on("end", () => {
        const headers = response.headers || {};
        const retryAfter = headers["retry-after"] || headers["x-ratelimit-reset-after"] || "none";
        const rateLimitBucket = headers["x-ratelimit-bucket"] || "none";
        const globalLimit = headers["x-ratelimit-global"] || "false";
        let parsed = null;
        try { parsed = JSON.parse(body); } catch {}

        if (response.statusCode === 200 && parsed) {
          const session = parsed.session_start_limit || {};
          let gatewayHost = "unavailable";
          try { gatewayHost = new URL(parsed.url).host; } catch {}
          console.log(
            `DISCORD NETWORK CHECK: HTTP 200; gatewayHost=${gatewayHost}; shards=${parsed.shards ?? "unknown"}; sessionRemaining=${session.remaining ?? "unknown"}; sessionResetAfterMs=${session.reset_after ?? "unknown"}`
          );
        } else {
          const apiMessage = typeof parsed?.message === "string" ? parsed.message.slice(0, 300) : "unavailable";
          const apiCode = parsed?.code ?? "unknown";
          console.error(
            `DISCORD NETWORK CHECK: HTTP ${response.statusCode}; message=${apiMessage}; discordCode=${apiCode}; retryAfter=${retryAfter}; globalRateLimit=${globalLimit}; rateLimitBucket=${rateLimitBucket}`
          );
        }
        finish();
      });
    });

    request.setTimeout(12000, () => {
      console.error("DISCORD NETWORK CHECK: authenticated HTTPS request timed out after 12 seconds.");
      request.destroy(new Error("Discord authenticated gateway probe timeout"));
    });
    request.on("error", error => {
      console.error(`DISCORD NETWORK CHECK FAILED: code=${error.code || "unknown"}; message=${error.message || error}`);
      finish();
    });
  });
}

async function start() {

  const startupStartedAt = Date.now();

  try {

    if (!config.token || !String(config.token).trim()) {
      throw new Error("DISCORD_TOKEN is missing. Add the bot token in Render Environment Variables.");
    }
    if (!config.clientId || !String(config.clientId).trim()) {
      throw new Error("CLIENT_ID is missing. Add the Discord application ID in Render Environment Variables.");
    }

    console.log("START: Initializing database...");
    await initDb();
    console.log(
      `START: Database initialized in ${Date.now() - startupStartedAt}ms.`
    );

    console.log("START: Running Discord network diagnostic...");
    await probeDiscordApiConnectivity();

    console.log("START: Attempting Discord login...");
    const loginStartedAt = Date.now();
    discordLoginStarted = true;

    // This watchdog reports a stalled gateway connection without terminating
    // the process or interrupting discord.js automatic reconnect behavior.
    discordReadyWatchdog = setTimeout(() => {
      if (!discordReady) {
        console.error(
          `DISCORD LOGIN WATCHDOG: no READY event received after ${Math.round((Date.now() - loginStartedAt) / 1000)}s; status=${client.ws.status}; shards=${client.ws.shards?.size ?? "unknown"}. The process remains running for Discord.js reconnects.`
        );
      }
    }, 60000);

    try {
      await client.login(config.token);
      console.log(
        `START: Discord login() completed in ${Date.now() - loginStartedAt}ms; waiting for clientReady.`
      );
    } catch (loginError) {
      if (discordReadyWatchdog) {
        clearTimeout(discordReadyWatchdog);
        discordReadyWatchdog = null;
      }
      console.error("DISCORD LOGIN FAILED:", {
        name: loginError?.name || "Error",
        code: loginError?.code || "unknown",
        message: loginError?.message || String(loginError)
      });
      throw loginError;
    }

  } catch (err) {

    console.error(
      "Startup failed:",
      err
    );

    process.exit(1);
  }
}

start();

/* =========================
   ERROR HANDLERS
========================= */

process.on(
  "unhandledRejection",
  err =>
    console.error(
      "Unhandled promise rejection:",
      err
    )
);

process.on(
  "uncaughtException",
  err =>
    console.error(
      "Uncaught exception:",
      err
    )
);

/* =========================
   PROCESS LIFECYCLE DIAGNOSTICS
========================= */

process.on("beforeExit", code => {
  console.log(`PROCESS beforeExit: code=${code}`);
});

process.on("exit", code => {
  console.log(`PROCESS exit: code=${code}`);
});

/* =========================
   SHUTDOWN
========================= */

let shuttingDown = false;

async function shutdown(signal) {

  console.warn(`PROCESS SHUTDOWN REQUESTED: signal=${signal} uptime=${Math.round(process.uptime())}s`);

  if (shuttingDown) {
    console.log(`Shutdown already in progress; ignoring ${signal}.`);
    return;
  }

  shuttingDown = true;

  console.log(
    `${signal} received. Saving data and shutting down...`
  );

  try {

    await Promise.race([
      (async () => {
        await saveModAlertState();
        await Promise.all([closeDb(), flushPersistentJson(), flushProgression()]);
      })(),
      new Promise(resolve => setTimeout(resolve, 8000))
    ]);

  } catch (err) {

    console.error(
      "Database shutdown error:",
      err.message
    );
  }

  try {

    client.destroy();

  } catch {}

  // Gracefully close the HTTP listener before the platform terminates the process.
  try {
    if (healthServer) {
      await new Promise(resolve => healthServer.close(() => resolve()));
    }
  } catch (err) {
    console.error("Health server shutdown error:", err.message);
  }

  process.exit(0);
}

process.on(
  "SIGINT",
  () => shutdown("SIGINT")
);

process.on(
  "SIGTERM",
  () => shutdown("SIGTERM")
);

