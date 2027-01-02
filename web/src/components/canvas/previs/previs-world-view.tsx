import { useFrame, useThree } from "@react-three/fiber";
import { Sky } from "@react-three/drei";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, FogExp2, MeshStandardMaterial, Object3D, RingGeometry, Sphere, Vector3, type DirectionalLight, type Group } from "three";

import { previsRandom } from "@/lib/canvas/previs/previs-prop-kit";
import { PREVIS_RENDER_PROFILES, registerPrevisCaptureEnvironment, type PrevisRenderQuality } from "@/lib/canvas/previs/previs-render-quality";
import { resolvePrevisGroundColors, resolvePrevisWorldLighting } from "@/lib/canvas/previs/previs-world";
import type { PrevisRenderMode, PrevisWorld } from "@/types/previs";

const SKY_DISTANCE = 9000;

/** 机位高度 → 雾浓度系数：40m 以下不变，越高越淡，最低保留 15% 让远山仍然消失在天际。 */
export function previsFogAltitudeFactor(height: number) {
    return Math.max(0.15, Math.min(1, Math.pow(40 / Math.max(40, height), 0.85)));
}

/** 天空、降水只进成片，不进深度/法线/骨骼控制图（会被 overrideMaterial 画成实体）。 */
const DATA_PASS_EXCLUDE = { previsDataPassExclude: true } as const;

