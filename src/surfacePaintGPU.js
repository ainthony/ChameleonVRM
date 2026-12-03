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
        uHardness: { value: 0.72 },
        uErasePreview: { value: 0 },
      },
      vertexShader: `
        attribute float aSize;
        attribute float aOpacity;
        varying float vOpacity;
        void main() {
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mvPosition;
          gl_PointSize = clamp(aSize * uPixelRatio, 1.0, 256.0);
          vOpacity = aOpacity;
        }
      `.replace('attribute float aSize;', 'uniform float uPixelRatio;\\nattribute float aSize;'),
      fragmentShader: `
        uniform vec3 uColor;
        uniform sampler2D uTip;
        uniform float uUseTip;
        uniform float uHardness;
        uniform float uErasePreview;
        varying float vOpacity;
        void main() {
          vec2 uv = gl_PointCoord;
          vec2 q = uv * 2.0 - 1.0;
          float r = length(q);
          float soft = 1.0 - smoothstep(uHardness, 1.0, r);
          float tipAlpha = mix(soft, texture2D(uTip, uv).a, uUseTip);
          float alpha = tipAlpha * vOpacity * (uErasePreview > 0.5 ? 0.28 : 1.0);
          if (alpha < 0.012) discard;
          vec3 color = uErasePreview > 0.5 ? vec3(1.0, 0.24, 0.24) : uColor;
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
    this.baseSize = Math.max(1, Number(brush.size || 18));
    this.pressureSize = brush.pressureSize !== false;
    this.loadTip(brush.tipDataUrl || null);
  }

  loadTip(src) {
    if (!src) {
      this.material.uniforms.uUseTip.value = 0;
      return;
    }
    if (this.tipImage?.src === src && this.tipImage.complete) {
      this.material.uniforms.uTip.value = this.tipTexture;
      this.material.uniforms.uUseTip.value = 1;
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (!this.active || image.src !== src) return;
      this.tipTexture.image = image;
      this.tipTexture.needsUpdate = true;
      this.material.uniforms.uTip.value = this.tipTexture;
      this.material.uniforms.uUseTip.value = 1;
    };
    image.onerror = () => { this.material.uniforms.uUseTip.value = 0; };
    image.src = src;
    this.tipImage = image;
  }

  add(sample, pressure = 1) {
    if (!this.active || !sample?.world) return;
    const p = sample.world;
    const normal = sample.normal || { x: 0, y: 0, z: 1 };
    if (this.count >= this.capacity) this.flushCapacity();
    const i = this.count++;
    // A very small normal offset prevents z-fighting while preserving depth test.
    this.positions[i * 3] = p.x + normal.x * 0.0015;
    this.positions[i * 3 + 1] = p.y + normal.y * 0.0015;
    this.positions[i * 3 + 2] = p.z + normal.z * 0.0015;
    const press = Math.max(0.05, Math.min(1, Number(pressure) || 1));
    this.sizes[i] = this.baseSize * (this.pressureSize ? (0.18 + press * 0.82) : 1);
    this.opacities[i] = this.baseOpacity;
    this.lastScreen = sample.screen || this.lastScreen;
    this.positionAttribute.needsUpdate = true;
    this.sizeAttribute.needsUpdate = true;
    this.opacityAttribute.needsUpdate = true;
    this.geometry.setDrawRange(0, this.count);
    this.geometry.computeBoundingSphere = () => {}; // screen-space points are not usefully bounded by the mesh bounds
  }

  flushCapacity() {
    // Retain the newest half if an exceptionally long stroke exceeds the dynamic buffer.
    const keep = Math.floor(this.capacity / 2);
    const offset = this.count - keep;
    this.positions.copyWithin(0, offset * 3, this.count * 3);
    this.sizes.copyWithin(0, offset, this.count);
    this.opacities.copyWithin(0, offset, this.count);
    this.count = keep;
  }

  end() {
    this.active = false;
    this.points.visible = false;
    this.geometry.setDrawRange(0, 0);
    this.count = 0;
    this.lastScreen = null;
    this.material.uniforms.uUseTip.value = 0;
  }

  clear() {
    this.count = 0;
    this.geometry.setDrawRange(0, 0);
    this.active = false;
    this.points.visible = false;
    this.lastScreen = null;
  }

  dispose() {
    this.scene.remove(this.points);
    this.geometry.dispose();
    this.material.dispose();
    this.tipTexture.dispose();
  }
}
