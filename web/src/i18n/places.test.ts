import { expect, it } from 'vitest';
import { placeName, placeNames } from './places';

it('drops the English kind of a region in other languages', () => {
	expect(placeName('Orellana Province', 'es')).toBe('Orellana');
	expect(placeName('Santa Cruz Department', 'pt')).toBe('Santa Cruz');
	expect(placeName('Mashonaland East Province', 'fr')).toBe('Mashonaland East');
	expect(placeName('Orellana Province', 'en')).toBe('Orellana Province');
});

it('keeps the word when nothing else names the place', () => {
	for (const name of ['Free State', 'South Province', 'Eastern Region', 'North Western Province', 'Mexico City']) expect(placeName(name, 'fr')).toBe(name);
});

it('gives accents back, and never says a name twice', () => {
	expect(placeName('Cordoba', 'es')).toBe('Córdoba');
	expect(placeName('Cordoba', 'en')).toBe('Córdoba');
	expect(placeNames(['Guantánamo', 'Guantánamo Province'], 'es')).toEqual(['Guantánamo']);
});