export function PrevisWorldView({ world, renderMode, renderQuality, playhead }: { world: PrevisWorld; renderMode: PrevisRenderMode; renderQuality: PrevisRenderQuality; playhead: number }) {
    const lighting = useMemo(() => resolvePrevisWorldLighting(world), [world]);
    const ground = useMemo(() => resolvePrevisGroundColors(world), [world]);
    const { scene, invalidate } = useThree();
    const dataMode = renderMode === "depth" || renderMode === "normal" || renderMode === "pose";

    useLayoutEffect(() => {
        scene.fog = new FogExp2(lighting.fogColor.clone(), lighting.fogDensity);
        invalidate();
        return () => {
            scene.fog = null;
        };
    }, [invalidate, lighting.fogColor, lighting.fogDensity, scene]);

    const weatherRef = useRef<Group>(null);
    const precipitation = useMemo(() => createPrevisPrecipitation(world.weather), [world.weather]);
    useEffect(() => () => precipitation?.geometry.dispose(), [precipitation]);
    useLayoutEffect(() => {
        if (!precipitation) weatherRef.current?.position.set(0, 0, 0);
    }, [precipitation]);
    useLayoutEffect(() => {
        if (precipitation && !dataMode) invalidate();
    }, [dataMode, invalidate, playhead, precipitation]);

    useFrame(({ camera }) => {
        if (scene.fog instanceof FogExp2) scene.fog.density = lighting.fogDensity * previsFogAltitudeFactor(camera.position.y);
        if (precipitation && !dataMode && weatherRef.current) {
            weatherRef.current.position.set(camera.position.x, 0, camera.position.z);
            precipitation.sample(playhead);
        }
    });

    const shadowExtent = Math.min(world.groundSize / 2, 170);
    const shadowSize = PREVIS_RENDER_PROFILES[renderQuality].sunShadowSize;
    const sunRef = useRef<DirectionalLight>(null);
    const [sunTarget] = useState(() => new Object3D());
    useLayoutEffect(() => {
        scene.add(sunTarget);
        return () => {
            scene.remove(sunTarget);
        };
    }, [scene, sunTarget]);

    useLayoutEffect(() => {
        const sun = sunRef.current;
        const weather = weatherRef.current;
        if (!sun || !weather) return;
        sun.shadow.camera.updateProjectionMatrix();
        // 小尺寸预览不改变成片阴影。录制期间复用高清贴图，停止捕捉后及时释放。
        let captureShadow: DirectionalLight["shadow"] | undefined;
        let releaseTimer: number | undefined;
        const releaseShadow = () => {
            captureShadow?.dispose();
            captureShadow = undefined;
        };
        const unregister = registerPrevisCaptureEnvironment(scene, (renderer, camera, time) => {
            const previewShadow = sun.shadow;
            const size = Math.min(PREVIS_RENDER_PROFILES.full.sunShadowSize, renderer.capabilities.maxTextureSize);
            if (previewShadow.mapSize.x < size && renderer.shadowMap.enabled) {
                window.clearTimeout(releaseTimer);
                captureShadow ??= previewShadow.clone();
                captureShadow.mapSize.set(size, size);
                sun.shadow = captureShadow;
            }
            const fog = scene.fog instanceof FogExp2 ? scene.fog : null;
            const density = fog?.density ?? 0;
            if (fog) fog.density = lighting.fogDensity * previsFogAltitudeFactor(camera.position.y);
            const visible = weather.visible;
            const { x, z } = weather.position;
            weather.visible = true;
            if (precipitation) {
                weather.position.set(camera.position.x, 0, camera.position.z);
                precipitation.sample(time);
            }
            return () => {
                if (sun.shadow !== previewShadow) {
                    sun.shadow = previewShadow;
                    releaseTimer = window.setTimeout(releaseShadow, 2000);
                }
                if (fog) fog.density = density;
                weather.visible = visible;
                // 预览下一帧会按其当前播放头重新采样，捕捉期间不必每帧往返计算两次。
                weather.position.set(x, 0, z);
            };
        });
        return () => {
            unregister();
            window.clearTimeout(releaseTimer);
            releaseShadow();
        };
    }, [lighting.fogDensity, precipitation, scene, shadowExtent, shadowSize]);
    const sunPosition = lighting.sunDirection.clone().multiplyScalar(700);

    return (
        <>
            <group ref={weatherRef} visible={!dataMode} userData={DATA_PASS_EXCLUDE}>
                {lighting.physicalSky ? <Sky distance={SKY_DISTANCE} sunPosition={lighting.sunDirection.toArray()} turbidity={lighting.turbidity} rayleigh={lighting.rayleigh} mieCoefficient={0.004} mieDirectionalG={0.82} /> : null}
                {precipitation ? (
                    precipitation.snow ? (
                        <points geometry={precipitation.geometry}>
                            <pointsMaterial color="#ffffff" size={0.16} sizeAttenuation transparent opacity={0.92} depthWrite={false} fog />
                        </points>
                    ) : (
                        <lineSegments geometry={precipitation.geometry}>
                            <lineBasicMaterial color="#c4ced8" transparent opacity={precipitation.heavy ? 0.55 : 0.42} depthWrite={false} fog />
                        </lineSegments>
                    )
                ) : null}
            </group>
            <hemisphereLight args={[lighting.skyColor, lighting.groundColor, lighting.hemisphereIntensity]} />
            <directionalLight
                key={shadowSize}
                ref={sunRef}
                target={sunTarget}
                position={sunPosition.toArray()}
                color={lighting.sunColor}
                intensity={lighting.sunIntensity}
                castShadow
                shadow-mapSize={[shadowSize, shadowSize]}
                shadow-bias={-0.0004}
                shadow-normalBias={0.04}
                shadow-camera-near={1}
                shadow-camera-far={1600}
                shadow-camera-left={-shadowExtent}
                shadow-camera-right={shadowExtent}
                shadow-camera-top={shadowExtent}
                shadow-camera-bottom={-shadowExtent}
            />
            {/* 地面压在铺装之下 5cm，并做深度偏移：远看时街道、广场不会与地面互相穿插闪烁。 */}
            <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.05, 0]} receiveShadow>
                <planeGeometry args={[world.groundSize, world.groundSize]} />
                <meshStandardMaterial color={ground.near} roughness={0.96} polygonOffset polygonOffsetFactor={2} polygonOffsetUnits={4} />
            </mesh>
            {world.horizon ? <PrevisHorizon size={world.groundSize} color={ground.far} water={ground.water} /> : null}
        </>
    );
}

