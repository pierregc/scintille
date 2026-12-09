import { cloudOpacityGlsl } from './clouds.glsl';
import { volumeFieldGlsl } from './field.glsl';

export { reliefFieldGlsl, volumeFieldGlsl } from './field.glsl';

const overlapGlsl = /* glsl */ `
// Length of the segment from height h0 to h1 (over len km) that lies between lo and hi.
float overlap(float h0, float h1, float lo, float hi, float len) {
	float a = min(h0, h1);
	float b = max(h0, h1);
	if (b - a < 1e-3) return (a >= lo && a <= hi) ? len : 0.0;
	return len * max(0.0, min(b, hi) - max(a, lo)) / (b - a);
}
`;

const windowGlsl = /* glsl */ `
// Latitude and longitude (radians) of a texel of the window being baked, and its direction.
vec2 bakeLatLon(vec2 uv) {
	return vec2(bakeWindow.x + (uv.y * 2.0 - 1.0) * bakeWindow.z, bakeWindow.y + (uv.x * 2.0 - 1.0) * bakeWindow.w);
}
vec3 bakeDirection(vec2 latLon) {
	return vec3(cos(latLon.x) * cos(latLon.y), sin(latLon.x), -cos(latLon.x) * sin(latLon.y));
}
`;

/** Gradient noise hashed from the position, so it never repeats (no texture, no period). */
export const noiseGlsl = /* glsl */ `
vec3 hash33(vec3 p) {
	p = fract(p * vec3(0.1031, 0.1030, 0.0973));
	p += dot(p, p.yxz + 33.33);
	return fract((p.xxy + p.yxx) * p.zyx) * 2.0 - 1.0;
}

// About -1 to 1, zero on average.
float gnoise(vec3 p) {
	vec3 i = floor(p);
	vec3 f = p - i;
	vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
	float n000 = dot(hash33(i), f);
	float n100 = dot(hash33(i + vec3(1.0, 0.0, 0.0)), f - vec3(1.0, 0.0, 0.0));
	float n010 = dot(hash33(i + vec3(0.0, 1.0, 0.0)), f - vec3(0.0, 1.0, 0.0));
	float n110 = dot(hash33(i + vec3(1.0, 1.0, 0.0)), f - vec3(1.0, 1.0, 0.0));
	float n001 = dot(hash33(i + vec3(0.0, 0.0, 1.0)), f - vec3(0.0, 0.0, 1.0));
	float n101 = dot(hash33(i + vec3(1.0, 0.0, 1.0)), f - vec3(1.0, 0.0, 1.0));
	float n011 = dot(hash33(i + vec3(0.0, 1.0, 1.0)), f - vec3(0.0, 1.0, 1.0));
	float n111 = dot(hash33(i + vec3(1.0, 1.0, 1.0)), f - vec3(1.0, 1.0, 1.0));
	float n = mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y), mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
	return clamp(n * 1.9, -1.0, 1.0);
}
`;

export const passVertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = position.xy * 0.5 + 0.5;
	gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/** Bakes the observations over one window: blended opacity, observed top, convective core, heights known. */
