import { cloudOpacityGlsl } from '../clouds/clouds.glsl';
import { volumeFieldGlsl } from '../clouds/volume.glsl';
import { CHANNEL, channelGlsl } from './channel';
import { densityGlsl } from './density';
import { FlashKind } from './kind';
import { intensityGlsl } from './intensity';
import { playbackGlsl } from './playback';
import { flashProfileGlsl, glslFloat as f, PROFILE } from './profile';
import { lightAlphaGlsl } from './lightning.glsl';
import { overlapToneGlsl, ribbonGlsl } from './ribbon';
import { SKELETON } from './skeleton';
import { VEIL, veilGlsl } from './veil';
import { zoomGlsl } from './zoom';

/** One channel segment per instance, from the skeletons of `ChannelPool`, drawn as a screen-space ribbon. */
export const ribbonVertex = /* glsl */ `
attribute vec2 corner;
attribute vec4 segA;
attribute vec4 segB;
attribute vec4 segC;
attribute vec4 flash;
attribute vec4 flashShape;
attribute vec3 flashLook;
uniform float time;
uniform float poolShift;
uniform float duration;
uniform float flicker;
uniform float radius;
uniform float kmToWorld;
uniform vec2 viewport;
uniform float viewScale;
uniform float pixelRatio;
uniform float halo;
uniform float haloStrength;
uniform float veilShown;
uniform float mapShown;
uniform vec3 sunDirection;

varying vec2 vLocal;
varying float vLength;
varying vec2 vShare;
varying float vLight;
varying vec3 vTint;

${playbackGlsl}
${channelGlsl}
${flashProfileGlsl}
${intensityGlsl}
${zoomGlsl}
${veilGlsl}
${ribbonGlsl}
#ifdef CLOUDS
${cloudOpacityGlsl}
#endif
#ifdef VOLUME
${volumeFieldGlsl}
#endif
${densityGlsl}

void cull() {
	gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
}

void main() {
	float seed = flashShape.w;
	int kind = int(flashLook.x + 0.5);
	bool ground = isGround(kind);
	bool branch = segC.z > 0.5;
	bool inCloud = segC.w > 0.5;
	bool trace = segC.w > 1.5;
	// Halos follow the main channel of ground flashes in clear air and the traces of in-cloud trunks; fainter paths keep a bare core.
	if (segA.w <= 0.0 || (halo > 0.5 && !trace && (!ground || branch || inCloud))) {
		cull();
		return;
	}
	float at = flash.w + poolShift;
	float age = wallAge(time, at);
	float end = clamp(flashShape.z / 1000.0, ${f(PROFILE.minFlicker)}, ${f(PROFILE.maxFlicker)});
	// Leaders light the path as they go, then strokes light it again (docs/flash-profile.md, "Timing").
	vec2 timing = flashLook.yz;
	float reached = flicker < 0.5 ? 1.0 : spread(age, timing, kind);
	float grown = clamp((reached - segC.x) / max(segC.y - segC.x, 1e-4), 0.0, 1.0);
	if (grown < 0.001) {
		cull();
		return;
	}
	// Only the sample drawn in full at this replay speed gets a channel.
	float hero = heroWeight(heroLot(seed, flashShape.x, ground), heroShare);
	if (hero <= 0.0) {
		cull();
		return;
	}
	vec3 normal = normalize(mat3(modelMatrix) * flash.xyz);
	vec3 base = (modelMatrix * vec4(flash.xyz * radius, 1.0)).xyz;
	float facing = dot(normal, normalize(cameraPosition - base));
	float distance = length(cameraPosition - base);
	float kmPerPx = distance / (projectionMatrix[1][1] * viewport.y) / kmToWorld;
	// Channels facing away, past the storm view's budget, faded out or too small to read skip the profile.
	float shown = hero * smoothstep(0.0, 0.1, facing) * onScreen(at) * (1.0 - smoothstep(end, end + ${f(CHANNEL.fade)}, age)) * channelReveal(flashShape.y, kmPerPx);
	if (shown <= 0.0) {
		cull();
		return;
	}
	// The channel of a single stroke below the cloud leaves the in-cloud activity after it to the glow.
	vec4 profile = flashProfileStroke(age, time - at, duration, flashShape.z, seed, flicker, kind, timing, kind != ${FlashKind.CgSingle} || inCloud);

	bool contact = segC.z > 3.5;
	float lit = 1.0;
	// Branches die first: from the first stroke for ground flashes, from the leader's passage in the cloud, at once without flicker.
	if (branch && !contact) {
		float reachedAt = flicker < 0.5 ? 0.0 : ground ? timing.x : kind == ${FlashKind.IcCrawler} ? segC.x * timing.y : (1.0 - sqrt(1.0 - segC.x)) * timing.y;
		lit = exp(-max(age - reachedAt, 0.0) / (ground ? ${f(CHANNEL.branchTau)} : ${f(CHANNEL.cloudBranchTau)}));
	}
	if (flicker > 0.5) {
		// The least light a segment shows, whatever the glow: the dim leader, a dart down the trunk, the crawler's tip.
		float least = 0.0;
		// The first stroke lights the channel from the ground up; the leader holds the rest until it gets there.
		float swept = 1.0;
		if (ground) {
			vec3 stroke = profile.yzw;
			if (stroke.x < 0.0 || (stroke.x < 0.5 && stroke.y < ${f(PROFILE.strokeSweep)})) least = ${f(PROFILE.leaderLevel)};
			if (stroke.x >= 0.0 && stroke.x < 0.5) swept = step(min(segA.z, segB.z) / ${f(SKELETON.cloudTopKm)}, stroke.y / ${f(PROFILE.strokeSweep)});
			if (!branch && stroke.x >= 0.0 && stroke.z < ${f(PROFILE.dart)}) {
				float tip = 1.0 - stroke.z / ${f(PROFILE.dart)};
				least = max(least, ${f(PROFILE.dartLevel)} * step(segC.x, tip) * smoothstep(tip - ${f(PROFILE.dartTrail)}, tip, segC.y));
			}
			// A second ground contact lights from the stroke that takes it, or the last one if the flash ends first.
			if (contact) {
				float takes = pulseHash(seed, 96.0) < 0.2 ? 0.0 : 1.0 + floor(3.0 * pulseHash(seed, 97.0));
				if (!(stroke.x >= takes || (stroke.x >= 0.0 && stroke.z > 1e5))) lit = 0.0;
			}
		} else if (kind == ${FlashKind.IcCrawler}) {
			least = smoothstep(reached - ${f(PROFILE.crawlerTip)}, reached, segC.y) * (1.0 - smoothstep(0.95, 1.0, reached));
		}
		lit *= max(swept, least / max(profile.x, 1e-4));
	}
	float light = profile.x * intensityBrightness(flashShape.x) * shown * lit * segB.w;
	if (halo > 0.5) light *= haloStrength * (1.0 - smoothstep(${f(CHANNEL.haloFadeStartKm)}, ${f(CHANNEL.haloFadeEndKm)}, distance / kmToWorld));
	light *= mix(1.0, ${f(CHANNEL.dayLevel)}, smoothstep(-0.05, 0.25, dot(normal, normalize(sunDirection))) * (1.0 - mapShown));
	if (light < 0.002) {
		cull();
		return;
	}
	vec3 east = abs(normal.y) > 0.999 ? vec3(1.0, 0.0, 0.0) : normalize(cross(vec3(0.0, 1.0, 0.0), normal));
	vec3 north = cross(normal, east);
	mat3 frame = mat3(east, north, normal) * kmToWorld;
	float width = segA.w;
	// Channels stay under the observed top where the clouds are in relief (ADR 0028): their part in the cloud
	// compresses toward it while a drop under the base keeps its height.
	vec3 lift = vec3(${f(SKELETON.cloudBaseKm)}, 1.0, 1.0);
#ifdef VOLUME
	float top = cloudTopAt(flash.xyz);
	if (top > 0.0) lift = reliefLift(top);
#endif
	vec3 mid = liftPoint(0.5 * (segA.xyz + segB.xyz), lift);
	// The cloud where the line of sight leaves it veils a channel inside it and dims one below it to a trace.
	float opacity = inCloud ? ${f(VEIL.fallback)} : 0.0;
	float slant = 1.0;
#ifdef CLOUDS
	if (cloudShown > 0.5) {
		vec3 crossing = cloudCrossing(base + frame * mid, cameraPosition);
		slant = dot(normalize(crossing), normalize(cameraPosition - crossing));
		opacity = cloudOpacityAt(crossing);
#ifdef VOLUME
		// Where the volume draws the clouds, its lighter veil dims the channel (ADR 0031).
		float known = cloudKnownAt(crossing);
		if (known > 0.0) opacity = mix(opacity, veilOpacity(volumeSample(volumeField, volumeLatLon(crossing)).r), known);
#endif
	}
#endif
	opacity *= inCloud ? ${f(VEIL.crisp)} : veilShown;
	if (inCloud) {
		// Slightly transparent from above; at a slant the cloud crossed toward the eye veils and spreads it (ADR 0035).
		vec2 seen = seenThrough(opacity, slant);
		vec2 veiled = cloudVeil(seen.x, 0.5 * (segA.z + segB.z), kmPerPx / seen.y, width, segC.w);
		if (!trace) light *= veilOverlap(length(segB.xyz - segA.xyz) / kmPerPx, width, veiled.x);
		// A trace's halo is sized from its core width, not from the width the cloud spreads it to.
		if (halo < 0.5 || !trace) width = veiled.x;
		light *= veiled.y;
	} else {
		light *= clearAirLight(opacity * mix(${f(VEIL.through)}, 1.0, grazingShare(slant)), slant);
	}
	// Hairlines draw no thinner than the pixel grid renders evenly and give up light instead, so they never break into dashes.
	vec2 thin = hairline(width, pixelRatio * viewScale);
	width = thin.x;
	light *= thin.y;
	if (light < 0.002) {
		cull();
		return;
	}
	vec3 a = liftPoint(segA.xyz, lift);
	vec3 b = mix(a, liftPoint(segB.xyz, lift), grown);
	vec4 ca = projectionMatrix * viewMatrix * vec4(base + frame * a, 1.0);
	vec4 cb = projectionMatrix * viewMatrix * vec4(base + frame * b, 1.0);
	vec2 sa = ca.xy / ca.w * viewport;
	vec2 sb = cb.xy / cb.w * viewport;
	vec2 t = sb - sa;
	t = dot(t, t) > 1e-8 ? normalize(t) : vec2(1.0, 0.0);
	vec4 c = corner.x > 0.5 ? cb : ca;
	float w = width * (halo > 0.5 ? 8.0 : 1.0);
	// Halos round off their ends; cores overlap half a width at each joint and cross-fade there, so they never bead.
	float cap = halo > 0.5 ? 1.0 : 0.5;
	float along = corner.x > 0.5 ? cap : -cap;
	c.xy += (vec2(-t.y, t.x) * corner.y + t * along) * w / viewport * c.w;
	gl_Position = c;
	vLength = length(sb - sa) / w;
	// Each segment's cross-fade adds up to its length, then gets back the light overlapping segments used to add, by its
	// unforeshortened span: on screen and in the bloom's linear buffer.
	vShare = lengthShare(vLength) * overlapGain(length((segB.xyz - segA.xyz) * lift) / kmPerPx / w);
	vLocal = vec2(corner.x > 0.5 ? vLength + cap : -cap, corner.y);
	vLight = light;
	// The light around a channel leans cool; its core stays white. Rose and warm tints are dust and distance, seen from the ground.
	vTint = vec3(0.86, 0.9, 1.0);
}
`;

