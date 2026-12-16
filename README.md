# PLAYVERSE web app (installable PWA)

A second client for the **same** Supabase project as the Android app. It exists
so an iPhone/iPad user can run PLAYVERSE from Safari and install it to the home
screen. There is no new backend and no service-role key in the browser: it uses
the publishable key, Supabase Auth, RLS and the existing RPCs only.

## What it can do

- Sign in with the owner/staff email and password.
- Dashboard: today's collection, bookings, running/paused/waiting/expiring
  sessions, recent bookings, refunds.
- Sessions board with live timers and Start / Pause / Resume / End / Extend
  (paid extension) actions.
- New booking: customer search/create with live autocomplete on name or mobile
  (no address field), multiple games, half/full duration blocks where the
  service allows it, duration/rounds, station, eligible offer, cash/UPI/**Not
  paid** (pay after play), discount.
- Bookings list + booking detail, record a payment, finalize the invoice.
- Invoices list + receipt view, browser print, archived PDF download, share text.
- Reports by date range.
- Catalogue: price change and active toggle (owner/admin).
- Settings: business details and the **Auto-close expired games** switch.

## What it does not do

- Bluetooth thermal printing. The browser cannot drive the Android Print Host.
  Finalize the invoice here, then print from the Android device, or use
  **Print receipt** / **Download PDF**.
- Background notifications while the app/tab is closed. Browsers only deliver
  web notifications while the page or service worker is alive, and this app has
  no push server. The Android 0.1.6 app schedules exact alarms per running
  session instead. On the web, the server-side auto-close in
  `20261214100000_auto_close_expired.sql` still closes the game on time with
  every device asleep.
- Offline writes. It keeps the shell cached so it opens offline, but every
  booking/payment/timer change needs the network. The sync chip says **Offline**.

## Configure

`config.js` holds the project URL and the publishable key. These are
client-visible, exactly like the values in the Android APK; RLS still protects
all data. **Never** add the service-role key, database password or any other
secret to this folder.

```js
window.PLAYVERSE_CONFIG = {
  SUPABASE_URL: "https://<project-ref>.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_...",
  APP_VERSION: "web-1.0.0",
  POLL_MS: 10000
};
```

The app registers itself as a `phone` device on first sign-in (the same
`devices` row model as Android) and sends `x-device-id` on every RPC, so
`assert_device` and device revocation work unchanged.

## Host it (must be HTTPS)

The app is published with **GitHub Pages**:

| Piece | Value |
|---|---|
| Repository | `https://github.com/jindalsaloon-ops/playverse` (public) |
| Site | `https://jindalsaloon-ops.github.io/playverse/` |
| Source | branch `main`, folder `/ (root)` |

HTTPS is required: service workers, `crypto.randomUUID`, notifications and
installability need a secure context. GitHub Pages serves the default
`*.github.io` domain over HTTPS, so nothing else is needed.

### Publishing an update

The repository root is the contents of this `web/` folder (there is no
`web/` subfolder in the repo). To publish a change:

1. Edit the file in `Game/web/` locally.
2. Upload the changed file to the repository root:
   `https://github.com/jindalsaloon-ops/playverse/upload/main`
   (icons go to `/upload/main/icons`).
3. Commit to `main`. The `pages-build-deployment` workflow rebuilds the site in
   about a minute.
4. Reload the app. The service worker is network-first, so a normal reload picks
   up the change; GitHub's CDN may cache a file for up to 10 minutes, so a hard
   reload can be needed right after a deploy. Bump `APP_VERSION` in `config.js`
   and `VERSION` in `sw.js` for a release so old caches are dropped.

There is no build step. Only these files are needed:

```text
web/
├── index.html
├── app.css
├── app.js
├── config.js
├── manifest.webmanifest
├── sw.js
└── icons/{icon-192,icon-512,apple-touch-icon}.png
```

## Install on iPhone / iPad

1. Open `https://jindalsaloon-ops.github.io/playverse/` in **Safari** (not an
   in-app browser).
2. Tap **Share** → **Add to Home Screen** → **Add**.
3. Open PLAYVERSE from the home screen. It runs full-screen without Safari
   chrome.
4. Allow notifications when asked. To refresh after an app update, just reopen
   it; the service worker fetches the newest shell.

## Updates

The service worker is network-first for the app shell, so a normal reload picks
up the new build. Bump `APP_VERSION` (in `config.js`) and the `VERSION` constant
(in `sw.js`) when you publish, so old caches are cleared on activation. The asset
links in `index.html` carry a `?v=` stamp; raise it together with the version to
bypass the GitHub Pages CDN immediately. This deployment is
**web-1.3.1 / pv-web-1.3.1 (assets `?v=131`)**.

## Troubleshooting

- **Stuck on "Starting…"**: the page now reports the real reason and offers a
  Reload button instead of hanging. The usual causes are no internet, an old
  cached copy (hard reload, or reopen the home-screen app), or a browser that
  blocks cookies.
- **Browser blocks cookies / in-app browsers (WhatsApp, Instagram)**: storage is
  optional now. The app falls back to memory and shows "Cookies are blocked in
  this browser…" on the sign-in screen; sign-in works but is not remembered after
  the tab closes. For daily use open the site in Safari and allow cookies.
- **Home-screen app shows an old build**: reopen it while online; if it persists,
  delete the home-screen icon and add it again.

## Manual acceptance test on the iPhone

1. Sign in as the owner; the dashboard shows today's numbers.
2. Open **Sessions**, start a session, confirm the timer moves.
3. Confirm the same session and timer appear on the Android device.
4. Extend it (full block or half block where offered); confirm the extra
   minutes are charged and the deadline moves.
5. Create a booking here: type 2+ characters of a name or mobile to see
   previous customers; there is no address field and no separate "Add and
   continue" step. Confirm it appears on Android. Try **Not paid**: the booking
   is confirmed with a balance due, can be started, and **Record payment** on
   the booking collects it later.
6. Let a short session expire with this tab closed; within ~1 minute it should
   read **completed** and the invoice should exist (server pg_cron).
7. Open the invoice, **Print receipt** and **Download PDF**.
8. Sign out; confirm RLS still blocks an account without a role.
