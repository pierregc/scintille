export const HINTS_KEY = 'scintille.hints.seen';

/** Discovery steps, in the order they show: three gestures, then the two main controls. */
export const HINT_STEPS = ['turn', 'zoom', 'tilt', 'storms', 'time'] as const;
export type HintStep = (typeof HINT_STEPS)[number];
export type Gesture = 'turn' | 'zoom' | 'tilt';

export const isGesture = (step: HintStep): step is Gesture => step === 'turn' || step === 'zoom' || step === 'tilt';

export const HINT_TEXT: Record<Gesture, { mouse: string; touch: string }> = {
	turn: { mouse: 'Drag to turn', touch: 'Drag to turn' },
	zoom: { mouse: 'Scroll or pinch to zoom', touch: 'Pinch to zoom' },
	tilt: { mouse: 'Right-drag to tilt', touch: 'Slide two fingers to tilt' },
};

/** Steps a previous visit already showed or saw done, keeping only known ones. */
export function parseSeen(raw: string | null): HintStep[] {
	if (!raw) return [];
	try {
		const data: unknown = JSON.parse(raw);
		if (!Array.isArray(data)) return [];
		return HINT_STEPS.filter((step) => data.includes(step));
	} catch {
		return [];
	}
}

export function nextStep(seen: ReadonlySet<HintStep>): HintStep | null {
	return HINT_STEPS.find((step) => !seen.has(step)) ?? null;
}

/** Pixels a pointer travels before its gesture counts. */
const SLOP = 12;

/** Names the gesture the visitor is making on the globe, from its pointer events alone. */
export class GestureReader {
	private readonly pointers = new Map<number, { x: number; y: number }>();
	private origin = { x: 0, y: 0, spread: 0 };
	private tilting = false;

	/** `tilting`: a right button or a ctrl drag. */
	down(id: number, x: number, y: number, tilting = false): void {
		this.pointers.set(id, { x, y });
		this.tilting = tilting;
		this.origin = this.shape();
	}

	move(id: number, x: number, y: number): Gesture | null {
		if (!this.pointers.has(id)) return null;
		this.pointers.set(id, { x, y });
		const now = this.shape();
		const dy = Math.abs(now.y - this.origin.y);
		if (this.pointers.size === 1) {
			if (Math.hypot(now.x - this.origin.x, dy) <= SLOP) return null;
			return this.tilting ? 'tilt' : 'turn';
		}
		const pinch = Math.abs(now.spread - this.origin.spread);
		if (dy > SLOP && pinch < dy / 2) return 'tilt';
		return pinch > SLOP ? 'zoom' : null;
	}

	up(id: number): void {
		this.pointers.delete(id);
		this.origin = this.shape();
	}

	private shape() {
		const all = [...this.pointers.values()];
		const count = all.length || 1;
		const [a, b] = all;
		return {
			x: all.reduce((sum, p) => sum + p.x, 0) / count,
			y: all.reduce((sum, p) => sum + p.y, 0) / count,
			spread: a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
		};
	}
}
