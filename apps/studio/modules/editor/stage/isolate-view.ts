import type { IsolateFrame, IsolatePlane } from "@coss/vaunt-engine/stage/isolate";
import { Matrix4, Mesh, type PlaneGeometry, ShaderMaterial, type Texture, Vector2 } from "three";
import { createDeviceMaterial } from "./device-material";

/**
 * An isolated element draws in its own pass after the composite and its depth of field, so it stays sharp
 * whatever the backdrop's focus; this layer keeps it (and the cursor riding on it) out of the composite.
 */
export const ISOLATE_LAYER = 2;

/** Shadow under the lifted element: its softness and drop grow with the lift, in plane heights. */
const SHADOW_SOFTNESS = 0.12;
const SHADOW_DROP = 0.06;
/** Just behind the element, so the shadow never pokes through it. */
const SHADOW_GAP = 0.002;

const shadowVertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/** A wide soft key shadow dropped below the element, and a tight contact shade around it. */
const shadowFragmentShader = /* glsl */ `
uniform vec2 quadSize;
uniform vec2 size;
uniform float radius;
uniform float softness;
uniform float drop;
uniform float opacity;
varying vec2 vUv;

float roundedRectDistance(vec2 point, vec2 halfSize, float cornerRadius) {
  vec2 q = abs(point) - halfSize + cornerRadius;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cornerRadius;
}

void main() {
  vec2 point = (vUv - 0.5) * quadSize;
  float key = roundedRectDistance(point + vec2(0.0, drop), size * 0.5, radius);
  float contact = roundedRectDistance(point, size * 0.5, radius);
  float keyAlpha = 1.0 - smoothstep(-softness * 0.6, softness, key);
  float contactAlpha = 1.0 - smoothstep(0.0, softness * 0.25, contact);
  float alpha = (keyAlpha * 0.75 + contactAlpha * 0.35) * opacity;
  if (alpha <= 0.002) discard;
  gl_FragColor = vec4(0.0, 0.0, 0.0, min(1.0, alpha));
  #include <colorspace_fragment>
}
`;

function createShadowMaterial() {
  const uniforms = {
    quadSize: { value: new Vector2(1, 1) },
    size: { value: new Vector2(1, 1) },
    radius: { value: 0 },
    softness: { value: 0.01 },
    drop: { value: 0 },
    opacity: { value: 0 },
  };
  const material = new ShaderMaterial({
    uniforms,
    vertexShader: shadowVertexShader,
    fragmentShader: shadowFragmentShader,
    transparent: true,
    depthWrite: false,
  });
  return Object.assign(material, { uniforms });
}

export type IsolateDraw = {
  frame: IsolateFrame;
  plane: IsolatePlane;
  texture: Texture;
  decodeSrgb: boolean;
  opacity: number;
  blur: number;
  theme: "light" | "dark";
};

export type IsolateView = {
  meshes: Mesh[];
  /**
   * Places the element on the device whose unit plane `device` maps into the world (before it recedes); null
   * hides it. Returns the matrix that carries points of the device's unit plane onto the lifted element, for the
   * cursor to ride along, or null when hidden.
   */
  update: (
    device: Matrix4,
    deviceSize: { width: number; height: number },
    draw: IsolateDraw | null
  ) => Matrix4 | null;
  dispose: () => void;
};

export function createIsolateView({ geometry }: { geometry: PlaneGeometry }): IsolateView {
  const planeMaterial = createDeviceMaterial();
  const plane = new Mesh(geometry, planeMaterial);
  const shadowMaterial = createShadowMaterial();
  const shadow = new Mesh(geometry, shadowMaterial);
  for (const [index, mesh] of [shadow, plane].entries()) {
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = index;
    mesh.layers.set(ISOLATE_LAYER);
    mesh.visible = false;
  }
  const local = new Matrix4();
  const carry = new Matrix4();
  const step = new Matrix4();

  return {
    meshes: [shadow, plane],
    update(device, deviceSize, draw) {
      if (!draw) {
        plane.visible = false;
        shadow.visible = false;
        return null;
      }
      const { frame, plane: placed } = draw;
      const [centreX, centreY] = placed.centre;
      const [width, height] = placed.size;
      // The device's matrix scales its unit plane to world size, so the element's offsets divide back out.
      const unitX = centreX / deviceSize.width;
      const unitY = centreY / deviceSize.height;
      local
        .makeScale(width / deviceSize.width, height / deviceSize.height, 1)
        .setPosition(unitX, unitY, placed.lift);
      plane.matrix.multiplyMatrices(device, local);
      plane.matrixWorldNeedsUpdate = true;
      plane.visible = true;

      const uniforms = planeMaterial.uniforms;
      uniforms.map.value = draw.texture;
      uniforms.decodeSrgb.value = draw.decodeSrgb;
      uniforms.size.value.set(width, height);
      uniforms.radius.value = Math.min(placed.radius, width / 2, height / 2);
      uniforms.opacity.value = draw.opacity;
      uniforms.blur.value = draw.blur;
      const { uv } = frame.crop;
      uniforms.uvRect.value.set(uv.x, uv.y, uv.width, uv.height);

      const softness = SHADOW_SOFTNESS * height * (0.4 + 0.6 * frame.amount);
      const drop = SHADOW_DROP * height * frame.amount;
      const margin = softness * 2 + drop;
      const quadWidth = width + margin * 2;
      const quadHeight = height + margin * 2;
      local
        .makeScale(quadWidth / deviceSize.width, quadHeight / deviceSize.height, 1)
        .setPosition(unitX, unitY, placed.lift - SHADOW_GAP);
      shadow.matrix.multiplyMatrices(device, local);
      shadow.matrixWorldNeedsUpdate = true;
      shadow.visible = true;
      const shade = shadowMaterial.uniforms;
      shade.quadSize.value.set(quadWidth, quadHeight);
      shade.size.value.set(width, height);
      shade.radius.value = uniforms.radius.value;
      shade.softness.value = Math.max(1e-4, softness);
      shade.drop.value = drop;
      shade.opacity.value = draw.opacity * frame.amount * (draw.theme === "dark" ? 0.85 : 0.5);

      // Unit-plane points scale about the element's centre and lift with it: device · T(c, lift) · S(k) · T(−c).
      carry.copy(device).multiply(local.makeTranslation(unitX, unitY, placed.lift));
      carry.multiply(step.makeScale(frame.scale, frame.scale, 1));
      carry.multiply(step.makeTranslation(-unitX, -unitY, 0));
      return carry;
    },
    dispose() {
      planeMaterial.dispose();
      shadowMaterial.dispose();
    },
  };
}
