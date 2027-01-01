export const atmosphereVertexShader = /* glsl */ `
uniform vec3 sunDirection;

varying vec3 vWorldPosition;
varying vec3 vCenter;
varying vec3 vSun;

void main() {
	vec4 world = modelMatrix * vec4(position, 1.0);
	vWorldPosition = world.xyz;
	vCenter = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
	vSun = mat3(modelMatrix) * sunDirection;
	gl_Position = projectionMatrix * viewMatrix * world;
}
`;

// Single scattering through a spherical shell (Rayleigh, Mie, ozone absorption), in units of the planet radius.
export const atmosphereFragmentShader = /* glsl */ `
#ifndef PRIMARY_STEPS
#define PRIMARY_STEPS 16
#endif
// Partial view extinction stands in for multiple scattering, which keeps the day limb white instead of orange.
#define VIEW_EXTINCTION 0.35
#define PI 3.14159265

uniform float planetRadius;
uniform float atmosphereRadius;
uniform float rayleighHeight;
uniform float mieHeight;
uniform vec3 rayleighScattering;
uniform float mieScattering;
uniform float mieAnisotropy;
uniform vec3 ozoneAbsorption;
uniform float ozoneCenter;
uniform float ozoneWidth;
uniform float sunIntensity;
uniform float photoShown;
uniform highp sampler2D sunDepthMap;
#ifdef INNER
uniform highp sampler2D innerMap;
uniform vec2 innerSize;
#endif

varying vec3 vWorldPosition;
varying vec3 vCenter;
varying vec3 vSun;

vec2 raySphere(vec3 origin, vec3 dir, float radius) {
	float b = dot(origin, dir);
	float c = dot(origin, origin) - radius * radius;
	float d = b * b - c;
	if (d < 0.0) return vec2(1e9, -1e9);
	d = sqrt(d);
	return vec2(-b - d, -b + d);
}

vec3 densities(float h) {
	float ozone = max(0.0, 1.0 - abs(h - ozoneCenter) / ozoneWidth);
	return vec3(exp(-h / rayleighHeight), exp(-h / mieHeight), ozone);
}

vec3 extinction(vec3 depth) {
	return rayleighScattering * depth.x + mieScattering * 1.1 * depth.y + ozoneAbsorption * depth.z;
}

// Mirrors the axes of sunDepths() in atmosphere.ts.
vec3 sunDepth(float h, float mu) {
	return textureLod(sunDepthMap, vec2(0.5 + 0.5 * sign(mu) * sqrt(abs(mu)), sqrt(h / (atmosphereRadius - planetRadius))), 0.0).rgb;
}

void main() {
	vec3 origin = cameraPosition - vCenter;
	vec3 dir = normalize(vWorldPosition - cameraPosition);
	vec3 sun = normalize(vSun);

	vec2 shell = raySphere(origin, dir, atmosphereRadius);
	vec2 ground = raySphere(origin, dir, planetRadius);
	float start = max(shell.x, 0.0);
	float end = ground.x > 0.0 ? min(shell.y, ground.x) : shell.y;
	if (end <= start) discard;

	// Away from the limb the haze is smooth: it comes from a pass at a quarter of the size.
	float facing = ground.x > 0.0 ? -dot(origin + dir * ground.x, dir) / planetRadius : 0.0;
#ifdef INNER
	if (facing > 0.4) {
		vec4 inner = textureLod(innerMap, gl_FragCoord.xy / innerSize, 0.0);
		gl_FragColor = vec4(inner.rgb * photoShown, mix(1.0, inner.a, photoShown));
		return;
	}
#endif
#ifdef INNER_PASS
	if (facing < 0.25) discard;
#endif

	float step = (end - start) / float(PRIMARY_STEPS);
	vec3 viewDepth = vec3(0.0);
	vec3 rayleigh = vec3(0.0);
	vec3 mie = vec3(0.0);
	for (int i = 0; i < PRIMARY_STEPS; i++) {
		vec3 p = origin + dir * (start + (float(i) + 0.5) * step);
		float r = length(p);
		float h = max(r - planetRadius, 0.0);
		vec3 density = densities(h) * step;
		viewDepth += density;
		vec3 light = exp(-extinction(viewDepth * VIEW_EXTINCTION + sunDepth(h, dot(p, sun) / r)));
		rayleigh += light * density.x;
		mie += light * density.y;
	}

	float mu = dot(dir, sun);
	float g = mieAnisotropy;
	float rayleighPhase = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
	float miePhase = 3.0 / (8.0 * PI) * (1.0 - g * g) * (1.0 + mu * mu)
		/ ((2.0 + g * g) * pow(1.0 + g * g - 2.0 * g * mu, 1.5));

	vec3 radiance = sunIntensity * (rayleigh * rayleighScattering * rayleighPhase + mie * mieScattering * miePhase);
	vec3 transmittance = exp(-extinction(viewDepth));

	// Written as display values: blending sRGB-encoded light would wash out the disc.
	vec3 haze = 1.0 - exp(-radiance);
	float through = dot(transmittance, vec3(1.0 / 3.0));
#ifdef INNER_PASS
	gl_FragColor = vec4(haze, through);
#else
	gl_FragColor = vec4(haze * photoShown, mix(1.0, through, photoShown));
#endif
}
`;
