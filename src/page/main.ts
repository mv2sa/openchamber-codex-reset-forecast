import { connectHost } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBadge,
  mountBanner,
  mountButton,
  mountProgress,
  mountSwitch,
  type BadgeHandle,
  type BannerHandle,
  type ButtonHandle,
  type ProgressHandle,
  type SwitchHandle,
} from '@openchamber/sdk/ui';
import {
  DEFAULT_ALERT_SETTINGS,
  MAX_THRESHOLD,
  MIN_THRESHOLD,
  isValidThreshold,
  sameAlertSettings,
  type AlertSettings,
  type ServiceStateResponse,
  type TestNotifyResponse,
} from '../alerts-contract';
import { formatAge, formatUtc } from '../forecast';

const SOURCE_URL = 'https://codex-reset.com/';
const THRESHOLD_PRESETS = [60, 70, 80, 90] as const;
const DIRTY_REASON = 'Unsaved notification settings.';
const MAX_STALE_MS = 15 * 60_000;
const MAX_CACHE_MS = 24 * 60 * 60_000;
const CLOCK_TICK_MS = 30_000;

function parseThresholdText(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return isValidThreshold(value) ? value : null;
}

function parseJson(raw: string): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

function mountApp() {
  const bannerSlot = document.querySelector<HTMLElement>('#banner-slot')!;
  const statusBadgeSlot = document.querySelector<HTMLElement>('#status-badge')!;
  const asOfText = document.querySelector<HTMLElement>('#as-of-text')!;
  const refreshSlot = document.querySelector<HTMLElement>('#refresh-slot')!;
  const announcementBadgeSlot = document.querySelector<HTMLElement>('#announcement-badge')!;
  const announcementSlot = document.querySelector<HTMLElement>('#announcement-slot')!;
  const oddsGrid = document.querySelector<HTMLElement>('#odds-grid')!;
  const label24h = document.querySelector<HTMLElement>('#label-24h')!;
  const value24h = document.querySelector<HTMLElement>('#value-24h')!;
  const progress24hSlot = document.querySelector<HTMLElement>('#progress-24h')!;
  const label48h = document.querySelector<HTMLElement>('#label-48h')!;
  const value48h = document.querySelector<HTMLElement>('#value-48h')!;
  const progress48hSlot = document.querySelector<HTMLElement>('#progress-48h')!;
  const unavailableNote = document.querySelector<HTMLElement>('#unavailable-note')!;
  const forecastDetail = document.querySelector<HTMLElement>('#forecast-detail')!;
  const sourceLink = document.querySelector<HTMLButtonElement>('#source-link')!;

  const settingsCard = document.querySelector<HTMLElement>('#settings-card')!;
  const dirtyBadgeSlot = document.querySelector<HTMLElement>('#dirty-badge')!;
  const mutedBannerSlot = document.querySelector<HTMLElement>('#muted-banner-slot')!;
  const enabledSlot = document.querySelector<HTMLElement>('#enabled-slot')!;
  const thresholdSlider = document.querySelector<HTMLInputElement>('#threshold-slider')!;
  const thresholdInput = document.querySelector<HTMLInputElement>('#threshold-input')!;
  const presetRow = document.querySelector<HTMLElement>('#preset-row')!;
  const thresholdError = document.querySelector<HTMLElement>('#threshold-error')!;
  const notify48hSlot = document.querySelector<HTMLElement>('#notify-48h-slot')!;
  const notify24hSlot = document.querySelector<HTMLElement>('#notify-24h-slot')!;
  const notifyGlobalSlot = document.querySelector<HTMLElement>('#notify-global-slot')!;
  const notifyBankedSlot = document.querySelector<HTMLElement>('#notify-banked-slot')!;
  const saveSlot = document.querySelector<HTMLElement>('#save-slot')!;
  const resetSlot = document.querySelector<HTMLElement>('#reset-slot')!;
  const testNotifySlot = document.querySelector<HTMLElement>('#test-notify-slot')!;
  const testFeedback = document.querySelector<HTMLElement>('#test-feedback')!;

  if (window.parent === window) {
    bannerSlot.hidden = false;
    mountBanner(bannerSlot, {
      tone: 'info',
      title: 'Open from OpenChamber',
      body: 'Add this extension in OpenChamber Settings → Extensions to view Codex reset forecasts and configure notifications.',
    });
    return;
  }

  const host = connectHost({ requestTimeoutMs: 20_000 });

  let serviceState: ServiceStateResponse | null = null;
  let stateReceivedAtMs = 0;
  let settingsLoaded = false;
  let settingsVersion = 0;
  let savedSettings: AlertSettings = { ...DEFAULT_ALERT_SETTINGS };
  let draft: AlertSettings = { ...DEFAULT_ALERT_SETTINGS };
  let thresholdText = String(DEFAULT_ALERT_SETTINGS.threshold);
  let loading = false;
  let saving = false;
  let testing = false;
  let loadError: string | null = null;
  let testStatus: { tone: 'success' | 'warning' | 'error'; text: string } | null = null;
  let disposed = false;
  let lastReportedDirty = false;

  const statusBadge: BadgeHandle = mountBadge(statusBadgeSlot, { label: 'Loading', tone: 'neutral' });
  const announcementBadge: BadgeHandle = mountBadge(announcementBadgeSlot, { label: 'Announced', tone: 'info' });
  const dirtyBadge: BadgeHandle = mountBadge(dirtyBadgeSlot, { label: 'Unsaved changes', tone: 'warning' });
  const progress24h: ProgressHandle = mountProgress(progress24hSlot, { value: 0, tone: 'info', label: 'Next 24h reset probability' });
  const progress48h: ProgressHandle = mountProgress(progress48hSlot, { value: 0, tone: 'info', label: 'Next 48h reset probability' });

  let banner: BannerHandle | null = null;
  let announcementBanner: BannerHandle | null = null;
  let mutedBanner: BannerHandle | null = null;

  const isDirty = (): boolean => {
    if (!settingsLoaded) return false;
    const parsedThreshold = parseThresholdText(thresholdText);
    if (parsedThreshold === null || parsedThreshold !== savedSettings.threshold) return true;
    return !sameAlertSettings({ ...draft, threshold: parsedThreshold }, savedSettings);
  };

  function syncPageDirty() {
    if (disposed) return;
    const dirty = isDirty();
    if (dirty === lastReportedDirty) return;
    lastReportedDirty = dirty;
    host.reportPageDirty(dirty ? { dirty: true, reason: DIRTY_REASON } : { dirty: false });
  }

  function setBanner(
    slot: HTMLElement,
    current: BannerHandle | null,
    props: { tone: 'info' | 'success' | 'warning' | 'error'; title: string; body?: string } | null,
  ): BannerHandle | null {
    if (!props) {
      slot.hidden = true;
      return current;
    }
    slot.hidden = false;
    if (!current) return mountBanner(slot, props);
    current.update(props);
    return current;
  }

  const refreshBtn: ButtonHandle = mountButton(refreshSlot, {
    label: 'Refresh',
    variant: 'outline',
    size: 'sm',
    onClick: () => { void fetchState(true); },
  });

  const enabledSwitch: SwitchHandle = mountSwitch(enabledSlot, {
    label: 'Enable reset notifications',
    description: 'Check Codex reset odds and send alerts when thresholds or announcements trigger.',
    checked: draft.enabled,
    onChange: (checked) => {
      draft = { ...draft, enabled: checked };
      renderSettings();
    },
  });

  const notify48hSwitch: SwitchHandle = mountSwitch(notify48hSlot, {
    label: '48-hour reset imminent',
    description: 'Alert when the Next 48h probability reaches your threshold.',
    checked: draft.notify48h,
    onChange: (checked) => {
      draft = { ...draft, notify48h: checked };
      renderSettings();
    },
  });

  const notify24hSwitch: SwitchHandle = mountSwitch(notify24hSlot, {
    label: '24-hour reset imminent',
    description: 'Escalate when the Next 24h probability reaches your threshold (replaces any earlier 48h alert).',
    checked: draft.notify24h,
    onChange: (checked) => {
      draft = { ...draft, notify24h: checked };
      renderSettings();
    },
  });

  const notifyGlobalSwitch: SwitchHandle = mountSwitch(notifyGlobalSlot, {
    label: 'Global reset announcements',
    description: 'Alert when an official global reset commitment is announced.',
    checked: draft.notifyGlobalReset,
    onChange: (checked) => {
      draft = { ...draft, notifyGlobalReset: checked };
      renderSettings();
    },
  });

  const notifyBankedSwitch: SwitchHandle = mountSwitch(notifyBankedSlot, {
    label: 'Banked grant announcements',
    description: 'Alert when a banked reset grant is announced (separate notification tag).',
    checked: draft.notifyBankedGrant,
    onChange: (checked) => {
      draft = { ...draft, notifyBankedGrant: checked };
      renderSettings();
    },
  });

  const presetButtons: Array<{ value: number; handle: ButtonHandle }> = THRESHOLD_PRESETS.map((value) => {
    const slot = document.createElement('span');
    presetRow.append(slot);
    const handle = mountButton(slot, {
      label: `${value}%`,
      variant: 'outline',
      size: 'xs',
      onClick: () => {
        draft = { ...draft, threshold: value };
        thresholdText = String(value);
        renderSettings();
      },
    });
    return { value, handle };
  });

  const saveBtn: ButtonHandle = mountButton(saveSlot, {
    label: 'Save settings',
    variant: 'default',
    size: 'sm',
    disabled: true,
    onClick: () => { void saveSettings(); },
  });

  const resetBtn: ButtonHandle = mountButton(resetSlot, {
    label: 'Reset',
    variant: 'ghost',
    size: 'sm',
    onClick: () => {
      draft = { ...savedSettings };
      thresholdText = String(savedSettings.threshold);
      renderSettings();
    },
  });

  const testNotifyBtn: ButtonHandle = mountButton(testNotifySlot, {
    label: 'Send test notification',
    variant: 'outline',
    size: 'sm',
    onClick: () => { void sendTestNotification(); },
  });

  const onSliderInput = () => {
    const parsed = parseThresholdText(thresholdSlider.value);
    if (parsed !== null) {
      draft = { ...draft, threshold: parsed };
      thresholdText = String(parsed);
      renderSettings();
    }
  };
  const onNumberInput = () => {
    thresholdText = thresholdInput.value;
    const parsed = parseThresholdText(thresholdText);
    if (parsed !== null) {
      draft = { ...draft, threshold: parsed };
    }
    renderSettings();
  };
  const onSourceClick = () => {
    void host.openUrl(SOURCE_URL).catch(() => undefined);
  };

  thresholdSlider.addEventListener('input', onSliderInput);
  thresholdInput.addEventListener('input', onNumberInput);
  sourceLink.addEventListener('click', onSourceClick);

  async function fetchState(refresh: boolean): Promise<void> {
    if (disposed || loading) return;
    loading = true;
    const fetchSettingsVersion = settingsVersion;
    renderHeader();
    try {
      const response = await host.serviceRequest({
        method: refresh ? 'POST' : 'GET',
        path: refresh ? '/refresh' : '/state',
        ...(refresh ? { body: '{}' } : {}),
      });
      const parsed = parseJson(response.body) as ServiceStateResponse | { error?: string } | null;
      if (response.status < 200 || response.status >= 300 || !parsed || !('forecast' in parsed)) {
        loadError = parsed && 'error' in parsed && typeof parsed.error === 'string'
          ? parsed.error
          : 'Could not read forecast state.';
      } else {
        const staleSettings = fetchSettingsVersion !== settingsVersion;
        stateReceivedAtMs = Date.now();
        if (staleSettings && serviceState) {
          serviceState = { ...serviceState, forecast: parsed.forecast };
        } else {
          const wasDirty = settingsLoaded && isDirty();
          serviceState = parsed;
          savedSettings = { ...parsed.settings };
          settingsLoaded = true;
          if (!wasDirty) {
            draft = { ...parsed.settings };
            thresholdText = String(parsed.settings.threshold);
          }
        }
        loadError = null;
      }
    } catch (error) {
      loadError = error instanceof Error ? error.message : 'Forecast service is unavailable.';
    } finally {
      loading = false;
      if (!disposed) render();
    }
  }

  async function saveSettings(): Promise<void> {
    if (!settingsLoaded) return;
    const parsedThreshold = parseThresholdText(thresholdText);
    if (saving || parsedThreshold === null || !isDirty()) return;
    const payload: AlertSettings = { ...draft, threshold: parsedThreshold };
    saving = true;
    renderSettings();
    try {
      const response = await host.serviceRequest({
        method: 'PUT',
        path: '/settings',
        body: JSON.stringify(payload),
      });
      const parsed = parseJson(response.body) as ServiceStateResponse | { error?: string } | null;
      if (response.status < 200 || response.status >= 300 || !parsed || !('settings' in parsed)) {
        const message = parsed && 'error' in parsed && typeof parsed.error === 'string'
          ? parsed.error
          : 'Could not save notification settings.';
        await host.toast({ kind: 'error', message }).catch(() => undefined);
        return;
      }
      settingsVersion += 1;
      stateReceivedAtMs = Date.now();
      serviceState = parsed;
      savedSettings = { ...parsed.settings };
      settingsLoaded = true;
      draft = { ...parsed.settings };
      thresholdText = String(parsed.settings.threshold);
      await host.toast({ kind: 'success', message: `Saved notification settings (threshold: ${savedSettings.threshold}%).` }).catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save notification settings.';
      await host.toast({ kind: 'error', message }).catch(() => undefined);
    } finally {
      saving = false;
      if (!disposed) render();
    }
  }

  async function sendTestNotification(): Promise<void> {
    if (testing) return;
    testing = true;
    testStatus = null;
    renderSettings();
    try {
      const response = await host.serviceRequest({
        method: 'POST',
        path: '/test-notify',
        body: '{}',
      });
      const parsed = parseJson(response.body) as TestNotifyResponse | { error?: string } | null;
      if (response.status < 200 || response.status >= 300 || !parsed || !('delivered' in parsed)) {
        const text = parsed && 'error' in parsed && typeof parsed.error === 'string'
          ? parsed.error
          : 'Could not send test notification.';
        testStatus = { tone: 'error', text };
      } else {
        if (serviceState) {
          serviceState = { ...serviceState, alertState: parsed.alertState };
        }
        if (parsed.delivered) {
          testStatus = { tone: 'success', text: 'Test notification sent through OpenChamber.' };
        } else if (parsed.reason === 'extension-disabled') {
          testStatus = {
            tone: 'warning',
            text: 'Muted by OpenChamber. Turn on Codex reset forecast in Settings → Notifications.',
          };
        } else {
          testStatus = { tone: 'error', text: parsed.error ?? 'Notification was not delivered.' };
        }
      }
    } catch (error) {
      testStatus = {
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not send test notification.',
      };
    } finally {
      testing = false;
      if (!disposed) renderSettings();
    }
  }

  function liveForecastView() {
    const view = serviceState?.forecast;
    if (!view) return null;
    const elapsed = stateReceivedAtMs > 0 ? Math.max(0, Date.now() - stateReceivedAtMs) : 0;
    const nowMs = view.nowMs + elapsed;
    if (!view.snapshot || view.expired) {
      return { ...view, snapshot: null, stale: true, expired: true, ageMs: null, nowMs };
    }
    const ageMs = Math.max(0, nowMs - view.snapshot.updatedAtMs);
    if (ageMs >= MAX_CACHE_MS) {
      return { ...view, snapshot: null, stale: true, expired: true, ageMs, nowMs };
    }
    return {
      ...view,
      stale: view.stale || ageMs > MAX_STALE_MS,
      expired: false,
      ageMs,
      nowMs,
    };
  }

  function renderHeader() {
    const view = liveForecastView();
    if (!view) {
      statusBadge.update({ label: loading ? 'Loading' : 'Unavailable', tone: 'neutral' });
      asOfText.textContent = loading ? 'Loading forecast…' : 'No forecast loaded';
    } else if (!view.snapshot || view.expired) {
      statusBadge.update({ label: 'Unavailable', tone: 'warning' });
      asOfText.textContent = 'No current forecast';
    } else if (view.stale) {
      statusBadge.update({ label: `Stale (${formatAge(view.ageMs ?? 0)})`, tone: 'warning' });
      asOfText.textContent = `As of ${formatUtc(view.snapshot.updatedAtMs)}`;
    } else {
      statusBadge.update({ label: 'Live', tone: 'success' });
      asOfText.textContent = `As of ${formatUtc(view.snapshot.updatedAtMs)}`;
    }
    refreshBtn.update({
      label: loading ? 'Refreshing…' : 'Refresh',
      variant: 'outline',
      size: 'sm',
      disabled: loading,
      loading,
      onClick: () => { void fetchState(true); },
    });
  }

  function renderForecast() {
    const view = liveForecastView();
    const snap = view && !view.expired ? view.snapshot : null;
    if (!snap) {
      oddsGrid.hidden = true;
      announcementBadgeSlot.hidden = true;
      announcementBanner = setBanner(announcementSlot, announcementBanner, null);
      unavailableNote.hidden = false;
      forecastDetail.textContent = view?.reason === 'retry-unknown'
        ? 'Retry time unknown — reinstall the extension after any rate limit passes.'
        : view?.reason === 'storage'
          ? 'Extension storage unavailable.'
          : '';
      return;
    }

    unavailableNote.hidden = true;
    const { announcement, p24, p48 } = snap;
    const overdue = announcement !== null && announcement.deadlineMs !== null && view!.nowMs > announcement.deadlineMs;
    if (announcement) {
      const label = announcement.kind === 'banked' ? 'Banked grant' : 'Global reset';
      announcementBadgeSlot.hidden = false;
      announcementBadge.update({
        label: overdue ? `${label}: Awaiting confirmation` : `${label}: Announced`,
        tone: overdue ? 'warning' : 'info',
      });
      const body = overdue
        ? 'The expected window has passed; awaiting confirmation from the tracker.'
        : announcement.deadlineMs !== null
          ? `Expected by ${formatUtc(announcement.deadlineMs)}.`
          : 'Active commitment reported by the tracker.';
      announcementBanner = setBanner(announcementSlot, announcementBanner, {
        tone: overdue ? 'warning' : 'info',
        title: `${label} ${overdue ? 'awaiting confirmation' : 'announced'}`,
        body: announcement.kind === 'banked'
          ? `${body} Eligibility varies by account.`
          : body,
      });
    } else {
      announcementBadgeSlot.hidden = true;
      announcementBanner = setBanner(announcementSlot, announcementBanner, null);
    }

    const showOdds = !announcement || !announcement.replacesOdds;
    oddsGrid.hidden = !showOdds;
    if (showOdds) {
      const threshold = savedSettings.threshold;
      const text24 = view!.stale ? '24h forecast' : 'Next 24h';
      const text48 = view!.stale ? '48h forecast' : 'Next 48h';
      label24h.textContent = text24;
      label48h.textContent = text48;
      value24h.textContent = `${p24}%`;
      value48h.textContent = `${p48}%`;
      progress24h.update({ value: p24, tone: p24 >= threshold ? 'warning' : 'info', label: `${text24} reset probability` });
      progress48h.update({ value: p48, tone: p48 >= threshold ? 'warning' : 'info', label: `${text48} reset probability` });
    }

    const details: string[] = [];
    if (view!.stale && view!.ageMs !== null) details.push(`Stale · ${formatAge(view!.ageMs)}`);
    if (view!.reason === 'retry-unknown') details.push('Retry time unknown');
    else if (view!.reason === 'storage') details.push('Storage unavailable');
    forecastDetail.textContent = details.join(' · ');
  }

  function renderSettings() {
    const parsedThreshold = parseThresholdText(thresholdText);
    const valid = parsedThreshold !== null;
    const dirty = isDirty();
    const formUnavailable = !settingsLoaded || saving;
    const controlsDisabled = formUnavailable || !draft.enabled;

    settingsCard.dataset.dirty = String(dirty);
    dirtyBadgeSlot.hidden = !dirty;

    const muted = serviceState?.alertState.lastDeliveryStatus === 'muted';
    mutedBanner = setBanner(
      mutedBannerSlot,
      mutedBanner,
      muted
        ? {
          tone: 'warning',
          title: 'Notifications are muted in OpenChamber',
          body: 'Extensions start muted. Enable Codex reset forecast in Settings → Notifications so alerts reach your desktop and phone.',
        }
        : null,
    );

    enabledSwitch.update({ checked: draft.enabled, disabled: formUnavailable });
    thresholdSlider.disabled = controlsDisabled;
    thresholdInput.disabled = controlsDisabled;
    if (valid && thresholdSlider.value !== String(parsedThreshold)) {
      thresholdSlider.value = String(parsedThreshold);
    }
    if (thresholdInput.value !== thresholdText) {
      thresholdInput.value = thresholdText;
    }

    for (const preset of presetButtons) {
      preset.handle.update({
        variant: valid && parsedThreshold === preset.value ? 'default' : 'outline',
        disabled: controlsDisabled,
      });
    }

    thresholdError.hidden = valid;
    thresholdError.textContent = valid ? '' : `Enter a whole number from ${MIN_THRESHOLD} to ${MAX_THRESHOLD}.`;

    notify48hSwitch.update({ checked: draft.notify48h, disabled: controlsDisabled });
    notify24hSwitch.update({ checked: draft.notify24h, disabled: controlsDisabled });
    notifyGlobalSwitch.update({ checked: draft.notifyGlobalReset, disabled: controlsDisabled });
    notifyBankedSwitch.update({ checked: draft.notifyBankedGrant, disabled: controlsDisabled });

    saveBtn.update({
      label: saving ? 'Saving…' : 'Save settings',
      disabled: formUnavailable || !dirty || !valid,
      loading: saving,
    });
    resetSlot.hidden = !dirty || formUnavailable;
    resetBtn.update({ disabled: formUnavailable });
    testNotifyBtn.update({
      label: testing ? 'Sending…' : 'Send test notification',
      disabled: testing || formUnavailable,
      loading: testing,
    });

    if (testStatus) {
      testFeedback.hidden = false;
      testFeedback.dataset.tone = testStatus.tone;
      testFeedback.textContent = testStatus.text;
    } else if (serviceState?.alertState.lastNotifiedAtMs) {
      testFeedback.hidden = false;
      testFeedback.dataset.tone = '';
      testFeedback.textContent = `Last alert delivered: ${formatUtc(serviceState.alertState.lastNotifiedAtMs)}`;
    } else {
      testFeedback.hidden = true;
      testFeedback.textContent = '';
    }

    syncPageDirty();
  }

  function render() {
    renderHeader();
    banner = setBanner(
      bannerSlot,
      banner,
      loadError ? { tone: 'error', title: 'Could not reach forecast service', body: loadError } : null,
    );
    renderForecast();
    renderSettings();
  }

  let started = false;
  const unready = host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    if (!started) {
      started = true;
      render();
      void fetchState(false);
    }
  });

  const onClockTick = () => {
    if (disposed || !serviceState || document.hidden) return;
    renderHeader();
    renderForecast();
  };
  const clockTimer = setInterval(onClockTick, CLOCK_TICK_MS);
  const onVisibilityChange = () => {
    if (!document.hidden) onClockTick();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    disposed = true;
    lastReportedDirty = false;
    host.reportPageDirty({ dirty: false });
    clearInterval(clockTimer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    thresholdSlider.removeEventListener('input', onSliderInput);
    thresholdInput.removeEventListener('input', onNumberInput);
    sourceLink.removeEventListener('click', onSourceClick);
    unready();
    statusBadge.dispose();
    announcementBadge.dispose();
    dirtyBadge.dispose();
    progress24h.dispose();
    progress48h.dispose();
    banner?.dispose();
    announcementBanner?.dispose();
    mutedBanner?.dispose();
    refreshBtn.dispose();
    enabledSwitch.dispose();
    notify48hSwitch.dispose();
    notify24hSwitch.dispose();
    notifyGlobalSwitch.dispose();
    notifyBankedSwitch.dispose();
    for (const preset of presetButtons) preset.handle.dispose();
    saveBtn.dispose();
    resetBtn.dispose();
    testNotifyBtn.dispose();
    host.dispose();
  });
}

mountApp();
