/** Families read from the headers, then forgotten. Never stored together (ADR 0045). */
export const DEVICES = ['phone', 'tablet', 'computer'] as const;
export const BROWSERS = ['chrome', 'edge', 'firefox', 'safari', 'samsung', 'other'] as const;

export interface Families {
	device: (typeof DEVICES)[number];
	browser: (typeof BROWSERS)[number];
}

const BOT = /bot|crawl|spider|headless/i;

/** Null for a declared robot. An iPad says it is a Mac and counts as a computer. */
export function familiesOf(userAgent: string): Families | null {
	if (!userAgent || BOT.test(userAgent)) return null;
	return { device: deviceOf(userAgent), browser: browserOf(userAgent) };
}

function deviceOf(ua: string): Families['device'] {
	if (/iPad|Tablet|Android(?!.*Mobile)/.test(ua)) return 'tablet';
	return /Mobi|iPhone|Android/.test(ua) ? 'phone' : 'computer';
}

/** Every browser of an iPhone or an iPad runs on the engine of Safari. */
function browserOf(ua: string): Families['browser'] {
	if (/iPhone|iPad/.test(ua)) return 'safari';
	if (/Edg/.test(ua)) return 'edge';
	if (/SamsungBrowser/.test(ua)) return 'samsung';
	if (/Firefox/.test(ua)) return 'firefox';
	if (/Chrome|Chromium/.test(ua)) return 'chrome';
	return /Safari/.test(ua) ? 'safari' : 'other';
}
