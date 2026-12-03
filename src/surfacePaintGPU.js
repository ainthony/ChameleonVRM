import * as THREE from 'three';

/**
 * Transient GPU surface-paint preview.
 *
 * The editable document remains UV-space vector data; this renderer only shows
 * the in-progress dabs on the actual 3D surface. One dynamic THREE.Points draw
 * replaces repeated full-document canvas rasterization during pointer moves.
 */
export class SurfacePaintGPU {
  constructor(scene, renderer) {
    this.scene = scene;
    this.renderer = renderer;
    this.capacity = 16384;
    this.positions = new Float32Array(this.capacity * 3);
    this.sizes = new Float32Array(this.capacity);
    this.opacities = new Float32Array(this.capacity);
    this.geometry = new THREE.BufferGeometry();
    this.positionAttribute = new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.sizeAttribute = new THREE.BufferAttribute(this.sizes, 1).setUsage(THREE.DynamicDrawUsage);
    this.opacityAttribute = new THREE.BufferAttribute(this.opacities, 1).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.positionAttribute);
    this.geometry.setAttribute('aSize', this.sizeAttribute);
    this.geometry.setAttribute('aOpacity', this.opacityAttribute);
    this.geometry.setDrawRange(0, 0);

    this.tipTexture = new THREE.Texture();
    this.tipTexture.colorSpace = THREE.SRGBColorSpace;
    this.tipTexture.minFilter = THREE.LinearFilter;
    this.tipTexture.magFilter = THREE.LinearFilter;
    this.tipTexture.generateMipmaps = false;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color('#ffffff') },
        uPixelRatio: { value: Math.min(2, renderer.getPixelRatio()) },
        uTip: { value: this.tipTexture },
        uUseTip: { value: 0 },
        uTipLumaMask: { value: 0 },
        uTipColor: { value: 0 },
        uHardness: { value: 0.72 },
        uErasePreview: { value: 0 },
      },
      vertexShader: `
        uniform float uPixelRatio;
        attribute float aSize;
        attribute float aOpacity;
        varying float vOpacity;
        void main() {
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mvPosition;
          gl_PointSize = clamp(aSize * uPixelRatio, 1.0, 256.0);
          vOpacity = aOpacity;
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        uniform sampler2D uTip;
        uniform float uUseTip;
        uniform float uTipLumaMask;
        uniform float uTipColor;
        uniform float uHardness;
        uniform float uErasePreview;
        varying float vOpacity;
        void main() {
          vec2 uv = gl_PointCoord;
          vec2 q = uv * 2.0 - 1.0;
          float r = length(q);
          float soft = 1.0 - smoothstep(uHardness, 1.0, r);
          vec4 tip = texture2D(uTip, uv);
          float tipCoverage = tip.a * mix(1.0, 1.0 - dot(tip.rgb, vec3(0.2126, 0.7152, 0.0722)), uTipLumaMask);
          float tipAlpha = mix(soft, tipCoverage, uUseTip);
          float alpha = tipAlpha * vOpacity * (uErasePreview > 0.5 ? 0.28 : 1.0);
          if (alpha < 0.012) discard;
          vec3 brushColor = mix(uColor, tip.rgb, uTipColor * uUseTip);
          vec3 color = uErasePreview > 0.5 ? vec3(1.0, 0.24, 0.24) : brushColor;
          gl_FragColor = vec4(color, alpha);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      toneMapped: false,
    });
    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 1000;
    this.points.visible = false;
    this.scene.add(this.points);
    this.count = 0;
    this.active = false;
    this.lastScreen = null;
    this.tipImage = null;
    this.tipHasTransparency = false;
    this.lastSample = null;
    this.forceFullUpload = false;
  }

  begin({ color = '#ffffff', opacity = 1, brush = {}, erase = false } = {}) {
    this.clear();
    this.active = true;
    this.points.visible = true;
    this.material.uniforms.uColor.value.set(color);
    this.material.uniforms.uErasePreview.value = erase ? 1 : 0;
    this.material.uniforms.uHardness.value = Math.max(0, Math.min(1, Number(brush.hardness ?? 0.72)));
    this.material.uniforms.uPixelRatio.value = Math.min(2, this.renderer.getPixelRatio());
    this.baseOpacity = Math.max(0, Math.min(1, Number(opacity)));
    // Texture-space brush diameters are converted to a sensible screen-space preview size.
    // The committed UV renderer still uses the exact native Krita size.
    this.baseSize = Math.max(2, Math.min(72, Number(brush.size || 18) * 0.25));
    this.pressureSize = brush.pressureSize !== false;
    this.loadTip(brush.tipDataUrl || null, brush);
  }

  loadTip(src, brush = {}) {
    if (!src) {
      this.material.uniforms.uUseTip.value = 0;
      this.material.uniforms.uTipColor.value = 0;
      this.material.uniforms.uTipLumaMask.value = 0;
      return;
    }
    if (this.tipImage?.src === src && this.tipImage.complete) {
      this.material.uniforms.uTip.value = this.tipTexture;
      this.material.uniforms.uTipColor.value = brush.preserveColor ? 1 : 0;
      this.material.uniforms.uTipLumaMask.value = brush.colorAsMask === true || (!this.tipHasTransparency && !brush.preserveColor) ? 1 : 0;
      this.material.uniforms.uUseTip.value = 1;
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (!this.active || image.src !== src) return;
      this.tipTexture.image = image;
      this.tipTexture.needsUpdate = true;
      this.material.uniforms.uTip.value = this.tipTexture;
      this.material.uniforms.uTipColor.value = brush.preserveColor ? 1 : 0;
      try {
        const probe = document.createElement('canvas');
        probe.width = 32; probe.height = 32;
        const context = probe.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, 32, 32);
        const pixels = context.getImageData(0, 0, 32, 32).data;
        let hasTransparency = false;
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i] < 250) { hasTransparency = true; break; }
        this.tipHasTransparency = hasTransparency;
        const useLuminance = brush.colorAsMask === true || (!hasTransparency && !brush.preserveColor);
        this.material.uniforms.uTipLumaMask.value = useLuminance ? 1 : 0;
      } catch {
        this.tipHasTransparency = true;
        this.material.uniforms.uTipLumaMask.value = brush.colorAsMask ? 1 : 0;
      }
      this.material.uniforms.uUseTip.value = 1;
    };
    image.onerror = () => { this.material.uniforms.uUseTip.value = 0; };
    image.src = src;
    this.tipImage = image;
  }

  add(sample, pressure = 1) {
    if (!this.active || !sample?.world) return;
    const previous = this.lastSample;
    const screenDistance = previous && sample.screen
      ? Math.hypot(
          (sample.screen.x - previous.screen.x) * this.renderer.domElement.clientWidth,
          (sample.screen.y - previous.screen.y) * this.renderer.domElement.clientHeight,
        )
      : 0;
    const spacing = Math.max(1.5, Math.min(8, this.baseSize * 0.12));
    const sameSurfaceTriangle = !!(
      previous?.surfaceAnchor && sample.surfaceAnchor
      && previous.surfaceAnchor.meshUuid === sample.surfaceAnchor.meshUuid
      && previous.surfaceAnchor.faceIndex === sample.surfaceAnchor.faceIndex
    );
    // Only interpolate in world space within one triangle; cross-triangle chords
    // can cut through a curved mesh and be hidden by the surface depth test.
    const steps = previous && sameSurfaceTriangle && screenDistance > spacing
      ? Math.min(32, Math.ceil(screenDistance / spacing))
      : 1;
    if (this.count + steps > this.capacity) this.flushCapacity();
    const start = this.count;
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      const lerp = (a, b) => a + (b - a) * t;
      const p = previous
        ? {
            x: lerp(previous.world.x, sample.world.x),
            y: lerp(previous.world.y, sample.world.y),
            z: lerp(previous.world.z, sample.world.z),
          }
        : sample.world;
      const oldNormal = previous?.normal || sample.normal || { x: 0, y: 0, z: 1 };
      const newNormal = sample.normal || oldNormal;
      let nx = lerp(oldNormal.x, newNormal.x);
      let ny = lerp(oldNormal.y, newNormal.y);
      let nz = lerp(oldNormal.z, newNormal.z);
      const normalLength = Math.hypot(nx, ny, nz) || 1;
      nx /= normalLength; ny /= normalLength; nz /= normalLength;
      const i = this.count++;
      // A very small normal offset prevents z-fighting while preserving depth testing.
      this.positions[i * 3] = p.x + nx * 0.0015;
      this.positions[i * 3 + 1] = p.y + ny * 0.0015;
      this.positions[i * 3 + 2] = p.z + nz * 0.0015;
      const p0 = Number(previous?.pressure ?? pressure) || 1;
      const p1 = Number(pressure) || 1;
      const press = Math.max(0.05, Math.min(1, p0 + (p1 - p0) * t));
      this.sizes[i] = this.baseSize * (this.pressureSize ? (0.18 + press * 0.82) : 1);
      this.opacities[i] = this.baseOpacity;
    }
    const uploaded = this.count - start;
    if (uploaded > 0) {
      this.positionAttribute.clearUpdateRanges();
      this.sizeAttribute.clearUpdateRanges();
      this.opacityAttribute.clearUpdateRanges();
      if (!this.forceFullUpload) {
        this.positionAttribute.addUpdateRange(start * 3, uploaded * 3);
        this.sizeAttribute.addUpdateRange(start, uploaded);
        this.opacityAttribute.addUpdateRange(start, uploaded);
      }
      this.positionAttribute.needsUpdate = true;
      this.sizeAttribute.needsUpdate = true;
      this.opacityAttribute.needsUpdate = true;
      this.forceFullUpload = false;
      this.geometry.setDrawRange(0, this.count);
    }
    this.lastScreen = sample.screen || this.lastScreen;
    this.lastSample = {
      world: { ...sample.world },
      normal: { ...(sample.normal || { x: 0, y: 0, z: 1 }) },
      screen: sample.screen ? { ...sample.screen } : null,
      pressure,
      surfaceAnchor: sample.surfaceAnchor || null,
    };
  }
  flushCapacity() {
    // Retain the newest half if an exceptionally long stroke exceeds the dynamic buffer.
    const keep = Math.floor(this.capacity / 2);
    const offset = this.count - keep;
    this.positions.copyWithin(0, offset * 3, this.count * 3);
    this.sizes.copyWithin(0, offset, this.count);
    this.opacities.copyWithin(0, offset, this.count);
    this.count = keep;
    // The retained half moved to index zero, so the next render must refresh all three buffers.
    this.forceFullUpload = true;
  }

  end() {
    this.active = false;
    this.points.visible = false;
    this.geometry.setDrawRange(0, 0);
    this.count = 0;
    this.lastScreen = null;
    this.lastSample = null;
    this.material.uniforms.uUseTip.value = 0;
  }

  clear() {
    this.count = 0;
    this.geometry.setDrawRange(0, 0);
    this.active = false;
    this.points.visible = false;
    this.lastScreen = null;
    this.lastSample = null;
    this.forceFullUpload = false;
  }

  dispose() {
    this.scene.remove(this.points);
    this.geometry.dispose();
    this.material.dispose();
    this.tipTexture.dispose();
  }
}
