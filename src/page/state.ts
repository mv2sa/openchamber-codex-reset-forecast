import {
  DEFAULT_ALERT_SETTINGS,
  FORECAST_UPDATED_TOPIC,
  isValidThreshold,
  parseServiceStateResponse,
  sameAlertSettings,
  type AlertSettings,
  type ServiceStateResponse,
  type TestNotifyResponse,
} from '../alerts-contract';

export type PendingRemoteState = {
  state: ServiceStateResponse;
  receivedAtMs: number;
};

export type PageState = {
  serviceState: ServiceStateResponse | null;
  stateReceivedAtMs: number;
  lastRevision: number | null;
  lastAlertRevision: number | null;
  settingsLoaded: boolean;
  savedSettings: AlertSettings;
  draft: AlertSettings;
  thresholdText: string;
  loadError: string | null;
  pendingRemote: PendingRemoteState | null;
};

export function createInitialPageState(): PageState {
  return {
    serviceState: null,
    stateReceivedAtMs: 0,
    lastRevision: null,
    lastAlertRevision: null,
    settingsLoaded: false,
    savedSettings: { ...DEFAULT_ALERT_SETTINGS },
    draft: { ...DEFAULT_ALERT_SETTINGS },
    thresholdText: String(DEFAULT_ALERT_SETTINGS.threshold),
    loadError: null,
    pendingRemote: null,
  };
}

export function parseThresholdText(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return isValidThreshold(value) ? value : null;
}

export function isPageStateDirty(state: PageState): boolean {
  if (!state.settingsLoaded) return false;
  const parsedThreshold = parseThresholdText(state.thresholdText);
  if (parsedThreshold === null || parsedThreshold !== state.savedSettings.threshold) return true;
  return !sameAlertSettings({ ...state.draft, threshold: parsedThreshold }, state.savedSettings);
}

function effectiveRevision(state: PageState): number | null {
  const pendingRev = state.pendingRemote?.state.revision;
  if (state.lastRevision === null) return pendingRev ?? null;
  if (pendingRev === undefined) return state.lastRevision;
  return Math.max(state.lastRevision, pendingRev);
}

function isStaleIncoming(
  state: PageState,
  incoming: ServiceStateResponse,
  rejectEqualRevision: boolean,
): boolean {
  const currentRev = effectiveRevision(state);
  if (currentRev !== null && incoming.revision !== undefined) {
    return rejectEqualRevision ? incoming.revision <= currentRev : incoming.revision < currentRev;
  }
  const reference = state.pendingRemote?.state ?? state.serviceState;
  if (reference && incoming.forecast.nowMs < reference.forecast.nowMs) {
    return true;
  }
  return false;
}

function isNewerThan(candidate: ServiceStateResponse, baseline: ServiceStateResponse): boolean {
  if (candidate.revision !== undefined && baseline.revision !== undefined) {
    return candidate.revision > baseline.revision;
  }
  if (candidate.revision !== undefined && baseline.revision === undefined) {
    return true;
  }
  return candidate.forecast.nowMs > baseline.forecast.nowMs;
}

function mergeSettingsWithDraft(
  prevSaved: AlertSettings,
  prevDraft: AlertSettings,
  prevThresholdText: string,
  nextSaved: AlertSettings,
): { draft: AlertSettings; thresholdText: string } {
  const parsedThreshold = parseThresholdText(prevThresholdText);
  const thresholdEdited = parsedThreshold === null
    || parsedThreshold !== prevSaved.threshold
    || prevDraft.threshold !== prevSaved.threshold;

  const draft: AlertSettings = {
    enabled: prevDraft.enabled !== prevSaved.enabled ? prevDraft.enabled : nextSaved.enabled,
    threshold: thresholdEdited ? prevDraft.threshold : nextSaved.threshold,
    notify48h: prevDraft.notify48h !== prevSaved.notify48h ? prevDraft.notify48h : nextSaved.notify48h,
    notify24h: prevDraft.notify24h !== prevSaved.notify24h ? prevDraft.notify24h : nextSaved.notify24h,
    notifyGlobalReset: prevDraft.notifyGlobalReset !== prevSaved.notifyGlobalReset
      ? prevDraft.notifyGlobalReset
      : nextSaved.notifyGlobalReset,
    notifyBankedGrant: prevDraft.notifyBankedGrant !== prevSaved.notifyBankedGrant
      ? prevDraft.notifyBankedGrant
      : nextSaved.notifyBankedGrant,
  };
  const thresholdText = thresholdEdited ? prevThresholdText : String(nextSaved.threshold);
  return { draft, thresholdText };
}

function preserveNewerAlertState(
  current: ServiceStateResponse | null,
  lastAlertRevision: number | null,
  incoming: ServiceStateResponse,
): { serviceState: ServiceStateResponse; nextAlertRevision: number | null } {
  if (
    current
    && lastAlertRevision !== null
    && incoming.revision !== undefined
    && incoming.revision < lastAlertRevision
  ) {
    return {
      serviceState: { ...incoming, alertState: current.alertState },
      nextAlertRevision: lastAlertRevision,
    };
  }
  const nextAlertRevision = incoming.revision !== undefined
    ? (lastAlertRevision === null ? incoming.revision : Math.max(lastAlertRevision, incoming.revision))
    : lastAlertRevision;
  return { serviceState: incoming, nextAlertRevision };
}

