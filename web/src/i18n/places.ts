/** GeoNames regions published without their accents. */
const ACCENTS: Record<string, string> = {
	Araucania: 'Araucanía',
	Asuncion: 'Asunción',
	Biobio: 'Biobío',
	Canar: 'Cañar',
	Cordoba: 'Córdoba',
	Junin: 'Junín',
	Neuquen: 'Neuquén',
	Tucuman: 'Tucumán',
};
const KIND = / (?:Province|Region|Department|District|County|Governorate|Oblast|State)$/;
/** Not a name without the word: "Free State", "South Province". */
const BARE = /^(?:Free|Capital|National Capital|Central|(?:North|South|East|West)(?:ern)?(?: (?:Central|Eastern|Western))?)$/;

/** A place of a storm, without the English word for its kind on pages in another language. */
export function placeName(name: string, lang: string): string {
	const short = lang === 'en' ? name : name.replace(KIND, '');
	const kept = BARE.test(short) ? name : short;
	return ACCENTS[kept] ?? kept;
}

/** The places of a storm's label, from the nearest to the region. */
export function placeNames(parts: string[], lang: string): string[] {
	return parts.map((part) => placeName(part, lang)).filter((part, i, all) => part !== all[i - 1]);
}
