import { defineMiddleware } from 'astro:middleware';
import rules from '../public/_headers?raw';
import { securityHeaders, servePage } from './countries/respond';
import { BUILD } from './version';

const ROUTES = ['/[...lang]/live/[country]', '/[...lang]/live/[country]/[city]'];
const headers = { ...securityHeaders(rules), ...(BUILD.pr === null ? {} : { 'X-Robots-Tag': 'noindex' }) };

export const onRequest = defineMiddleware(({ request, routePattern }, next) => {
	if (!ROUTES.includes(routePattern)) return next();
	const cache = import.meta.env.DEV ? undefined : (caches as unknown as { default: Cache }).default;
	return servePage(request, { version: BUILD.commit ?? BUILD.builtAt, headers, cache }, next);
});
