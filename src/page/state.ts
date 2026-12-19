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
import {
  AUTO_TIME_ZONE,
  COMMON_TIME_ZONES,
  isWellFormedTimeZone,
  normalizeTimeZoneInput,
} from '../timezone';

const MAX_RETIRED_GENERATIONS = 16;
const PRESET_TIME_ZONES: ReadonlySet<string> = new Set([
  AUTO_TIME_ZONE,
  ...COMMON_TIME_ZONES.map((preset) => preset.value),
]);

export type TimeZoneInputMode = 'preset' | 'custom';

export function timeZoneModeFor(timeZone: string): TimeZoneInputMode {
  return PRESET_TIME_ZONES.has(timeZone) ? 'preset' : 'custom';
}

export type PendingRemoteState = {
  state: ServiceStateResponse;
  receivedAtMs: number;
};

export type PageState = {
  serviceState: ServiceStateResponse | null;
  stateReceivedAtMs: number;
  currentGeneration: string | null;
  retiredGenerations: string[];
  lastRevision: number | null;
  lastAlertRevision: number | null;
  settingsLoaded: boolean;
  savedSettings: AlertSettings;
  draft: AlertSettings;
  thresholdText: string;
  timeZoneMode: TimeZoneInputMode;
  timeZoneText: string;
  loadError: string | null;
  pendingRemote: PendingRemoteState | null;
};

