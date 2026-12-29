/** The choice not to be counted (ADR 0045), read before any measure: ours and Cloudflare Web Analytics. */
const KEY = 'scintille.visits';
const REFUSED = 'refused';

export const signalsRefusal = () => (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;

/** Also true when the browser blocks storage: a refusal could not be kept. */
export function isRefused(): boolean {
	try {
		return signalsRefusal() || localStorage.getItem(KEY) === REFUSED;
	} catch {
		return true;
	}
}

/** Keeps the refusal on this device, or deletes it. */
export function setRefused(refused: boolean): void {
	try {
		if (refused) localStorage.setItem(KEY, REFUSED);
		else localStorage.removeItem(KEY);
	} catch {
		// Storage is blocked, which already counts as a refusal.
	}
}