/** 地面之外的一圈远山（或水面）：越远越高，配合指数雾自然消失在天际。 */
function PrevisHorizon({ size, color, water }: { size: number; color: Color; water: boolean }) {
    const geometry = useMemo(() => {
        const inner = size / 2 - 2;
        const outer = size * 2.6;
        const ring = new RingGeometry(inner, outer, 160, 10);
        if (!water) {
            const random = previsRandom(Math.round(size));
            const phases = Array.from({ length: 5 }, () => random() * Math.PI * 2);
            const position = ring.getAttribute("position") as BufferAttribute;
            const point = new Vector3();
            for (let index = 0; index < position.count; index++) {
                point.fromBufferAttribute(position, index);
                const radius = Math.hypot(point.x, point.y);
                const angle = Math.atan2(point.y, point.x);
                const t = Math.max(0, (radius - inner) / (outer - inner));
                const ridge = 0.55 + 0.25 * Math.sin(angle * 3 + phases[0]) + 0.15 * Math.sin(angle * 7 + phases[1]) + 0.08 * Math.sin(angle * 17 + phases[2]) + 0.05 * Math.sin(angle * 31 + phases[3]);
                const height = Math.pow(Math.min(1, t * 1.6), 1.4) * ridge * size * 0.16 * (0.8 + 0.2 * Math.sin(radius * 0.01 + phases[4]));
                position.setZ(index, height);
            }
            ring.computeVertexNormals();
        }
        return ring;
    }, [size, water]);
    useEffect(() => () => geometry.dispose(), [geometry]);
    const material = useMemo(() => new MeshStandardMaterial({ color, roughness: water ? 0.2 : 1, metalness: water ? 0.15 : 0, flatShading: !water, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 8 }), [color, water]);
    useEffect(() => () => material.dispose(), [material]);
    return <mesh geometry={geometry} material={material} rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.08, 0]} receiveShadow />;
}

const PRECIP_BOX = { width: 180, height: 70 };

/**
 * 粒子坐标相对相机水平位置。拖动相机只平移整组，时间变化时才重写顶点。
 * 播放头停止时不额外唤醒视口，录制、拖动时间轴与第二屏从同一初始种子采样。
 */
function createPrevisPrecipitation(weather: PrevisWorld["weather"]) {
    if (weather !== "rain" && weather !== "snow" && weather !== "storm") return null;
    const snow = weather === "snow";
    const heavy = weather === "storm";
    const count = snow || heavy ? 9000 : 6000;
    const speed = snow ? 1.6 : heavy ? 26 : 18;
    const random = previsRandom(snow ? 7 : 11);
    const seeds = Float32Array.from({ length: count * 4 }, () => random());
    const geometry = new BufferGeometry();
    const attribute = new BufferAttribute(new Float32Array(count * (snow ? 3 : 6)), 3).setUsage(DynamicDrawUsage);
    geometry.setAttribute("position", attribute);
    // 水平半径包含雪花漂移和雨线端点，垂直留出雨线长度。
    geometry.boundingSphere = new Sphere(new Vector3(0, PRECIP_BOX.height / 2, 0), Math.hypot(PRECIP_BOX.width / 2 + 1, PRECIP_BOX.width / 2 + 1, PRECIP_BOX.height / 2 + 2));
    let sampledTime = NaN;
    function sample(time: number) {
        if (time === sampledTime) return;
        for (let index = 0; index < count; index++) {
            const base = index * 4;
            const x = (seeds[base] - 0.5) * PRECIP_BOX.width;
            const z = (seeds[base + 1] - 0.5) * PRECIP_BOX.width;
            const fall = (seeds[base + 2] * PRECIP_BOX.height + time * speed * (0.7 + seeds[base + 3] * 0.6)) % PRECIP_BOX.height;
            const y = PRECIP_BOX.height - fall;
            if (snow) {
                const drift = Math.sin(time * 0.8 + seeds[base] * 40) * 0.6;
                attribute.setXYZ(index, x + drift, y, z + Math.cos(time * 0.6 + seeds[base + 1] * 40) * 0.6);
            } else {
                attribute.setXYZ(index * 2, x, y, z);
                attribute.setXYZ(index * 2 + 1, x + 0.12, y - (heavy ? 1.1 : 0.8), z + 0.05);
            }
        }
        attribute.needsUpdate = true;
        sampledTime = time;
    }
    return { geometry, sample, snow, heavy };
}
