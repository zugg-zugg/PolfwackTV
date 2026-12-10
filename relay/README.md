# Relay setup (VPS)

The relay takes **one** video stream from the streamer on your Unraid and serves it to viewers, so your home upload carries one stream however many people watch. It runs next to AzuraCast without touching it.

```
Unraid streamer ──SRT over Tailscale──► MediaMTX (VPS) ──► Caddy :8443 (HTTPS) ──► viewers
                                        └ checks each viewer's token from the watch portal
```

| Part | Listens on | Reachable from |
|---|---|---|
| MediaMTX, stream input (SRT) | `<VPS Tailscale IP>:8890/udp` | Your tailnet only |
| MediaMTX, video for viewers (HLS) | `127.0.0.1:8888` | The VPS itself only |
| Caddy (HTTPS) | `:8443/tcp` | The internet |

Both containers use host networking on purpose. Docker's published ports skip ufw, as AzuraCast's do. Host networking keeps ufw in charge and lets the stream input listen on the Tailscale address only.

Until the watch portal is built, the relay refuses every viewer. Step 6 lets you test it end to end with a temporary password before then.

Run every command on the VPS as root, unless a step says otherwise.

## 1. Put the VPS on your tailnet

```sh
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up
```

1. Open the login link it prints and approve the machine.
2. In the [Tailscale admin console](https://login.tailscale.com/admin/machines), open the VPS's menu and choose **Disable key expiry**. Otherwise the stream stops when the key expires, after 180 days.
3. Note the VPS's Tailscale address: `tailscale ip -4` (it starts with `100.`).

Check that your Unraid can reach it. On the Unraid terminal:

```sh
tailscale ping <VPS Tailscale IP>
```

If Unraid says `tailscale: command not found`, install the **Tailscale** plugin from Community Apps and log it into the same tailnet first.

## 2. Open the firewall

```sh
ufw status verbose | grep Default      # must say: deny (incoming)
ufw allow 8443/tcp comment 'relay HTTPS'
ufw allow in on tailscale0 to any port 8890 proto udp comment 'relay stream input, tailnet only'
ufw allow 41641/udp comment 'tailscale direct connections'
```

If the first line doesn't say `deny (incoming)`, stop and tell me before going further.

## 3. Cloudflare: DNS record and API token

**DNS record.** In the Cloudflare dashboard, open **polfwack.com → DNS → Records → Add record**:

| Field | Value |
|---|---|
| Type | `A` |
| Name | `relay` |
| IPv4 address | the VPS's public IP |
| Proxy status | **DNS only** (grey cloud) |

It must be grey. A proxied (orange) record would send the video through Cloudflare, which is what we're avoiding, and port 8443 wouldn't connect anyway.

**API token,** so Caddy can prove it owns `relay.polfwack.com` without ports 80 and 443:

1. Go to **My Profile → API Tokens → Create Token** and use the **Edit zone DNS** template.
2. Set **Permissions** to `Zone · DNS · Edit`. Add a second row: `Zone · Zone · Read`.
3. Set **Zone Resources** to `Include · Specific zone · polfwack.com`.
4. Under **Client IP Address Filtering**, choose `Is in` and enter the VPS's public IP. Then the token is useless anywhere else.
5. Create it and copy the token. It's shown once.

## 4. Copy the files to the VPS

From PowerShell on your PC:

```powershell
scp -r C:\Users\zUgg\Desktop\discordbot\relay root@<VPS public IP>:/opt/polfwack-relay
```

Then on the VPS:

```sh
cd /opt/polfwack-relay
cp .env.example .env
chmod 600 .env
nano .env
```

| Setting | Value |
|---|---|
| `CF_API_TOKEN` | the token from step 3 |
| `TAILSCALE_IP` | the address from step 1 |
| `RELAY_HOST`, `RELAY_PORT` | leave as they are |

## 5. Start it in test mode

```sh
cd /opt/polfwack-relay
sed -i 's/^RELAY_CONFIG=.*/RELAY_CONFIG=mediamtx.test.yml/' .env
sed -i "s/CHANGE-ME-BEFORE-TESTING/$(openssl rand -hex 16)/" mediamtx.test.yml
grep -A1 'user: viewer' mediamtx.test.yml      # the test password is on the next line
docker compose up -d --build
docker compose logs -f
```

The first start builds Caddy, which takes a minute or two. In the logs, look for:

| Container | Line to look for | Meaning |
|---|---|---|
| `mediamtx` | `[SRT] listener opened on 100.x.x.x:8890 (UDP)` | stream input open |
| `mediamtx` | `[HLS] listener opened on 127.0.0.1:8888` | video for viewers ready |
| `caddy` | `certificate obtained successfully` for `relay.polfwack.com` | HTTPS works. It can take a minute while DNS updates. |

Press Ctrl+C to stop following the logs. The containers keep running.

## 6. Test it end to end

**Send a test pattern from Unraid.** On the Unraid terminal, replace `<VPS Tailscale IP>` and run it. It uses the streamer's own image, which already has ffmpeg:

```sh
docker run --rm --network host --entrypoint ffmpeg discord-media-streamer \
  -hide_banner -re -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine=frequency=440 \
  -c:v libx264 -preset veryfast -bf 0 -b:v 2500k -g 60 -c:a aac -b:a 128k -ar 48000 -ac 2 \
  -f mpegts "srt://<VPS Tailscale IP>:8890?streamid=publish:live&pkt_size=1316"
```

Leave it running. The relay logs `is publishing to path 'live'`.

**Watch it.** In a browser, preferably on your phone with Wi-Fi off, open `https://relay.polfwack.com:8443/live/`. Log in as `viewer` with the test password. You should see the colour test pattern and hear a tone.

**Check what's refused.** On the VPS:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://relay.polfwack.com:8443/live/index.m3u8   # 401: no password
curl -s -o /dev/null -w '%{http_code}\n' https://relay.polfwack.com:8443/                  # 404: nothing else served
ss -ulnp | grep 8890                                                                      # only the 100.x address
```

Stop the test pattern on Unraid with Ctrl+C.

## 7. Switch to normal mode

```sh
cd /opt/polfwack-relay
sed -i 's/^RELAY_CONFIG=.*/RELAY_CONFIG=mediamtx.yml/' .env
sed -i 's/^\(    pass: \)[0-9a-f]\{32\}$/\1CHANGE-ME-BEFORE-TESTING/' mediamtx.test.yml
docker compose up -d
```

From now on, every viewer and the streamer need a token from the watch portal. Until the portal exists, everything gets 401. That's expected.

## Day-to-day

| Task | Command (in `/opt/polfwack-relay`) |
|---|---|
| Logs | `docker compose logs -f` |
| Restart | `docker compose restart` |
| Update after I change versions in the repo | copy the folder again (step 4, keep your `.env`), then `docker compose up -d --build` |
| Stop | `docker compose down` |

Versions are pinned in `docker-compose.yml` and `Dockerfile.caddy`, so nothing changes on its own.

## Problems

| What you see | Fix |
|---|---|
| Caddy: `timed out waiting for record to fully propagate` or `Invalid request headers` | Check the token's permissions and zone (step 3). If you set the IP filter, it must be the VPS's public IP. Then run `docker compose restart caddy`. |
| MediaMTX restarts with `bind: cannot assign requested address` | Tailscale isn't up yet, for example just after a reboot. It retries by itself. If it keeps happening, check `tailscale ip -4` matches `TAILSCALE_IP`. |
| The relay logs `too many reordered frames` | The sender used B-frames. Add `-bf 0` to its ffmpeg command. The streamer never uses them. |
| The Unraid test says `Connection setup failure` or `Input/output error` | Use the VPS's Tailscale address (`100.…`), not its public IP. Then check `tailscale ping` from Unraid (step 1) and the ufw rule for 8890 (step 2). |
| The browser can't connect to port 8443 | The DNS record must be grey (DNS only), and `ufw status` must list 8443/tcp. Your provider may also have a firewall in its control panel. |
| AzuraCast stops working | It shouldn't, since nothing here uses its ports. Run `docker compose down` here, then tell me what you see. |
