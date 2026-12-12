import { resolvePrevisMannequinProfile } from "@/lib/canvas/previs/previs-mannequin";
import { resolvePrevisActorColor } from "@/lib/canvas/previs/previs-scene";
import type { PrevisActorArchetype, PrevisActorProfile } from "@/types/previs";

/** Keep actors identifiable while the detailed, shared GLB mannequin is unavailable. */
export function PrevisActorSilhouette({ archetype = "adult", actorProfile, color, selected = false }: { archetype?: PrevisActorArchetype; actorProfile?: Partial<PrevisActorProfile>; color?: string; selected?: boolean }) {
    const profile = resolvePrevisMannequinProfile(archetype, actorProfile);
    const height = 1.83 * profile.height;
    const shoulder = profile.shoulderWidth;
    const headRadius = height * 0.074 * profile.headRatio;
    const torsoRadius = height * 0.095 * shoulder;
    const fill = selected ? "#ffcc00" : resolvePrevisActorColor(color);
    const emissive = selected ? "#ffaa00" : "#000000";
    const emissiveIntensity = selected ? 0.24 : 0;

    return (
        <group>
            <mesh position={[0, height * 0.9, 0]} castShadow>
                <sphereGeometry args={[headRadius, 16, 12]} />
                <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
            </mesh>
            <mesh position={[0, height * 0.8, 0]} castShadow>
                <cylinderGeometry args={[height * 0.042, height * 0.05, height * 0.08, 10]} />
                <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
            </mesh>
            <mesh position={[0, height * 0.64, 0]} castShadow>
                <capsuleGeometry args={[torsoRadius, height * 0.26 * profile.torsoRatio, 4, 10]} />
                <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
            </mesh>
            <mesh position={[0, height * 0.45, 0]} castShadow>
                <capsuleGeometry args={[height * 0.09 * shoulder, height * 0.1, 4, 10]} />
                <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
            </mesh>
            {([-1, 1] as const).map((side) => (
                <group key={side}>
                    <mesh position={[side * height * 0.205 * shoulder, height * 0.63, 0]} rotation={[0, 0, side * -0.12]} castShadow>
                        <capsuleGeometry args={[height * 0.043, height * 0.31, 4, 8]} />
                        <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
                    </mesh>
                    <mesh position={[side * height * 0.205 * shoulder, height * 0.405, 0]} castShadow>
                        <sphereGeometry args={[height * 0.048, 10, 8]} />
                        <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
                    </mesh>
                    <mesh position={[side * height * 0.082 * shoulder, height * 0.25, 0]} castShadow>
                        <capsuleGeometry args={[height * 0.052, height * 0.28, 4, 8]} />
                        <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
                    </mesh>
                    <mesh position={[side * height * 0.082 * shoulder, height * 0.035, height * 0.035]} castShadow>
                        <boxGeometry args={[height * 0.15, height * 0.06, height * 0.2]} />
                        <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
                    </mesh>
                </group>
            ))}
            {profile.accessory === "horns"
                ? ([-1, 1] as const).map((side) => (
                      <mesh key={`horn-${side}`} position={[side * headRadius * 0.58, height * 0.9 + headRadius * 0.72, 0]} rotation={[0, 0, side * -0.22]} castShadow>
                          <coneGeometry args={[height * 0.035, height * 0.13, 8]} />
                          <meshStandardMaterial color={fill} emissive={emissive} emissiveIntensity={emissiveIntensity} roughness={0.62} />
                      </mesh>
                  ))
                : null}
            {profile.accessory === "cane" ? (
                <mesh position={[-height * 0.27, height * 0.24, -height * 0.015]} castShadow>
                    <cylinderGeometry args={[height * 0.009, height * 0.012, height * 0.38, 8]} />
                    <meshStandardMaterial color="#765b3f" roughness={0.7} />
                </mesh>
            ) : null}
        </group>
    );
}
