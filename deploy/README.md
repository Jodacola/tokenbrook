# Deploying Tokenbrook Vale

The village is two pieces: a **hook** that each Claude Code user installs on
their own machine, and a **server** you run once on a cheap VPS (or in Docker).
Only opaque, anonymized tokens ever leave a user's machine.

## 0. Docker (quickest)

The repo root has a multi-stage `Dockerfile` (non-root, data volume at `/data`,
listens on `:8080`) and a `compose.yaml`:

```sh
docker compose up -d        # service "tokenbrook", named volume tokenbrook-data
```

Then skip to section 3 to put TLS in front of `localhost:8080`. The rest of
this guide covers the bare-metal systemd install.

## 1. Build the assets (once, in the repo root)

`web/assets/` is committed, so you only need this if you changed sprites:

```sh
python build.py --atlas-only   # emits web/assets/{characters.png,characters.json,manifest.json}
```

## 2. Install the server (on the VPS)

Requires Go (to build the binary). Linux only; run as root.

```sh
# from a checkout of this repo on the VPS:
sudo deploy/install-server.sh
```

This builds `tokenbrook-server`, creates a dedicated `tokenbrook` system user,
installs the single static binary + web assets under `/opt/tokenbrook`, an
append-only SQLite event log under `/var/lib/tokenbrook` (for restart
recovery), and a hardened `systemd` unit (`tokenbrook.service`) listening on
`:8080` (plain HTTP — TLS is terminated in front of it; see the next section).
The server binds all interfaces, so unless something else needs it, firewall
`:8080` from the public internet and reach it only via the tunnel/proxy.

`/ingest` is unauthenticated by design — this is an open art installation; if
you want abuse protection, put Cloudflare or your proxy's rate limiting in
front of it.

### Server configuration (env in `tokenbrook.service`)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | listen port |
| `STATIC` | `/opt/tokenbrook/web` | static asset dir |
| `DB_PATH` | `/var/lib/tokenbrook/tokenbrook.db` | event log |
| `TTL_SECONDS` | `900` | reap offices idle longer than this (covers crashes) |
| `INGEST_BUFFER` | `1024` | ingest channel capacity (overflow = dropped) |

## 3. Expose the server publicly (TLS + custom domain)

The server speaks plain HTTP; something in front gives it HTTPS on your domain.
Pick **one** of these.

### Option A — Cloudflare Tunnel (recommended: simplest + cheapest)

No open inbound ports, no TLS certificates to manage, no firewall rules. A small
`cloudflared` daemon on the VPS dials *out* to Cloudflare and forwards traffic to
`http://localhost:8080`. Cloudflare terminates TLS at its edge. **It's free** —
the tunnel and its bandwidth cost nothing on Cloudflare's Free plan. (First-time
Zero Trust onboarding may ask for a card on file, but the Free tier isn't
charged.)

Prerequisites: your domain's DNS is managed by Cloudflare (Free plan is fine).

```sh
# 1. Install cloudflared (Debian/Ubuntu example; see Cloudflare docs for others)
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o cloudflared.deb
sudo dpkg -i cloudflared.deb

# 2. Authenticate to your Cloudflare account (opens a browser link)
cloudflared tunnel login

# 3. Create a named tunnel (stores credentials under ~/.cloudflared/)
cloudflared tunnel create tokenbrook

# 4. Route your hostname to the tunnel (creates the DNS record for you)
cloudflared tunnel route dns tokenbrook vale.example.com
```

Create `/etc/cloudflared/config.yml`:

```yaml
tunnel: tokenbrook
credentials-file: /root/.cloudflared/<TUNNEL-UUID>.json   # printed by "tunnel create"

ingress:
  - hostname: vale.example.com
    service: http://localhost:8080
  - service: http_status:404
```

Then run it as a service:

```sh
sudo cloudflared --config /etc/cloudflared/config.yml service install
sudo systemctl enable --now cloudflared
```

Your site is now live at `https://vale.example.com`. SSE works over the tunnel
as-is: the server sends a snapshot immediately on connect and a keepalive comment
every 25s, so Cloudflare never times out or buffers the stream. With a tunnel the
origin is unreachable except through Cloudflare, so you do **not** need a host
firewall or an origin certificate.

