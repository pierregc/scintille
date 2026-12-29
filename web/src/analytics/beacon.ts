import { isRefused } from '../visits/refusal';

/** Cloudflare Web Analytics beacon config, or null when the token is missing or malformed. */
export function beaconConfig(token: string | undefined): string | null {
	const t = token?.trim();
	if (!t || !/^[0-9a-f]{32}$/i.test(t)) return null;
	return JSON.stringify({ token: t });
}

export const BEACON_SRC = 'https://static.cloudflareinsights.com/beacon.min.js';

/** Adds the beacon to the page, unless the visitor refused to be counted: once loaded, it cannot be stopped. */
export function loadBeacon(config = beaconConfig(import.meta.env.PUBLIC_CF_WEB_ANALYTICS_TOKEN)): void {
	if (!config || isRefused()) return;
	const script = document.createElement('script');
	script.src = BEACON_SRC;
	script.dataset.cfBeacon = config;
	document.head.append(script);
}
