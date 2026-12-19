import { OPENCHAMBER_LOCALE_ENV, createServiceHost } from '@openchamber/sdk';
import { STORAGE_UNAVAILABLE_MESSAGE, createServiceRuntime } from './service-runtime';
import { startService } from './tracker';

const serviceHost = createServiceHost({ env: process.env });
const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!dataDir) {
  await serviceHost.needsConfiguration(STORAGE_UNAVAILABLE_MESSAGE).catch(() => undefined);
  throw new Error('Service storage unavailable');
}

let runtime: ReturnType<typeof createServiceRuntime>;
try {
  runtime = createServiceRuntime({
    dataDir,
    serviceHost,
    initialLocale: process.env[OPENCHAMBER_LOCALE_ENV],
  });
} catch (error) {
  await serviceHost.needsConfiguration(STORAGE_UNAVAILABLE_MESSAGE).catch(() => undefined);
  throw error;
}

startService(process.env.OPENCHAMBER_SERVICE_PORT, process.env.OPENCHAMBER_SERVICE_TOKEN, runtime.handlers);
