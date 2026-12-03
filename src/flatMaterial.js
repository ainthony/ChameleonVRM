import * as THREE from 'three';

/**
 * Flat, unlit replacement for MToon: the cheapest material three.js can draw. It still
 * supports skinning and morph targets, so blendshape eyes and face tracking keep working.
 *
 * Each material carries an optional "effect" layer, driven only by uniforms (so changing
 * the layer, mask or mode never recompiles the shader):
 *
 *   base  = the material's colour texture (mesh UVs)
 *   layer = an image / animation drawn over it, in one of two modes:
 *             uMode 0  "UV"      the layer sticks to the model (sampled with the mesh UVs)
 *             uMode 1  "screen"  the spray look: sampled in window coordinates, so it stays
 *                                fixed to the screen while the avatar moves
 *   mask  = optional image on the mesh UVs (luminance 0..1) that says where the layer shows
 *   out   = mix(base, layer, mask * layer.alpha * layerOpacity), repeated for each layer bottom to top
 */

/** How many effect layers can be stacked on one texture (each costs one or two texture reads). */
export const MAX_LAYERS = 4;

/**
 * Whole-model lighting: one set of uniforms shared by every material, applied last.
 *   hue (radians) rotates every colour around the grey axis, sat scales saturation,
 *   tint multiplies by a light colour, gain by an intensity (flat shading has no real lights).
 */
export const lighting = {
  uLightTint: { value: new THREE.Color(1, 1, 1) },
  uLightGain: { value: 1 },
  uLightHue: { value: 0 },
  uLightSat: { value: 1 },
};

export function setLighting({ tint = '#ffffff', gain = 1, hue = 0, sat = 1 } = {}) {
  lighting.uLightTint.value.set(tint);
  lighting.uLightGain.value = gain;
  lighting.uLightHue.value = (hue * Math.PI) / 180;
  lighting.uLightSat.value = sat;
}

const LIGHT_GLSL = `
uniform vec3 uLightTint;
uniform float uLightGain;
uniform float uLightHue;
uniform float uLightSat;
vec3 grade( vec3 c ) {
  float cs = cos( uLightHue ), sn = sin( uLightHue );
  vec3 k = vec3( 0.57735026 );
  c = c * cs + cross( k, c ) * sn + k * dot( k, c ) * ( 1.0 - cs ); // rotate hue around the grey axis
  c = mix( vec3( dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) ), c, uLightSat );
  return max( c, 0.0 ) * uLightTint * uLightGain;
}`;

/** A plain image material for props: flat like the avatar, and graded by the same Lighting settings. */
/**
 * Material for props (image planes and 3D model parts): unlit, with the whole-model lighting grade, plus an
 * optional recolour. `hsl` is a { value: Vector3(hue radians, saturation x, lightness +/-) } shared by a prop's materials.
 */
export function makePropMaterial(texture, { hsl, color = 0xffffff, side = THREE.DoubleSide, transparent = true, alphaTest = 0.01, vertexColors = false } = {}) {
  const uHsl = hsl ?? { value: new THREE.Vector3(0, 1, 0) };
  const m = new THREE.MeshBasicMaterial({ map: texture, color, transparent, alphaTest, side, vertexColors });
  m.userData.uHsl = uHsl;
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, lighting);
    shader.uniforms.uHsl = uHsl;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <opaque_fragment>', 'outgoingLight = grade( recolor( outgoingLight ) );\n#include <opaque_fragment>')
      .replace(
        '#include <common>',
        `#include <common>\n${LIGHT_GLSL}
uniform vec3 uHsl;
vec3 recolor( vec3 c ) {
  if ( uHsl.x == 0.0 && uHsl.y == 1.0 && uHsl.z == 0.0 ) return c;
  float cs = cos( uHsl.x ), sn = sin( uHsl.x );
  vec3 k = vec3( 0.57735026 );
  c = c * cs + cross( k, c ) * sn + k * dot( k, c ) * ( 1.0 - cs );
  c = mix( vec3( dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) ), c, uHsl.y );
  c = uHsl.z > 0.0 ? mix( c, vec3( 1.0 ), uHsl.z ) : c * ( 1.0 + uHsl.z );
  return clamp( c, 0.0, 1.0 );
}`
      );
  };
  m.customProgramCacheKey = () => 'prop-lit-v2';
  return m;
}

// Shared so a resize only has to touch one object.
export const screenSize = new THREE.Vector2(1, 1);

