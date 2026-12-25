import { defineMiddleware } from 'astro:middleware';
import rules from '../public/_headers?raw';
import { securityHeaders, servePage } from './countries/respond';
import { BUILD } from './version';

const COUNTRY_ROUTE = '/[...lang]/live/[country]';
const headers = { ...securityHeaders(rules), ...(BUILD.pr === null ? {} : { 'X-Robots-Tag': 'noindex' }) };

export const onRequest = defineMiddleware(({ request, routePattern }, next) => {
	if (routePattern !== COUNTRY_ROUTE) return next();
	const cache = import.meta.env.DEV ? undefined : (caches as unknown as { default: Cache }).default;
	return servePage(request, { version: BUILD.commit ?? BUILD.builtAt, headers, cache }, next);
});
