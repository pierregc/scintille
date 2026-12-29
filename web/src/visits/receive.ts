/** `POST /api/visit` (ADR 0045). Answers say nothing of why, and nothing is logged. */
import { familiesOf } from './device';
import { MAX_BYTES, parseMessage } from './message';
import { addVisit, type VisitsDatabase } from './store';

export interface VisitsEnv {
	VISITS?: VisitsDatabase;
	/** "open" or closed. */
	VISITS_COLLECTION?: string;
	/** Rows this database may write a day. */
	VISITS_ROWS?: number;
	/** Without it, as in Previews, the origin the Worker answers on. */
	VISITS_ORIGIN?: string;
	/** Secret. Without it the private page does not exist. */
	VISITS_PASSWORD?: string;
}

export const isOpen = (env: VisitsEnv) => env.VISITS_COLLECTION === 'open';

const answer = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

/** The page stops after 400, 403 and 429, and sends again after 503. */
export async function receiveVisit(request: Request, env: VisitsEnv, now: number): Promise<Response> {
	if (request.method !== 'POST') return answer(405);
	const { VISITS: db, VISITS_ROWS: budget } = env;
	if (!isOpen(env) || !db || !budget) return answer(403);
	const { headers } = request;
	const here = new URL(request.url).origin;
	const allowed = env.VISITS_ORIGIN ?? here;
	if (here !== allowed || headers.get('Origin') !== allowed || headers.get('Sec-GPC') === '1') return answer(403);
	const families = familiesOf(headers.get('User-Agent') ?? '');
	if (!families) return answer(403);
	if (headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') return answer(400);
	const body = await readBody(request);
	const message = body === null ? null : parseMessage(body, now);
	if (!message) return answer(400);
	try {
		return answer((await addVisit(db, message, families, now, budget)) === 'counted' ? 204 : 429);
	} catch {
		return answer(503);
	}
}

/** Stops reading past the limit, whatever the length announced. */
async function readBody(request: Request): Promise<string | null> {
	if (!request.body) return null;
	const reader = request.body.getReader();
	const bytes = new Uint8Array(MAX_BYTES);
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return new TextDecoder().decode(bytes.subarray(0, size));
		if (size + value.length > MAX_BYTES) {
			await reader.cancel();
			return null;
		}
		bytes.set(value, size);
		size += value.length;
	}
}
