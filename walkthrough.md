# Pressel — Project Walkthrough

Static landing pages (WhatsApp/Telegram invite buttons) plus a small admin panel, deployed on Vercel.
Values below were taken from the code in this repository.

## Production URLs

- Vercel alias: `https://pressel-topaz.vercel.app`
- Custom domains attached to the Vercel project: `schutz-oferta.com`, `be-imports.com` (and their `www.` versions).
- Every page is served at the root of the domain, e.g. `https://pressel-topaz.vercel.app/grupo5`. There is no `/pressel` path (it returns 404).

## Pages

| Path | File | What it is |
|------|------|------------|
| `/` | `index.html` | "Grupo VIP" — button to join a WhatsApp group |
| `/grupo2`, `/grupo6`, `/grupo7` | `grupoN/index.html` | "Grupo Ka Imports" — button to join a WhatsApp group |
| `/grupo5` | `grupo5/index.html` | "Yuri Importação" — logo + group button; fires `Lead` only on click (with a unique `eventID`) |
| `/importacao` | `importacao/index.html` | "Importação" — "Ir para grupo Oficial" button (WhatsApp) |
| `/mikeimports` | `mikeimports/index.html` | "Mike Imports" — group button (WhatsApp) |
| `/whatsapp` | `whatsapp/index.html` | "Atendimento VIP" — personal WhatsApp chat button (`wa.me`) |
| `/kaimportstelegram` | `kaimportstelegram/index.html` | "Atendimento no Telegram" — Telegram button |
| `/admin` | `admin/index.html` | Admin panel (login required) |

Shared styles: `style.css` (root), plus `whatsapp/style.css` and `kaimportstelegram/style.css`.

## Facebook (Meta) Pixel

- Pixel ID in use on all public landing pages: `2192315925021228` (the old ID mentioned in earlier versions of this document is no longer used).
- `PageView` fires on page load; `Lead` fires when the main button is clicked.
- The admin panel (`/admin`) does **not** load the pixel.

## Admin panel and API

The panel lets the owner change, per page: photo URL, button link, title, description and button text.
`admin-config.js` is loaded by each landing page and applies the saved values on top of the static HTML.

- `api/admin-login.js` — `POST`, checks `ADMIN_USERNAME` / `ADMIN_PASSWORD` (constant-time compare), issues a signed session cookie (`HttpOnly; Secure; SameSite=Strict`, 8 hours). After 5 failed attempts from the same IP the login is blocked for 15 minutes (counter in Redis/KV, in-memory fallback).
- `api/admin-session.js` — `GET`, tells whether the current cookie is valid.
- `api/admin-logout.js` — `POST`, clears the cookie.
- `api/page-config.js` — `GET` is public (landing pages read it); `POST`/`DELETE` require the admin session. Button links must be `http(s)`; photos must be `https://` or a site path starting with a single `/` (not `http:`, not `//host`). An invalid photo URL is rejected with a message in the admin panel and HTTP 400 from the API.
- `api/admin-images.js` — admin session required; stores uploaded images (data URLs of PNG/JPEG/WEBP/GIF, validated on the server) in Redis/KV.

Environment variables (set in Vercel, never committed): `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET`, and the Redis/KV variables read by `api/_kv.js` (`KV_REST_API_URL` / `KV_REST_API_TOKEN`, or the `UPSTASH_REDIS_REST_*` / `REDIS_REST_API_*` equivalents).

## Security headers and indexing (`vercel.json`, `robots.txt`)

- All routes: `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`.
- Landing pages: a Content-Security-Policy that allows the Meta Pixel (`connect.facebook.net`, `facebook.com`) and Google Fonts. If you add another third-party script, allow its domain there.
- `/admin`: stricter CSP (no pixel), `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `X-Robots-Tag: noindex`, `Cache-Control: no-store`, and a `noindex` meta tag.
- `robots.txt` blocks `/admin` and `/api/`.

## Routing

`vercel.json` rewrites `/`, `/grupo5`, `/importacao`, `/mikeimports` and `/admin` (with and without trailing slash) to their `index.html`; `cleanUrls` is on, so the other folders resolve on their own.

## Deploy

Pushing to `main` deploys to production on Vercel; other branches get preview deployments.
