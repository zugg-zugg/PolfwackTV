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
            Discord (slash commands)                  Viewers' browsers
                     │                                       │ HTTPS
                ┌────▼────┐                           ┌──────▼──────┐
                │   bot   │                           │   portal    │  ← the only public part
                └────┬────┘                           └──┬───────┬──┘
                     │        shared SQLite (/data)      │       │ reads segments
  admin page ──► ┌───▼───────────────────────────────────▼─┐  ┌──▼───────────┐
  (private)      │ web          streamer ──ffmpeg──────────┼─►│ /hls (tmpfs) │
                 └─────────────────────────────────────────┘  └──────────────┘
```

There are four containers, all built from the same image.

**streamer**
- It no longer connects to Discord.
- `DiscordOutput` is replaced by an `HlsOutput` behind the existing `Output` interface in `src/streamer/output.ts`. The queue, failure handling, flagging and position reporting in `player.ts` stay the same.
- ffmpeg encodes each video in real time (`-re`) to H.264 and AAC, written as HLS: 2-second segments, a 10-segment live playlist and old segments deleted.
- Each new video continues the same playlist with a discontinuity marker, so viewers' players carry straight on. The black slate shown between videos and while paused works the same way.
- Segments go to a small in-memory volume (`tmpfs`, about 64 MB), shared read-only with the portal. Nothing is written to the array.

**portal (new, `src/portal/`)**
- Login: Discord OAuth2 with the scopes `identify` and `guilds.members.read`. That is read-only: the portal sees the viewer's name and their roles in your server, nothing else. It never holds the bot token.
- Access: the viewer must be a member of `GUILD_ID` and hold `WATCHER_ROLE_ID`. Roles are checked again every 10 minutes using the stored refresh token, so removing the role ends access within 10 minutes.
- Sessions: they use the same design as the admin page: a random ID in a database table, and an `HttpOnly; Secure; SameSite=Lax` cookie. `Lax` is needed because the login returns from discord.com. The OAuth `state` is checked to block login forgery.
- Video access: the playlist and every segment require a valid session. A copied stream link does not work without the viewer's cookie.
- Page contents:
  - the video player
  - now playing, with a progress bar
  - up next, the first 5 items in the queue
  - a viewer count
  - a **Vote to skip** button
  - nothing else that changes the stream
- Player: Safari plays HLS natively. Other browsers use `hls.js`, a maintained library, pinned and served from the portal itself, so there is no CDN.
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
| Environment (`.env`) | `PORTAL_PORT`<br>`PORTAL_PUBLIC_URL`, for example `https://watch.example.com`, used for the OAuth redirect<br>`DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`, from your existing app<br>`WATCHER_ROLE_ID`<br>`CONTROL_CHANNEL_ID`<br>the portal's copies of the HTTPS, proxy and allowed-host settings (`PORTAL_TLS_CERT` and so on) |
| `config.json` | `portal.viewerTimeoutS`, default 60<br>The existing `video` settings now control the HLS encode. The default bitrate goes down to 2500 kbps. |
| Database | `portal_sessions` (Discord user ID, name, encrypted refresh token, last role check, last seen)<br>`portal_viewers`, a view of sessions seen recently |

Refresh tokens are encrypted with AES-GCM using a key derived from `DISCORD_CLIENT_SECRET`, so a copied database file alone doesn't give access to anyone's Discord.

## Things to know before choosing this

- **Delay:** viewers are about 6–10 seconds behind live, which is normal for HLS. Skips and votes show up on the portal after that delay.
- **Your upload:** every viewer pulls the video from your Unraid, about 2.7 Mbps each at the default settings. 10 viewers is about 27 Mbps up. Lower `video.bitrateKbps` if needed.
- **Making it public:** viewers outside your home need to reach the portal over HTTPS. Two options:
  - **Cloudflare tunnel:** simplest for you. Read Cloudflare's terms on serving video through it first: they have limited video on non-Stream plans before.
  - **A port forward on OPNsense** to the portal, with a certificate (for example from Let's Encrypt) and the HTTPS settings above.

  Tailscale Funnel also works for small groups.
- **Discord setup:** in the Developer Portal, open your existing app, go to OAuth2, add `PORTAL_PUBLIC_URL/auth/callback` as a redirect, and copy the client secret into `.env`. The bot's privileged intents are still not needed.

## Order of work, on this branch

1. `HlsOutput` and the streamer changes, with tests that run ffmpeg on sample files and check that the playlist continues across videos and the slate.
2. Portal: OAuth login, role checks, sessions, and protected segment serving, with tests using a fake Discord API.
3. Portal page: player, now playing, up next, and the vote button. Checked in a headless browser.
4. Bot: control channel, audience counting and shared votes, with tests.
5. Remove the Go Live code and dependencies. Update compose, `.env.example`, README and ARCHITECTURE.
6. Run all tests and `tsc`. Play an HLS stream locally from sample files in Edge, including the move from one video to the next.

## What you would do afterwards

1. Add the OAuth redirect and client secret in the Developer Portal, and create or pick the watcher role.
2. Fill in the new `.env` lines and remove `STREAMER_USER_TOKEN`.
3. Set up the public address (tunnel or port forward).
4. Run `docker compose up -d --build`, open the portal link, and log in with an account that has the role.
