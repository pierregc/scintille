import { type Counter, VERSION } from './dictionary';
import { encodeMask, newToken, utcDay } from './message';
import { isRefused } from './refusal';
import { sent as tried } from './trial';

/** Answers after which the page sends nothing more. */
const FINAL = [400, 403, 429];

interface Pending {
	pair: [token: string, mask: string];
	sending: boolean;
}

/** Facts of one page on their way to the counters. A message without an answer goes again with the next one. */
export class Outbox {
	readonly #day = utcDay(Date.now());
	readonly #said = new Set<Counter>();
	#last: Counter[] = [];
	#fresh: Counter[] = [];
	#pending: Pending[] = [];
	#closed = false;

	/** Each fact is said once per page. False when it already was. */
	add(counter: Counter): boolean {
		if (this.#closed || this.#said.has(counter)) return false;
		this.#said.add(counter);
		this.#fresh.push(counter);
		return true;
	}

	/** Sends the new facts and what still has no answer. False when there is nothing to send. */
	send(): boolean {
		if (!this.#closed && isRefused()) this.#close();
		if (this.#fresh.length) this.#pending.push({ pair: [newToken(), encodeMask(this.#fresh)], sending: false });
		this.#last = this.#fresh.length ? this.#fresh : this.#last;
		this.#fresh = [];
		if (this.#pending.every(({ sending }) => sending)) return false;
		void this.#post([...this.#pending]);
		return true;
	}

	/** Never throws: a failed message waits for the next one. */
	async #post(sent: Pending[]): Promise<void> {
		for (const one of sent) one.sending = true;
		const facts = this.#last;
		const leaving = document.hidden;
		let got: number | undefined;
		try {
			// `no-referrer` keeps the address of the page out. Another `mode` would drop the origin, which the Worker checks.
			const { status } = await fetch('/api/visit', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ v: VERSION, d: this.#day, b: sent.map(({ pair }) => pair) }),
				keepalive: true,
				credentials: 'omit',
				referrerPolicy: 'no-referrer',
				cache: 'no-store',
				redirect: 'error',
			});
			got = status;
			if (FINAL.includes(status)) this.#close();
			if (status === 204) this.#pending = this.#pending.filter((one) => !sent.includes(one));
		} catch {
			// Offline or blocked.
		}
		for (const one of sent) one.sending = false;
		tried(facts, got, leaving);
	}

	#close(): void {
		this.#closed = true;
		this.#fresh = [];
		this.#pending = [];
	}
}
