import { describe, expect, it, vi } from 'vitest';
import { SceneClock } from '../clock';
import { applyReliefDemo, RELIEF_DEMO } from './demo';

describe('relief demo', () => {
	it('holds the scene in the demo hour only when asked', () => {
		const clock = new SceneClock();
		const replay = vi.spyOn(clock, 'replay');
		expect(applyReliefDemo(clock, '?clouds=baked')).toBe(false);
		expect(replay).not.toHaveBeenCalled();
		expect(applyReliefDemo(clock, '?demo=relief&clouds=baked')).toBe(true);
		expect(replay).toHaveBeenCalledWith(RELIEF_DEMO.start);
	});
});
