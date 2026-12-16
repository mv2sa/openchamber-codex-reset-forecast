import { createServiceHost } from '@openchamber/sdk';
import { createAlertStore } from './alerts';
import { createForecastController } from './cache';
import { startService } from './tracker';

const SCHEDULE_RECENT_WINDOW_MS = 55 * 60_000;
const SCHEDULE_FETCH_TIMEOUT_MS = 8_000;

const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!dataDir) throw new Error('Service storage unavailable');

const serviceHost = createServiceHost({ env: process.env });
const alertStore = createAlertStore({
  dataDir,
  notify: (request) => serviceHost.notify(request),
});
const controller = createForecastController({
  dataDir,
  fetchTimeoutMs: SCHEDULE_FETCH_TIMEOUT_MS,
  onFreshForecast: (observation, atMs) => alertStore.evaluate(observation, atMs),
});

const buildState = () => ({
  forecast: controller.getForecastView(),
  settings: alertStore.getSettings(),
  alertState: alertStore.getStateSummary(),
});

startService(process.env.OPENCHAMBER_SERVICE_PORT, process.env.OPENCHAMBER_SERVICE_TOKEN, {
  readUsage: controller.readUsage,
  runSchedule: async () => {
    if (!alertStore.isStorageHealthy() || !alertStore.getSettings().enabled) {
      return { ok: true, skipped: 'disabled' };
    }
    const view = controller.getForecastView();
    if (view.snapshot && !view.expired && view.ageMs !== null && view.ageMs < SCHEDULE_RECENT_WINDOW_MS) {
      return { ok: true, skipped: 'recent' };
    }
    await controller.readUsage();
    return { ok: true };
  },
  readState: async () => {
    if (!alertStore.isStorageHealthy()) {
      throw new Error('Service storage unavailable');
    }
    if (!controller.getCurrentSnapshot()) {
      await controller.readUsage();
    }
    return buildState();
  },
  saveSettings: async (settings) => {
    if (!alertStore.isStorageHealthy()) {
      throw new Error('Service storage unavailable');
    }
    alertStore.updateSettings(settings, controller.getCurrentSnapshot());
    return buildState();
  },
  refreshState: async () => {
    if (!alertStore.isStorageHealthy()) {
      throw new Error('Service storage unavailable');
    }
    await controller.readUsage();
    return buildState();
  },
  testNotify: () => alertStore.sendTestNotification(),
});
