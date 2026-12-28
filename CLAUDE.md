# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Discord bot (Node.js, ESM) that fronts the **Tetracubed API** to start/stop Minecraft worlds running on AWS, several at once if wanted, (ECS + EC2-style infra; the bot doesn't know about AWS itself, only the API). Players use Discord slash commands; the bot calls the API, which also reports who's playing. The bot never contacts a game server itself.

Two source files do everything:
- `src/index.js` — Discord client, slash command definitions, handlers, presence updater.
- `src/api-client.js` — `TetracubedAPIClient`: OAuth2 password-grant auth + `changeWorld` (start, pause, stop) / `getWorld` / `listWorlds`.

There is no build step, no test suite, and no linter configured.

## Commands

```bash
npm start          # node src/index.js
npm run dev        # node --watch src/index.js (auto-restart on file change)
```

A populated `.env` (see `.env.example`) is required — `index.js` exits on startup if `DISCORD_TOKEN`, `API_BASE_URL`, `API_USERNAME`, or `API_PASSWORD` are missing.

## Architecture notes that aren't obvious from one file

**Status comes from `GET /worlds/<name>`** (`getWorld`). `state` is what AWS is doing and `players` is null until Minecraft answers, so `running` without `players` is shown as "starting". `/status`, `/ping-server` (the same command), `/friend-status` use it, and the presence updater (`updateBotStatus`, every 2 min) uses `listWorlds` to show players across our worlds. The wording for each state is in `STATES`.

**Server address resolution.** `SERVER_HOSTNAME` (a DDNS name) wins over the API's `address` for the main world (`addressOf`). Other worlds show the API's address. The IP is the fallback when DDNS isn't configured. Keep this precedence consistent if adding new commands.

**Paused** means the server is off but its storage is kept, so the next start is quicker. The API also pauses empty servers by itself.

**`/friend-status`** shows a server hosted elsewhere. Its address may be a home IP, so it's set in the API, which never shares it.

**`/backup`** asks the friend's server to back up now. The API replies as soon as it has asked; the result arrives in its log. **`/backup-every`** sets how often it backs up by itself; the API keeps that setting across deploys.

**`/add-world`** asks the API to add a world: one on our AWS (with a size), or a self-hosted server, for which it shows the code for that server's mod. The API creates it; the bot only relays. The code is that server's secret, so the reply must stay ephemeral and the code must never be logged or posted. For a world on AWS, the dashboard's **Add a world** asks for its size, then its mods (plain, the main world's, or chosen by Modrinth name), then a form for its name, Minecraft version and seed; `/add-world` has matching options. The API checks the mods with Modrinth and refuses ones that don't exist or don't suit that version. A world on AWS can be added to run a self-hosted server's world while that server is off (`runs` on `/add-world`, or **Host on AWS** on that server's dashboard screen, which names it `<server>-ecs`). The API pairs them (`world.shares`, `world.shared_by`); the server's owner must switch on `sharing` in the mod. One world on AWS can be **the hub** (**Add the hub** in the dashboard, or `where: hub`): a tiny world players join first, whose menu sends them to our other worlds and asks the API to start one that's off. Only the hub's operators and whitelisted players can start one from it. While a hub exists, the usual join address is the hub's. **`/server-code`** shows the code for a server that already exists, under the same rules. **`/remove-world`** takes any world but the main one off the list; the API refuses one on AWS that isn't fully stopped, and keeps what it saved, so adding the same name again brings it back. `/backup` and `/backup-every` take an optional `server`.

**The API's log** is copied to the log channel (`config.logChannelId`), which should be private, every 15 seconds (`copyLogs`), including servers coming online. It holds internal details, so never post it anywhere public.

**`/dashboard`** is a private admin menu: one ephemeral message that redraws itself as its buttons, menus and pop-up forms are used. Each control's `customId` is `dash:<action>:<world>:<setting>`, routed by `handleDashboardControl`. Its actions call the same handlers as the slash commands (which take the world as an optional last argument for this), so keep the two behaving alike. Redraws `deferUpdate()` first, because asking the API can exceed Discord's 3 seconds, but a pop-up form must be the first response, so nothing may be awaited before `showModal`. World settings and their limits come from the API (`world.settings`, `PUT /worlds/<name>/settings`); `SETTINGS` only holds their wording. Gated by `hasPermission`, like every control on it.

**Has a server ever linked?** The API remembers when each mod first and last connected (`world.connected`, null if never). Lists and the dashboard show "never connected" or "last connected 2 hours ago" for a server that isn't answering, so a link that silently failed is visible.

**Mods.** Each server's mod tells the API what's installed when it starts, and the dashboard's **Mods** button lists them. The API looks each up on Modrinth; one found nowhere else is marked, and that server's backups keep a copy of it. The names come from that server, so escape them.

**`/whitelist`** has the mod on a running server add, remove or list players, or turn the whitelist on or off. The reply is whatever the server said. It only works while that server is online with its mod connected. On a server hosted elsewhere, its owner must also have switched it on in the mod's settings, and the same goes for restoring; the API explains when they haven't.

