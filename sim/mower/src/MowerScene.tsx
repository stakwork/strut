import { useRef } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { Physics, RigidBody, type RapierRigidBody } from "@react-three/rapier";
import * as THREE from "three";
import { YARD_HALF_SIZE, type MowerSim, type ObstacleBox } from "./mower-sim.js";

/**
 * Convert 2D yard pose (x right, y forward, yaw CCW from +Y) to Three.js
 * Y-up world coordinates (x right, z = -y forward).
 */
function yardToWorld(x: number, y: number): [number, number] {
  return [x, -y];
}

function ObstacleMesh({ obs }: { obs: ObstacleBox }) {
  const [wx, wz] = yardToWorld(obs.x, obs.y);
  const w = obs.halfW * 2;
  const d = obs.halfD * 2;
  const h = obs.height;

  if (obs.id === "oak-trunk") {
    return (
      <RigidBody type="fixed" position={[wx, h / 2, wz]}>
        <mesh castShadow receiveShadow>
          <cylinderGeometry args={[obs.halfW * 0.85, obs.halfW, h, 12]} />
          <meshStandardMaterial color="#5b3e26" roughness={0.95} />
        </mesh>
        <mesh position={[0, h * 0.55, 0]}>
          <sphereGeometry args={[2.1, 14, 10]} />
          <meshStandardMaterial color="#2e6b34" roughness={0.9} />
        </mesh>
      </RigidBody>
    );
  }

  const color =
    obs.kind === "tree_root"
      ? "#6d4c30"
      : obs.kind === "curb"
        ? "#9ca3af"
        : "#4a5d23";

  return (
    <RigidBody type="fixed" position={[wx, h / 2, wz]}>
      <mesh castShadow receiveShadow>
        <boxGeometry args={[w, h, d]} />
        <meshStandardMaterial color={color} roughness={0.85} />
      </mesh>
    </RigidBody>
  );
}

function YardGround() {
  const stripes = [-8, -6, -4, -2, 0, 2, 4, 6, 8];
  const s = YARD_HALF_SIZE;
  return (
    <group>
      <RigidBody type="fixed" position={[0, -0.05, 0]}>
        <mesh receiveShadow>
          <boxGeometry args={[s * 2, 0.1, s * 2]} />
          <meshStandardMaterial color="#3c8d40" roughness={0.95} />
        </mesh>
      </RigidBody>
      {stripes.map((x, idx) => (
        <mesh key={x} position={[x, 0.005, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[2, s * 2]} />
          <meshStandardMaterial color={idx % 2 === 0 ? "#439b47" : "#357f39"} roughness={0.95} />
        </mesh>
      ))}
      {/* Perimeter fence */}
      {[
        { pos: [0, 0.55, -s] as [number, number, number], size: [s * 2, 1.1, 0.18] as [number, number, number] },
        { pos: [0, 0.55, s] as [number, number, number], size: [s * 2, 1.1, 0.18] as [number, number, number] },
        { pos: [-s, 0.55, 0] as [number, number, number], size: [0.18, 1.1, s * 2] as [number, number, number] },
        { pos: [s, 0.55, 0] as [number, number, number], size: [0.18, 1.1, s * 2] as [number, number, number] },
      ].map((f, i) => (
        <RigidBody key={i} type="fixed" position={f.pos}>
          <mesh>
            <boxGeometry args={f.size} />
            <meshStandardMaterial color="#8d6e63" roughness={0.9} />
          </mesh>
        </RigidBody>
      ))}
    </group>
  );
}

function MowerRig({ sim }: { sim: MowerSim }) {
  const { camera } = useThree();
  const bodyRef = useRef<RapierRigidBody>(null);
  const lookTarget = useRef(new THREE.Vector3());

  useFrame((_state, delta) => {
    sim.step(Math.min(delta, 0.1));
    const pose = sim.getPose();
    const [wx, wz] = yardToWorld(pose.x, pose.y);

    if (bodyRef.current) {
      bodyRef.current.setNextKinematicTranslation({ x: wx, y: 0.18, z: wz });
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), pose.yaw);
      bodyRef.current.setNextKinematicRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
    }

    // Forward direction in Three.js world: (-sin(yaw), 0, -cos(yaw))
    const fwdX = -Math.sin(pose.yaw);
    const fwdZ = -Math.cos(pose.yaw);
    // POV camera mounted near front top of mower chassis
    camera.position.set(wx + fwdX * 0.12, 0.48, wz + fwdZ * 0.12);
    lookTarget.current.set(wx + fwdX * 4.0, 0.25, wz + fwdZ * 4.0);
    camera.lookAt(lookTarget.current);
  });

  const start = sim.getPose();
  const [sx, sz] = yardToWorld(start.x, start.y);

  return (
    <RigidBody ref={bodyRef} type="kinematicPosition" position={[sx, 0.18, sz]}>
      {/* Mower chassis hood visible at the bottom of the POV camera */}
      <mesh position={[0, 0, -0.34]}>
        <boxGeometry args={[0.56, 0.22, 0.52]} />
        <meshStandardMaterial color="#f97316" roughness={0.4} metalness={0.2} />
      </mesh>
      {/* Front bumper bar */}
      <mesh position={[0, -0.05, -0.62]}>
        <boxGeometry args={[0.6, 0.08, 0.08]} />
        <meshStandardMaterial color="#1f2937" roughness={0.6} />
      </mesh>
    </RigidBody>
  );
}

export function MowerScene({ sim }: { sim: MowerSim }) {
  const [jx, jz] = yardToWorld(sim.scenario.jamZone.x, sim.scenario.jamZone.y);
  return (
    <>
      <color attach="background" args={["#87ceeb"]} />
      <fog attach="fog" args={["#a5d8f3", 12, 28]} />
      <ambientLight intensity={0.75} />
      <directionalLight position={[8, 14, 6]} intensity={1.1} />
      <Physics gravity={[0, -9.81, 0]}>
        <YardGround />
        {sim.scenario.obstacles.map((obs) => (
          <ObstacleMesh key={obs.id} obs={obs} />
        ))}
        {/* Subtle ring marking the jam clearance boundary */}
        <mesh position={[jx, 0.02, jz]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[sim.scenario.jamZone.radius - 0.06, sim.scenario.jamZone.radius, 36]} />
          <meshBasicMaterial color="#fbbf24" transparent opacity={0.55} />
        </mesh>
        <MowerRig sim={sim} />
      </Physics>
    </>
  );
}