let white = null;
/** 1x1 white texture: stands in for "no layer/mask", and gives colour-only materials a map (UVs) to use. */
export function whiteTexture() {
  if (!white) {
    white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    white.colorSpace = THREE.SRGBColorSpace;
    white.needsUpdate = true;
  }
  return white;
}

function makeFlat(original) {
  const m = new THREE.MeshBasicMaterial({
    map: original.map ?? null,
    color: original.map ? 0xffffff : (original.color ?? 0xffffff),
    side: original.side,
    transparent: original.transparent,
    alphaTest: original.alphaTest,
    depthWrite: original.depthWrite,
  });
  m.name = original.name;
  m.userData.gltfMaterial = original.userData?.gltfMaterial;

  const fx = {
    uRes: { value: screenSize },
    uBaseAlpha: { value: 1 }, // opacity of a replacement texture
    uHsl: { value: new THREE.Vector3(0, 1, 0) }, // per-texture recolour: hue (radians), saturation x, lightness +/-
    uTint: { value: new THREE.Vector3(0, 0, 0) }, // colorize: hue 0..1, saturation 0..1, amount (0 = off)
    uPaint: { value: whiteTexture() }, // committed vector / brush artwork in UV space
    uPaintOn: { value: 0 },
    uPaintLive: { value: whiteTexture() }, // transient GPU render-target overlay during a 3D stroke
    uPaintLiveOn: { value: 0 },
    uPaintLiveErase: { value: 0 },
    uPaintLiveTarget: { value: 0 }, // 0 = transparent overlay, 1 = source texture (base/replacement)
    uPaintLiveOriginal: { value: whiteTexture() }, // source image used to reveal through live eraser strokes
  };
  for (let i = 0; i < MAX_LAYERS; i++) {
    fx[`uLayer${i}`] = { value: whiteTexture() };
    fx[`uMask${i}`] = { value: whiteTexture() };
    fx[`uOn${i}`] = { value: 0 };
    fx[`uMode${i}`] = { value: 0 }; // 0 = UV, 1 = screen
    fx[`uHasMask${i}`] = { value: 0 };
    fx[`uAlpha${i}`] = { value: 1 };
  }
  m.userData.fx = fx;

  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, lighting);
    let common = LIGHT_GLSL;
    let frag = shader.fragmentShader.replace('#include <opaque_fragment>', 'outgoingLight = grade( outgoingLight );\n#include <opaque_fragment>');

    // Colour-only materials have no UVs, so the layers need a map (see textures.js); lighting still applies.
    if (m.map) {
      Object.assign(shader.uniforms, fx);
      const range = [...Array(MAX_LAYERS).keys()];
      const decls = range
        .map((i) => `uniform sampler2D uLayer${i}; uniform sampler2D uMask${i}; uniform float uOn${i}; uniform float uMode${i}; uniform float uHasMask${i}; uniform float uAlpha${i};`)
        .join('\n');
      common += `\nuniform vec2 uRes;\nuniform float uBaseAlpha;\nuniform vec3 uHsl;\nuniform vec3 uTint;\nuniform sampler2D uPaint;\nuniform float uPaintOn;\nuniform sampler2D uPaintLive;\nuniform float uPaintLiveOn;\nuniform float uPaintLiveErase;
uniform float uPaintLiveTarget;
uniform sampler2D uPaintLiveOriginal;
vec3 colorize( vec3 c ) {
  // Hue and saturation from the tint, lightness from the texture. Lightness is judged in roughly sRGB (sqrt),
  // and HSL to RGB uses the branch-free form, so this stays a handful of cheap maths per pixel.
  vec3 g = sqrt( c );
  float l = ( max( max( g.r, g.g ), g.b ) + min( min( g.r, g.g ), g.b ) ) * 0.5;
  vec3 k = mod( vec3( 0.0, 8.0, 4.0 ) + uTint.x * 12.0, 12.0 );
  float a = uTint.y * min( l, 1.0 - l );
  vec3 t = l - a * clamp( min( k - 3.0, 9.0 - k ), -1.0, 1.0 );
  return mix( c, t * t, uTint.z );
}
vec3 recolor( vec3 c ) {
  float cs = cos( uHsl.x ), sn = sin( uHsl.x );
  vec3 k = vec3( 0.57735026 );
  c = c * cs + cross( k, c ) * sn + k * dot( k, c ) * ( 1.0 - cs );
  c = mix( vec3( dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) ), c, uHsl.y );
  c = uHsl.z > 0.0 ? mix( c, vec3( 1.0 ), uHsl.z ) : c * ( 1.0 + uHsl.z );
  return clamp( c, 0.0, 1.0 );
}\n${decls}`;
      // Unrolled on purpose: sampler arrays can't be indexed freely in GLSL ES 3.0, and unused layers cost nothing (uOn = 0).
      const blend = range
        .map(
          (i) => `
         if ( uOn${i} > 0.5 ) {
           vec2 uv${i} = uMode${i} > 0.5 ? screenUv : vMapUv;
           vec4 layer${i} = texture2D( uLayer${i}, uv${i} );
           vec4 maskSample${i} = texture2D( uMask${i}, vMapUv );
           float k${i} = uHasMask${i} > 0.5
             ? clamp( dot( maskSample${i}.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ) * maskSample${i}.a, 0.0, 1.0 )
             : 1.0;
           col = mix( col, layer${i}.rgb, k${i} * layer${i}.a * uAlpha${i} );
         }`
        )
        .join('\n');
      frag = frag.replace(
        '#include <map_fragment>',
        `vec4 baseS = texture2D( map, vMapUv );
         vec4 liveS = uPaintLiveOn > 0.5 ? texture2D( uPaintLive, vMapUv ) : vec4(0.0);
         // Source-target painting is composited before recolour and Follow UV effects.
         // Erasing reveals the immutable source image rather than cutting a hole in it.
         if ( uPaintLiveOn > 0.5 && uPaintLiveTarget > 0.5 ) {
           if ( uPaintLiveErase > 0.5 ) {
             vec4 originalS = texture2D( uPaintLiveOriginal, vMapUv );
             baseS.rgb = mix( baseS.rgb, originalS.rgb, liveS.a );
             baseS.a = mix( baseS.a, originalS.a, liveS.a );
           } else {
             vec3 sourceLiveRgb = liveS.rgb / max( liveS.a, 0.0001 );
             baseS.rgb = mix( baseS.rgb, sourceLiveRgb, liveS.a );
           }
         }
         vec3 col = ( uHsl.x != 0.0 || uHsl.y != 1.0 || uHsl.z != 0.0 ) ? recolor( baseS.rgb ) : baseS.rgb;
         if ( uTint.z > 0.0 ) col = colorize( col );
         // gl_FragCoord has y up; layers are stored with v down, so flip it for screen mode.
         vec2 screenUv = vec2( gl_FragCoord.x / uRes.x, 1.0 - gl_FragCoord.y / uRes.y );
         ${blend}
         float outAlpha = baseS.a * uBaseAlpha;
         if ( uPaintOn > 0.5 ) { vec4 paintS = texture2D( uPaint, vMapUv ); if (uPaintLiveTarget < 0.5 && uPaintLiveErase > 0.5) paintS.a *= (1.0 - liveS.a); col = mix( col, paintS.rgb, paintS.a ); outAlpha = paintS.a + outAlpha * ( 1.0 - paintS.a ); }
         if ( uPaintLiveOn > 0.5 && uPaintLiveTarget < 0.5 && uPaintLiveErase < 0.5 ) { vec3 liveRgb = liveS.rgb / max(liveS.a, 0.0001); col = mix(col, liveRgb, liveS.a); outAlpha = liveS.a + outAlpha * (1.0 - liveS.a); }
         diffuseColor.rgb *= col;
         diffuseColor.a *= outAlpha;`
      );
    }
    shader.fragmentShader = frag.replace('#include <common>', `#include <common>\n${common}`);
  };
  m.customProgramCacheKey = () => (m.map ? 'flat-fx-v12-gpu-paint-source-target' : 'flat-plain-v2');
  return m;
}

/** Swap every MToon material on the avatar for a flat one. */
export function applyFlatShading(vrm) {
  const disposed = new Set();

  vrm.scene.traverse((obj) => {
    if (!obj.isMesh) return;
    const isArray = Array.isArray(obj.material);
    const mats = isArray ? obj.material : [obj.material];

    const next = mats.map((orig) => {
      // MToon outlines are extra materials on the same geometry: skip drawing them.
      if (orig.isOutline) {
        orig.visible = false;
        return orig;
      }
      disposed.add(orig);
      return makeFlat(orig);
    });

    obj.material = isArray ? next : next[0];
  });

  disposed.forEach((m) => m.dispose?.());
}