**`/ops`** makes a player an operator, stops them being one, or lists them, the same way, and from the dashboard's whitelist screen. It's a separate thing for a server's owner to allow (`ops` in the mod's settings). On our AWS worlds a change lasts until the world stops, because their operators are set from ESC at each start.

**Restoring a backup** is asked for from the dashboard. It happens the next time that server starts, because a world can't be swapped while it's open, and the world it replaces is kept beside it.

**Cost.** The API adds up how long each of our worlds has been on this month and estimates the cost (`world.usage`). The dashboard shows it. It's an estimate of the server alone, not storage.

**Several worlds.** `/start`, `/pause`, `/stop` and `/status` take an optional `world`, defaulting to `MAIN_WORLD`. Its suggestions come from `worlds`, a copy of `GET /worlds` refreshed every 2 minutes, because Discord allows only 3 seconds to answer a suggestion. `/status` with no world lists them all.

**Start/stop are long.** `changeWorld()` asks the API, which replies at once and works in the background, then checks `getWorld` every 15 seconds until the world stops being `starting`/`pausing`/`stopping` (up to 45 minutes; the API runs one change at a time, so a second world waits its turn). Discord interactions are `deferReply()`'d, but the interaction token dies 15 minutes after invocation, so the result must go through `safeReply()` (editReply with a channel-message fallback). Don't bypass `safeReply` for anything that runs long. Report where the world ended up, not what was asked for.

**Can she use the API?** `apiHealth()` answers in words. It's logged once at startup (`Tetracubed API: connected...` or `TETRACUBED API PROBLEM: ...`, which the deploy log shows), shown by `/ping`, and when the status check fails her Discord status becomes "Can't reach the API". Login failures name the setting that's wrong.

**Token caching.** `TetracubedAPIClient` refreshes its OAuth token at 25 minutes (API tokens expire at 30). Every method calls `ensureAuthenticated()` first — don't bypass it.

**Permissions ladder** (`hasPermission` in `index.js`): if `ALLOWED_ROLE_ID` is set, only that role passes; else if `ADMIN_USER_IDS` (comma-separated) is set, only those user IDs pass; else falls back to Discord Administrator permission. Only `/start`, `/pause`, `/stop`, `/backup`, `/backup-every`, `/add-world`, `/server-code`, `/remove-world`, `/whitelist`, `/ops`, `/dashboard`, and `/set-notification-channel` gate on this — `/status`, `/ping-server`, etc. are open.

**Runtime config persistence.** The channels she posts to (`notificationChannelId`, `logChannelId`) live in `config.json` at the repo root (one level up from `src/`), set from `/dashboard` or `/set-notification-channel`. It's mutable state at runtime, not source: the env vars `NOTIFICATION_CHANNEL_ID` and `LOG_CHANNEL_ID` are only the starting values. The deploy's rsync excludes it, so deploys leave it alone.

**Slash commands are registered globally on every `ready`.** They're defined inline in the `commands` array in `index.js`. Adding a command means: add to the array, add a `case` in the `interactionCreate` switch, write the handler. No separate command-loader machinery.

## Deployment

Pushes to `main` trigger `.github/workflows/deploy.yml`, which rsyncs the repo over SSH (as `SSH_USER` into `REMOTE_DIR`), writes `.env` from GitHub secrets, runs `npm install --omit=dev`, refreshes the systemd unit if it changed, and restarts the service. The job then waits 20 seconds and shows what the bot has logged since it started, without the server's name because these logs are public, so her first lines (logging in to Discord and the API) are in the Actions log, and fails if the service isn't running.

**Two deploy targets, two setups — the workflow is now no-sudo (`systemctl --user`).**

- `setup-user.sh` + `deploy/` (current): unprivileged per-user install. Node via `nvm`, a **systemd user** service at `~/.config/systemd/user/tetracubed-fox.service`, launched by `deploy/run.sh` (sources nvm, `cd`s to repo root so dotenv finds `.env`). No root anywhere. The one catch: the user's systemd instance must persist without an interactive login, so `sudo loginctl enable-linger <user>` has to be run **once** — without it the service dies on logout and CI can't restart it. `setup-user.sh` attempts to enable linger and prints the command if it can't. The workflow sets `XDG_RUNTIME_DIR=/run/user/$(id -u)` so `systemctl --user` targets that instance.
- `setup-oracle.sh` + `tetracubed-fox.service` (legacy, root-based): installs Node via apt and a **system** unit running as `ubuntu`, sourcing `.env` via `EnvironmentFile`. Kept for reference; the workflow no longer uses `sudo systemctl` / the `/etc` unit.

The user unit's `ExecStart`/`WorkingDirectory` use `%h/tetracubed-fox`, so `REMOTE_DIR` must be `/home/<user>/tetracubed-fox` for the paths to line up.

To check the live bot (as the deploy user):
```bash
ssh <user>@<host> "XDG_RUNTIME_DIR=/run/user/\$(id -u) journalctl --user -u tetracubed-fox -f"
ssh <user>@<host> "XDG_RUNTIME_DIR=/run/user/\$(id -u) systemctl --user status tetracubed-fox"
```
