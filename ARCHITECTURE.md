# Architecture

## How viewers see the video

Discord doesn't let bots send video, and automating a user account to use Go Live broke Discord's rules and kept getting its token cancelled. So the video goes to PolfwackTV, a watch page members log in to with Discord, instead of into a voice channel. See [docs/PLAN-watch-portal.md](docs/PLAN-watch-portal.md).

The streamer sends **one** stream, over Tailscale, to a relay on a VPS (MediaMTX behind Caddy, in `relay/`). The relay serves it to every viewer as HLS, so your home upload carries one stream however many people watch. The relay accepts the stream and each viewer only with a short token signed by the portal's key.

## Where it runs

On an always-on Linux machine, ideally the one that stores the videos. This avoids stalls on network shares, and needs no GPU or open ports: the stream leaves over Tailscale, and the portal is reached through a Cloudflare tunnel. The player is FFmpeg inside the streamer container.

## Four services, one database

```
Discord users -> bot ----> SQLite database <- streamer --SRT over Tailscale--> relay (VPS) -> viewers
Browser ------> web ---->  (data folder)        |                                  ^
                 |                            FFmpeg <- media folder               | HLS + token
          M3U playlist folder                  portal (PolfwackTV) <-- viewers' browsers
```

The bot, the web page and the portal's vote button write what should be playing. The streamer checks twice a second and makes it so. No service talks to another directly, so each can restart or be replaced alone. Only the bot holds a Discord bot token. The portal holds the OAuth client secret and the key that signs relay tokens, which the streamer also reads.

The web service (`src/web/`) is Node's built-in HTTP server with plain HTML and JavaScript, with no framework or build step. To add a page, add a module under `src/web/public/pages/`, list it in `app.js`, and add its API routes in `server.ts`.

- **Sign-in:** one password. Sessions are random IDs stored as hashes in the database. Cookies are `HttpOnly` and `SameSite=Strict`, every change needs an `X-Requested-With` header, and repeated wrong passwords lock the address out. The page's security policy allows no inline scripts.
- **History:** each change of video records how the last one ended, in the same transaction as the change.
- **Logs:** each service also writes its log lines to its own size-limited file in `data/logs`, separate from the database, so logging can't slow playback.
- **Playlist folder:** a two-way sync every 15 seconds. Each playlist remembers the file's timestamp and its own last edit time at the last sync, so the sync can tell which side changed. Deleted playlists leave a record, so the sync can delete their files. Nothing is synced while the media library is empty.

To replace the streaming technology, implement the `Output` interface in `src/streamer/output.ts`.

## Design choices

- **One stream for everything.** A new connection per video would end the stream at every change and make viewers' players stall. A sender FFmpeg holds the connection to the relay for the life of the process. Each video, and the black slate between videos and while paused, gets its own encoder, whose MPEG-TS output is piped into the sender. As each source's packets pass through, the streamer shifts their timestamps so the source starts 0.1 seconds after the latest timestamp of the one before, in either track (`ts-clock.ts`). FFmpeg's own joining of MPEG-TS lined up only one track and let sound step backwards at each join. Every source is encoded the same way, with a keyframe every 2 seconds and sound padded to the picture's length so the joins don't drift.
- **Every play has an ID.** Skips, votes and progress apply only to the play they were meant for, so a late skip can't hit the next video.
- **Restart instead of reconnect.** If the relay connection drops, the process exits and Docker starts a clean one, with a fresh publish token, that resumes at the saved position. Viewers' players retry by themselves.

## When things fail

| Failure | Response |
|---|---|
| File missing, unreadable or fails in playback | Log, flag, skip |
| Reported with `/report-broken` | Log, flag, skip |
| Media folder unavailable | Wait and retry, flag nothing |
| Three files in a row fail | Log and flag, but let them play later. Wait 30 seconds between tries. |
| Relay connection lost, or the relay stops accepting data | Restart and resume. Never blames the file. |
| Repeated connection failures | Wait before connecting, from 5 seconds up to 5 minutes |
| Process hangs | The health check kills it and Docker restarts it |
