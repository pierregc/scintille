import { handle } from '@astrojs/cloudflare/handler';
// Loaded before the first request, whose CPU time is limited, instead of during it.
import './middleware';
import './pages/[...lang]/live/[country].astro';
import './pages/[...lang]/live/[country]/[city].astro';
import { isOpen, type VisitsEnv } from './visits/receive';
import { runNightly } from './visits/store';

export default {
	fetch: handle,
	async scheduled(_event: unknown, env: VisitsEnv) {
		if (env.VISITS && env.VISITS_ROWS) await runNightly(env.VISITS, Date.now(), env.VISITS_ROWS, isOpen(env));
	},
};
