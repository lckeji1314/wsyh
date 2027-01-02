import { DepthTexture, HalfFloatType, ShaderMaterial, Vector2, WebGLRenderTarget, type PerspectiveCamera, type WebGLRenderer } from "three";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";
import type { PrevisViewFraming } from "./previs-view-modes";

type Lens = NonNullable<PrevisViewFraming["lens"]>;

/** 薄透镜弥散圈半径（像素）的比例项，实际半径还要乘以 abs(1 - 对焦距离 / 物距)。 */
export function previsBlurScale(lens: Lens, width: number) {
    const { focalLength: f, focusDistance, aperture, gateWidth } = lens;
    const focusMm = focusDistance * 1000;
    if (![f, focusMm, aperture, gateWidth, width].every((v) => Number.isFinite(v) && v > 0) || focusMm <= f) return 0;
    return (f * f * width) / (2 * aperture * (focusMm - f) * gateWidth);
}

/** 只在彩色 CAM 和成片显式开启时申请额外附件。数据通道和控制图不经过该通道。 */
export class PrevisDepthOfField {
    private blur?: { target: WebGLRenderTarget; quad: FullScreenQuad; material: ShaderMaterial };

    prepare(gl: WebGLRenderer, source: WebGLRenderTarget, lens?: Lens) {
        if (!lens?.depthOfField || !previsBlurScale(lens, source.width) || !gl.capabilities.isWebGL2 || !gl.extensions.has("EXT_color_buffer_float")) return false;
        if (!source.depthTexture) {
            // 同一台监看相机可能在开关景深前已渲染过，重建其 framebuffer。
            source.dispose();
            source.depthTexture = new DepthTexture(source.width, source.height);
        }
        return true;
    }

    apply(gl: WebGLRenderer, source: WebGLRenderTarget, camera: PerspectiveCamera, lens?: Lens, frameWidth = source.width): WebGLRenderTarget {
        if (!lens || !source.depthTexture) return source;
        const { target, quad, material } = (this.blur ??= createBlur());
        const { width, height } = source;
        target.setSize(width, height);
        const uniforms = material.uniforms;
        uniforms.sourceColor.value = source.texture;
        uniforms.depthMap.value = source.depthTexture;
        uniforms.inverseSize.value.set(1 / width, 1 / height);
        uniforms.clip.value.set(camera.near, camera.far);
        uniforms.focus.value = lens.focusDistance;
        uniforms.scale.value = previsBlurScale(lens, frameWidth);
        gl.setRenderTarget(target);
        quad.render(gl);
        return target;
    }

    dispose() {
        this.blur?.target.dispose();
        this.blur?.quad.dispose();
        this.blur?.material.dispose();
        this.blur = undefined;
    }
}

function createBlur() {
    const target = new WebGLRenderTarget(2, 2, { type: HalfFloatType, depthBuffer: false });
    const material = new ShaderMaterial({
        depthWrite: false,
        depthTest: false,
        toneMapped: false,
        uniforms: {
            sourceColor: { value: null },
            depthMap: { value: null },
            inverseSize: { value: new Vector2() },
            clip: { value: new Vector2() },
            focus: { value: 1 },
            scale: { value: 0 },
        },
        vertexShader: `
            varying vec2 vUv;
            void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
        `,
        fragmentShader: `
            uniform sampler2D sourceColor, depthMap;
            uniform vec2 inverseSize, clip;
            uniform float focus, scale;
            varying vec2 vUv;
            float distanceAt(vec2 p) {
                float d = texture2D(depthMap, p).x;
                return clip.x * clip.y / (clip.y - d * (clip.y - clip.x));
            }
            void main(){
                float center = distanceAt(vUv);
                vec4 sum = texture2D(sourceColor, vUv);
                float radius = min(12.0, scale * abs(1.0 - focus / center));
                if (radius < 0.5) { gl_FragColor = sum; return; }
                float total = 1.0;
                // 黄金角圆盘采样。减少近景人物边缘向远处背景的串色。
                vec2 direction = vec2(1.0, 0.0);
                for(int i = 0; i < 16; i++) {
                    direction = mat2(-0.73737,0.67549,-0.67549,-0.73737) * direction;
                    vec2 p = vUv + direction * inverseSize * radius * sqrt((float(i) + 0.5) / 16.0);
                    float depth = distanceAt(p);
                    float weight = smoothstep(0.85, 1.0, depth / center);
                    sum += weight * texture2D(sourceColor, p);
                    total += weight;
                }
                gl_FragColor = sum / total;
            }
        `,
    });
    return { target, material, quad: new FullScreenQuad(material) };
}