function bufferDuringSave(
  state: PageState,
  incoming: ServiceStateResponse,
  receivedAtMs: number,
): PageState {
  const { serviceState: resolved, nextAlertRevision } = preserveNewerAlertState(
    state.serviceState,
    state.lastAlertRevision,
    incoming,
  );
  const nextServiceState: ServiceStateResponse = state.serviceState
    ? {
      ...state.serviceState,
      forecast: resolved.forecast,
      alertState: resolved.alertState,
      ...(resolved.locale ? { locale: resolved.locale } : {}),
    }
    : resolved;
  return {
    ...state,
    serviceState: nextServiceState,
    stateReceivedAtMs: receivedAtMs,
    lastAlertRevision: nextAlertRevision,
    pendingRemote: { state: incoming, receivedAtMs },
    loadError: null,
  };
}

function applyIncomingUnlocked(
  state: PageState,
  incoming: ServiceStateResponse,
  receivedAtMs: number,
): PageState {
  const merged = state.settingsLoaded
    ? mergeSettingsWithDraft(state.savedSettings, state.draft, state.thresholdText, incoming.settings)
    : { draft: { ...incoming.settings }, thresholdText: String(incoming.settings.threshold) };

  const { serviceState: resolved, nextAlertRevision } = preserveNewerAlertState(
    state.serviceState,
    state.lastAlertRevision,
    incoming,
  );
  const nextRev = incoming.revision !== undefined
    ? (state.lastRevision === null ? incoming.revision : Math.max(state.lastRevision, incoming.revision))
    : state.lastRevision;

  return {
    ...state,
    serviceState: resolved,
    stateReceivedAtMs: receivedAtMs,
    lastRevision: nextRev,
    lastAlertRevision: nextAlertRevision,
    savedSettings: { ...incoming.settings },
    settingsLoaded: true,
    draft: merged.draft,
    thresholdText: merged.thresholdText,
    loadError: null,
    pendingRemote: null,
  };
}

export function applyFetchedState(
  state: PageState,
  incoming: ServiceStateResponse,
  receivedAtMs: number,
  saving: boolean,
): PageState {
  if (isStaleIncoming(state, incoming, false)) {
    return { ...state, loadError: null };
  }
  if (saving) {
    return bufferDuringSave(state, incoming, receivedAtMs);
  }
  return applyIncomingUnlocked(state, incoming, receivedAtMs);
}

export function applySavedState(
  state: PageState,
  incoming: ServiceStateResponse,
  receivedAtMs: number,
): PageState {
  if (
    state.lastRevision !== null
    && incoming.revision !== undefined
    && incoming.revision < state.lastRevision
  ) {
    return reconcilePendingRemote(state);
  }
  const pending = state.pendingRemote;
  const { serviceState: resolved, nextAlertRevision } = preserveNewerAlertState(
    state.serviceState,
    state.lastAlertRevision,
    incoming,
  );
  const savedBase: PageState = {
    ...state,
    serviceState: resolved,
    stateReceivedAtMs: receivedAtMs,
    lastRevision: incoming.revision !== undefined
      ? (state.lastRevision === null ? incoming.revision : Math.max(state.lastRevision, incoming.revision))
      : state.lastRevision,
    lastAlertRevision: nextAlertRevision,
    savedSettings: { ...incoming.settings },
    settingsLoaded: true,
    draft: { ...incoming.settings },
    thresholdText: String(incoming.settings.threshold),
    loadError: null,
    pendingRemote: null,
  };
  if (pending && isNewerThan(pending.state, incoming)) {
    return applyIncomingUnlocked(savedBase, pending.state, pending.receivedAtMs);
  }
  return savedBase;
}

export function reconcilePendingRemote(state: PageState): PageState {
  const pending = state.pendingRemote;
  if (!pending) return state;
  const cleared: PageState = { ...state, pendingRemote: null };
  if (isStaleIncoming(cleared, pending.state, false)) {
    return cleared;
  }
  return applyIncomingUnlocked(cleared, pending.state, pending.receivedAtMs);
}

export function applyServiceEvent(
  state: PageState,
  event: { topic: string; data: unknown },
  receivedAtMs: number,
  saving: boolean,
): { state: PageState; applied: boolean } {
  if (event.topic !== FORECAST_UPDATED_TOPIC) {
    return { state, applied: false };
  }
  const parsed = parseServiceStateResponse(event.data);
  if (!parsed) {
    return { state, applied: false };
  }
  if (isStaleIncoming(state, parsed, true)) {
    return { state, applied: false };
  }
  if (saving) {
    return { state: bufferDuringSave(state, parsed, receivedAtMs), applied: true };
  }
  return { state: applyIncomingUnlocked(state, parsed, receivedAtMs), applied: true };
}

export function applyTestNotifyResult(
  state: PageState,
  result: TestNotifyResponse,
  saving: boolean,
): PageState {
  if (!state.serviceState) return state;
  const currentRev = effectiveRevision(state);
  const floorRev = Math.max(currentRev ?? -1, state.lastAlertRevision ?? -1);
  if (result.revision !== undefined && floorRev >= 0 && result.revision < floorRev) {
    return state;
  }
  const nextServiceState: ServiceStateResponse = {
    ...state.serviceState,
    alertState: result.alertState,
  };
  const nextAlertRevision = result.revision !== undefined
    ? (state.lastAlertRevision === null ? result.revision : Math.max(state.lastAlertRevision, result.revision))
    : state.lastAlertRevision;
  const nextRev = !saving && result.revision !== undefined
    ? (state.lastRevision === null ? result.revision : Math.max(state.lastRevision, result.revision))
    : state.lastRevision;
  return {
    ...state,
    serviceState: nextServiceState,
    lastRevision: nextRev,
    lastAlertRevision: nextAlertRevision,
  };
}