export const rawFieldFragmentShader = /* glsl */ `
precision highp float;
precision highp sampler2DArray;
varying vec2 vUv;
uniform vec4 bakeWindow;
uniform float bakeTexels;
// Taps per side for the heights and the cover: coarse windows hold the mean of each texel.
uniform vec2 bakeTaps;
${cloudOpacityGlsl}
${windowGlsl}
#ifdef HEIGHTS
uniform highp sampler2DArray heightTiles;
uniform sampler2D heightPagesA;
uniform sampler2D heightPagesB;
uniform vec2 heightGrid;
uniform vec2 heightCells;
uniform float heightOn;

float heightTile(vec2 geo, float z, float slot) {
	vec2 count = vec2(exp2(z + 1.0), exp2(z));
	float size = heightGrid.x + 2.0 * heightGrid.y;
	vec2 st = (fract(geo * count) * heightGrid.x + heightGrid.y) / size;
	return textureLod(heightTiles, vec3(st, slot), 0.0).r * 20.0;
}

// Top height (km) of one frame at geo; negative where no height tile is loaded.
float frameHeight(sampler2D pages, vec2 geo) {
	ivec2 cell = ivec2(min(floor(geo * heightCells), heightCells - 1.0));
	vec4 top = texelFetch(pages, ivec2(cell.x * 2, cell.y), 0) * 255.0;
	if (top.g < 0.5) return -1.0;
	float value = heightTile(geo, top.g, top.r);
	if (top.b < 254.5) {
		vec4 under = texelFetch(pages, ivec2(cell.x * 2 + 1, cell.y), 0) * 255.0;
		if (under.g > 0.5) value = mix(heightTile(geo, under.g, under.r), value, top.b / 255.0);
	}
	return value;
}

float cloudHeight(vec2 geo) {
	if (heightOn < 0.5) return -1.0;
	float a = frameHeight(heightPagesA, geo);
	float b = cloudMix > 0.0 ? frameHeight(heightPagesB, geo) : a;
	if (a < 0.0 || b < 0.0) return max(a, b);
	return mix(a, b, cloudMix);
}
#else
float cloudHeight(vec2 geo) { return -1.0; }
#endif

void main() {
	vec2 latLon = bakeLatLon(vUv);
	vec2 geo = vec2(fract(latLon.y / 6.283185307 + 0.5), 0.5 - latLon.x / 3.141592654);
	vec2 uv = vec2(geo.x, 1.0 - geo.y);
	vec2 gx = vec2(bakeWindow.w / (3.141592654 * bakeTexels), 0.0);
	vec2 gy = vec2(0.0, bakeWindow.z / (1.570796327 * bakeTexels));
	// Finer tiles read at one point per coarse texel would alias: average them over the texel.
	float a = 0.0;
	for (int j = 0; j < 4; j++) {
		for (int i = 0; i < 4; i++) {
			if (float(i) >= bakeTaps.y || float(j) >= bakeTaps.y) continue;
			vec2 o = (vec2(float(i), float(j)) + 0.5) / bakeTaps.y - 0.5;
			vec2 g = vec2(fract(geo.x + o.x * gx.x), geo.y + o.y * gy.y);
			a += cloudOpacity(vec2(g.x, 1.0 - g.y), g, gx / bakeTaps.y, gy / bakeTaps.y);
		}
	}
	a /= bakeTaps.y * bakeTaps.y * max(cloudMaxOpacity, 1e-3);
	float wide = mix(textureLod(cloudMap, uv, 2.5).r, textureLod(cloudMapNext, uv, 2.5).r, cloudMix);
	float h = 0.0;
	float known = 0.0;
	for (int j = 0; j < 8; j++) {
		for (int i = 0; i < 8; i++) {
			if (float(i) >= bakeTaps.x || float(j) >= bakeTaps.x) continue;
			vec2 o = (vec2(float(i), float(j)) + 0.5) / bakeTaps.x - 0.5;
			float t = cloudHeight(vec2(fract(geo.x + o.x * gx.x), geo.y + o.y * gy.y));
			if (t >= 0.0) {
				h += t;
				known += 1.0;
			}
		}
	}
	h = known > 0.0 ? h / known : -1.0;
	gl_FragColor = vec4(a, clamp(h, 0.0, 20.0) / 20.0, smoothstep(0.55, 0.85, wide), known / (bakeTaps.x * bakeTaps.x));
}
`;

/**
 * Styles one window of observations by cloud type (ADR 0031): fibres along thin and fraying edges,
 * smooth opaque sheets, billowing tops where the observed tops rise above their surroundings, a
 * gentle swell elsewhere. Detail is hashed (never repeats), no finer than 2.5 texels, and moves
 * cover only where it is partial, so averages over 4 km stay with the observations.
 */
export const styleFragmentShader = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D rawField;
uniform vec4 bakeWindow;
uniform float bakeTexels;
uniform float texelKm;
uniform float styled;
uniform float coverSharpen;
uniform vec3 sunDir;
${windowGlsl}
${noiseGlsl}

vec4 raw(vec2 offset) { return textureLod(rawField, vUv + offset / bakeTexels, 0.0); }

// Weight of a detail wavelength (km) this window can hold without aliasing.
float band(float wavelength) { return smoothstep(2.5, 4.0, wavelength / texelKm); }

