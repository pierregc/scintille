/** The body of `POST /api/visit`: `{"v":1,"d":"2026-12-29","b":[["<token>","<mask>"],...]}` (ADR 0045). */
import { type Counter, EXCLUSIVE, POSITIONS, VERSION } from './dictionary';

export const MAX_BYTES = 1024;
export const MAX_BATCHES = 13;
const MASK_BYTES = 12;
const COUNT = Object.keys(POSITIONS).length;
const DAY_MS = 86_400_000;

/** 128 random bits and a 96 bit mask, base64url without padding. Only their canonical form is read. */
const TOKEN = /^[\w-]{21}[AQgw]$/;
const MASK = /^[\w-]{16}$/;

export interface Batch {
	token: string;
	positions: number[];
}

export interface Message {
	version: number;
	day: string;
	batches: Batch[];
}

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

/** 128 random bits: recognises a repeated message, links nothing. */
export const newToken = () => base64url(crypto.getRandomValues(new Uint8Array(16)));

export function encodeMask(counters: Iterable<Counter>): string {
	const bytes = new Uint8Array(MASK_BYTES);
	for (const counter of counters) bytes[POSITIONS[counter] >> 3] |= 1 << (POSITIONS[counter] & 7);
	return base64url(bytes);
}

/** The positions of a mask, or null when it is malformed, empty or names an unused position. */
export function decodeMask(mask: unknown): number[] | null {
	if (typeof mask !== 'string' || !MASK.test(mask)) return null;
	const bytes = atob(mask.replaceAll('-', '+').replaceAll('_', '/'));
	const positions: number[] = [];
	for (let position = 0; position < MASK_BYTES * 8; position++) {
		if (!(bytes.charCodeAt(position >> 3) & (1 << (position & 7)))) continue;
		if (position >= COUNT) return null;
		positions.push(position);
	}
	return positions.length ? positions : null;
}

/** The message, or null when anything in it is unknown, out of range or cannot come from one page. */
export function parseMessage(body: string, now: number): Message | null {
	let json: unknown;
	try {
		json = JSON.parse(body);
	} catch {
		return null;
	}
	if (typeof json !== 'object' || json === null || Object.keys(json).sort().join() !== 'b,d,v') return null;
	const { v, d, b } = json as Record<string, unknown>;
	if (v !== VERSION || !Array.isArray(b) || b.length < 1 || b.length > MAX_BATCHES) return null;
	const day = [now, now - DAY_MS, now + DAY_MS].map(utcDay).find((near) => near === d);
	if (day === undefined) return null;

	const batches: Batch[] = [];
	const tokens = new Set<string>();
	const seen = new Set<number>();
	for (const pair of b as unknown[]) {
		if (!Array.isArray(pair) || pair.length !== 2) return null;
		const [token, mask] = pair as unknown[];
		const positions = decodeMask(mask);
		if (typeof token !== 'string' || !TOKEN.test(token) || tokens.has(token) || !positions) return null;
		if (positions.some((position) => seen.has(position))) return null;
		tokens.add(token);
		for (const position of positions) seen.add(position);
		batches.push({ token, positions });
	}
	if (EXCLUSIVE.some((group) => group.filter((counter) => seen.has(POSITIONS[counter])).length > 1)) return null;
	return { version: VERSION, day, batches };
}
