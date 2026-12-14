# LEADER Anti-Nuke setup

1. Deploy the updated files. No new npm package is required.
2. In the Discord Developer Portal, enable the **Server Members Intent** if not already enabled. The bot also needs the Discord **Guild Moderation** gateway intent, which is requested by the updated code.
3. In the server, place LEADER's highest role above the moderators and administrators it may need to moderate. Grant only the required permissions: **View Audit Log**, **Moderate Members** (for quarantine), and optionally **Kick Members** / **Ban Members** if you select those punishments. It also needs permission to view and send in the alert channel.
4. Open the connected LEADER dashboard, choose the server, then open **Anti-Nuke**.
5. Set the alert channel ID, add trusted individual user IDs, choose a threshold and response, then enable Anti-Nuke and save.

## Important limitations

- Anti-Nuke is OFF by default. Enable it after configuring the whitelist and permissions.
- Discord audit-log events are delivered after an action; no bot can guarantee that it prevents the first destructive action.
- Quarantine uses Discord timeout. It does not strip roles or override the server owner. LEADER cannot punish the owner or members above its highest role.
- Ban/kick/timeout failures are reported as inability to act; Discord role hierarchy and permissions still apply.
- This version detects configured audit-log actions and attempts to remove unauthorized bots. It does not yet provide full channel/role backup restoration, rollback of arbitrary server settings, CAPTCHA, or complete raid scoring.
- Keep a separate backup of important server configuration and require 2FA for moderator actions in Discord's server settings.