// Streaks: noise averaged along a direction, so it stretches into fibres about 'len' km long.
float streaks(vec3 p, vec3 along, float width, float len) {
	float sum = 0.0;
	for (int i = 0; i < 7; i++) {
		float k = (float(i) - 3.0) / 3.0;
		sum += gnoise((p + along * k * len * 0.5) / width + vec3(17.0, 3.0, 29.0)) * (1.0 - abs(k) * 0.5);
	}
	return clamp(sum * 0.45, -1.0, 1.0);
}

// Rounded domes between soft creases about half their size wide, zero on average (mean 0.5115).
float billows(vec3 p, float size) {
	float n = gnoise(p / size + vec3(5.0, 41.0, 13.0));
	return (sqrt(n * n + 0.15) - 0.5115) * 2.2 * band(size);
}

// Crisp strokes from soft noise: keeps the sign, sharpens the shoulders.
float stroke(float x) { return sign(x) * pow(abs(x), 0.6); }

void main() {
	vec4 c = raw(vec2(0.0));
	if (styled < 0.5 || c.a < 0.5 || c.r < 0.004) {
		gl_FragColor = c;
		return;
	}
	vec2 latLon = bakeLatLon(vUv);
	vec3 n = bakeDirection(latLon);
	vec3 east = vec3(-sin(latLon.y), 0.0, -cos(latLon.y));
	vec3 north = vec3(-sin(latLon.x) * cos(latLon.y), cos(latLon.x), sin(latLon.x) * sin(latLon.y));
	vec3 p = n * 6371.0;
	float a = c.r;
	float observedTop = c.g * 20.0;

	// Surroundings about 8 km away: mean top of the opaque texels with known heights, its spread,
	// the smoothed cover gradient.
	float r = max(2.0, 8.0 / texelKm);
	float aSum = 0.0;
	float hSum = 0.0;
	float hSquares = 0.0;
	float hWeight = 0.0;
	vec2 grad = vec2(0.0);
	for (int i = 0; i < 8; i++) {
		float angle = float(i) * 0.785398163;
		vec2 o = vec2(cos(angle), sin(angle));
		vec4 s = raw(o * r);
		float w = smoothstep(0.6, 0.9, s.r) * step(0.5, s.a);
		float h = s.g * 20.0;
		aSum += s.r;
		hSum += h * w;
		hSquares += h * h * w;
		hWeight += w;
		grad += o * s.r;
	}
	float hMean = hWeight > 0.0 ? hSum / hWeight : observedTop;
	// How much the observed tops vary around: rough where convection is active, flat on anvils.
	float roughness = hWeight > 0.0 ? sqrt(max(hSquares / hWeight - hMean * hMean, 0.0)) : 0.0;
	grad /= 4.0 * r;
	float edge = smoothstep(0.15, 0.6, length(grad) * 2.0 * r);
	vec2 g = length(grad) > 1e-6 ? normalize(grad) : vec2(1.0, 0.0);
	vec3 across = g.x * east + g.y * north;
	vec3 along = cross(n, across);

	// The 2 km tops carry compression noise that sunlight would turn into corduroy: inside a cloud,
	// keep their 3 km average (the heights' own error is about 1 km); edges keep the observed top.
	float near = max(1.0, 2.0 / texelKm);
	float sSum = observedTop * c.r;
	float sWeight = c.r;
	for (int i = 0; i < 8; i++) {
		float angle = float(i) * 0.785398163 + 0.39;
		vec4 s = raw(vec2(cos(angle), sin(angle)) * near);
		float w = s.r * step(0.5, s.a);
		sSum += s.g * 20.0 * w;
		sWeight += w;
	}
	float top = observedTop + clamp(sSum / max(sWeight, 1e-3) - observedTop, -0.4, 0.4) * (1.0 - edge);

	// Semi-transparent edges of a high system look warmer than they are, so their observed top
	// sits too low: lift them toward the plateau found walking 3 to 18 km into the system (local
	// radiative centre), as a thin plate instead of a slope down to the ground. Assumed, not styled.
	float cSum = 0.0;
	float cWeight = 0.0;
	for (int i = 1; i <= 6; i++) {
		vec4 s = raw(g * float(i) * 3.0 / texelKm);
		float w = smoothstep(0.5, 0.8, s.r) * step(0.5, s.a) * exp(-0.5 * float(i));
		cSum += w * s.g * 20.0;
		cWeight += w;
	}
	float centre = cWeight > 0.05 ? max(top, cSum / cWeight) : top;
	float semi = smoothstep(0.04, 0.2, a) * (1.0 - smoothstep(0.9, 0.97, a));
	float lift = semi * smoothstep(6.0, 9.0, centre) * smoothstep(1.0, 3.0, centre - top) * smoothstep(0.05, 0.3, cWeight);
	top = mix(top, centre - 0.3, 0.9 * lift);

	// By day the finest opacity carries the visible texture: inside an opaque high system its dips
	// are mostly the shadows of domes, cast away from the sun. Keep part of the cover, at most what
	// the visible ratio (never under 0.5) can have taken away, sink the shadow a little and raise
	// the dome found on its sunward side.
	// Under a high sun shadows are too short for that: dips stay as observed, crevices or thinner spots.
	// Only the fine windows hold it (and the swell): coarse ones feed the far relief, which would magnify it.
	float fine = 1.0 - step(3.0, texelKm);
	float sunlit = smoothstep(-0.05, 0.05, dot(n, sunDir)) * (1.0 - smoothstep(0.5, 0.8, dot(n, sunDir)));
	float inside = smoothstep(0.8, 0.95, aSum / 8.0) * (1.0 - edge) * smoothstep(6.0, 8.0, top) * sunlit * fine;
	float dip = (1.0 - a) * inside;
	a = max(a, min(a + 0.35 * dip, min(1.0, 2.0 * a)));
	vec2 sunward = vec2(dot(sunDir, east), dot(sunDir, north));
	sunward = length(sunward) > 1e-4 ? normalize(sunward) : vec2(0.0);
	float dome = 0.0;
	for (int i = 1; i <= 3; i++) {
		vec4 s = raw(-sunward * float(i) * max(1.0, 1.5 / texelKm));
		dome = max(dome, (1.0 - s.r) * inside);
	}

	float high = smoothstep(5.5, 7.5, top);
	float low = 1.0 - smoothstep(2.5, 4.0, top);
	float mid = clamp(1.0 - high - low, 0.0, 1.0);
	float opaque = smoothstep(0.55, 0.9, a);
	float partial = a * (1.0 - a) * 4.0;

	// Cover: thin high cloud combs into fibres along its edges; the fraying margins of opaque
	// high cloud (anvils) stream outward across them. Saturated interiors stay smooth.
	float width = max(3.5, 3.5 * texelKm);
	float thin = (1.0 - opaque) * smoothstep(4.0, 7.0, top);
	float strokes = band(width) * edge * a * (1.0 - a);
	float fibres = strokes * thin > 1e-3 ? stroke(streaks(p, along, width, 6.0 * width)) * band(width) * edge : 0.0;
	float fringe = strokes * high * opaque > 1e-3 ? stroke(streaks(p, across, width, 4.0 * width)) * band(width) * edge : 0.0;
	float cover = a + 0.45 * a * (1.0 - a) * (fibres * thin + fringe * high * opaque * partial);
	// The finest windows sharpen the observed cover against its ring of neighbours: crisper small
	// clouds and edges, the same mean cover.
	if (texelKm < 3.0 && coverSharpen > 0.0) {
		float ring = 0.0;
		for (int i = 0; i < 8; i++) {
			float angle = float(i) * 0.785398163;
			ring += raw(vec2(cos(angle), sin(angle))).r;
		}
		cover += coverSharpen * (c.r - ring / 8.0);
	}

	// Tops: billows where the observed tops rise above their opaque surroundings (overshooting tops)
	// or vary a lot (active convection), lobes on mid-level convective cells; anvil plateaus, lifted
	// edges and sheets keep a slow swell.
	float rise = smoothstep(0.3, 1.2, observedTop - hMean) * opaque * high * (1.0 - edge);
	float activity = smoothstep(0.35, 1.0, roughness) * opaque * high;
	float lumpy = max(rise, 0.6 * activity) * (1.0 - lift);
	float cells = opaque * (1.0 - high) * smoothstep(1.5, 3.0, top) * smoothstep(0.2, 0.6, max(roughness, observedTop - hMean));
	float swell = gnoise(p / 14.0 + vec3(3.0, 7.0, 11.0)) * band(14.0) * fine;
	float relief = lumpy * (0.6 * billows(p, 4.0) + 0.45 * billows(p, 8.0)) + 0.5 * cells * billows(p, 3.5)
		+ (0.15 * high * opaque + 0.3 * mid * opaque + 0.1 * low) * (1.0 - max(lumpy, cells)) * swell
		+ 0.8 * dome - 0.25 * dip;
	// Styling moves a top at most 0.95 km from its observation; lifted edges move from their lifted top.
	float styledTop = lift > 0.01 ? top + clamp(relief, -0.95, 0.95) : observedTop + clamp(top + relief - observedTop, -0.95, 0.95);

	gl_FragColor = vec4(clamp(cover, 0.0, 1.0), clamp(styledTop, 0.0, 20.0) / 20.0, c.b, c.a);
}
`;

/** Bakes one window of sunlight through the other columns, at the ground and at each column's own top. */
export const sunFragmentShader = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec4 bakeWindow;
uniform vec3 sunDir;
uniform float lightGain;
uniform float groundOn;
${volumeFieldGlsl}
${overlapGlsl}
${windowGlsl}

float towardSun(vec3 n, float height) {
	vec3 p = n * (6371.0 + height);
	float tau = 0.0;
	float ds = 0.35;
	for (int i = 0; i < 24; i++) {
		vec3 q = p + sunDir * ds;
		float h0 = length(p) - 6371.0;
		float h1 = length(q) - 6371.0;
		if (min(h0, h1) > 20.0) break;
		vec4 f = volumeSample(volumeField, volumeLatLon(p + q));
		if (f.a > 0.5) {
			vec3 c = volumeColumn(f);
			tau += lightSigma(f, c) * overlap(h0, h1, c.x, c.y, ds);
		}
		p = q;
		ds *= 1.22;
	}
	return exp(-tau * lightGain);
}

void main() {
	vec2 latLon = bakeLatLon(vUv);
	vec3 n = bakeDirection(latLon);
	// Night side: nothing reads sunlight here (the ground's direct light and the tops' day factor are 0).
	if (dot(n, sunDir) < -0.05) {
		gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
		return;
	}
	vec4 f = volumeSample(volumeField, latLon);
	float top = f.a > 0.5 ? f.g * 20.0 : 10.5;
	float ground = groundOn > 0.5 ? towardSun(n, 0.05) : 1.0;
	gl_FragColor = vec4(ground, towardSun(n, top + 0.05), 1.0, 1.0);
}
`;

