import {
  GRAIN_TEXTURE_SIZE,
  grainNoise,
  grainOffset,
  JITTERED_SAMPLES,
  type ResolvedLook,
} from "@coss/vaunt-engine/stage/film-look";
import {
  AddEquation,
  CustomBlending,
  DataTexture,
  HalfFloatType,
  LinearFilter,
  OneFactor,
  RedFormat,
  RepeatWrapping,
  ShaderMaterial,
  Vector2,
  type WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";

/** Grain size and the light's reach are set against a frame this tall, so preview and export match. */
const REFERENCE_HEIGHT = 1080;
/** Grain at amount 1, in display-space levels (0–1). */
const GRAIN_PEAK = 0.12;
/** The top light at amount 1, in linear light added to the background. */
const LIGHT_PEAK = 0.045;

const vertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/** Averages motion-blur sub-frames: each adds its colour times 1 / samples. */
const accumulateShader = /* glsl */ `
uniform sampler2D tColor;
uniform float weight;
varying vec2 vUv;
void main() {
  gl_FragColor = texture2D(tColor, vUv) * weight;
}
`;

/**
 * One pass over the finished composite. The top light is added in linear light where alpha says the
 * background shows (the stage clears alpha to 0 under the background, and each clip's alpha covers it), so it
 * falls on the backdrop and never washes out the product. Then vignette in linear light (a lens loses light
 * towards its edges), then grain in display space so it reads
 * evenly from shadows to highlights and dithers away gradient banding. The grain is a fixed tile of noise,
 * smoothed by the texture filter and shifted per frame by `grainOffset`, so it is a pure function of the
 * frame index and costs two texture reads a pixel.
 */
const finishShader = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 resolution;
uniform float light;
uniform float vignette;
uniform float vignetteInner;
uniform float grain;
uniform float grainCell;
uniform vec2 grainOffset;
uniform sampler2D tGrain;
varying vec2 vUv;

const float GRAIN_TEXELS = ${GRAIN_TEXTURE_SIZE.toFixed(1)};

void main() {
  vec4 color = texture2D(tColor, vUv);
  if (light > 0.0) {
    // A wide soft glow from just above the top edge, in frame heights so it keeps its shape at any aspect.
    float wide = resolution.x / resolution.y;
    vec2 p = vec2((vUv.x - 0.5) * wide / (0.55 + 0.35 * wide), (1.2 - vUv.y) / 0.75);
    color.rgb += vec3(0.92, 0.95, 1.0) * exp(-2.0 * dot(p, p)) * light * (1.0 - color.a);
  }
  if (vignette > 0.0) {
    // Halfway between the frame's shape and a circle, scaled so the corners sit at 1 at any aspect ratio.
    float aspect = sqrt(resolution.x / resolution.y);
    vec2 shape = vec2(aspect, 1.0 / aspect);
    float d = length((vUv - 0.5) * shape) / length(0.5 * shape);
    color.rgb *= 1.0 - vignette * smoothstep(vignetteInner, 1.2, d);
  }
  gl_FragColor = vec4(color.rgb, 1.0);
  #include <colorspace_fragment>
  if (grain > 0.0) {
    vec2 p = gl_FragCoord.xy / grainCell + grainOffset;
    float n = texture2D(tGrain, p / GRAIN_TEXELS).r + texture2D(tGrain, (p + vec2(91.3, 47.7)) / GRAIN_TEXELS).r - 1.0;
    float luma = dot(gl_FragColor.rgb, vec3(0.2126, 0.7152, 0.0722));
    gl_FragColor.rgb += n * grain * (1.0 - 0.6 * luma * luma);
  }
}
`;

const additive = {
  blending: CustomBlending,
  blendEquation: AddEquation,
  blendSrc: OneFactor,
  blendDst: OneFactor,
  depthTest: false,
  depthWrite: false,
} as const;

export type FilmLook = {
  setSize: (width: number, height: number, pixelRatio: number) => void;
  /** Marks what's drawn so far as background for the top light; call right after the background. */
  clearCoverage: () => void;
  /**
   * Draws `samples` sub-frames with `drawSample` into an offscreen linear target, averages them for motion
   * blur, then draws the frame to the canvas with the light, vignette and grain for frame `frameIndex`.
   * `jitter` tells `drawSample` to nudge its cameras by `subPixelJitter(index)`: from `JITTERED_SAMPLES`
   * sub-frames up they're drawn without multisampling, which costs more than the extra sub-frames.
   */
  render: (
    look: ResolvedLook,
    frameIndex: number,
    samples: number,
    drawSample: (index: number, target: WebGLRenderTarget, jitter: boolean) => void
  ) => void;
  dispose: () => void;
};

/** The project's finishing look: the stage creates it only once a look is on, so off costs nothing. */
export function createFilmLook(renderer: WebGLRenderer): FilmLook {
  const scene = new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples: 4 });
  // Allocated on the first motion-blurred frame; preview while playing never needs them.
  let accumulation: WebGLRenderTarget | null = null;
  let subFrame: WebGLRenderTarget | null = null;
  const size = new Vector2(1, 1);

  const accumulateMaterial = new ShaderMaterial({
    uniforms: { tColor: { value: null }, weight: { value: 1 } },
    vertexShader,
    fragmentShader: accumulateShader,
    ...additive,
  });
  const finishMaterial = new ShaderMaterial({
    uniforms: {
      tColor: { value: null },
      resolution: { value: new Vector2(1, 1) },
      light: { value: 0 },
      vignette: { value: 0 },
      vignetteInner: { value: 0.5 },
      grain: { value: 0 },
      grainCell: { value: 1 },
      grainOffset: { value: new Vector2() },
      tGrain: { value: null },
    },
    vertexShader,
    fragmentShader: finishShader,
    depthTest: false,
    depthWrite: false,
  });
  const grainTexture = new DataTexture(grainNoise(), GRAIN_TEXTURE_SIZE, GRAIN_TEXTURE_SIZE, RedFormat);
  grainTexture.wrapS = RepeatWrapping;
  grainTexture.wrapT = RepeatWrapping;
  grainTexture.magFilter = LinearFilter;
  grainTexture.minFilter = LinearFilter;
  grainTexture.generateMipmaps = false;
  grainTexture.needsUpdate = true;
  finishMaterial.uniforms.tGrain.value = grainTexture;
  const accumulateQuad = new FullScreenQuad(accumulateMaterial);
  const finishQuad = new FullScreenQuad(finishMaterial);

  return {
    setSize(width, height, pixelRatio) {
      size.set(Math.max(1, Math.round(width * pixelRatio)), Math.max(1, Math.round(height * pixelRatio)));
      scene.setSize(size.x, size.y);
      accumulation?.setSize(size.x, size.y);
      subFrame?.setSize(size.x, size.y);
      finishMaterial.uniforms.resolution.value.copy(size);
    },
    clearCoverage() {
      // Alpha only, straight to GL as three has no per-channel mask; its colour state cache is reset after.
      const gl = renderer.getContext();
      gl.colorMask(false, false, false, true);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.colorMask(true, true, true, true);
      renderer.state.buffers.color.reset();
    },
    render(look, frameIndex, samples, drawSample) {
      let source = scene;
      if (samples <= 1) {
        drawSample(0, scene, false);
      } else {
        accumulation ??= new WebGLRenderTarget(size.x, size.y, { type: HalfFloatType });
        const jitter = samples >= JITTERED_SAMPLES;
        if (jitter) subFrame ??= new WebGLRenderTarget(size.x, size.y, { type: HalfFloatType });
        const target = jitter && subFrame ? subFrame : scene;
        renderer.setRenderTarget(accumulation);
        renderer.setClearColor(0x000000, 0);
        renderer.clear();
        accumulateMaterial.uniforms.tColor.value = target.texture;
        accumulateMaterial.uniforms.weight.value = 1 / samples;
        for (let index = 0; index < samples; index++) {
          drawSample(index, target, jitter);
          renderer.setRenderTarget(accumulation);
          accumulateQuad.render(renderer);
        }
        source = accumulation;
      }

      const uniforms = finishMaterial.uniforms;
      uniforms.tColor.value = source.texture;
      uniforms.light.value = look.light * LIGHT_PEAK;
      uniforms.vignette.value = look.vignette;
      uniforms.vignetteInner.value = 0.85 - 0.7 * look.vignetteSoftness;
      uniforms.grain.value = look.grain * GRAIN_PEAK;
      uniforms.grainCell.value = Math.max(0.5, (look.grainSize * size.y) / REFERENCE_HEIGHT);
      uniforms.grainOffset.value.set(...grainOffset(frameIndex));
      renderer.setRenderTarget(null);
      finishQuad.render(renderer);
    },
    dispose() {
      scene.dispose();
      accumulation?.dispose();
      subFrame?.dispose();
      grainTexture.dispose();
      for (const material of [accumulateMaterial, finishMaterial]) material.dispose();
      for (const quad of [accumulateQuad, finishQuad]) quad.dispose();
    },
  };
}
