# Discord media streamer

Streams a folder of videos around the clock to PolfwackTV, a watch page for your Discord server, controlled by slash commands and a web page. It runs in four Docker containers: a normal bot for the commands, a streamer that sends one video stream to a relay on your VPS, the watch portal, and the web page. The relay serves the video to everyone watching, so your home upload carries one stream.

## What you need

- An always-on Linux machine (x64 or arm64) with Docker and Docker Compose, ideally the one that stores your videos
- Permission to add bots to your Discord server
- A VPS for the relay, on the same Tailscale network as this machine. Set it up with [relay/README.md](relay/README.md).

Your videos must be readable by user ID 1000, which the containers run as.

## Setup

### 1. Create the bot

1. In the [Developer Portal](https://discord.com/developers/applications), create an application.
2. Under **Bot**, reset the token and copy it. No privileged intents are needed.
3. Copy the **Application ID** from **General Information**. Put it in this link and open it to invite the bot:
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=1024`

The only permission it needs is **View Channels**, including on the voice channel.

### 2. Configure

```sh
cp .env.example .env
chmod 600 .env
mkdir -p playlists && chown 1000:1000 playlists
```

Fill in `.env`, including a `WEB_PASSWORD` of at least 12 characters. To copy server, channel and role IDs, turn on **Developer Mode** in Discord's Advanced settings, then right-click the item.

`config/config.json` holds the vote threshold and video quality. `voteSkipRatio` is the share of people watching who must vote to skip. The video settings control the one stream sent to the relay; 720p at 30 fps and 2500 kbps suits most home uploads. After a change, run `docker compose restart`.

### 3. Start

```sh
docker compose build
docker compose run --rm --no-deps streamer node --test "test/*.test.ts"
docker compose up -d
docker compose logs -f
```

The second command tests the image with real FFmpeg. The logs should show `ready` from the bot, `sending to the relay` from the streamer and `web page ready`. Then open `http://<server>:8095` (or your `WEB_PORT`).

### On Unraid

This runs in Unraid's own Docker, without a VM. It needs the **Docker Compose Manager** plugin from Community Apps, and these differences from steps 2 and 3.

1. **Copy the project over.** On your PC, in PowerShell, pack it without `node_modules`. Then copy it into the `appdata` share, over the network share or with `scp` to `root@<server>:/mnt/user/appdata/`:
   ```powershell
   tar -czf discordbot.tgz --exclude=node_modules -C $HOME\Desktop discordbot
   ```
   In Unraid's terminal (the `>_` icon), unpack it and create the data folder:
   ```sh
   mkdir -p /mnt/user/appdata/discord-streamer
   tar -xzf /mnt/user/appdata/discordbot.tgz --strip-components=1 -C /mnt/user/appdata/discord-streamer
   rm /mnt/user/appdata/discordbot.tgz
   cd /mnt/user/appdata/discord-streamer
   mkdir data playlists && chown 1000:1000 data playlists
   ```

2. **Fill in `.env`** as in step 2, with these two paths:
   ```sh
   MEDIA_PATH=/mnt/user/media
   DATA_PATH=/mnt/POOL/appdata/discord-streamer/data
   PLAYLISTS_PATH=/mnt/user/appdata/discord-streamer/playlists
   ```
   Point `MEDIA_PATH` at the whole share, then choose which folders in it make up the library on the web page's **Settings** page. For `DATA_PATH`, replace `POOL` with the pool that holds `appdata` (for example `m2cache`). The database must use the pool's path, not `/mnt/user`, which is unreliable for databases. `PLAYLISTS_PATH` can be any share, such as `/mnt/user/media/playlists`, if you want to open the playlists from your PC.

3. **Build and start it** from the same terminal, with the commands in step 3.

4. **Make it start with Unraid.** In the **Docker** tab, under **Compose**, add a stack named exactly `discord-streamer`. Under its advanced settings, point it at `/mnt/user/appdata/discord-streamer`, then turn on **Autostart**. A different stack name would create a second, empty copy of the containers.

The containers run as user 1000 and only read your media. Unraid's usual permissions let them, but if the logs say "nothing to play", run `ls -l` on a video folder and check that files are readable by everyone (`-rw-rw-rw-` or `-rw-r--r--`).

If a video sits on an array disk that has spun down, the picture freezes for a few seconds while it spins up. That isn't treated as an error.

## Web page

Open `http://<server>:8095` and log in with `WEB_PASSWORD`. It has these pages:

| Page | What it does |
|---|---|
| Dashboard | What's playing, pause, resume and skip, viewers, and whether the streamer and bot are up |
| Queue | Reorder, remove, play now, shuffle, and add from the library |
| Playlists | Create, edit, rename, delete and play playlists. Add videos by browsing folders. Import and download M3U files. |
| Library | Browse folders and search, then play, queue or add to a playlist. Rescan the media folder. |
| Flagged | Broken videos, with unblock and clear |
| History | Every video played in the last 180 days, and how it ended |
| Metrics | Uptime, plays, failures, restarts, hours streamed per day, and most played |
| Logs | Log history of all three services, with filters and search |
| Settings | Choose which folders in the media folder make up the library |

**Keep it private.** By default it is plain HTTP with one password, meant for your home network and Tailscale. See [Securing the web page](#securing-the-web-page) to add HTTPS.

**Library folders.** On the Settings page, browse `MEDIA_PATH` and add the folders that hold your videos, such as `Movies` and `TV`. Only those folders are used, by the stream, search, `/add` and the whole-library shuffle. With none chosen, everything in `MEDIA_PATH` is used. If a chosen folder's drive isn't mounted, its videos are left out until it is back, and the page shows it as unreadable.

**Picking videos.** The Library, Queue and Playlists pages browse the library folder by folder. Tick videos and whole folders, even across several folders, then queue them or add them to a playlist in one go. A ticked folder includes its subfolders, in name order.

**Playlists that follow a folder.** Use **New playlist** next to a folder on the Library page, or **Follow** next to a folder in the playlist editor. That playlist always holds everything in the folder, so new episodes join it by themselves within 5 minutes. It can't be edited by hand meanwhile, and its playlist file is rewritten rather than read. **Stop following** turns it back into a normal list that keeps its videos.

**Playlist files.** Every playlist is also kept as an `.m3u8` file in `PLAYLISTS_PATH`, which VLC and similar players can open. It works both ways, within 15 seconds:
- A playlist changed on the web page or in Discord rewrites its file.
- A file you add, edit or delete in that folder updates the playlists. Other players' path styles are understood, including VLC's `file:///` links and Windows paths.
- If both sides changed, the newer change wins.
- Entries that aren't in the media library are left out and counted on the Playlists page.
- While the media folder is unavailable, nothing is synced, so an unmounted drive can't empty your playlists.

Playlist names that can't be file names, such as ones with `/` made in Discord, stay out of the folder.

**Log history** is kept in `data/logs`, at most 55 MB per service. `docker compose logs` still works as before.

### Securing the web page

Always on:
- **Password:** one password of at least 12 characters. After 5 wrong passwords, an address is locked out for a minute, doubling each time up to an hour.
- **Sessions:** the cookie is `HttpOnly` and `SameSite=Strict`, and also `Secure` over HTTPS. Sessions are stored only as hashes, and end after 7 days unused or 30 days in all.
- **Other sites can't use your login:** every change needs a header that other sites can't send, and a strict Content Security Policy blocks injected scripts and framing.
- **Containers:** they have a read-only filesystem, no Linux capabilities and run as user 1000. The web container holds no Discord token.

Optional, set in `.env`. Restart with `docker compose up -d` afterwards. The web log line `web page ready` lists what is active.

| Setting | What it does |
|---|---|
| `CERTS_PATH`, `WEB_TLS_CERT`, `WEB_TLS_KEY` | Serves the page over HTTPS only, from a PEM certificate and key. `CERTS_PATH` is the folder on the server. The other two are the file paths inside the container, under `/certs`. Renewed files are picked up within an hour. |
| `WEB_TRUSTED_PROXIES` | IP addresses of reverse proxies you run in front of the page. Their `X-Forwarded-For` and `X-Forwarded-Proto` headers are believed. Without this, the lockout treats everyone behind a proxy as one address. |
| `WEB_ALLOWED_HOSTS` | The only host names the page answers to, such as `streamer.your-tailnet.ts.net,192.168.1.10`. This stops DNS rebinding attacks. |
| `WEB_BIND` | The server address the port listens on. `127.0.0.1` allows only a proxy on the same machine. |

**HTTPS with Tailscale.** If Tailscale runs on the server, it can issue a certificate for the server's tailnet name. Turn on HTTPS certificates in the Tailscale admin console, then run this on the server:
```sh
mkdir -p certs
tailscale cert --cert-file certs/web.crt --key-file certs/web.key <server>.<your-tailnet>.ts.net
chown -R 1000:1000 certs && chmod 600 certs/web.key
```
Set `CERTS_PATH=./certs` (on Unraid, the full path), `WEB_TLS_CERT=/certs/web.crt`, `WEB_TLS_KEY=/certs/web.key` and `WEB_ALLOWED_HOSTS=<server>.<your-tailnet>.ts.net`. Then open `https://<server>.<your-tailnet>.ts.net:8095`. The certificate lasts 90 days, so repeat the `tailscale cert` command monthly, for example with Unraid's User Scripts plugin. The page notices the new files by itself.

**Behind a reverse proxy** such as nginx or Caddy, let the proxy handle HTTPS. Put the proxy's address, as it appears in the web log's `web: logged in` lines, in `WEB_TRUSTED_PROXIES`. Only list addresses that nothing else can send from, because a trusted address can claim to be anyone.

**Don't expose it to the internet**, even with HTTPS. It has one shared password and no two-factor login. To reach it from outside, use Tailscale. If you use a Cloudflare tunnel, put Cloudflare Access in front of it.

## Watch portal

PolfwackTV is a watch page for the server, styled as a desktop called PolfOS 2000. Members log in with Discord, and only those with the watcher role get in. The video comes from the relay (see [relay/README.md](relay/README.md)). What plays is still controlled from Discord.

### Set it up

1. **OAuth2 in the Developer Portal.** Open the same application as the bot, then **OAuth2**.
   - Under **Redirects**, add `https://watch.polfwack.com/auth/callback` exactly, and save.
   - Copy the **Client ID** into `DISCORD_CLIENT_ID`.
   - Press **Reset Secret** and copy it into `DISCORD_CLIENT_SECRET`. Treat it like a password.
2. **Watcher role.** In Discord, turn on **Developer Mode** (User Settings > Advanced). Then go to Server Settings > Roles, right-click the role that may watch, choose **Copy Role ID**, and put it in `WATCHER_ROLE_ID`.
3. **Control channel (optional).** Right-click the text channel, choose **Copy Channel ID**, and put it in `CONTROL_CHANNEL_ID`.
   - **Admin role (optional).** Copy the role ID of the people who may run the **Control Panel** into `ADMIN_DISCORD_ROLE`. They need the watcher role too.
   - **Report channel (optional).** Copy the ID of the text channel for reports into `REPORT_CHANNEL_ID`. Give the bot **View Channel** and **Send Messages** there.
4. **The rest of `.env`.** Set `PORTAL_PUBLIC_URL=https://watch.polfwack.com` and `STREAM_URL=https://relay.polfwack.com:8443/live/index.m3u8`. Set `RELAY_SRT_URL=srt://<VPS Tailscale IP>:8890`, the address from step 1 of the relay setup. The streamer signs its own publish token with the portal's key, so it needs nothing else.
5. **Start it** with `docker compose up -d --build`. The portal log shows `portal ready`:
   ```sh
   docker compose logs portal
   ```
6. **Cloudflare tunnel.** In Cloudflare Zero Trust, open **Networks > Tunnels**, then your tunnel and **Public Hostname**. Add `watch` on `polfwack.com`, type **HTTP**, URL `127.0.0.1:8096` if cloudflared runs on the same machine with host networking (otherwise `<server's LAN address>:8096`). Cloudflare creates the DNS record itself. With cloudflared on the same machine, also set `PORTAL_BIND=127.0.0.1` so the portal isn't reachable on your network directly. Do not put Cloudflare Access in front of it: the portal has its own Discord login.
7. **Trusted proxy.** Open `https://watch.polfwack.com` and log in. In `docker compose logs portal`, the line `portal: logged in` shows an `address`. That is the tunnel's address as the portal sees it. Put it in `PORTAL_TRUSTED_PROXIES` and run `docker compose up -d`. After that, logins show the viewer's real address. This matters for the login rate limit, which would otherwise treat all viewers as one.
8. **Logos.** Put your logos at `src/portal/public/img/PWTV.png` and `src/portal/public/img/PWTV-XMAS.png`, then rebuild with `docker compose up -d --build`. Until then, a placeholder marked "LOGO HERE" shows. Square or wide PNGs with transparent backgrounds work best.

### How it behaves

- **Logging in.** The page lists people who logged in on that browser before, and **Other User**. **Authenticate with Discord** goes to Discord and back. PolfOS never sees a password. The page asks for two Discord permissions: who you are, and your roles in the server.
- **Access is checked again** every 10 minutes while someone is watching. Take the role away and they are logged out within 10 minutes. If Discord can't be reached, people keep watching for up to an hour.
- **Sessions** last 30 days, or 14 days without a visit. **Log Off** in the Start menu ends one at once.
- **Voting.** **Vote to skip** in the page and `/vote-skip` in Discord count towards the same vote. The audience is everyone with the page playing, everyone in the voice channel, and anyone who voted from the control channel. Half of them must vote, unless an admin changes the share in the Control Panel.
- **Lobby.** The **Lobby** tab in the PolfwackTV window is one chat room for everyone. It shows what starts playing and what gets skipped, keeps 7 days of history, and has the same message limits as PolfIM.
- **Reporting.** **Report a problem…** asks for a reason (won't play, wrong video, audio out of sync, inappropriate, or other with a note). The video is skipped and flagged as broken, so it won't play again until an admin allows it. Each person's reports skip at most 3 videos an hour (changeable in the Control Panel). Reports past that are still recorded and posted. The bot posts every report to `REPORT_CHANNEL_ID` within a few seconds; reports it can't post wait and are retried, and any more than a day old are dropped instead of flooding the channel.
- **Control Panel.** Only for `ADMIN_DISCORD_ROLE`, as an icon and in the Start menu, and the portal refuses its requests from anyone else. It has tabs for: now playing and the queue (pause, skip, reorder, remove, search and add); playlists (play, create, rename, delete, remove videos, and add videos one at a time or a whole folder at once by browsing the library); reports and broken videos (allow or clear); server logs; live settings; and a history of every change made there, with who made it. The portal reads the media folder read-only to search it. It never serves those files. The old LAN web page still works as before.
- **Watch time.** The portal counts how long each person has watched, shown in the PolfwackTV window and in About.
- **Christmas theme** is on by default, and **snow** is off. Viewers toggle both from the tray or the Start menu, and their choice is kept in their browser. To change the default for everyone, see `prefs` near the top of `src/portal/public/app.js`.
- **Windows** can be moved by their title bar and resized from any edge or corner. Each app reopens at the size it was last given, in that browser.
- **Phones.** PolfwackTV opens full screen by itself after login.
- **Help and Commands** in the Start menu lists every bot command, read from the bot itself, so it stays current.
- **Instant Messenger (PolfIM).** A buddy list of everyone with access to PolfwackTV: who's watching, who's online, and who's offline. Double-click a name to chat. Messages arrive live, wait for people who are offline, and are deleted after 30 days. Anyone can set an away message, which is sent back as an automatic reply, or go **Invisible**: they look offline to everyone else but can still watch and chat. People who lose the watcher role drop off the list. Each person can send up to 20 messages per 20 seconds, of up to 1,000 characters.
- **Polfwack Casino for Dummies.** A reference book for every casino bot command, opened in a built-in early-web browser with search, a command index and bookmarks. It's written by hand from the casino bot's code, so when casino commands change, update `src/portal/public/casino-wiki.js` to match. Numbers in it are the casino's defaults.
- **Wallpaper.** The desktop shows `src/portal/public/img/background.jpg`. Replace that file and rebuild to change it.

**Security.** The portal container holds no bot token. Stored Discord logins are encrypted, sessions are stored only as hashes, and a strict Content Security Policy blocks injected scripts. Stream tokens last an hour, are tied to the viewer, and are signed with a key kept in `/data/portal-signing-key.pem`. Deleting that file creates a new key and stops every open stream until it reloads.

## Commands

| Who | Commands |
|---|---|
| Everyone | `/add` `/queue` `/now-playing` |
| People watching: in the voice channel, on the watch portal, or in the control channel | `/vote-skip` `/report-broken` |
| DJ role or Manage Server | `/play` `/pause` `/resume` `/skip` `/remove` `/shuffle` `/playlist` |
| Manage Server | `/flagged list` `/flagged clear` |

- When the queue runs out, it refills from the loaded playlist, or from the whole library in random order. Requests always play first.
- `/playlist create` makes a playlist from every video whose path contains some text. `/playlist save` stores the current queue.
- `/report-broken` skips straight away, without a vote. Flagged videos don't play again until you clear them.

## Before you rely on it

The joins between videos are tested with real FFmpeg (step 3), but not yet through the relay. While watching on the portal, check that:

- [ ] one video changes to the next without the player stalling or reloading
- [ ] sound and picture stay together, including after a video with no sound
- [ ] it resumes after a 10-minute `/pause`
- [ ] `docker compose restart bot` and `docker compose restart web` don't interrupt the stream
- [ ] `docker compose restart streamer` resumes the same video at the same place
- [ ] it comes back after you unplug the network for a minute, or restart the relay
- [ ] it runs for 24 hours

## Maintenance

| Task | Command |
|---|---|
| Update after changing the code | `docker compose up -d --build` |
| Get FFmpeg security fixes | `docker compose build --no-cache && docker compose up -d` |
| See health | `docker compose ps` |
| Stop | `docker compose down` |

The queue, playlists and flags are kept in `DATA_PATH`, or in the `data` volume if that isn't set. **With the volume, `docker compose down -v` deletes them.**

## Problems

| Symptom | Cause |
|---|---|
| Streamer log: "relay connection lost" with `Connection setup failure` or `timed out` | Unraid can't reach the relay. Check `tailscale ping <VPS Tailscale IP>` from Unraid, that `RELAY_SRT_URL` uses the VPS's Tailscale address, and that the relay is running. The streamer retries by itself, waiting longer each time. |
| Streamer log: "relay connection lost" with `Connection rejected` | The relay refused the publish token. On the VPS, `docker compose logs mediamtx` says why. The relay must be in normal mode (relay README, step 7), and the portal must be reachable at `https://watch.polfwack.com/.well-known/jwks.json`. If you deleted `portal-signing-key.pem`, restart the relay so it fetches the new key. |
| Portal says "between shows" while the streamer is up | The streamer log should show `sending to the relay` and then `playing`. If it does, check the relay logs for `is publishing to path 'live'`. |
| Web page says "WEB_PASSWORD too short" | Set a password of at least 12 characters in `.env`, then `docker compose up -d` |
| Web container unhealthy, "security settings are wrong" | `docker compose logs web` names the setting. Certificate files must exist under `CERTS_PATH` and be readable by user 1000. |
| Web page answers "doesn't answer to that host name" | Add the name or address in the browser's address bar to `WEB_ALLOWED_HOSTS` |
| Playlist folder shows an error on the dashboard | `PLAYLISTS_PATH` must exist and be owned by user 1000: `chown 1000:1000` on it |
| Changed `MEDIA_PATH`, and playlists or the queue now point at missing videos | Their paths are relative to `MEDIA_PATH`. Moving it up a level, say from `/mnt/user/media/Movies` to `/mnt/user/media`, turns `Alien.mkv` into `Movies/Alien.mkv`. Re-import the playlists' M3U files, which match by file name, or recreate them. |
| "nothing to play" in the logs | `MEDIA_PATH` is wrong, the drive isn't mounted, or user 1000 can't read it |
| "unable to open database" or "readonly database" | `DATA_PATH` must be owned by user 1000: `chown 1000:1000` on it |
| Streamer keeps restarting | Run `docker compose logs streamer`. It waits longer after each failure, up to 5 minutes. |
| Choppy video | The CPU can't keep up. Set `x264Preset` to `superfast`, or lower the resolution. |
