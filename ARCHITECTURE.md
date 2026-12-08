# Architecture

## How video gets into Discord

| Option | Verdict |
|---|---|
| Official bot API | Not possible. Bots can't send video. |
| **User-account streaming library** | **Chosen.** Maintained, supports Discord's mandatory end-to-end encryption, and has no desktop or UI to break. |
| Discord desktop client on a virtual display | Heavier, breaks when the UI changes, and automating it breaks the same rule. |
| Discord Activity (embedded video player) | Allowed by Discord, but not Go Live. Each viewer must launch it, and it needs a public HTTPS address. Choose this if the account risk is unacceptable. |

## Risks

- **Discord can terminate the streaming account.** Automating a user account breaks its rules.
- **A Discord change can stop streaming** until the library is updated. The bot and your data are unaffected.
- **The streamer does not disguise itself.** By default the library poses as the official Windows client. We replace that with this project's own name, which may make the account easier to spot. Discord could also treat an unknown client differently.

## Where it runs

On an always-on Linux machine, ideally the one that stores the videos. This avoids stalls on network shares, and needs no GPU or open ports. The player is FFmpeg inside the streamer container, so there is no desktop client.

## Three services, one database

```
Discord users -> bot ----> SQLite database <- streamer -> Go Live
Browser ------> web ---->  (data folder)        |
                 |                            FFmpeg <- media folder
          M3U playlist folder
```

The bot and the web page write what should be playing. The streamer checks twice a second and makes it so. No service talks to another directly, so each can restart or be replaced alone. The bot and streamer each hold only their own token; the web page holds none.

The web service (`src/web/`) is Node's built-in HTTP server with plain HTML and JavaScript, with no framework or build step. To add a page, add a module under `src/web/public/pages/`, list it in `app.js`, and add its API routes in `server.ts`.

- **Sign-in:** one password. Sessions are random IDs stored as hashes in the database. Cookies are `HttpOnly` and `SameSite=Strict`, every change needs an `X-Requested-With` header, and repeated wrong passwords lock the address out. The page's security policy allows no inline scripts.
- **History:** each change of video records how the last one ended, in the same transaction as the change.
- **Logs:** each service also writes its log lines to its own size-limited file in `data/logs`, separate from the database, so logging can't slow playback.
- **Playlist folder:** a two-way sync every 15 seconds. Each playlist remembers the file's timestamp and its own last edit time at the last sync, so the sync can tell which side changed. Deleted playlists leave a record, so the sync can delete their files. Nothing is synced while the media library is empty.

To replace the streaming technology, implement the `Output` interface in `src/streamer/output.ts`.

## Design choices

- **One Go Live for everything.** The library's own player ends the stream after each file, which would disconnect viewers. We keep one stream open and feed every video into it.
- **Every play has an ID.** Skips, votes and progress apply only to the play they were meant for, so a late skip can't hit the next video.
- **Restart instead of reconnect.** The library can hang while joining, and its sockets can reopen after being stopped. If Discord drops, the process exits and Docker starts a clean one that resumes at the saved position. Viewers must click the stream again.
- **Our own packet reader.** The library's reader loses about the first second of every file.

## When things fail

| Failure | Response |
|---|---|
| File missing, unreadable or fails in playback | Log, flag, skip |
| Reported with `/report-broken` | Log, flag, skip |
| Media folder unavailable | Wait and retry, flag nothing |
| Three files in a row fail | Log and flag, but let them play later. Wait 30 seconds between tries. |
| Discord connection lost | Restart and resume. Never blames the file. |
| Repeated connection failures | Wait before connecting, from 5 seconds up to 5 minutes |
| Process hangs | The health check kills it and Docker restarts it |
| Token rejected | Stop trying, stay up and report unhealthy |
