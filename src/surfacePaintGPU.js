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
        #include <common>
        #include <tonemapping_pars_fragment>
        #include <colorspace_pars_fragment>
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
    // A texture-space render target receives only new dabs as the pointer moves.
    // This is the live paint actually sampled by the model shader; the world points
    // object remains as a fallback/eraser cursor preview.
    this.uvScene = new THREE.Scene();
    this.uvCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    this.uvCamera.position.z = 1;
    this.uvPositions = new Float32Array(this.capacity * 3);
    this.uvSizes = new Float32Array(this.capacity);
    this.uvOpacities = new Float32Array(this.capacity);
    this.uvGeometry = new THREE.BufferGeometry();
    this.uvPositionAttribute = new THREE.BufferAttribute(this.uvPositions, 3).setUsage(THREE.DynamicDrawUsage);
    this.uvSizeAttribute = new THREE.BufferAttribute(this.uvSizes, 1).setUsage(THREE.DynamicDrawUsage);
    this.uvOpacityAttribute = new THREE.BufferAttribute(this.uvOpacities, 1).setUsage(THREE.DynamicDrawUsage);
    this.uvGeometry.setAttribute('position', this.uvPositionAttribute);
    this.uvGeometry.setAttribute('aSize', this.uvSizeAttribute);
    this.uvGeometry.setAttribute('aOpacity', this.uvOpacityAttribute);
    this.uvGeometry.setDrawRange(0, 0);
    const uvUniforms = {
      uColor: { value: new THREE.Color('#ffffff') },
      uTip: { value: this.tipTexture },
      uUseTip: { value: 0 },
      uTipLumaMask: { value: 0 },
      uTipColor: { value: 0 },
      uHardness: { value: 0.72 },
    };
    this.uvMaterial = new THREE.ShaderMaterial({
      uniforms: uvUniforms,
      vertexShader: [
        'attribute float aSize;',
        'attribute float aOpacity;',
        'varying float vOpacity;',
        'void main() {',
        '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
        '  gl_PointSize = clamp(aSize, 1.0, 512.0);',
        '  vOpacity = aOpacity;',
        '}',
      ].join('\n'),
      fragmentShader: [
        'uniform vec3 uColor;',
        'uniform sampler2D uTip;',
        'uniform float uUseTip;',
        'uniform float uTipLumaMask;',
        'uniform float uTipColor;',
        'uniform float uHardness;',
        'varying float vOpacity;',
        '#include <common>',
        '#include <tonemapping_pars_fragment>',
        '#include <colorspace_pars_fragment>',
        'void main() {',
        '  vec2 uv = gl_PointCoord;',
        '  vec2 q = uv * 2.0 - 1.0;',
        '  float r = length(q);',
        '  float soft = 1.0 - smoothstep(uHardness, 1.0, r);',
        '  vec4 tip = texture2D(uTip, uv);',
        '  float coverage = tip.a * mix(1.0, 1.0 - dot(tip.rgb, vec3(0.2126, 0.7152, 0.0722)), uTipLumaMask);',
        '  float alpha = mix(soft, coverage, uUseTip) * vOpacity;',
        '  if (alpha < 0.012) discard;',
        '  vec3 color = mix(uColor, tip.rgb, uTipColor * uUseTip);',
        '  gl_FragColor = vec4(color, alpha);',
        '  #include <tonemapping_fragment>',
        '  #include <colorspace_fragment>',
        '}',
      ].join('\n'),
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NormalBlending,
      toneMapped: false,
    });
    this.uvPoints = new THREE.Points(this.uvGeometry, this.uvMaterial);
    this.uvPoints.frustumCulled = false;
    this.uvScene.add(this.uvPoints);
    this.uvRenderTarget = null;
    this.previewScale = 1;
    this.erase = false;
    this.count = 0;
    this.active = false;
    this.lastScreen = null;
    this.tipImage = null;
    this.tipHasTransparency = false;
    this.requestedTipSrc = null;
    this.lastSample = null;
    this.forceFullUpload = false;
    this.pendingUvStart = null;
    this.pendingUvEnd = 0;
    this.uvFlushScheduled = false;
    this.strokeGeneration = 0;
    this.targetOwner = null;
  }

  begin({ color = '#ffffff', opacity = 1, brush = {}, erase = false, textureWidth = 1024, textureHeight = 1024 } = {}, ownerKey = null) {
    this.clear();
    this.strokeGeneration += 1;
    this.active = true;
    this.erase = !!erase;
    // Show a world-space surface dab preview for brush and eraser alike. The
    // UV render-target path remains responsible for the texture-space preview.
    this.points.visible = true;
    this.material.uniforms.uColor.value.set(color);
    this.material.uniforms.uErasePreview.value = erase ? 1 : 0;
    this.uvMaterial.uniforms.uColor.value.set(color);
    this.uvMaterial.uniforms.uHardness.value = Math.max(0, Math.min(1, Number(brush.hardness ?? 0.72)));
    this.material.uniforms.uHardness.value = Math.max(0, Math.min(1, Number(brush.hardness ?? 0.72)));
    this.material.uniforms.uPixelRatio.value = Math.min(2, this.renderer.getPixelRatio());
    this.baseOpacity = Math.max(0, Math.min(1, Number(opacity)));
    // Texture-space brush diameters are converted to a sensible screen-space preview size.
    // The committed UV renderer still uses the exact native Krita size.
    this.baseSize = Math.max(2, Math.min(72, Number(brush.size || 18) * 0.25));
    this.pressureSize = !!brush.pressureSize;
    this.pressureOpacity = !!brush.pressureOpacity;
    this.pressureFlow = !!brush.pressureFlow;
    this.pressureSizeCurve = brush.pressureSizeCurve;
    this.pressureOpacityCurve = brush.pressureOpacityCurve;
    this.pressureFlowCurve = brush.pressureFlowCurve;
    this.brushSpacing = Math.max(0.03, Math.min(2, Number(brush.spacing ?? 0.15)));
    this.nativeSize = Math.max(1, Number(brush.size || 18));
    this.baseOpacity *= Math.max(0, Math.min(1, Number(brush.flow ?? 1)));
    textureWidth = Math.max(1, Number(textureWidth || brush.textureWidth || brush.width || 1024));
    textureHeight = Math.max(1, Number(textureHeight || brush.textureHeight || brush.height || 1024));
    this.previewScale = Math.min(1, 2048 / Math.max(textureWidth, textureHeight));
    const targetWidth = Math.max(1, Math.round(textureWidth * this.previewScale));
    const targetHeight = Math.max(1, Math.round(textureHeight * this.previewScale));
    this.targetWidth = targetWidth;
    this.targetHeight = targetHeight;
    const ownerChanged = ownerKey != null && ownerKey !== this.targetOwner;
    if (ownerKey != null) this.targetOwner = ownerKey;
    if (!erase) {
      let targetNeedsClear = ownerChanged;
      if (!this.uvRenderTarget) {
        targetNeedsClear = true;
        this.uvRenderTarget = new THREE.WebGLRenderTarget(targetWidth, targetHeight, {
          format: THREE.RGBAFormat,
          type: THREE.UnsignedByteType,
          minFilter: THREE.LinearFilter,
          magFilter: THREE.LinearFilter,
          depthBuffer: false,
          stencilBuffer: false,
          generateMipmaps: false,
        });
        this.uvRenderTarget.texture.colorSpace = THREE.SRGBColorSpace;
        this.uvRenderTarget.texture.flipY = false;
      } else if (this.uvRenderTarget.width !== targetWidth || this.uvRenderTarget.height !== targetHeight) {
        this.uvRenderTarget.setSize(targetWidth, targetHeight);
        targetNeedsClear = true;
      }
      // Keep the paint target between strokes for this texture group. Clearing it
      // on every pointer-down forced the model to fall back to a slow CPU rebuild.
      if (targetNeedsClear) this.clearRenderTarget();
      this.uvPoints.visible = true;
    }
    this.pendingUvStart = null;
    this.pendingUvEnd = 0;
    this.uvFlushScheduled = false;
    this.loadTip(brush.tipDataUrl || null, brush);
  }

  loadTip(src, brush = {}) {
    this.requestedTipSrc = src || null;
    if (!src) {
      this.material.uniforms.uUseTip.value = 0;
      this.uvMaterial.uniforms.uUseTip.value = 0;
      this.material.uniforms.uTipColor.value = 0;
      this.uvMaterial.uniforms.uTipColor.value = 0;
      this.material.uniforms.uTipLumaMask.value = 0;
      this.uvMaterial.uniforms.uTipLumaMask.value = 0;
      return;
    }
    if (this.tipImage?.src === src && this.tipImage.complete) {
      this.material.uniforms.uTip.value = this.tipTexture;
      this.uvMaterial.uniforms.uTip.value = this.tipTexture;
      this.material.uniforms.uTipColor.value = brush.preserveColor ? 1 : 0;
      this.uvMaterial.uniforms.uTipColor.value = brush.preserveColor ? 1 : 0;
      this.uvMaterial.uniforms.uTipLumaMask.value = brush.colorAsMask === true || (!this.tipHasTransparency && !brush.preserveColor) ? 1 : 0;
      this.material.uniforms.uUseTip.value = 1;
      this.uvMaterial.uniforms.uUseTip.value = 1;
      return;
    }
    this.material.uniforms.uUseTip.value = 0;
    this.uvMaterial.uniforms.uUseTip.value = 0;
    const image = new Image();
    image.onload = () => {
      if (!this.active || this.requestedTipSrc !== src || image.src !== src) return;
      this.tipTexture.image = image;
      this.tipTexture.needsUpdate = true;
      this.material.uniforms.uTip.value = this.tipTexture;
      this.material.uniforms.uTipColor.value = brush.preserveColor ? 1 : 0;
      this.uvMaterial.uniforms.uTipColor.value = brush.preserveColor ? 1 : 0;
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
        this.uvMaterial.uniforms.uTipLumaMask.value = useLuminance ? 1 : 0;
      } catch {
        this.tipHasTransparency = true;
        this.material.uniforms.uTipLumaMask.value = brush.colorAsMask ? 1 : 0;
        this.uvMaterial.uniforms.uTipLumaMask.value = brush.colorAsMask ? 1 : 0;
      }
      this.material.uniforms.uUseTip.value = 1;
      this.uvMaterial.uniforms.uUseTip.value = 1;
    };
    image.onerror = () => {
      if (this.requestedTipSrc !== src) return;
      this.material.uniforms.uUseTip.value = 0;
      this.uvMaterial.uniforms.uUseTip.value = 0;
    };
    image.src = src;
    this.tipImage = image;
  }

  evaluateSensorCurve(value, curve) {
    const input = Math.max(0, Math.min(1, Number(value ?? 1)));
    if (!Array.isArray(curve) || curve.length < 2) return input;
    if (input <= curve[0][0]) return Number(curve[0][1]) || 0;
    if (input >= curve[curve.length - 1][0]) return Number(curve[curve.length - 1][1]) || 0;
    for (let i = 1; i < curve.length; i++) {
      const a = curve[i - 1], b = curve[i];
      if (input <= b[0]) {
        const t = (input - a[0]) / Math.max(0.000001, b[0] - a[0]);
        return Number(a[1]) + (Number(b[1]) - Number(a[1])) * t;
      }
    }
    return input;
  }

  add(sample, pressure = 1) {
    if (!this.active || (this.erase ? !sample?.world : !sample?.uv)) return;
    const previous = this.lastSample;
    const spacing = Math.max(1.5, Math.min(8, this.baseSize * 0.12));
    const sameSurfaceTriangle = this.erase && !!(
      previous?.surfaceAnchor && sample.surfaceAnchor
      && previous.surfaceAnchor.meshUuid === sample.surfaceAnchor.meshUuid
      && previous.surfaceAnchor.faceIndex === sample.surfaceAnchor.faceIndex
    );
    const sameSurfaceMesh = !!(
      previous?.surfaceAnchor && sample.surfaceAnchor
      && (previous.surfaceAnchor.meshKey || previous.surfaceAnchor.meshUuid)
        === (sample.surfaceAnchor.meshKey || sample.surfaceAnchor.meshUuid)
    );
    const screenDistance = this.erase && previous && sample.screen
      ? Math.hypot(
          (sample.screen.x - previous.screen.x) * this.renderer.domElement.clientWidth,
          (sample.screen.y - previous.screen.y) * this.renderer.domElement.clientHeight,
        )
      : 0;
    const uvDistance = !this.erase && previous?.uv && sample.uv
      ? Math.hypot(
          (sample.uv.x - previous.uv.x) * (this.targetWidth || 1),
          (sample.uv.y - previous.uv.y) * (this.targetHeight || 1),
        )
      : 0;
    const uvSpacing = Math.max(1, this.nativeSize * this.brushSpacing * this.previewScale);
    // The surface editor splits clear UV-island jumps; avoid interpolating across them here too.
    const continuousUv = !this.erase && sameSurfaceMesh
      && uvDistance < Math.max(24, Math.max(this.targetWidth || 1, this.targetHeight || 1) * 0.15);
    const uvSteps = previous && continuousUv && uvDistance > uvSpacing
      ? Math.min(64, Math.ceil(uvDistance / uvSpacing))
      : 1;
    const worldSteps = previous && sameSurfaceTriangle && screenDistance > spacing
      ? Math.min(32, Math.ceil(screenDistance / spacing))
      : 1;
    const steps = this.erase ? worldSteps : uvSteps;
    if (this.count + steps > this.capacity) this.flushCapacity();
    const start = this.count;
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      const p0 = Number(previous?.pressure ?? pressure) || 1;
      const p1 = Number(pressure) || 1;
      const press = Math.max(0.05, Math.min(1, p0 + (p1 - p0) * t));
      const lerp = (a, b) => a + (b - a) * t;
      const i = this.count++;
      if (this.erase) {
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
        this.positions[i * 3] = p.x + nx * 0.0015;
        this.positions[i * 3 + 1] = p.y + ny * 0.0015;
        this.positions[i * 3 + 2] = p.z + nz * 0.0015;
        const sizePressure = this.evaluateSensorCurve(press, this.pressureSizeCurve);
        this.sizes[i] = this.baseSize * (this.pressureSize ? (0.18 + sizePressure * 0.82) : 1);
        this.opacities[i] = this.baseOpacity;
      } else {
        const uv = previous && continuousUv && previous.uv && sample.uv
          ? { x: lerp(previous.uv.x, sample.uv.x), y: lerp(previous.uv.y, sample.uv.y) }
          : sample.uv;
        if (uv) {
          this.uvPositions[i * 3] = uv.x * 2 - 1;
          this.uvPositions[i * 3 + 1] = uv.y * 2 - 1;
          this.uvPositions[i * 3 + 2] = 0;
          const textureSize = this.nativeSize * this.previewScale;
          const sizePressure = this.evaluateSensorCurve(press, this.pressureSizeCurve);
          const opacityPressure = this.evaluateSensorCurve(press, this.pressureOpacityCurve);
          const flowPressure = this.evaluateSensorCurve(press, this.pressureFlowCurve);
          this.uvSizes[i] = textureSize * (this.pressureSize ? (0.18 + sizePressure * 0.82) : 1);
          this.uvOpacities[i] = this.baseOpacity
            * (this.pressureOpacity ? opacityPressure : 1)
            * (this.pressureFlow ? flowPressure : 1);
        } else {
          this.uvPositions[i * 3] = 100;
          this.uvPositions[i * 3 + 1] = 100;
          this.uvPositions[i * 3 + 2] = 0;
          this.uvSizes[i] = 0;
          this.uvOpacities[i] = 0;
        }
        // Also place a screen-sized dab at the actual raycast hit. This gives
        // immediate visible feedback on the model even if a material's live
        // texture shader is unavailable or still compiling.
        if (!this.erase && sample.world) {
          const p = previous?.world
            ? {
                x: lerp(previous.world.x, sample.world.x),
                y: lerp(previous.world.y, sample.world.y),
                z: lerp(previous.world.z, sample.world.z),
              }
            : sample.world;
          const n = sample.normal || previous?.normal || { x: 0, y: 0, z: 1 };
          this.positions[i * 3] = p.x + n.x * 0.0015;
          this.positions[i * 3 + 1] = p.y + n.y * 0.0015;
          this.positions[i * 3 + 2] = p.z + n.z * 0.0015;
          const sizePressure = this.evaluateSensorCurve(press, this.pressureSizeCurve);
          this.sizes[i] = this.baseSize * (this.pressureSize ? (0.18 + sizePressure * 0.82) : 1);
          const opacityPressure = this.evaluateSensorCurve(press, this.pressureOpacityCurve);
          const flowPressure = this.evaluateSensorCurve(press, this.pressureFlowCurve);
          this.opacities[i] = this.baseOpacity
            * (this.pressureOpacity ? opacityPressure : 1)
            * (this.pressureFlow ? flowPressure : 1);
        }
      }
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
      if (this.erase || sample.world) {
        if (!this.forceFullUpload) {
          this.positionAttribute.addUpdateRange(start * 3, uploaded * 3);
          this.sizeAttribute.addUpdateRange(start, uploaded);
          this.opacityAttribute.addUpdateRange(start, uploaded);
        }
        this.positionAttribute.needsUpdate = true;
        this.sizeAttribute.needsUpdate = true;
        this.opacityAttribute.needsUpdate = true;
        this.geometry.setDrawRange(0, this.count);
      }
      if (!this.erase && this.uvRenderTarget) {
        this.scheduleUvFlush(start, uploaded);
        // Pointer events are coalesced to one display frame by the editor.
        // Flush now as well as immediately before the avatar render.
        this.flushPendingUvPaint();
      }
      this.forceFullUpload = false;
    }
    this.lastScreen = sample.screen || this.lastScreen;
    this.lastSample = {
      world: sample.world ? { ...sample.world } : null,
      normal: sample.normal ? { ...sample.normal } : null,
      screen: sample.screen ? { ...sample.screen } : null,
      pressure,
      uv: sample.uv ? { ...sample.uv } : null,
      surfaceAnchor: sample.surfaceAnchor || null,
    };
  }
  scheduleUvFlush(start, count) {
    if (!count || !this.uvRenderTarget) return;
    if (this.pendingUvStart == null) this.pendingUvStart = start;
    this.pendingUvEnd = Math.max(this.pendingUvEnd, start + count);
    // The main Three.js animation loop flushes this before rendering the model,
    // so the new paint is sampled by the material in the same displayed frame.
    this.uvFlushScheduled = true;
  }
  flushPendingUvPaint() {
    this.uvFlushScheduled = false;
    if (this.pendingUvStart == null || this.pendingUvEnd <= this.pendingUvStart) return;
    const start = this.pendingUvStart;
    const count = this.pendingUvEnd - start;
    this.pendingUvStart = null;
    this.pendingUvEnd = 0;
    this.flushUvPaint(start, count);
  }
  flushUvPaint(start, count) {
    if (!this.uvRenderTarget || !count) return;
    this.uvPositionAttribute.clearUpdateRanges();
    this.uvSizeAttribute.clearUpdateRanges();
    this.uvOpacityAttribute.clearUpdateRanges();
    this.uvPositionAttribute.addUpdateRange(start * 3, count * 3);
    this.uvSizeAttribute.addUpdateRange(start, count);
    this.uvOpacityAttribute.addUpdateRange(start, count);
    this.uvPositionAttribute.needsUpdate = true;
    this.uvSizeAttribute.needsUpdate = true;
    this.uvOpacityAttribute.needsUpdate = true;
    this.uvGeometry.setDrawRange(start, count);
    const previousTarget = this.renderer.getRenderTarget();
    const previousAutoClear = this.renderer.autoClear;
    try {
      this.renderer.setRenderTarget(this.uvRenderTarget);
      this.renderer.autoClear = false;
      this.renderer.render(this.uvScene, this.uvCamera);
    } finally {
      this.renderer.setRenderTarget(previousTarget);
      this.renderer.autoClear = previousAutoClear;
      this.uvGeometry.setDrawRange(0, 0);
    }
  }

  flushCapacity() {
    // Preserve pending dabs before their source-buffer indices are shifted.
    this.flushPendingUvPaint();
    // Retain the newest half if an exceptionally long stroke exceeds the dynamic buffer.
    const keep = Math.floor(this.capacity / 2);
    const offset = this.count - keep;
    this.positions.copyWithin(0, offset * 3, this.count * 3);
    this.sizes.copyWithin(0, offset, this.count);
    this.opacities.copyWithin(0, offset, this.count);
    this.uvPositions.copyWithin(0, offset * 3, this.count * 3);
    this.uvSizes.copyWithin(0, offset, this.count);
    this.uvOpacities.copyWithin(0, offset, this.count);
    this.count = keep;
    // The retained half moved to index zero, so the next render must refresh all three buffers.
    this.forceFullUpload = true;
  }

  end() {
    // Do not lose the final pointer samples when pointer-up arrives before the
    // animation loop's next paint flush.
    this.flushPendingUvPaint();
    this.strokeGeneration += 1;
    this.active = false;
    this.points.visible = false;
    this.uvPoints.visible = false;
    this.geometry.setDrawRange(0, 0);
    this.uvGeometry.setDrawRange(0, 0);
    this.pendingUvStart = null;
    this.pendingUvEnd = 0;
    this.uvFlushScheduled = false;
    this.count = 0;
    this.lastScreen = null;
    this.lastSample = null;
    this.material.uniforms.uUseTip.value = 0;
    this.uvMaterial.uniforms.uUseTip.value = 0;
  }

  clearRenderTarget() {
    if (!this.uvRenderTarget) return;
    const previousTarget = this.renderer.getRenderTarget();
    const previousAutoClear = this.renderer.autoClear;
    const previousClearColor = this.renderer.getClearColor(new THREE.Color()).clone();
    const previousClearAlpha = this.renderer.getClearAlpha();
    try {
      this.renderer.setRenderTarget(this.uvRenderTarget);
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.clear(true, true, false);
    } finally {
      this.renderer.setClearColor(previousClearColor, previousClearAlpha);
      this.renderer.setRenderTarget(previousTarget);
      this.renderer.autoClear = previousAutoClear;
    }
  }

  clearTarget() {
    this.flushPendingUvPaint();
    this.end();
    this.clearRenderTarget();
    this.targetOwner = null;
  }

  clear() {
    this.strokeGeneration += 1;
    this.count = 0;
    this.geometry.setDrawRange(0, 0);
    this.uvGeometry.setDrawRange(0, 0);
    this.uvPoints.visible = false;
    this.active = false;
    this.points.visible = false;
    this.lastScreen = null;
    this.lastSample = null;
    this.forceFullUpload = false;
    this.pendingUvStart = null;
    this.pendingUvEnd = 0;
    this.uvFlushScheduled = false;
  }

  dispose() {
    this.scene.remove(this.points);
    this.uvScene.remove(this.uvPoints);
    this.geometry.dispose();
    this.uvGeometry.dispose();
    this.material.dispose();
    this.uvMaterial.dispose();
    this.uvRenderTarget?.dispose();
    this.tipTexture.dispose();
  }
}
