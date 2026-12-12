import { createForecastReader } from './cache';
import { startService } from './tracker';

const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
if (!dataDir) throw new Error('Service storage unavailable');
startService(process.env.OPENCHAMBER_SERVICE_PORT, process.env.OPENCHAMBER_SERVICE_TOKEN, { readUsage: createForecastReader({ dataDir }) });
