import type { PreferenceStorage } from '../clouds/preference';

export interface AgeLook {
	id: string;
	/** Shown by the Preview picker only, so in French alone. */
	name: string;
	/** Share of the window elapsed, 0 to 1, and the colour there. */
	stops: readonly (readonly [number, string])[];
}

/** Trial looks for the age of a flash, white at birth. */
export const AGE_LOOKS: readonly AgeLook[] = [
	{ id: 'franc', name: 'Bleu franc', stops: [[0, '#ffffff'], [0.03, '#eaf2ff'], [0.12, '#a3caff'], [0.3, '#4f8fff'], [0.6, '#2c60ee'], [1, '#2548c6']] },
	{ id: 'clair', name: 'Bleu clair', stops: [[0, '#ffffff'], [0.03, '#eef5ff'], [0.12, '#cde1ff'], [0.3, '#a6caff'], [0.6, '#86b4ff'], [1, '#6c9cf0']] },
	{ id: 'nuit', name: 'Bleu nuit', stops: [[0, '#ffffff'], [0.03, '#dfeaff'], [0.12, '#86b4ff'], [0.3, '#2f6bf0'], [0.6, '#173fbf'], [1, '#10277d']] },
	{ id: 'rapide', name: 'Bleu rapide', stops: [[0, '#ffffff'], [0.01, '#dbe8ff'], [0.04, '#86b8ff'], [0.1, '#3f80ff'], [0.3, '#2a5cee'], [1, '#2548c6']] },
	{ id: 'lent', name: 'Bleu lent', stops: [[0, '#ffffff'], [0.2, '#eef5ff'], [0.4, '#cfe2ff'], [0.6, '#96c0ff'], [0.8, '#5591ff'], [1, '#2c60ee']] },
	{ id: 'gris', name: 'Gris', stops: [[0, '#ffffff'], [0.02, '#eef0f3'], [0.1, '#c6c9d0'], [0.3, '#8b9099'], [0.6, '#5d626c'], [1, '#3d424b']] },
];

const LOOK_KEY = 'scintille.trial.age-look';

/** The look picked on a Preview, or the first. */
export function readAgeLook(storage: PreferenceStorage | null): AgeLook {
	try {
		const saved = storage?.getItem(LOOK_KEY);
		return AGE_LOOKS.find(({ id }) => id === saved) ?? AGE_LOOKS[0];
	} catch {
		return AGE_LOOKS[0];
	}
}

export function writeAgeLook(storage: PreferenceStorage | null, look: AgeLook): void {
	try {
		storage?.setItem(LOOK_KEY, look.id);
	} catch {
		// Private mode or quota: the choice just does not persist.
	}
}

/** CSS gradient of a look, oldest on the left. */
export function ageGradient({ stops }: AgeLook): string {
	return `linear-gradient(to left, ${stops.map(([at, hex]) => `${hex} ${at * 100}%`).join(', ')})`;
}
