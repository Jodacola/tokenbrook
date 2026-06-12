# Security Policy

## Supported versions

Only the latest commit on `main` is supported.

## Reporting a vulnerability

Please report vulnerabilities privately via GitHub Security Advisories: open
the repository's **Security** tab and click **"Report a vulnerability"**. Do
not open a public issue for security reports.

## Scope notes

- The hook anonymizes locally and sends only HMAC-derived opaque tokens plus
  timestamps; no session ids, agent names, paths, or prompts ever leave the
  user's machine.
- The server speaks plain HTTP and is designed to sit behind a TLS-terminating
  proxy (Cloudflare Tunnel, Caddy, etc.).
- The unauthenticated `/ingest` endpoint is **by design** — this is an open
  art installation. Reports that `/ingest` accepts unauthenticated POSTs are
  expected behavior, not a vulnerability. Operators who want abuse protection
  can add rate limiting at their proxy or CDN.
