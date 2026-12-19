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
  MAX_THRESHOLD,
  MIN_THRESHOLD,
  parseServiceStateResponse,
  parseTestNotifyResponse,
  type AlertSettings,
} from '../alerts-contract';
import {
  DEFAULT_LOCALE,
  formatPercent,
  formatRelativeAge,
  formatRelativeTime,
  normalizeLocale,
} from '../locale';
import { buildTopAlertHighlight } from './alert-banner';
import {
  AUTO_TIME_ZONE,
  COMMON_TIME_ZONES,
  formatTimestamp,
  normalizeTimeZoneSyntax,
  resolveTimeZoneInfo,
} from '../timezone';
import {
  applyFetchedState,
  applySavedState,
  applyServiceEvent,
  applyTestNotifyResult,
  createInitialPageState,
  isPageStateDirty,
  parseThresholdText,
  reconcilePendingRemote,
  resolveDraftTimeZone,
  timeZoneModeFor,
  type PageState,
} from './state';

const SOURCE_URL = 'https://codex-reset.com/';
const THRESHOLD_PRESETS = [60, 70, 80, 90] as const;
const CUSTOM_TIME_ZONE_OPTION = '__custom__';
const DIRTY_REASON = 'Unsaved forecast settings.';
const MAX_STALE_MS = 15 * 60_000;
const MAX_CACHE_MS = 24 * 60 * 60_000;
const CLOCK_TICK_MS = 30_000;

function parseJson(raw: string): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

