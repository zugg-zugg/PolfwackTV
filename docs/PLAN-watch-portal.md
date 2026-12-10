# Plan: replace Go Live with a watch portal

Status: **proposal for review**. Nothing is built yet.

## Why

Discord keeps cancelling the streaming account's token, with gateway close code 4004 shortly after it connects. Discord forbids automating a user account. Every new token risks the account being terminated, and there is no allowed way for a bot to Go Live.

This plan removes the user account completely:
- The stream is played in a web page, the **watch portal**, that only members of your Discord server with a chosen role can open.
- Control stays in Discord, through the bot's slash commands.

## What changes for people

| Before | After |
|---|---|
| Join the voice channel and open the Go Live tile | Open the portal link and click **Log in with Discord** |
| Anyone in the voice channel can watch | Only members with `WATCHER_ROLE_ID` can watch |
| `/vote-skip` and `/report-broken` only work from voice | They also work from the control channel and for portal viewers (see "Voting") |
| A streaming account whose token can be cancelled | No user account, no `STREAMER_USER_TOKEN` |

The slash commands, the admin web page, playlists, library folders and flagging all work as they do now.

## Architecture

```
 UNRAID                                                        VPS (next to AzuraCast)
 Discord ─► bot ─┐                                         ┌──────────────────────────────┐
                 ├─ shared SQLite                          │ MediaMTX ──► Caddy :8443     │
 admin ──► web ──┤                    SRT over Tailscale   │    ▲  checks viewer tokens   │
 (private)       ├─ streamer ──ffmpeg─────────────────────►│    │                         │
                 └─ portal ◄── watch.polfwack.com          └────┼─────────────────────────┘
                      │        (Cloudflare tunnel)              │
                      └─ signs viewer tokens, publishes its public key (JWKS) ─┘

 Viewer: opens watch.polfwack.com, logs in with Discord, the page plays
         https://relay.polfwack.com:8443/live/index.m3u8 with their token.
```

There are four containers on Unraid, all built from the same image, plus the relay on the VPS (`relay/`, already written, see `relay/README.md`).

**Delivery** is a setting, `STREAM_DELIVERY`:
- `relay` (default): one stream goes to the VPS, which serves every viewer. Your home upload carries one stream.
- `local`: the fallback if the VPS is down or not set up. The streamer writes HLS to a small in-memory volume and the portal serves it from Unraid. Every viewer then uses your home upload.

**streamer**
- It no longer connects to Discord.
- `DiscordOutput` is replaced behind the existing `Output` interface in `src/streamer/output.ts`. The queue, failure handling, flagging and position reporting in `player.ts` stay the same.
- ffmpeg encodes each video in real time to H.264 and AAC, with a keyframe every 2 seconds.
- **One connection across videos.** A new ffmpeg per video, each with its own connection, would make the relay end and restart the stream at every change, and viewers' players would stall. So a long-running output process keeps the SRT connection to `srt://<VPS Tailscale IP>:8890` open. Each video's encoder feeds it, and so does the black slate between videos and while paused. The timestamps continue across sources.
- The streamer signs its own publish token with the portal's key, which both read from `/data`. The relay accepts the stream only with that token and only over Tailscale.
- With `STREAM_DELIVERY=local`, the same output writes HLS files instead.

**relay (VPS, `relay/`)**
- **MediaMTX 1.22.1:** takes the SRT stream on the VPS's Tailscale address only, and serves HLS on localhost.
  - Every request needs a token signed by the portal. It checks tokens against the portal's public key at `https://watch.polfwack.com/.well-known/jwks.json`.
  - Every other protocol is turned off. RTSP's ports would clash with AzuraCast.
- **Caddy 2.11.9:** HTTPS on port 8443, with the certificate obtained through Cloudflare's DNS API, because AzuraCast holds 80 and 443. It passes on only `/live/*`.
- **Host networking:** so ufw controls the ports. Docker's published ports would skip ufw.

**portal (new, `src/portal/`)**
- Login: Discord OAuth2 with the scopes `identify` and `guilds.members.read`. That is read-only: the portal sees the viewer's name and their roles in your server, nothing else. It never holds the bot token.
- Access: the viewer must be a member of `GUILD_ID` and hold `WATCHER_ROLE_ID`. Roles are checked again every 10 minutes using the stored refresh token, so removing the role ends access within 10 minutes.
- Sessions: they use the same design as the admin page: a random ID in a database table, and an `HttpOnly; Secure; SameSite=Lax` cookie. `Lax` is needed because the login returns from discord.com. The OAuth `state` is checked to block login forgery.
- Video access: the portal gives each signed-in viewer a token that is good for 5 minutes and lets them read `live` and nothing else. The page renews it while the viewer still holds the role. The relay checks it on every request, so a copied link stops working within minutes.
  - The portal's signing key is generated on first start and kept in `/data`. Only its public half is published.
  - The player sends the token as an `Authorization: Bearer` header. Before building on that, I'll check that the relay allows that header from the portal's address (CORS). If it doesn't, the token goes in the URL instead.
- Page contents:
  - the video player
  - now playing, with a progress bar
  - up next, the first 5 items in the queue
  - a viewer count
  - a **Vote to skip** button
  - nothing else that changes the stream
- Player: `hls.js` in every browser, because Safari's built-in player can't send the token header. It's a maintained library, pinned and served from the portal itself, so there is no CDN. iPhones use it through Managed Media Source, in iOS 17.1 and later.
- Security:
  - It reuses `security.ts`: HTTPS or trusted proxies, allowed host names, HSTS, a strict content security policy, and rate limits on login.
  - Its own port: `PORTAL_PORT`, default 8096.
  - It has no admin routes at all, so exposing it cannot expose the admin page.

