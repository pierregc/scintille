import { type LiveManifest, QUALITY_FLAG_VALUES } from '../../contract/types';
import type { SourceDelays } from '../../globe/live/delay';
import type { FlashRing } from '../../globe/live/ring';
import { fill, type Text } from '../../i18n/text';

const DUPLICATE = 1 << QUALITY_FLAG_VALUES.indexOf('outside-owner-zone');

/** First stored index whose flash is at or after `time`. */
function firstAt(ring: FlashRing, time: number): number {
	let lo = 0;
	let hi = ring.size;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (ring.time[ring.slot(mid)] < time) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Flashes per second shown over the `windowMs` before `now`, each counted once across satellites. */
export function flashRate(ring: FlashRing, delays: SourceDelays, now: number, windowMs = 10_000): number {
	let count = 0;
	for (let i = firstAt(ring, now - windowMs - delays.max), end = firstAt(ring, now - delays.min + 1); i < end; i++) {
		const s = ring.slot(i);
		const due = ring.time[s] + delays.ms[ring.source[s]];
		if (due > now - windowMs && due <= now && !(ring.quality[s] & DUPLICATE)) count++;
	}
	return (count * 1000) / windowMs;
}

/**
 * Flashes per second left out because another satellite owns their point, averaged over the chunks of
 * the last `windowMs` of the manifest, one MTG LI file. Null when a chunk has no received count.
 */
export function excludedRate(manifest: LiveManifest | null, windowMs = 600_000): number | null {
	const chunks = manifest?.chunks ?? [];
	if (!chunks.length) return null;
	const from = Date.parse(chunks[chunks.length - 1].end) - windowMs;
	let count = 0;
	let ms = 0;
	for (let i = chunks.length - 1; i >= 0 && Date.parse(chunks[i].start) >= from; i--) {
		const received = chunks[i].received_count;
		if (received == null) return null;
		count += Math.max(received - chunks[i].flash_count, 0);
		ms += Date.parse(chunks[i].end) - Date.parse(chunks[i].start);
	}
	return ms > 0 ? (count * 1000) / ms : null;
}

function format(perSecond: number, locale: string): string {
	const digits = perSecond >= 10 ? 0 : 1;
	return perSecond.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });
}

/** `47 flashes/s shown · 61 received`, one decimal under 10; received is shown plus `excluded`, when known. */
export function rateLabel(shown: number, excluded: number | null, t: Text): string {
	const rate = format(shown, t.locale);
	return excluded === null ? fill(t.rate, { shown: rate }) : fill(t.rateReceived, { shown: rate, received: format(shown + excluded, t.locale) });
}