function mountApp() {
  const alertHighlightSlot = document.querySelector<HTMLElement>('#alert-highlight-slot')!;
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
  const timeZoneSelect = document.querySelector<HTMLSelectElement>('#timezone-select')!;
  const timeZoneCustom = document.querySelector<HTMLInputElement>('#timezone-custom')!;
  const timeZonePreview = document.querySelector<HTMLElement>('#timezone-preview')!;
  const timeZoneError = document.querySelector<HTMLElement>('#timezone-error')!;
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

  let pageState: PageState = createInitialPageState();
  let currentLocale = DEFAULT_LOCALE;
  let hostLocaleReceived = false;
  let lastHostSettingsJson: string | null = null;
  let pendingSettingsReload = false;
  let loading = false;
  let saving = false;
  let testing = false;
  let testStatus: { tone: 'success' | 'warning' | 'error'; text: string } | null = null;
  let disposed = false;
  let started = false;
  let lastReportedDirty = false;

  const statusBadge: BadgeHandle = mountBadge(statusBadgeSlot, { label: 'Loading', tone: 'neutral' });
  const announcementBadge: BadgeHandle = mountBadge(announcementBadgeSlot, { label: 'Announced', tone: 'info' });
  const dirtyBadge: BadgeHandle = mountBadge(dirtyBadgeSlot, { label: 'Unsaved changes', tone: 'warning' });
  const progress24h: ProgressHandle = mountProgress(progress24hSlot, { value: 0, tone: 'info', label: 'Next 24h reset probability' });
  const progress48h: ProgressHandle = mountProgress(progress48hSlot, { value: 0, tone: 'info', label: 'Next 48h reset probability' });

  let alertHighlightBanner: BannerHandle | null = null;
  let banner: BannerHandle | null = null;
  let announcementBanner: BannerHandle | null = null;
  let mutedBanner: BannerHandle | null = null;

  const isDirty = (): boolean => isPageStateDirty(pageState);

  function activeHostTimeZone(): string {
    // When a legacy service omits hostTimeZone, default to UTC so remote browsers match server Usage/alerts.
    return pageState.serviceState?.hostTimeZone ?? 'UTC';
  }

  function effectiveDisplayTimeZone(): string {
    return resolveDraftTimeZone(pageState) ?? pageState.savedSettings.timeZone;
  }

  function formatDisplayTime(ms: number): string {
    return formatTimestamp(ms, {
      timeZone: effectiveDisplayTimeZone(),
      locale: currentLocale,
      hostTimeZone: activeHostTimeZone(),
    });
  }

  let renderedHostTimeZoneLabel: string | undefined;

  function syncTimeZoneOptions() {
    const reportedHostTz = pageState.serviceState?.hostTimeZone;
    const autoLabel = reportedHostTz ? `Host local (${reportedHostTz})` : 'Host local time';
    if (renderedHostTimeZoneLabel === autoLabel && timeZoneSelect.options.length > 0) return;
    renderedHostTimeZoneLabel = autoLabel;
    const options = [
      new Option(autoLabel, AUTO_TIME_ZONE),
      ...COMMON_TIME_ZONES.map((preset) => new Option(preset.label, preset.value)),
      new Option('Custom IANA time zone…', CUSTOM_TIME_ZONE_OPTION),
    ];
    timeZoneSelect.replaceChildren(...options);
  }
  syncTimeZoneOptions();

  function setLocale(nextLocale: string | undefined, fromHost: boolean): boolean {
    if (!nextLocale) return false;
    if (!fromHost && hostLocaleReceived) return false;
    const normalized = normalizeLocale(nextLocale, currentLocale);
    if (fromHost) hostLocaleReceived = true;
    if (normalized === currentLocale) return false;
    currentLocale = normalized;
    document.documentElement.lang = currentLocale;
    return true;
  }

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
    checked: pageState.draft.enabled,
    onChange: (checked) => {
      pageState = { ...pageState, draft: { ...pageState.draft, enabled: checked } };
      renderSettings();
    },
  });

  const notify48hSwitch: SwitchHandle = mountSwitch(notify48hSlot, {
    label: '48-hour reset imminent',
    description: 'Alert when the Next 48h probability reaches your threshold.',
    checked: pageState.draft.notify48h,
    onChange: (checked) => {
      pageState = { ...pageState, draft: { ...pageState.draft, notify48h: checked } };
      renderSettings();
    },
  });

  const notify24hSwitch: SwitchHandle = mountSwitch(notify24hSlot, {
    label: '24-hour reset imminent',
    description: 'Escalate when the Next 24h probability reaches your threshold (replaces any earlier 48h alert).',
    checked: pageState.draft.notify24h,
    onChange: (checked) => {
      pageState = { ...pageState, draft: { ...pageState.draft, notify24h: checked } };
      renderSettings();
    },
  });

  const notifyGlobalSwitch: SwitchHandle = mountSwitch(notifyGlobalSlot, {
    label: 'Global reset announcements',
    description: 'Alert when an official global reset commitment is announced.',
    checked: pageState.draft.notifyGlobalReset,
    onChange: (checked) => {
      pageState = { ...pageState, draft: { ...pageState.draft, notifyGlobalReset: checked } };
      renderSettings();
    },
  });

  const notifyBankedSwitch: SwitchHandle = mountSwitch(notifyBankedSlot, {
    label: 'Banked grant announcements',
    description: 'Alert when a banked reset grant is announced (separate notification tag).',
    checked: pageState.draft.notifyBankedGrant,
    onChange: (checked) => {
      pageState = { ...pageState, draft: { ...pageState.draft, notifyBankedGrant: checked } };
      renderSettings();
    },
  });

  const presetButtons: Array<{ value: number; handle: ButtonHandle }> = THRESHOLD_PRESETS.map((value) => {
    const slot = document.createElement('span');
    presetRow.append(slot);
    const handle = mountButton(slot, {
      label: formatPercent(value, currentLocale),
      variant: 'outline',
      size: 'xs',
      onClick: () => {
        pageState = {
          ...pageState,
          draft: { ...pageState.draft, threshold: value },
          thresholdText: String(value),
        };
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
      pageState = {
        ...pageState,
        draft: { ...pageState.savedSettings },
        thresholdText: String(pageState.savedSettings.threshold),
        timeZoneMode: timeZoneModeFor(pageState.savedSettings.timeZone),
        timeZoneText: pageState.savedSettings.timeZone,
      };
      render();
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
      pageState = {
        ...pageState,
        draft: { ...pageState.draft, threshold: parsed },
        thresholdText: String(parsed),
      };
      renderSettings();
    }
  };
  const onNumberInput = () => {
    const thresholdText = thresholdInput.value;
    const parsed = parseThresholdText(thresholdText);
    pageState = {
      ...pageState,
      thresholdText,
      draft: parsed !== null ? { ...pageState.draft, threshold: parsed } : pageState.draft,
    };
    renderSettings();
  };
  const onTimeZoneSelectChange = () => {
    const selected = timeZoneSelect.value;
    if (selected === CUSTOM_TIME_ZONE_OPTION) {
      const initialText = pageState.timeZoneMode === 'custom'
        ? pageState.timeZoneText
        : (pageState.draft.timeZone === AUTO_TIME_ZONE ? (pageState.serviceState?.hostTimeZone ?? '') : pageState.draft.timeZone);
      const parsed = normalizeTimeZoneSyntax(initialText);
      pageState = {
        ...pageState,
        timeZoneMode: 'custom',
        timeZoneText: initialText,
        draft: parsed !== null ? { ...pageState.draft, timeZone: parsed } : pageState.draft,
      };
    } else {
      const parsed = normalizeTimeZoneSyntax(selected);
      if (parsed !== null) {
        pageState = {
          ...pageState,
          timeZoneMode: 'preset',
          timeZoneText: parsed,
          draft: { ...pageState.draft, timeZone: parsed },
        };
      }
    }
    render();
  };
  const onTimeZoneCustomInput = () => {
    const text = timeZoneCustom.value;
    const parsed = normalizeTimeZoneSyntax(text);
    pageState = {
      ...pageState,
      timeZoneMode: 'custom',
      timeZoneText: text,
      draft: parsed !== null ? { ...pageState.draft, timeZone: parsed } : pageState.draft,
    };
    render();
  };
  const onSourceClick = () => {
    void host.openUrl(SOURCE_URL).catch(() => undefined);
  };

  thresholdSlider.addEventListener('input', onSliderInput);
  thresholdInput.addEventListener('input', onNumberInput);
  timeZoneSelect.addEventListener('change', onTimeZoneSelectChange);
  timeZoneCustom.addEventListener('input', onTimeZoneCustomInput);
  sourceLink.addEventListener('click', onSourceClick);

  async function fetchState(refresh: boolean): Promise<void> {
    if (disposed || loading) return;
    loading = true;
    renderHeader();
    try {
      const response = await host.serviceRequest({
        method: refresh ? 'POST' : 'GET',
        path: refresh ? '/refresh' : '/state',
        ...(refresh ? { body: '{}' } : {}),
      });
      const raw = parseJson(response.body);
      const parsed = response.status >= 200 && response.status < 300 ? parseServiceStateResponse(raw) : null;
      if (!parsed) {
        const message = raw && typeof raw === 'object' && 'error' in raw && typeof raw.error === 'string'
          ? raw.error
          : 'Could not read forecast state.';
        pageState = { ...pageState, loadError: message };
      } else {
        pageState = applyFetchedState(pageState, parsed, Date.now(), saving);
        setLocale(parsed.locale, false);
      }
    } catch (error) {
      pageState = {
        ...pageState,
        loadError: error instanceof Error ? error.message : 'Forecast service is unavailable.',
      };
    } finally {
      loading = false;
      if (!disposed) render();
      if (!disposed && pendingSettingsReload) {
        pendingSettingsReload = false;
        void fetchState(false);
      }
    }
  }

  async function saveSettings(): Promise<void> {
    if (!pageState.settingsLoaded) return;
    const parsedThreshold = parseThresholdText(pageState.thresholdText);
    const parsedTimeZone = resolveDraftTimeZone(pageState);
    if (saving || parsedThreshold === null || parsedTimeZone === null || !isDirty()) return;
    const payload: AlertSettings = {
      ...pageState.draft,
      threshold: parsedThreshold,
      timeZone: parsedTimeZone,
    };
    saving = true;
    renderSettings();
    let toastRequest: { kind: 'success' | 'error'; message: string } | null = null;
    try {
      const response = await host.serviceRequest({
        method: 'PUT',
        path: '/settings',
        body: JSON.stringify(payload),
      });
      const raw = parseJson(response.body);
      const parsed = response.status >= 200 && response.status < 300 ? parseServiceStateResponse(raw) : null;
      if (!parsed) {
        const message = raw && typeof raw === 'object' && 'error' in raw && typeof raw.error === 'string'
          ? raw.error
          : 'Could not save notification settings.';
        pageState = reconcilePendingRemote(pageState);
        toastRequest = { kind: 'error', message };
      } else {
        pageState = applySavedState(pageState, parsed, Date.now());
        setLocale(pageState.serviceState?.locale, false);
        toastRequest = {
          kind: 'success',
          message: `Saved settings (threshold: ${formatPercent(parsed.settings.threshold, currentLocale)}, time zone: ${parsed.settings.timeZone === AUTO_TIME_ZONE ? (parsed.hostTimeZone ?? 'host local') : parsed.settings.timeZone}).`,
        };
      }
    } catch (error) {
      pageState = reconcilePendingRemote(pageState);
      const message = error instanceof Error ? error.message : 'Could not save notification settings.';
      toastRequest = { kind: 'error', message };
    } finally {
      saving = false;
      if (!disposed) render();
    }
    if (toastRequest && !disposed) {
      await host.toast(toastRequest).catch(() => undefined);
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
      const raw = parseJson(response.body);
      const parsed = response.status >= 200 && response.status < 300 ? parseTestNotifyResponse(raw) : null;
      if (!parsed) {
        const text = raw && typeof raw === 'object' && 'error' in raw && typeof raw.error === 'string'
          ? raw.error
          : 'Could not send test notification.';
        testStatus = { tone: 'error', text };
      } else {
        pageState = applyTestNotifyResult(pageState, parsed, saving);
        if (parsed.delivered) {
          testStatus = {
            tone: 'success',
            text: 'Test notification sent through OpenChamber. Tap it to open the Forecast page on OpenChamber 2.11.1+.',
          };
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
      if (!disposed) render();
    }
  }

  function liveForecastView() {
    const view = pageState.serviceState?.forecast;
    if (!view) return null;
    const elapsed = pageState.stateReceivedAtMs > 0 ? Math.max(0, Date.now() - pageState.stateReceivedAtMs) : 0;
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

  function renderTopAlertHighlight(): boolean {
    const view = liveForecastView();
    const liveState = pageState.serviceState && view
      ? { ...pageState.serviceState, forecast: view }
      : pageState.serviceState;
    const nowMs = view?.nowMs ?? Date.now();
    const highlight = buildTopAlertHighlight(liveState, nowMs, currentLocale, effectiveDisplayTimeZone());
    alertHighlightBanner = setBanner(
      alertHighlightSlot,
      alertHighlightBanner,
      highlight ? { tone: highlight.tone, title: highlight.title, body: highlight.body } : null,
    );
    return highlight?.coversAnnouncement ?? false;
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
      statusBadge.update({ label: `Stale (${formatRelativeAge(view.ageMs ?? 0, currentLocale)})`, tone: 'warning' });
      asOfText.textContent = `As of ${formatDisplayTime(view.snapshot.updatedAtMs)}`;
    } else {
      statusBadge.update({ label: 'Live', tone: 'success' });
      asOfText.textContent = `As of ${formatDisplayTime(view.snapshot.updatedAtMs)}`;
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

  function renderForecast(announcementHighlightedAtTop: boolean) {
    const view = liveForecastView();
    const snap = view && !view.expired ? view.snapshot : null;
    if (!snap) {
      oddsGrid.hidden = true;
      announcementBadgeSlot.hidden = true;
      announcementBanner = setBanner(announcementSlot, announcementBanner, null);
      unavailableNote.hidden = false;
      forecastDetail.textContent = view?.reason === 'retry-unknown'
        ? 'Retry time unknown: reinstall the extension after any rate limit passes.'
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
      if (announcementHighlightedAtTop && !overdue) {
        announcementBanner = setBanner(announcementSlot, announcementBanner, null);
      } else {
        const body = overdue
          ? 'The expected window has passed; awaiting confirmation from the tracker.'
          : announcement.deadlineMs !== null
            ? `Expected by ${formatDisplayTime(announcement.deadlineMs)}.`
            : 'Active commitment reported by the tracker.';
        announcementBanner = setBanner(announcementSlot, announcementBanner, {
          tone: overdue ? 'warning' : 'info',
          title: `${label} ${overdue ? 'awaiting confirmation' : 'announced'}`,
          body: announcement.kind === 'banked'
            ? `${body} Eligibility varies by account.`
            : body,
        });
      }
    } else {
      announcementBadgeSlot.hidden = true;
      announcementBanner = setBanner(announcementSlot, announcementBanner, null);
    }

    const showOdds = !announcement || !announcement.replacesOdds;
    oddsGrid.hidden = !showOdds;
    if (showOdds) {
      const threshold = pageState.savedSettings.threshold;
      const text24 = view!.stale ? '24h forecast' : 'Next 24h';
      const text48 = view!.stale ? '48h forecast' : 'Next 48h';
      label24h.textContent = text24;
      label48h.textContent = text48;
      value24h.textContent = formatPercent(p24, currentLocale);
      value48h.textContent = formatPercent(p48, currentLocale);
      progress24h.update({ value: p24, tone: p24 >= threshold ? 'warning' : 'info', label: `${text24} reset probability` });
      progress48h.update({ value: p48, tone: p48 >= threshold ? 'warning' : 'info', label: `${text48} reset probability` });
    }

    const details: string[] = [];
    if (view!.stale && view!.ageMs !== null) details.push(`Stale · ${formatRelativeAge(view!.ageMs, currentLocale)}`);
    if (view!.reason === 'retry-unknown') details.push('Retry time unknown');
    else if (view!.reason === 'storage') details.push('Storage unavailable');
    forecastDetail.textContent = details.join(' · ');
  }

  function renderTestFeedback() {
    if (testStatus) {
      testFeedback.hidden = false;
      testFeedback.dataset.tone = testStatus.tone;
      testFeedback.textContent = testStatus.text;
    } else if (pageState.serviceState?.alertState.lastNotifiedAtMs !== null
      && pageState.serviceState?.alertState.lastNotifiedAtMs !== undefined) {
      const lastMs = pageState.serviceState.alertState.lastNotifiedAtMs;
      const nowMs = liveForecastView()?.nowMs ?? Date.now();
      testFeedback.hidden = false;
      testFeedback.dataset.tone = '';
      testFeedback.textContent = `Last alert delivered: ${formatRelativeTime(lastMs, nowMs, currentLocale)} (${formatDisplayTime(lastMs)})`;
    } else {
      testFeedback.hidden = true;
      testFeedback.textContent = '';
    }
  }

  function renderSettings() {
    const parsedThreshold = parseThresholdText(pageState.thresholdText);
    const parsedTimeZone = resolveDraftTimeZone(pageState);
    const thresholdValid = parsedThreshold !== null;
    const timeZoneValid = parsedTimeZone !== null;
    const valid = thresholdValid && timeZoneValid;
    const dirty = isDirty();
    const formUnavailable = !pageState.settingsLoaded || saving;
    const controlsDisabled = formUnavailable || !pageState.draft.enabled;

    settingsCard.dataset.dirty = String(dirty);
    dirtyBadgeSlot.hidden = !dirty;

    const muted = pageState.serviceState?.alertState.lastDeliveryStatus === 'muted';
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

    enabledSwitch.update({ checked: pageState.draft.enabled, disabled: formUnavailable });
    thresholdSlider.disabled = controlsDisabled;
    thresholdInput.disabled = controlsDisabled;
    if (thresholdValid && thresholdSlider.value !== String(parsedThreshold)) {
      thresholdSlider.value = String(parsedThreshold);
    }
    if (thresholdInput.value !== pageState.thresholdText) {
      thresholdInput.value = pageState.thresholdText;
    }

    for (const preset of presetButtons) {
      preset.handle.update({
        label: formatPercent(preset.value, currentLocale),
        variant: thresholdValid && parsedThreshold === preset.value ? 'default' : 'outline',
        disabled: controlsDisabled,
      });
    }

    thresholdError.hidden = thresholdValid;
    thresholdError.textContent = thresholdValid ? '' : `Enter a whole number from ${MIN_THRESHOLD} to ${MAX_THRESHOLD}.`;

    notify48hSwitch.update({ checked: pageState.draft.notify48h, disabled: controlsDisabled });
    notify24hSwitch.update({ checked: pageState.draft.notify24h, disabled: controlsDisabled });
    notifyGlobalSwitch.update({ checked: pageState.draft.notifyGlobalReset, disabled: controlsDisabled });
    notifyBankedSwitch.update({ checked: pageState.draft.notifyBankedGrant, disabled: controlsDisabled });

    syncTimeZoneOptions();
    timeZoneSelect.disabled = formUnavailable;
    timeZoneCustom.disabled = formUnavailable;
    const selectValue = pageState.timeZoneMode === 'custom' ? CUSTOM_TIME_ZONE_OPTION : pageState.draft.timeZone;
    if (timeZoneSelect.value !== selectValue) {
      timeZoneSelect.value = selectValue;
    }
    timeZoneCustom.hidden = pageState.timeZoneMode !== 'custom';
    if (pageState.timeZoneMode === 'custom' && timeZoneCustom.value !== pageState.timeZoneText) {
      timeZoneCustom.value = pageState.timeZoneText;
    }
    if (timeZoneValid) {
      const sampleMs = liveForecastView()?.snapshot?.updatedAtMs ?? Date.now();
      const tzInfo = resolveTimeZoneInfo(parsedTimeZone, activeHostTimeZone());
      const formattedPreview = formatTimestamp(sampleMs, {
        timeZone: parsedTimeZone,
        locale: currentLocale,
        hostTimeZone: activeHostTimeZone(),
      });
      timeZonePreview.hidden = false;
      timeZonePreview.textContent = tzInfo.fellBackToUtc
        ? `Preview (UTC fallback: this browser does not recognize ${tzInfo.requested}): ${formattedPreview}`
        : `Preview: ${formattedPreview}`;
      timeZoneError.hidden = true;
      timeZoneError.textContent = '';
    } else {
      timeZonePreview.hidden = true;
      timeZonePreview.textContent = '';
      timeZoneError.hidden = false;
      timeZoneError.textContent = 'Enter a valid IANA time zone such as America/Los_Angeles or UTC.';
    }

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

    renderTestFeedback();
    syncPageDirty();
  }

  function render() {
    renderHeader();
    const announcementHighlighted = renderTopAlertHighlight();
    banner = setBanner(
      bannerSlot,
      banner,
      pageState.loadError ? { tone: 'error', title: 'Could not reach forecast service', body: pageState.loadError } : null,
    );
    renderForecast(announcementHighlighted);
    renderSettings();
  }

  const unLocale = host.onLocale?.((locale) => {
    if (setLocale(locale, true) && started && !disposed) {
      render();
    }
  }) ?? (() => undefined);

  const unSettings = host.onSettings((settings) => {
    const serialized = JSON.stringify(settings);
    if (lastHostSettingsJson === null) {
      lastHostSettingsJson = serialized;
      return;
    }
    if (serialized === lastHostSettingsJson) return;
    lastHostSettingsJson = serialized;
    if (started && !disposed) {
      if (loading) {
        pendingSettingsReload = true;
      } else {
        void fetchState(false);
      }
    }
  });

  const unready = host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    const localeChanged = setLocale(context.locale, true);
    if (!started) {
      started = true;
      render();
      void fetchState(false);
    } else if (localeChanged && !disposed) {
      render();
    }
  });

  const unServiceEvent = host.onServiceEvent((event) => {
    if (disposed) return;
    const prevLastNotified = pageState.serviceState?.alertState.lastNotifiedAtMs ?? null;
    const prevDeliveryStatus = pageState.serviceState?.alertState.lastDeliveryStatus ?? null;
    const result = applyServiceEvent(pageState, event, Date.now(), saving);
    if (!result.applied) return;
    pageState = result.state;
    setLocale(pageState.serviceState?.locale, false);
    const nextLastNotified = pageState.serviceState?.alertState.lastNotifiedAtMs ?? null;
    const nextDeliveryStatus = pageState.serviceState?.alertState.lastDeliveryStatus ?? null;
    if (!testing && (nextLastNotified !== prevLastNotified || nextDeliveryStatus !== prevDeliveryStatus)) {
      testStatus = null;
    }
    if (started) render();
  });

  const onClockTick = () => {
    if (disposed || !pageState.serviceState || document.hidden) return;
    renderHeader();
    const announcementHighlighted = renderTopAlertHighlight();
    renderForecast(announcementHighlighted);
    renderTestFeedback();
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
    timeZoneSelect.removeEventListener('change', onTimeZoneSelectChange);
    timeZoneCustom.removeEventListener('input', onTimeZoneCustomInput);
    sourceLink.removeEventListener('click', onSourceClick);
    unready();
    unLocale();
    unSettings();
    unServiceEvent();
    statusBadge.dispose();
    announcementBadge.dispose();
    dirtyBadge.dispose();
    progress24h.dispose();
    progress48h.dispose();
    alertHighlightBanner?.dispose();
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