> You can skip the CLI entirely and create the tunnel from the Cloudflare
> dashboard (Zero Trust → Networks → Tunnels), adding a public hostname that
> points at `http://localhost:8080`. Same result.

### Option B — Cloudflare proxied DNS + Caddy

Classic "orange-cloud" setup: an `A`/`AAAA` record for your domain, proxied
through Cloudflare, with Caddy terminating TLS on the VPS.

1. Set Cloudflare **SSL/TLS mode to Full (strict)** and create a free
   **Origin Certificate** (Cloudflare dashboard → SSL/TLS → Origin Server), then
   point Caddy at that cert. (Caddy's automatic Let's Encrypt won't complete
   HTTP-01 once Cloudflare proxies :443 — use the Origin cert, or Caddy's
   Cloudflare DNS plugin for DNS-01.)
2. **Firewall the VPS to Cloudflare's IP ranges** on :443 so nobody can reach the
   origin directly and bypass Cloudflare.
3. Edit `deploy/Caddyfile` (replace `vale.example.com`) and run Caddy. The
   `flush_interval -1` on `/events` keeps SSE unbuffered.

### Option C — Caddy with Let's Encrypt (no Cloudflare, or Cloudflare "DNS only")

If you skip Cloudflare's proxy (grey-cloud / DNS-only) or don't use Cloudflare at
all, Caddy gets a normal Let's Encrypt cert and everything just works:

```sh
# edit deploy/Caddyfile: replace vale.example.com with your domain
caddy run --config deploy/Caddyfile
```

This is the most predictable option (SSE behaves exactly as on a bare VPS) but
you lose Cloudflare's DDoS protection, caching, and origin-IP hiding.

### Cloudflare dashboard settings (Options A & B)

- **Disable Rocket Loader** and be cautious with Auto-Minify for this site —
  `main.js` is an ES module that imports PixiJS from a CDN, and Rocket Loader
  commonly breaks module/CDN loading.
- **Let Cloudflare cache the static assets** (`characters.png`, `main.js`,
  `index.html`) to offload the VPS, but ensure **`/events` is never cached**
  (add a cache-bypass rule for it). `/ingest` is POST and isn't cached anyway.
- Turn on **Always Use HTTPS** so the browser and the hook's `https://…/ingest`
  URL stay consistent.

## 4. Hook (on each developer machine)

```sh
deploy/install-hook.sh --url https://vale.example.com/ingest
```

This builds `tokenbrook-hook` with the local Go toolchain into
`~/.local/bin/tokenbrook-hook`, writes `~/.config/tokenbrook/config.json`
(server URL + a random per-install salt), and registers six hooks in
`~/.claude/settings.json`: `SessionStart`, `SessionEnd`, `SubagentStart`,
`SubagentStop`, `UserPromptSubmit`, and `Stop`. Start a new Claude Code session
and your office appears in the browser at your server's URL. The hook honors a
`TOKENBROOK_URL` env override, otherwise it reads the config file.

The hook is fire-and-forget: a 250 ms timeout, all errors swallowed, always
exits 0, so it can never slow down or break Claude Code.

### Uninstall

1. Remove the six hook entries referencing `tokenbrook-hook` from
   `~/.claude/settings.json`.
2. `rm ~/.local/bin/tokenbrook-hook`
3. `rm -rf ~/.config/tokenbrook`

## Operating notes

- **Logs:** `journalctl -u tokenbrook -f`
- **Restart recovery:** on boot the server replays the recent event window from
  SQLite, so offices survive a restart/redeploy. Events older than `4 × TTL` are
  pruned automatically.
- **Updating:** rebuild the atlas if sprites changed, copy the repo up, re-run
  `deploy/install-server.sh` (idempotent), `systemctl restart tokenbrook`.

## Privacy

Anonymization happens entirely in the hook before any network call:
`office_id = HMAC(salt, session_id)`, `char_id = HMAC(salt, subagent_id)`,
`look = HMAC(salt, agent_type)`, with a random per-install salt that never
leaves the machine. The server and other viewers only ever see opaque tokens and
timestamps — no session ids, agent names, paths, or prompts.
