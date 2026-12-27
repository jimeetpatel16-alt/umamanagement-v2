// Start-up entry point: `npm start` (production) or `npm run dev`.
import { envFromProcess } from './env.js';
import { startServer } from './index.js';
import { runMigrations } from './migrations.js';

const env = envFromProcess();
await runMigrations(env).catch((e) => console.error('Data update failed (the app still runs):', e));
const port = Number(process.env.PORT) || 8080;
await startServer(env, port);
console.log(`UMA Management listening on :${port} (storage: ${env.config.storageName}, web: ${env.config.webDir})`);
const stop = () => { console.log('Shutting down'); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
