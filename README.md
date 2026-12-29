# Lack of Weather — deployment and verification

**Status:** The finished dashboard and Worker are packaged here. They are not deployed. The dashboard is experimental and personal, not an official weather source, and not for flight planning or safety decisions.

| File | Purpose |
| --- | --- |
| `public/index.html` | Dashboard, including the local NWS forecast discussion, archival imagery replay, and the moderated discussion UI. |
| `worker.js` | Existing `/awc/*` and `/rap/500` weather relays, plus `/api/discussion` and scheduled housekeeping. |
| `migrations/0001_discussion.sql` | Cloudflare D1 tables and indexes; existing weather features do not depend on this database. |
| `wrangler.toml` | Same-origin Worker and static-asset deployment template; includes a daily cleanup trigger. |

## Recommended: deploy one HTTPS site

1. Extract the ZIP. In the project folder, authenticate in your own Cloudflare account and create the D1 database:

   ```sh
   npx wrangler login
   npx wrangler d1 create lack-of-weather-discussion
   ```

2. In `wrangler.toml`, retain binding name `DISCUSSION_DB`, enter the returned `database_id`, and choose the Worker `name`. If updating an existing relay, use that Worker's name and review its existing routes, bindings, and settings before replacing its configuration. Set `DISCUSSION_ORIGIN` to the exact public HTTPS origin (scheme and hostname; no trailing slash), or fill it in once Cloudflare gives you the URL. Leave `DISCUSSION_OPEN = "false"` during initial testing. The included HTML uses `workerBaseUrl:'same-origin'` for this setup.

   ```sh
   npx wrangler d1 migrations apply lack-of-weather-discussion --remote
   npx wrangler deploy
   ```

3. Open the deployed dashboard, not the in-app preview or a `file://` copy, for the full test. Verify the weather features and **Load / refresh comments**. When the origin and D1 binding are correct, it should report no approved comments yet and that submissions are closed.

4. In [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/get-started/), create a managed widget for the hostname serving the HTML file. Set the public `TURNSTILE_SITE_KEY` in `wrangler.toml`. Put the private key in the Worker secret `TURNSTILE_SECRET_KEY`; never paste it into HTML, this config, or the database. Separately generate a unique rate-limit secret (`openssl rand -hex 32`, or another trusted generator of 32 random bytes as 64 hex characters) and set it as `DISCUSSION_RATE_SECRET`.

   ```sh
   npx wrangler secret put TURNSTILE_SECRET_KEY
   npx wrangler secret put DISCUSSION_RATE_SECRET
   ```

5. Confirm `DISCUSSION_ORIGIN` uses the exact published origin. Set `DISCUSSION_OPEN = "true"`, deploy again, and perform the production smoke test below. To stop submissions, set it back to `"false"` and redeploy; approved comments remain readable. Do not use dummy keys in production. The Worker checks the actual hostname and action supplied by [Siteverify](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/), not just the widget's client-side status.

### If you keep the existing separate static host

Upload only `public/index.html` to that host. Set `CONFIG.localDetail.awc.workerBaseUrl` in the HTML to the existing relay's full HTTPS origin instead of `same-origin`. Update the existing relay with `worker.js`. Configure its D1 binding, public variables and secrets as above; `DISCUSSION_ORIGIN` must remain the **HTML site's origin**, not the relay's. Use the HTML site's hostname for Turnstile. Set the daily cron on the relay or retain the included trigger in your deployment configuration. Do not upload the Worker, credentials, or database files to the public asset folder. The exact-origin checks support one public dashboard origin at a time; redirect other hostnames to your canonical one.

## Moderate in your authenticated Cloudflare account

There is no public moderation route or admin password. Use the D1 console for this database. Only approve comments appropriate for public release; do not republish personal or nonpublic information. The board accepts plain text only, uses no account or email field, and does not convert text URLs into links. Do not use this as an emergency or incident-reporting channel.

**Review pending submissions:**

```sql
SELECT id, display_name, body, datetime(created_at, 'unixepoch') AS submitted_utc
FROM weather_comments WHERE status = 'pending' ORDER BY id ASC;
```

**Approve or remove one row (replace `123` with the reviewed ID):**

```sql
UPDATE weather_comments SET status = 'approved', published_at = unixepoch()
WHERE id = 123 AND status = 'pending';

UPDATE weather_comments SET status = 'removed'
WHERE id = 123 AND status IN ('pending', 'approved');
```

Do not run both sample updates for a comment you want visible. The public board never returns pending or removed rows. Reload the board after moderation to see the current list. Fully delete unwanted records with `DELETE FROM weather_comments WHERE id = 123;` where appropriate; account backup/restore settings are separate. The daily job clears rate-limit digests older than roughly one day and clears pending/removed rows after 30 days. Approved rows are retained until removed by the owner. The app sends the verification token, not the comment or IP, to Siteverify; the discussion database stores only short-lived keyed digests for rate limiting, not raw IPs. Your hosting-provider settings and policies may differ.

## Production smoke test

1. **Load:** Check the Surface preset and station cards; select 500 mb, enabled aviation hazard layers, and an airfield cloud profile. Verify sources, timestamps, and unavailable-data messages. The AFD panel should show an EWX issuance time or take you to the official NWS text. It is not a statewide forecast.
2. **Replay:** Select **Play history**, try a combined imagery view, pause and scrub, then return to live. Check that live layers return and archived source times are shown separately. Test a narrow browser window and keyboard-only navigation.
3. **Submit:** Open **Join the discussion**, choose **Write a comment**, complete verification and submit a harmless test. Confirm that it says pending and does not appear in the public list, even on reload. Confirm it appears in the authenticated D1 moderation queue. Approve it, reload the board, then remove it and verify it disappears after another reload.
4. **Failure cases:** Temporarily close submissions and confirm previous approved rows still load. Test from the actual published hostname; an expired or failed challenge should not submit. In DevTools, check that a failed upstream, blocked widget, or unavailable discussion leaves the weather dashboard usable.
5. **Before sharing:** Check configured domains, third-party data-use terms and attribution in **Data sources and method**, privacy wording, moderation coverage, and the visible safety disclaimer. The final live browser and Cloudflare checks must be run in your account.

Provider references: [Worker static assets](https://developers.cloudflare.com/workers/static-assets/), [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/), and [NWS API](https://api.weather.gov/).