/**
 * Spreads the dense tops of a window along one axis, before the relief light: Gaussian sums of
 * weight x top and of weights, 1.5 and 4 texels wide.
 */
export const spreadFragmentShader = /* glsl */ `
precision highp float;
precision highp sampler2DArray;
varying vec2 vUv;
uniform highp sampler2DArray volumeField;
uniform sampler2D spreadSource;
uniform float spreadLayer;
uniform vec2 spreadStep;
uniform vec2 spreadWidth;

vec4 tops(vec2 uv) {
	if (spreadLayer >= 0.0) {
		vec4 f = textureLod(volumeField, vec3(uv, spreadLayer), 0.0);
		float w = f.a > 0.5 ? smoothstep(0.4, 0.8, f.r) : 0.0;
		float h = f.g * 20.0;
		return vec4(w * h, w, w * h, w);
	}
	return textureLod(spreadSource, uv, 0.0);
}

void main() {
	vec4 sum = vec4(0.0);
	vec2 norm = vec2(0.0);
	for (int i = -12; i <= 12; i++) {
		float x = float(i);
		vec2 g = exp(-0.5 * x * x / (spreadWidth * spreadWidth));
		vec4 t = tops(vUv + spreadStep * x);
		sum += vec4(t.xy * g.x, t.zw * g.y);
		norm += g;
	}
	gl_FragColor = vec4(sum.xy / norm.x, sum.zw / norm.y);
}
`;

