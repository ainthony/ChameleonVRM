import { BLEND_GLSL } from './studio/paint/blend.ts';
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

/**
 * Material for props (image planes and 3D model parts): exactly the avatar's flat material, so every texture edit
 * and effect (recolour, colorize, replace, opacity, effect layers, paint) works on props too, and the whole-model
 * lighting grade applies.
 */
export function makePropMaterial(texture, { color = 0xffffff, side = THREE.DoubleSide, transparent = true, alphaTest = 0.01, vertexColors = false } = {}) {
  return makeFlat({ map: texture, color, side, transparent, alphaTest, depthWrite: true, vertexColors });
}

// Shared so a resize only has to touch one object.
export const screenSize = new THREE.Vector2(1, 1);
/** The camera, for Chowder layers that follow a bone (see TextureManager.followBones): world ray of each pixel. */
export const followCam = { invVP: { value: new THREE.Matrix4() }, pos: { value: new THREE.Vector3() } };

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
    vertexColors: !!original.vertexColors,
  });
  m.name = original.name;
  m.userData.gltfMaterial = original.userData?.gltfMaterial;

  const fx = {
    uRes: { value: screenSize },
    uInvVP: followCam.invVP,
    uCamPos: followCam.pos,
    uBaseAlpha: { value: 1 }, // opacity of a replacement texture
    uHsl: { value: new THREE.Vector3(0, 1, 0) }, // per-texture recolour: hue (radians), saturation x, lightness +/-
    uTint: { value: new THREE.Vector3(0, 0, 0) }, // colorize: hue 0..1, saturation 0..1, amount (0 = off)
    uPaint: { value: whiteTexture() }, // transparent texture-paint overlay in UV space (from the Texture Studio)
    uPaintOn: { value: 0 },
    uPaintPremul: { value: 0 }, // 1: the painter's own texture (premultiplied linear); 0: the saved picture
  };
  for (let i = 0; i < MAX_LAYERS; i++) {
    fx[`uLayer${i}`] = { value: whiteTexture() };
    fx[`uMask${i}`] = { value: whiteTexture() };
    fx[`uOn${i}`] = { value: 0 };
    fx[`uMode${i}`] = { value: 0 }; // 0 = UV, 1 = screen
    // screen mode following a bone: a flat picture in space. A = centre xyz + size, B = right axis xyz + on, C = up axis
    fx[`uFolA${i}`] = { value: new THREE.Vector4(0, 0, 0, 1) };
    fx[`uFolB${i}`] = { value: new THREE.Vector4(1, 0, 0, 0) };
    fx[`uFolC${i}`] = { value: new THREE.Vector3(0, 1, 0) };
    fx[`uHasMask${i}`] = { value: 0 };
    fx[`uAlpha${i}`] = { value: 1 };
    fx[`uBlend${i}`] = { value: 0 }; // blend mode index (see studio/paint/blend.ts), 0 = normal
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
        .map((i) => `uniform sampler2D uLayer${i}; uniform sampler2D uMask${i}; uniform float uOn${i}; uniform float uMode${i}; uniform vec4 uFolA${i}; uniform vec4 uFolB${i}; uniform vec3 uFolC${i}; uniform float uHasMask${i}; uniform float uAlpha${i}; uniform float uBlend${i};`)
        .join('\n');
      common += `\n${BLEND_GLSL}\nuniform vec2 uRes;\nuniform mat4 uInvVP;\nuniform vec3 uCamPos;\nuniform float uBaseAlpha;\nuniform vec3 uHsl;\nuniform vec3 uTint;
uniform sampler2D uPaint;
uniform float uPaintOn;
uniform float uPaintPremul;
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
           float inside${i} = 1.0;
           if ( uMode${i} > 0.5 && uFolB${i}.w > 0.5 ) {
             // anchored to a bone: a flat picture in space, seen along this pixel's ray (so tilt and turn show in perspective)
             vec4 far${i} = uInvVP * vec4( screenUv.x * 2.0 - 1.0, 1.0 - screenUv.y * 2.0, 1.0, 1.0 );
             vec3 dir${i} = normalize( far${i}.xyz / far${i}.w - uCamPos );
             vec3 n${i} = cross( uFolB${i}.xyz, uFolC${i} );
             float dn${i} = dot( dir${i}, n${i} );
             inside${i} = 0.0;
             if ( abs( dn${i} ) > 1e-4 ) {
               float t${i} = dot( uFolA${i}.xyz - uCamPos, n${i} ) / dn${i};
               if ( t${i} > 0.0 ) {
                 vec3 q${i} = uCamPos + dir${i} * t${i} - uFolA${i}.xyz;
                 uv${i} = vec2( dot( q${i}, uFolB${i}.xyz ), - dot( q${i}, uFolC${i} ) ) / uFolA${i}.w + 0.5;
                 inside${i} = ( uv${i}.x >= 0.0 && uv${i}.x <= 1.0 && uv${i}.y >= 0.0 && uv${i}.y <= 1.0 ) ? 1.0 : 0.0;
               }
             }
           }
           vec4 layer${i} = texture2D( uLayer${i}, uv${i} );
           layer${i}.a *= inside${i};
           float k${i} = uHasMask${i} > 0.5
             ? clamp( dot( texture2D( uMask${i}, vMapUv ).rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0, 1.0 )
             : 1.0;
           vec3 res${i} = uBlend${i} > 0.5 ? blendColor( int( uBlend${i} + 0.5 ), col, layer${i}.rgb ) : layer${i}.rgb;
           col = mix( col, res${i}, k${i} * layer${i}.a * uAlpha${i} );
         }`
        )
        .join('\n');
      frag = frag.replace(
        '#include <map_fragment>',
        `vec4 baseS = texture2D( map, vMapUv );
         vec3 col = ( uHsl.x != 0.0 || uHsl.y != 1.0 || uHsl.z != 0.0 ) ? recolor( baseS.rgb ) : baseS.rgb;
         if ( uTint.z > 0.0 ) col = colorize( col );
         // gl_FragCoord has y up; layers are stored with v down, so flip it for screen mode.
         vec2 screenUv = vec2( gl_FragCoord.x / uRes.x, 1.0 - gl_FragCoord.y / uRes.y );
         ${blend}
         float outAlpha = baseS.a * uBaseAlpha;
         if ( uPaintOn > 0.5 ) { vec4 paintS = texture2D( uPaint, vMapUv ); vec3 paintRgb = uPaintPremul > 0.5 ? paintS.rgb / max( paintS.a, 0.0001 ) : paintS.rgb; col = mix( col, paintRgb, paintS.a ); outAlpha = paintS.a + outAlpha * ( 1.0 - paintS.a ); }
         diffuseColor.rgb *= col;
         diffuseColor.a *= outAlpha;`
      );
    }
    shader.fragmentShader = frag.replace('#include <common>', `#include <common>\n${common}`);
  };
  m.customProgramCacheKey = () => (m.map ? 'flat-fx-v12-follow3d' : 'flat-plain-v2');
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