export function createInitialPageState(): PageState {
  return {
    serviceState: null,
    stateReceivedAtMs: 0,
    currentGeneration: null,
    retiredGenerations: [],
    lastRevision: null,
    lastAlertRevision: null,
    settingsLoaded: false,
    savedSettings: { ...DEFAULT_ALERT_SETTINGS },
    draft: { ...DEFAULT_ALERT_SETTINGS },
    thresholdText: String(DEFAULT_ALERT_SETTINGS.threshold),
    timeZoneMode: timeZoneModeFor(DEFAULT_ALERT_SETTINGS.timeZone),
    timeZoneText: DEFAULT_ALERT_SETTINGS.timeZone,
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

export function resolveDraftTimeZone(state: PageState): string | null {
  if (state.timeZoneMode === 'custom') {
    const trimmed = state.timeZoneText.trim();
    // Preserve an untouched service-approved zone even if this browser's ICU database lacks it,
    // so the user can still change other settings or disable alerts without being locked out.
    if (trimmed === state.savedSettings.timeZone && isWellFormedTimeZone(trimmed)) {
      return trimmed;
    }
    return normalizeTimeZoneInput(state.timeZoneText);
  }
  if (state.draft.timeZone === state.savedSettings.timeZone && isWellFormedTimeZone(state.draft.timeZone)) {
    return state.draft.timeZone;
  }
  return normalizeTimeZoneInput(state.draft.timeZone);
}

export function isPageStateDirty(state: PageState): boolean {
  if (!state.settingsLoaded) return false;
  const parsedThreshold = parseThresholdText(state.thresholdText);
  if (parsedThreshold === null || parsedThreshold !== state.savedSettings.threshold) return true;
  const parsedTimeZone = resolveDraftTimeZone(state);
  if (parsedTimeZone === null || parsedTimeZone !== state.savedSettings.timeZone) return true;
  return !sameAlertSettings({ ...state.draft, threshold: parsedThreshold, timeZone: parsedTimeZone }, state.savedSettings);
}

type GenerationRelation = 'same' | 'new' | 'retired';

function classifyGeneration(
  currentGeneration: string | null,
  retiredGenerations: readonly string[],
  incomingGeneration: string | undefined,
): GenerationRelation {
  if (incomingGeneration === undefined) return 'same';
  if (currentGeneration === null) return 'new';
  if (incomingGeneration === currentGeneration) return 'same';
  if (retiredGenerations.includes(incomingGeneration)) return 'retired';
  return 'new';
}

function adoptGeneration(
  currentGeneration: string | null,
  retiredGenerations: readonly string[],
  incomingGeneration: string | undefined,
): { currentGeneration: string | null; retiredGenerations: string[]; switched: boolean } {
  if (incomingGeneration === undefined) {
    return { currentGeneration, retiredGenerations: [...retiredGenerations], switched: false };
  }
  if (currentGeneration === null) {
    return { currentGeneration: incomingGeneration, retiredGenerations: [...retiredGenerations], switched: false };
  }
  if (incomingGeneration === currentGeneration) {
    return { currentGeneration, retiredGenerations: [...retiredGenerations], switched: false };
  }
  const nextRetired = [...retiredGenerations, currentGeneration].slice(-MAX_RETIRED_GENERATIONS);
  return { currentGeneration: incomingGeneration, retiredGenerations: nextRetired, switched: true };
}

function isStaleIncoming(
  state: PageState,
  incoming: ServiceStateResponse,
  rejectEqualRevision: boolean,
): boolean {
  const relation = classifyGeneration(state.currentGeneration, state.retiredGenerations, incoming.generation);
  if (relation === 'retired') return true;

  const pending = state.pendingRemote?.state;
  if (pending && pending.generation !== undefined && incoming.generation !== undefined) {
    if (pending.generation !== state.currentGeneration) {
      // Pending buffer already holds a newer service generation.
      if (incoming.generation === state.currentGeneration) return true;
      if (incoming.generation !== pending.generation) return false;
      if (pending.revision !== undefined && incoming.revision !== undefined) {
        return rejectEqualRevision ? incoming.revision <= pending.revision : incoming.revision < pending.revision;
      }
      return false;
    }
  }

  if (relation === 'new') return false;

  const pendingSameGenRev = pending && pending.generation === incoming.generation ? pending.revision : undefined;
  const currentRev = state.lastRevision === null
    ? (pendingSameGenRev ?? null)
    : (pendingSameGenRev === undefined ? state.lastRevision : Math.max(state.lastRevision, pendingSameGenRev));

  if (currentRev !== null && incoming.revision !== undefined) {
    return rejectEqualRevision ? incoming.revision <= currentRev : incoming.revision < currentRev;
  }
  const reference = pending ?? state.serviceState;
  if (reference && incoming.forecast.nowMs < reference.forecast.nowMs) {
    return true;
  }
  return false;
}

function isNewerThan(
  candidate: ServiceStateResponse,
  baseline: ServiceStateResponse,
  retiredAfterBaseline: readonly string[],
): boolean {
  if (candidate.generation !== undefined && baseline.generation !== undefined) {
    if (candidate.generation !== baseline.generation) {
      return !retiredAfterBaseline.includes(candidate.generation);
    }
  }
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
  prevTimeZoneMode: TimeZoneInputMode,
  prevTimeZoneText: string,
  nextSaved: AlertSettings,
): { draft: AlertSettings; thresholdText: string; timeZoneMode: TimeZoneInputMode; timeZoneText: string } {
  const parsedThreshold = parseThresholdText(prevThresholdText);
  const thresholdEdited = parsedThreshold === null
    || parsedThreshold !== prevSaved.threshold
    || prevDraft.threshold !== prevSaved.threshold;

  const parsedTimeZone = prevTimeZoneMode === 'custom'
    ? (prevTimeZoneText.trim() === prevSaved.timeZone && isWellFormedTimeZone(prevTimeZoneText.trim())
      ? prevSaved.timeZone
      : normalizeTimeZoneInput(prevTimeZoneText))
    : (prevDraft.timeZone === prevSaved.timeZone && isWellFormedTimeZone(prevDraft.timeZone)
      ? prevSaved.timeZone
      : normalizeTimeZoneInput(prevDraft.timeZone));
  const timeZoneEdited = parsedTimeZone === null
    || parsedTimeZone !== prevSaved.timeZone
    || prevDraft.timeZone !== prevSaved.timeZone
    || (prevTimeZoneMode === 'custom' && timeZoneModeFor(prevSaved.timeZone) !== 'custom');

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
    timeZone: timeZoneEdited ? prevDraft.timeZone : nextSaved.timeZone,
  };
  const thresholdText = thresholdEdited ? prevThresholdText : String(nextSaved.threshold);
  const timeZoneMode = timeZoneEdited ? prevTimeZoneMode : timeZoneModeFor(nextSaved.timeZone);
  const timeZoneText = timeZoneEdited ? prevTimeZoneText : nextSaved.timeZone;
  return { draft, thresholdText, timeZoneMode, timeZoneText };
}

function preserveNewerAlertState(
  current: ServiceStateResponse | null,
  lastAlertRevision: number | null,
  incoming: ServiceStateResponse,
  sameGeneration: boolean,
): { serviceState: ServiceStateResponse; nextAlertRevision: number | null } {
  if (
    sameGeneration
    && current
    && lastAlertRevision !== null
    && incoming.revision !== undefined
    && incoming.revision < lastAlertRevision
  ) {
    return {
      serviceState: { ...incoming, alertState: current.alertState },
      nextAlertRevision: lastAlertRevision,
    };
  }
  const baseAlertRev = sameGeneration ? lastAlertRevision : null;
  const nextAlertRevision = incoming.revision !== undefined
    ? (baseAlertRev === null ? incoming.revision : Math.max(baseAlertRev, incoming.revision))
    : baseAlertRev;
  return { serviceState: incoming, nextAlertRevision };
}

function bufferDuringSave(
  state: PageState,
  incoming: ServiceStateResponse,
  receivedAtMs: number,
): PageState {
  const sameGen = incoming.generation === undefined || incoming.generation === state.currentGeneration;
  const { serviceState: resolved, nextAlertRevision } = preserveNewerAlertState(
    state.serviceState,
    state.lastAlertRevision,
    incoming,
    sameGen,
  );
  const nextServiceState: ServiceStateResponse = state.serviceState
    ? {
      ...state.serviceState,
      forecast: resolved.forecast,
      alertState: resolved.alertState,
      ...(resolved.locale ? { locale: resolved.locale } : {}),
      ...(resolved.hostTimeZone ? { hostTimeZone: resolved.hostTimeZone } : {}),
    }
    : resolved;
  return {
    ...state,
    serviceState: nextServiceState,
    stateReceivedAtMs: receivedAtMs,
    lastAlertRevision: sameGen ? nextAlertRevision : state.lastAlertRevision,
    pendingRemote: { state: incoming, receivedAtMs },
    loadError: null,
  };
}

function applyIncomingUnlocked(
  state: PageState,
  incoming: ServiceStateResponse,
  receivedAtMs: number,
): PageState {
  const gen = adoptGeneration(state.currentGeneration, state.retiredGenerations, incoming.generation);
  const merged = state.settingsLoaded
    ? mergeSettingsWithDraft(
      state.savedSettings,
      state.draft,
      state.thresholdText,
      state.timeZoneMode,
      state.timeZoneText,
      incoming.settings,
    )
    : {
      draft: { ...incoming.settings },
      thresholdText: String(incoming.settings.threshold),
      timeZoneMode: timeZoneModeFor(incoming.settings.timeZone),
      timeZoneText: incoming.settings.timeZone,
    };

  const { serviceState: resolved, nextAlertRevision } = preserveNewerAlertState(
    state.serviceState,
    state.lastAlertRevision,
    incoming,
    !gen.switched,
  );
  const baseRev = gen.switched ? null : state.lastRevision;
  const nextRev = incoming.revision !== undefined
    ? (baseRev === null ? incoming.revision : Math.max(baseRev, incoming.revision))
    : baseRev;

  return {
    ...state,
    serviceState: resolved,
    stateReceivedAtMs: receivedAtMs,
    currentGeneration: gen.currentGeneration,
    retiredGenerations: gen.retiredGenerations,
    lastRevision: nextRev,
    lastAlertRevision: nextAlertRevision,
    savedSettings: { ...incoming.settings },
    settingsLoaded: true,
    draft: merged.draft,
    thresholdText: merged.thresholdText,
    timeZoneMode: merged.timeZoneMode,
    timeZoneText: merged.timeZoneText,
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
  const relation = classifyGeneration(state.currentGeneration, state.retiredGenerations, incoming.generation);
  if (relation === 'retired') {
    return reconcilePendingRemote(state);
  }
  if (
    relation === 'same'
    && state.lastRevision !== null
    && incoming.revision !== undefined
    && incoming.revision < state.lastRevision
  ) {
    return reconcilePendingRemote(state);
  }
  const pending = state.pendingRemote;
  const gen = adoptGeneration(state.currentGeneration, state.retiredGenerations, incoming.generation);
  const { serviceState: resolved, nextAlertRevision } = preserveNewerAlertState(
    state.serviceState,
    state.lastAlertRevision,
    incoming,
    !gen.switched,
  );
  const baseRev = gen.switched ? null : state.lastRevision;
  const nextRev = incoming.revision !== undefined
    ? (baseRev === null ? incoming.revision : Math.max(baseRev, incoming.revision))
    : baseRev;

  const savedBase: PageState = {
    ...state,
    serviceState: resolved,
    stateReceivedAtMs: receivedAtMs,
    currentGeneration: gen.currentGeneration,
    retiredGenerations: gen.retiredGenerations,
    lastRevision: nextRev,
    lastAlertRevision: nextAlertRevision,
    savedSettings: { ...incoming.settings },
    settingsLoaded: true,
    draft: { ...incoming.settings },
    thresholdText: String(incoming.settings.threshold),
    timeZoneMode: timeZoneModeFor(incoming.settings.timeZone),
    timeZoneText: incoming.settings.timeZone,
    loadError: null,
    pendingRemote: null,
  };
  if (pending && isNewerThan(pending.state, incoming, savedBase.retiredGenerations)) {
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
  const relation = classifyGeneration(state.currentGeneration, state.retiredGenerations, result.generation);
  if (relation === 'retired') return state;

  if (relation === 'new') {
    if (saving) return state;
    const gen = adoptGeneration(state.currentGeneration, state.retiredGenerations, result.generation);
    return {
      ...state,
      serviceState: { ...state.serviceState, alertState: result.alertState },
      currentGeneration: gen.currentGeneration,
      retiredGenerations: gen.retiredGenerations,
      lastRevision: gen.switched ? null : state.lastRevision,
      lastAlertRevision: result.revision ?? null,
    };
  }

  const pendingSameGenRev = state.pendingRemote?.state.generation === result.generation
    ? state.pendingRemote?.state.revision
    : undefined;
  const alertFloor = Math.max(
    state.lastAlertRevision ?? -1,
    pendingSameGenRev ?? -1,
  );
  if (result.revision !== undefined && alertFloor >= 0 && result.revision < alertFloor) {
    return state;
  }
  const nextAlertRevision = result.revision !== undefined
    ? (state.lastAlertRevision === null ? result.revision : Math.max(state.lastAlertRevision, result.revision))
    : state.lastAlertRevision;

  // Partial /test-notify replies contain only alertState: advance lastAlertRevision
  // without advancing the full-state lastRevision floor.
  return {
    ...state,
    serviceState: { ...state.serviceState, alertState: result.alertState },
    lastAlertRevision: nextAlertRevision,
  };
}