/**
 * Relief light of one window (ADR 0034): the dense tops' broad shape, spread over 1.5 texels, lit by the
 * sun at most reliefSunCap high, slopes drawn reliefExaggeration × texelKm^reliefScalePow times steeper
 * (one moderate exaggeration at every height), slopes under reliefCore cored out. Green: that light;
 * blue: the sunlit share of each top, for the shadows of taller clouds on the flat layer.
 */
export const reliefFragmentShader = /* glsl */ `
precision highp float;
precision highp sampler2DArray;
varying vec2 vUv;
uniform sampler2D spread;
uniform highp sampler2DArray volumeField;
uniform highp sampler2DArray volumeSun;
uniform float bakeLayer;
uniform vec4 bakeWindow;
uniform float bakeTexels;
uniform float texelKm;
uniform vec3 sunDir;
uniform float reliefStrength;
uniform float reliefExaggeration;
uniform float reliefScalePow;
uniform float reliefCore;
uniform float reliefSunCap;
${windowGlsl}

// Mean dense top (km) over both widths and the shares of dense cloud they hold, at a texel.
vec4 broad(vec2 uv, vec4 fallback) {
	vec4 b = textureLod(spread, uv, 0.0);
	return b.y > 0.02 ? vec4(b.x / b.y, b.z / max(b.w, 1e-4), b.y, b.w) : fallback;
}

// Sunlit share of the tops around a texel, smoothed over about a texel: column by column it steps.
float sunlitTops(vec2 uv) {
	float sum = 0.0;
	for (int j = -2; j <= 2; j++) {
		for (int i = -2; i <= 2; i++) {
			vec3 at = vec3(uv + vec2(float(i), float(j)) / bakeTexels, bakeLayer);
			float w = (i == 0 ? 6.0 : abs(i) == 1 ? 4.0 : 1.0) * (j == 0 ? 6.0 : abs(j) == 1 ? 4.0 : 1.0);
			sum += w * (textureLod(volumeField, at, 0.0).a > 0.5 ? textureLod(volumeSun, at, 0.0).g : 1.0);
		}
	}
	return sum / 256.0;
}

void main() {
	vec2 latLon = bakeLatLon(vUv);
	vec3 n = bakeDirection(latLon);
	float s = dot(n, sunDir);
	float lit = sunlitTops(vUv);
	vec4 c = broad(vUv, vec4(0.0));
	float day = smoothstep(0.02, 0.12, s);
	if (reliefExaggeration <= 0.0 || day <= 0.0 || c.z < 0.05) {
		gl_FragColor = vec4(1.0, 1.0, lit, 1.0);
		return;
	}
	vec3 east = vec3(-sin(latLon.y), 0.0, -cos(latLon.y));
	vec3 north = vec3(-sin(latLon.x) * cos(latLon.y), cos(latLon.x), sin(latLon.x) * sin(latLon.y));
	vec2 km = 2.0 * 6371.0 * bakeWindow.wz * vec2(cos(latLon.x), 1.0) / bakeTexels;
	vec2 d = 1.0 / vec2(bakeTexels);
	vec2 slope = vec2(
		broad(vUv + vec2(d.x, 0.0), c).x - broad(vUv - vec2(d.x, 0.0), c).x,
		broad(vUv + vec2(0.0, d.y), c).x - broad(vUv - vec2(0.0, d.y), c).x
	) / (2.0 * km);
	vec3 side = sunDir - n * s;
	float aim = smoothstep(0.03, 0.15, length(side));
	float lift = min(s, reliefSunCap);
	float level = sqrt(1.0 - lift * lift);
	vec3 light = length(side) > 1e-4 ? normalize(side) * level + n * lift : n;
	// Under a lower sun the response per unit slope of the capped light, so dusk is no stronger.
	float cap = sqrt(1.0 - reliefSunCap * reliefSunCap) / (reliefSunCap + 0.3);
	vec2 g = slope * reliefExaggeration * pow(texelKm, reliefScalePow);
	g *= smoothstep(reliefCore, 2.5 * reliefCore, length(g)) * clamp((lift + 0.3) / level * cap, 0.35, 1.0);
	g /= max(1.0, length(g));
	float hill = mix(1.0, (max(dot(normalize(n - east * g.x - north * g.y), light), 0.0) + 0.3) / (lift + 0.3), aim);
	// Only where heights are known here: the spread shape reaches a little past them.
	float known = smoothstep(0.3, 0.7, textureLod(volumeField, vec3(vUv, bakeLayer), 0.0).a);
	float on = day * known * smoothstep(0.1, 0.4, c.z);
	gl_FragColor = vec4(1.0, 1.0 + (hill - 1.0) * reliefStrength * on, lit, 1.0);
}
`;
