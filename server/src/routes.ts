// Extra API areas added for the AWS platform. Each module returns a Response
// when it handles the path, or null to let the next one try.
import type { AppEnv } from './env.js';
import { activityRoutes } from './routes-activity.js';
import { onboardingRoutes } from './routes-onboarding.js';
import { notificationRoutes } from './notify.js';
import { jobRoutes } from './jobs.js';
import { settingsRoutes } from './routes-settings.js';
import { publicRoutes } from './routes-public.js';
import { paymentRoutes } from './routes-payments.js';
import { hiringRoutes } from './routes-hiring.js';
import { liveRoutes } from './routes-live.js';
import { inviteRoutes } from './routes-invites.js';
import { bankRoutes } from './routes-bank.js';

type Handler = (request: Request, env: AppEnv, path: string, method: string) => Promise<Response | null>;
const MODULES: Handler[] = [publicRoutes, paymentRoutes, hiringRoutes, liveRoutes, inviteRoutes, bankRoutes, activityRoutes, onboardingRoutes, notificationRoutes, jobRoutes, settingsRoutes];

export async function extraRoutes(request: Request, env: AppEnv, path: string, method: string) {
  for (const m of MODULES) {
    const r = await m(request, env, path, method);
    if (r) return r;
  }
  return null;
}

export function registerRoutes(h: Handler) { MODULES.push(h); }
