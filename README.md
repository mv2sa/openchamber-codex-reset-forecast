# Codex reset forecast

OpenChamber's **Usage** view shows your personal quota. This extension adds the estimated chance of a global Codex usage limit reset in the next 24 and 48 hours.

Data: [codex-reset.com](https://codex-reset.com/). Desktop and mobile in OpenChamber 2.10.0 with synthetic data and a browser-emulated phone.

![Desktop Usage card showing a 12% chance of a reset in the next 24 hours and 22% in the next 48 hours](docs/screenshots/forecast-desktop.png) ![Mobile Usage card showing the same reset chances and an update time of 02:30 UTC](docs/screenshots/forecast-mobile.png)

## Install

The prebuilt extension reads the public forecast, so you don't need an OpenAI login or API key.

1. In OpenChamber 2.11.1 or later, open **Settings → Extensions**.
2. Paste this address into **Folder, ZIP, or URL** and choose **Add**:

   ```text
   https://github.com/mv2sa/openchamber-codex-reset-forecast
   ```

   Or download the [prebuilt v0.4.1 ZIP](https://github.com/mv2sa/openchamber-codex-reset-forecast/releases/download/v0.4.1/openchamber-codex-reset-forecast-0.4.1.zip) and drop it onto the same field.
3. Review **Run a local service** (with hourly scheduled check), **Send notifications**, and **Wake sessions** (for the `reset-window` agent wait source). The service has the full permissions of the user running OpenChamber on the host. Choose **Allow and enable** only if you trust the extension.
4. To receive desktop and phone alerts, turn on **Codex reset forecast** under **Settings → Notifications** (OpenChamber starts every extension muted).

On desktop, open **Work Status → Usage** for the Usage card, or **Extension pages → Codex reset forecast** to view the forecast and configure notifications. On mobile web, tap the context ring for Usage or open **Codex reset forecast** from the sessions **More** menu. If the forecast is hidden in Usage, turn on **Settings → Usage → Codex reset forecast → Show in work status panel**. To disable or remove the extension, return to **Settings → Extensions**.

## Notifications

Open **Extension pages → Codex reset forecast** (or adjust quick toggles under **Settings → Extensions → Codex reset forecast → Reset alerts**) to configure reset alerts:

- **Threshold (default 80%, configurable 1-100%):** Alerts when the **Next 48h** forecast crosses your threshold, then escalates to a **24h** alert on the same notification tag if **Next 24h** reaches the threshold. If both cross at the same time, only the 24-hour alert is sent (showing both estimates). Quick preset thresholds (`60%`, `70%`, `80%`, `90%`) in **Settings → Extensions** reconcile with saved settings without overwriting custom 1-100% thresholds saved on the Forecast page unless changed.
- **Anti-spam re-arming:** Each window stays latched after firing until its probability drops at least 10 percentage points below your threshold or a confirmed reset advances `last_reset_at`.
- **Official announcements:** Toggle alerts for active **Global reset** commitments (replacing the forecast alert tag) and **Banked grant** announcements (separate tag).
- **Tap-to-open notifications (OpenChamber 2.11.1+):** Tapping a desktop, web, or phone alert opens the Forecast page directly, highlighting any active announcement or alert delivered within the last 60 minutes at the top of the page.
- **Test notification:** Use **Send test notification** on the settings page to verify that **Settings → Notifications → Codex reset forecast** is enabled and test tap-to-open navigation.
- **Display time zone:** Choose **Host local time** (default), **UTC**, a common regional preset, or any valid IANA time zone (such as `America/Los_Angeles` or `Europe/London`) on the Forecast page or in **Settings → Extensions** to format **Expected by** and **As of** timestamps consistently across the Usage card, Forecast page, and reset notifications.
- **Unsaved changes guard:** Leaving the page with unsaved settings prompts before discarding your edits via OpenChamber's `pageDirtyGuard`.

Synthetic data in stock OpenChamber 2.11.1 (desktop web and browser-emulated phone):

![Desktop Forecast and Settings page showing an active reset alert highlight banner, 86% 24h and 92% 48h reset odds, alert threshold controls, notification toggles, and Pacific Time display time zone](docs/screenshots/settings-desktop.png)

<img src="docs/screenshots/settings-mobile.png" alt="Mobile Forecast and Settings page on an emulated phone showing the active reset alert highlight banner, live reset odds, and notification controls" width="390">

Native quick settings in **Settings → Extensions → Codex reset forecast → Reset alerts** (OpenChamber 2.11.1, desktop and browser-emulated phone):

![Desktop OpenChamber Extensions settings showing Codex reset forecast Reset alerts section with threshold selector, display time zone, and notification toggles](docs/screenshots/native-settings-desktop.png)

<img src="docs/screenshots/native-settings-mobile.png" alt="Mobile OpenChamber Extensions settings on an emulated phone showing Codex reset forecast Reset alerts fields" width="390">

## Agent wait source

Agents can wait for a Codex reset window via `wait.start` with source `codex-reset-forecast/reset-window` (checks every 5 minutes using the same 1-request/minute rate-limited controller and honoring `Retry-After`):

- `minChance24h` (integer 1-100): Wake when **Next 24h** reaches this chance.
- `minChance48h` (integer 1-100): Wake when **Next 48h** reaches this chance.
- `onAnnouncement` (boolean): Wake when an active **Global reset** or **Banked grant** announcement is reported.

While waiting, OpenChamber shows live pending labels (for example, `Codex 24h: 64% (target 80%)`). If a probability-only wait becomes inapplicable because an official announcement replaced odds or a confirmed reset already advanced `last_reset_at`, the wait completes silently without waking the session.

## Read the forecast

An independent tracker estimates the chances of a global reset. **As of** shows the tracker's update time in your configured time zone (defaulting to the host's local time zone). Both the 24-hour and 48-hour windows start at that time.

Switching between **Used** and **Remaining** leaves the estimates unchanged. Check the separate **Codex** card for your own quota.

An active **Global reset** announcement replaces the percentages. A global reset applies automatically. A **Banked grant** gives eligible users a reset they can redeem later. The extension can't tell whether your account received a grant or redeem one for you.

If the deadline passes while an announcement is still active, the card says **Awaiting confirmation**. A deadline alone doesn't confirm a reset.

Announcement types and deadlines use optional details in the tracker's response. Those fields can change without notice, so the card may show the estimates without an announcement. Check [codex-reset.com](https://codex-reset.com/) for the latest updates.

## Refreshes and outages

OpenChamber normally refreshes **Usage** every 3 minutes while it's visible. When notifications are enabled, the extension also registers an hourly OpenChamber `service.schedule` check (`0 * * * *`) so alerts can fire even when **Usage** is closed; scheduled ticks skip contacting the tracker when notifications are turned off or when a fresh forecast was already cached within the last 55 minutes. Even if you refresh more often, each installation contacts the tracker at most once per minute and honors `Retry-After` when the tracker asks it to wait longer.

If a refresh fails, the card marks the last valid forecast **Stale** and shows its age. The estimates still refer to the time under **As of**. A saved announcement doesn't confirm that a reset took place.

A saved forecast expires 24 hours after the time shown under **As of**. Retries and restarts don't extend that deadline. On the first refresh at or after expiry, the card shows **Forecast unavailable** if it can't get a fresh forecast. You'll also see this if the first refresh fails and there's no saved forecast.

<details>
<summary>Stale and expired forecasts on desktop and mobile</summary>

Data: [codex-reset.com](https://codex-reset.com/). Desktop and mobile in OpenChamber 2.10.0 with synthetic data and a browser-emulated phone.

**Stale.** The last forecast is 2 hours and 15 minutes old.

![Desktop Usage card with a Stale row and the original 24-hour and 48-hour estimates](docs/screenshots/stale-desktop.png) ![Mobile Usage card showing a stale forecast from 03:19 UTC, now 2 hours and 15 minutes old](docs/screenshots/stale-mobile.png)

**Expired.** The card hides the old estimates until the next successful refresh.

![Desktop Usage card showing Forecast unavailable and the source](docs/screenshots/expired-desktop.png) ![Mobile Usage card showing Forecast unavailable with no percentages](docs/screenshots/expired-mobile.png)

</details>

## Data and privacy

Each installation reads the [public forecast](https://codex-reset.com/api/forecast) directly from the tracker for personal viewing. The service doesn't relay the data publicly. Requests identify the extension and its maintainer through a `User-Agent`.

The extension doesn't request provider credentials, read your sessions or call a model. It sends no chat data or files to the tracker.

The service rejects new forecasts more than 15 minutes old. In its private OpenChamber data folder, it saves the update time, probabilities and retry state. For announcements, it also saves the type and any deadline. It never writes the full response or post text to disk.

## Troubleshooting

- **Retry: Time unknown** means the service stopped during a request before it could save the next permitted retry time. It stops contacting the tracker to avoid retrying too soon. After any rate limit has passed, remove and reinstall the extension to clear its saved state. Disabling and enabling it preserves that state.
- **Storage: Unavailable**. Check that OpenChamber can read and write its data folder.

## License and data terms

The [MIT License](LICENSE) covers the extension code. The tracker's terms apply separately to the forecast data. The ZIP includes the [third-party notices](THIRD_PARTY_NOTICES.md) and contains no forecast data or screenshots.

Use the native Usage card for personal viewing. Under the tracker's [terms](https://codex-reset.com/terms) and [developer rules](https://codex-reset.com/developers), public displays of its data must link to [codex-reset.com](https://codex-reset.com/) where the data appears. OpenChamber renders the Source row as plain text. A link in this README doesn't meet that requirement for a public dashboard. Obtain permission or use a display with a clickable credit before sharing live or cached data publicly.

If you distribute a fork, update the service's `User-Agent` to identify your project and provide a contact URL. This project is independent of OpenAI and the tracker.

## My extensions

- [Agent Task Timeline](https://github.com/mv2sa/openchamber-agent-task-timeline) shows which agents your chat called and when.
- [OMOS queues](https://github.com/mv2sa/omos-queues) lets you reorder model fallbacks and review changes before saving.

## Build and verify

Use Bun 1.3.14, Node.js 24 and Python 3.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
```

The check rebuilds `service/main.js` and `page/main.js`, checks their syntax, runs offline tests, validates the extension with the SDK, and verifies the ZIP and staged install folder. Commit the generated bundles with their source so repository and folder installs need no build step.

For local development, add the repository folder in **Settings → Extensions**. A folder install uses those files directly. Installing `dist/openchamber-codex-reset-forecast-0.4.1.zip` makes a separate copy, so later edits in the repository won't change the running extension.
