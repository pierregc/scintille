import type { PreferenceStorage } from '../clouds/preference';
import type { WindLook } from './types';

/** Whether the site offers the wind; off, a saved look is ignored (ADR 0039). */
export const WIND_ENABLED: boolean = false;

export const WIND_LOOK_KEY = 'scintille.wind.look';

/** Saved wind look; null (off) unless the viewer picked one. */
export function readWindLook(storage: PreferenceStorage | null): WindLook | null {
	try {
		const value = storage?.getItem(WIND_LOOK_KEY);
		return value === 'jet' || value === 'surface' ? value : null;
	} catch {
		return null;
	}
}

export function writeWindLook(storage: PreferenceStorage | null, look: WindLook | null): void {
	try {
		storage?.setItem(WIND_LOOK_KEY, look ?? 'off');
	} catch {
		// Private mode or quota: the choice just does not persist.
	}
}