**web (admin page):** unchanged, private on your network and Tailscale. The dashboard shows portal viewers instead of the Go Live status.

**bot:** the command changes are described under "Voting". It no longer needs to leave the streaming account out of the viewer count.

## Voting

Your choice is that channel `878006060538015784` (`CONTROL_CHANNEL_ID`) lets people use the commands without being in voice.

**Who can use `/vote-skip` and `/report-broken`:** anyone who is
- in the voice channel,
- watching on the portal (seen in the last 60 seconds), or
- running the command in the control channel.

**Who counts towards the votes needed:** the audience. That is everyone in the voice channel, plus everyone watching on the portal, plus anyone who has voted on this video from the control channel. Votes needed = audience × `voteSkipRatio`, rounded up, as now.

Including control-channel voters in the audience means one person in that channel can't skip a video that five people are watching. It also means a vote is never refused because nobody is "watching".

Portal viewers are logged in with Discord, so a vote from the portal button and `/vote-skip` from the same person count once.

**Other commands:**
- DJ commands stay limited to the DJ role and Manage Server, in any channel.
- `/add`, `/queue` and `/now-playing` stay open to everyone.
- `VOICE_CHANNEL_ID` becomes optional. If it is set, voice members still count, so the channel can be used as a hangout while people watch.

**Not decided by you yet, so I used my recommendation:** the portal has a vote-skip button and is otherwise watch-only. Say if you want more controls there (for example `/add` from the portal), or none at all.

## Removed

- `src/streamer/discord-output.ts`, `src/streamer/pacer.ts`, and the packet reading in `ffmpeg.ts`.
- Dependencies: `@dank074/discord-video-stream`, `@lng2004/discord.js-selfbot-v13` and `node-av`.
- `STREAMER_USER_TOKEN`, the README's account-risk warning, and the "prepare the streaming account" steps.

## Added

| Area | Items |
|---|---|
| Dependencies | `hls.js`, pinned and only served to browsers. No server-side dependencies. |
| Environment (`.env`) | `PORTAL_PORT`<br>`PORTAL_PUBLIC_URL`, `https://watch.polfwack.com`, used for the OAuth redirect<br>`STREAM_DELIVERY` (`relay` or `local`) and `RELAY_SRT_URL` (`srt://<VPS Tailscale IP>:8890`)<br>`DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`, from your existing app<br>`WATCHER_ROLE_ID`<br>`CONTROL_CHANNEL_ID`<br>the portal's copies of the HTTPS, proxy and allowed-host settings (`PORTAL_TLS_CERT` and so on) |
| `config.json` | `portal.viewerTimeoutS`, default 60<br>The existing `video` settings now control the HLS encode. The default bitrate goes down to 2500 kbps. |
| Files in `/data` | `portal-signing-key.pem`, created on first start: signs viewer and streamer tokens |
| Database | `portal_sessions` (Discord user ID, name, encrypted refresh token, last role check, last seen)<br>`portal_viewers`, a view of sessions seen recently |

Refresh tokens are encrypted with AES-GCM using a key derived from `DISCORD_CLIENT_SECRET`, so a copied database file alone doesn't give access to anyone's Discord.

## Things to know before choosing this

- **Delay:** viewers are about 6–10 seconds behind live, which is normal for HLS. Skips and votes show up on the portal after that delay.
- **Bandwidth:** with the relay, your home upload carries one stream of about 2.7 Mbps. The VPS's 500 Mbps carries about 150 viewers at once, after leaving room for AzuraCast, and its traffic is unlimited. With `local`, every viewer uses your home upload instead.
- **Making it public:** the portal page goes through your Cloudflare tunnel at `watch.polfwack.com`. It's only a small page, so no video goes through Cloudflare. The video comes from `relay.polfwack.com:8443`, a DNS-only record pointing at the VPS.
- **Ports:** some strict networks (workplaces, some public Wi-Fi) block ports other than 443, so `:8443` won't load there. That's the cost of sharing the VPS with AzuraCast.
- **Discord setup:** in the Developer Portal, open your existing app, go to OAuth2, add `PORTAL_PUBLIC_URL/auth/callback` as a redirect, and copy the client secret into `.env`. The bot's privileged intents are still not needed.

## Order of work, on this branch

1. The streamer's output: one SRT connection kept open across videos and the slate (`relay`), or HLS files (`local`). Tested with ffmpeg on sample files against a local MediaMTX, including the change from one video to the next.
2. Portal: OAuth login, role checks, sessions, the signing key, its public key (JWKS) and viewer tokens, with tests using a fake Discord API. Checked against a local MediaMTX with the relay's config, including CORS.
3. Portal page: player, now playing, up next, and the vote button. Checked in a headless browser.
4. Bot: control channel, audience counting and shared votes, with tests.
5. Remove the Go Live code and dependencies. Update compose, `.env.example`, README and ARCHITECTURE.
6. Run all tests and `tsc`. Play an HLS stream locally from sample files in Edge, including the move from one video to the next.

## What you would do afterwards

1. Add the OAuth redirect and client secret in the Developer Portal, and create or pick the watcher role.
2. Fill in the new `.env` lines and remove `STREAMER_USER_TOKEN`.
3. Set up the relay with `relay/README.md` (you can do this now), and add `watch.polfwack.com` to the Cloudflare tunnel, pointing at the portal.
4. Run `docker compose up -d --build`, open the portal link, and log in with an account that has the role.
