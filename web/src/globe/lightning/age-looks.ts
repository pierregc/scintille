import type { PreferenceStorage } from '../clouds/preference';

export interface AgeLook {
	id: string;
	/** Shown by the Preview picker only, so in French alone. */
	name: string;
	/** Opacity of the trace at birth and at the end of the window: faint, so live flashes stand out. */
	level: readonly [number, number];
	/** Share of the window elapsed, 0 to 1, and the colour there. */
	stops: readonly (readonly [number, string])[];
}

const SLOW: AgeLook['stops'] = [[0, '#9dc0ff'], [0.2, '#7daaff'], [0.4, '#5d92ff'], [0.6, '#457eff'], [0.8, '#356cf2'], [1, '#2a5bd8']];
const PALE: AgeLook['stops'] = [[0, '#cfe0ff'], [0.06, '#c4d9ff'], [0.15, '#b7d0ff'], [0.35, '#a9c7ff'], [0.65, '#9cbdfb'], [1, '#8fb1f3']];
const SEEN: AgeLook['level'] = [0.42, 0.3];
const FAINT: AgeLook['level'] = [0.26, 0.18];

/** Trial looks for the trace flashes leave. */
export const AGE_LOOKS: readonly AgeLook[] = [
	{ id: 'lent', name: 'Bleu lent', level: SEEN, stops: SLOW },
	{ id: 'lent-discret', name: 'Bleu lent, plus discret', level: FAINT, stops: SLOW },
	{ id: 'clair', name: 'Bleu clair', level: SEEN, stops: PALE },
	{ id: 'clair-discret', name: 'Bleu clair, plus discret', level: FAINT, stops: PALE },
];

const LOOK_KEY = 'scintille.trial.trace';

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

/** CSS gradient of a look, oldest on the left, up to the white of a live flash. */
export function ageGradient({ stops }: AgeLook): string {
	return `linear-gradient(to left, #ffffff 3%, ${stops.map(([at, hex]) => `${hex} ${Math.max(at * 100, 6)}%`).join(', ')})`;
}
