/**
 * Blend modes shared by the painter's paint layers and the app's texture effect layers.
 * The maths is done on gamma-encoded colour (like Photoshop and Krita), then converted back to linear light.
 */
export const BLEND_MODES: readonly (readonly [id: string, label: string])[] = [
  ['normal', 'Normal'],
  ['multiply', 'Multiply'],
  ['screen', 'Screen'],
  ['overlay', 'Overlay'],
  ['darken', 'Darken'],
  ['lighten', 'Lighten'],
  ['dodge', 'Color Dodge'],
  ['burn', 'Color Burn'],
  ['hardlight', 'Hard Light'],
  ['softlight', 'Soft Light'],
  ['difference', 'Difference'],
  ['exclusion', 'Exclusion'],
  ['add', 'Add (Linear Dodge)'],
];

/** Index of a mode id in the shader's numbering (0 = normal; unknown ids are normal). */
export const blendIndex = (id?: string | null): number => Math.max(0, BLEND_MODES.findIndex((m) => m[0] === id));

/** GLSL: `blendColor(int mode, vec3 backdropLinear, vec3 sourceLinear)` returns the blended colour in linear light. */
export const BLEND_GLSL = /* glsl */ `
vec3 blendRGB( int mode, vec3 b, vec3 s ) {
  if ( mode == 1 ) return b * s;
  if ( mode == 2 ) return b + s - b * s;
  if ( mode == 3 ) return mix( 2.0 * b * s, 1.0 - 2.0 * ( 1.0 - b ) * ( 1.0 - s ), step( 0.5, b ) );
  if ( mode == 4 ) return min( b, s );
  if ( mode == 5 ) return max( b, s );
  if ( mode == 6 ) return min( vec3( 1.0 ), b / max( 1.0 - s, vec3( 0.0001 ) ) );
  if ( mode == 7 ) return 1.0 - min( vec3( 1.0 ), ( 1.0 - b ) / max( s, vec3( 0.0001 ) ) );
  if ( mode == 8 ) return mix( 2.0 * b * s, 1.0 - 2.0 * ( 1.0 - b ) * ( 1.0 - s ), step( 0.5, s ) );
  if ( mode == 9 ) {
    vec3 d = mix( sqrt( b ), ( ( 16.0 * b - 12.0 ) * b + 4.0 ) * b, step( b, vec3( 0.25 ) ) );
    return mix( b - ( 1.0 - 2.0 * s ) * b * ( 1.0 - b ), b + ( 2.0 * s - 1.0 ) * ( d - b ), step( 0.5, s ) );
  }
  if ( mode == 10 ) return abs( b - s );
  if ( mode == 11 ) return b + s - 2.0 * b * s;
  if ( mode == 12 ) return min( b + s, vec3( 1.0 ) );
  return s;
}
vec3 blendColor( int mode, vec3 b, vec3 s ) {
  if ( mode <= 0 ) return s;
  vec3 gb = pow( clamp( b, 0.0, 1.0 ), vec3( 1.0 / 2.2 ) );
  vec3 gs = pow( clamp( s, 0.0, 1.0 ), vec3( 1.0 / 2.2 ) );
  return pow( clamp( blendRGB( mode, gb, gs ), 0.0, 1.0 ), vec3( 2.2 ) );
}
`;

/** The same maths on the CPU for the exported texture: gamma-space channels 0..1 -> blended channels. */
export function blendChannel(mode: number, b: number, s: number): number {
  switch (mode) {
    case 1: return b * s;
    case 2: return b + s - b * s;
    case 3: return b < 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
    case 4: return Math.min(b, s);
    case 5: return Math.max(b, s);
    case 6: return Math.min(1, b / Math.max(1 - s, 1e-4));
    case 7: return 1 - Math.min(1, (1 - b) / Math.max(s, 1e-4));
    case 8: return s < 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
    case 9: {
      const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
      return s < 0.5 ? b - (1 - 2 * s) * b * (1 - b) : b + (2 * s - 1) * (d - b);
    }
    case 10: return Math.abs(b - s);
    case 11: return b + s - 2 * b * s;
    case 12: return Math.min(1, b + s);
    default: return s;
  }
}