export const ribbonFragment = /* glsl */ `
uniform vec3 color;
uniform float exposure;
uniform float halo;

varying vec2 vLocal;
varying float vLength;
varying vec2 vShare;
varying float vLight;
varying vec3 vTint;
${overlapToneGlsl}
void main() {
	float light;
	float fade = 1.0;
	if (halo > 0.5) {
		vec2 d = vec2(vLocal.x - clamp(vLocal.x, 0.0, vLength), vLocal.y);
		float x2 = min(dot(d, d), 1.0);
		light = 0.3 * exp(-x2 * 5.0) * (1.0 - x2);
	} else {
		float y2 = min(vLocal.y * vLocal.y, 1.0);
		light = exp(-y2 * 3.0) * (1.0 - y2);
		// The cross-fade splits the screen value, after the conversion below, so the two quads at a joint add up to one
		// instead of beading.
		fade = clamp(vLocal.x + 0.5, 0.0, 1.0) * clamp(vLength + 0.5 - vLocal.x, 0.0, 1.0);
	}
	vec3 hue = halo > 0.5 ? color * vTint : mix(vec3(1.0), color, 0.5);
	gl_FragColor = vec4(hue * exposure * vLight * light, 0.0);
	#include <tonemapping_fragment>
	vec3 value = gl_FragColor.rgb;
	#include <colorspace_fragment>
	// On screen the overlap light follows the tone, as the old conversion of each quad did; the bloom's buffer is linear.
	if (halo < 0.5) {
		bool screen = linearToOutputTexel(vec4(0.25)).r > 0.4;
		gl_FragColor.rgb *= fade * (screen ? mix(vec3(vShare.y), vec3(vShare.x), overlapTone(value)) : vec3(vShare.y));
	}
	${lightAlphaGlsl}
}
`;
