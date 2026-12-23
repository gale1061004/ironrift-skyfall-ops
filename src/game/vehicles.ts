import * as THREE from 'three'
import { RAPIER, type Physics } from '../engine/physics'
import { wornPaint } from './robot'

/**
 * Drivable military vehicles for the open warzone: an off-road buggy, a gun jeep and a heavy truck.
 * Each vehicle is a procedural model (body, cab, wheels, roll cage / cargo bed / turret ring) with a
 * kinematic arcade drive model: throttle/brake/reverse on W/S, steering on A/D, handbrake on Space.
 * The player presses E to get in/out; while driving, the camera sits behind the vehicle and the
 * player capsule rides along. Vehicles collide with the world through a single Rapier cuboid and
 * sample terrain height so they hug slopes.
 */
export type VehicleKind = 'buggy' | 'jeep' | 'truck'

/** AI-generated car body key per drivable kind (loaded via the stage stream; procedural mesh is the fallback). */
export type CarBodyKey = 'sedan' | 'suv' | 'truck'
export const CAR_BODY_KEY: Record<VehicleKind, CarBodyKey> = { buggy: 'sedan', jeep: 'suv', truck: 'truck' }
const CAR_BODY = CAR_BODY_KEY
/** Real-world length (m) each generated body is scaled to; generated GLBs arrive normalized to length 1 along +X. */
const CAR_LENGTH: Record<VehicleKind, number> = { buggy: 5.4, jeep: 4.9, truck: 7.2 }
/** Half-extents (m) for the single physics cuboid per kind. */
const CAR_EXT: Record<VehicleKind, [number, number, number]> = {
  buggy: [1.0, 0.8, 2.7],
  jeep: [1.05, 1.05, 2.45],
  truck: [1.25, 1.55, 3.6],
}

export const VEHICLE_STATS: Record<VehicleKind, { name: string; maxSpeed: number; accel: number; turn: number; health: number }> = {
  buggy: { name: '돌격 버기', maxSpeed: 34, accel: 22, turn: 2.4, health: 260 },
  jeep: { name: '군용 지프', maxSpeed: 26, accel: 17, turn: 1.9, health: 420 },
  truck: { name: '중형 트럭', maxSpeed: 19, accel: 11, turn: 1.3, health: 800 },
}

const WHEEL_R = 0.42

function paint(color: string, rough = 0.55): THREE.MeshStandardMaterial {
  return wornPaint(color, { chip: 0.35, grime: 0.45, scale: 14 }, { metalness: 0.25, roughness: rough })
}

function wheelMesh(): THREE.Group {
  const g = new THREE.Group()
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(WHEEL_R, WHEEL_R, 0.3, 14), new THREE.MeshStandardMaterial({ color: '#17181a', roughness: 0.95 }))
  tire.rotation.z = Math.PI / 2
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.32, 10), paint('#5a5e52', 0.4))
  hub.rotation.z = Math.PI / 2
  g.add(tire, hub)
  g.traverse(o => (o.castShadow = true))
  return g
}

export function buildVehicleMesh(kind: VehicleKind): { root: THREE.Group; wheels: THREE.Group[]; turret?: THREE.Group } {
  const root = new THREE.Group()
  const wheels: THREE.Group[] = []
  const olive = kind === 'truck' ? paint('#4d5540') : kind === 'buggy' ? paint('#6b5a33') : paint('#55603f')
  const dark = paint('#2b2e2a', 0.7)
  const glass = new THREE.MeshStandardMaterial({ color: '#1c2b33', roughness: 0.15, metalness: 0.6, envMapIntensity: 1.2 })

  const addWheel = (x: number, z: number) => {
    const w = wheelMesh()
    w.position.set(x, WHEEL_R, z)
    root.add(w)
    wheels.push(w)
  }

  if (kind === 'buggy') {
    // Low open-frame racer: nose wedge, roll cage, rear engine block, spare wheel.
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.5, 3.4), olive)
    body.position.y = 0.62
    const nose = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.34, 0.9), olive)
    nose.position.set(0, 0.5, -1.95)
    nose.rotation.x = 0.22
    const engine = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.62, 0.9), dark)
    engine.position.set(0, 0.78, 1.45)
    const seat = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.5, 0.8), dark)
    seat.position.set(0, 0.72, 0.35)
    const cageMat = dark
    const cageBars: [number, number, number, number, number, number][] = [
      [-0.72, 1.25, -0.5, 0.07, 1.15, 0.07], [0.72, 1.25, -0.5, 0.07, 1.15, 0.07],
      [-0.72, 1.25, 0.95, 0.07, 1.15, 0.07], [0.72, 1.25, 0.95, 0.07, 1.15, 0.07],
      [0, 1.82, 0.22, 1.55, 0.08, 1.6],
    ]
    root.add(body, nose, engine, seat)
    for (const [x, y, z, w, h, d] of cageBars) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), cageMat)
      bar.position.set(x, y, z)
      root.add(bar)
    }
    const spare = wheelMesh()
    spare.position.set(0, 1.0, 2.0)
    spare.rotation.x = Math.PI / 2.4
    root.add(spare)
    const lightBar = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.12, 0.12), new THREE.MeshBasicMaterial({ color: new THREE.Color(3, 2.7, 1.9), toneMapped: false }))
    lightBar.position.set(0, 1.78, -0.45)
    root.add(lightBar)
    addWheel(-0.92, -1.25)
    addWheel(0.92, -1.25)
    addWheel(-0.92, 1.3)
    addWheel(0.92, 1.3)
  } else if (kind === 'jeep') {
    // Boxy gun jeep: hood, cab with glass, rear turret ring + pintle gun, jerry cans.
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.85, 0.72, 4.3), olive)
    body.position.y = 0.78
    const hood = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.3, 1.1), olive)
    hood.position.set(0, 1.22, -1.6)
    const cab = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.85, 1.7), olive)
    cab.position.set(0, 1.5, -0.35)
    const glassMesh = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.55, 1.5), glass)
    glassMesh.position.set(0, 1.72, -0.35)
    const bed = new THREE.Mesh(new THREE.BoxGeometry(1.85, 0.55, 1.5), dark)
    bed.position.set(0, 1.1, 1.35)
    const turret = new THREE.Group()
    turret.position.set(0, 1.42, 1.35)
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.62, 0.3, 14), dark)
    const gun = new THREE.Group()
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 1.5, 8), dark)
    barrel.rotation.x = Math.PI / 2
    barrel.position.z = -0.85
    const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.26, 0.6), dark)
    gun.add(barrel, receiver)
    gun.position.y = 0.35
    turret.add(ring, gun)
    const can = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.5, 0.16), paint('#7a6a3a'))
    can.position.set(-1.0, 0.95, 1.9)
    const can2 = can.clone()
    can2.position.x = 1.0
    const bumper = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.18, 0.18), dark)
    bumper.position.set(0, 0.55, -2.25)
    root.add(body, hood, cab, glassMesh, bed, turret, can, can2, bumper)
    addWheel(-0.98, -1.5)
    addWheel(0.98, -1.5)
    addWheel(-0.98, 1.55)
    addWheel(0.98, 1.55)
    return { root, wheels, turret }
  } else {
    // Heavy 6-wheel truck: cab + long cargo bed with canvas cover hoops.
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.5, 6.4), dark)
    chassis.position.y = 0.85
    const cab = new THREE.Mesh(new THREE.BoxGeometry(2.1, 1.5, 1.8), olive)
    cab.position.set(0, 1.85, -2.2)
    const glassMesh = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.7, 0.12), glass)
    glassMesh.position.set(0, 2.25, -3.12)
    const hood = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.9, 1.1), olive)
    hood.position.set(0, 1.35, -3.4)
    const bed = new THREE.Mesh(new THREE.BoxGeometry(2.25, 0.8, 3.6), olive)
    bed.position.set(0, 1.35, 1.2)
    const canvasMat = paint('#5d6148', 0.9)
    const cover = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 1.15, 3.5, 14, 1, false, 0, Math.PI), canvasMat)
    cover.rotation.z = Math.PI / 2
    cover.rotation.y = Math.PI / 2
    cover.position.set(0, 1.75, 1.2)
    cover.scale.set(1, 1, 0.75)
    const bumper = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.25, 0.2), dark)
    bumper.position.set(0, 0.7, -4.05)
    root.add(chassis, cab, glassMesh, hood, bed, cover, bumper)
    addWheel(-1.08, -2.9)
    addWheel(1.08, -2.9)
    addWheel(-1.08, 1.1)
    addWheel(1.08, 1.1)
    addWheel(-1.08, 2.5)
    addWheel(1.08, 2.5)
  }
  root.traverse(o => {
    o.castShadow = true
    o.receiveShadow = true
  })
  return { root, wheels }
}

export type VehicleInput = { throttle: number; steer: number; handbrake: boolean }

export class Vehicle {
  readonly kind: VehicleKind
  readonly root: THREE.Group
  private readonly wheels: THREE.Group[]
  private turret?: THREE.Group
  readonly collider: RAPIER.Collider
  readonly body: RAPIER.RigidBody
  readonly pos = new THREE.Vector3()
  yaw = 0
  pitch = 0
  roll = 0
  speed = 0
  steerVis = 0
  health: number
  maxHealth: number
  driverId = -1 // -1 = none, 0 = local player, >0 = bot id
  occupied = false
  private wheelSpin = 0
  private readonly halfExtents: [number, number, number]

  constructor(kind: VehicleKind, physics: Physics, at: THREE.Vector3, yaw: number) {
    this.kind = kind
    // Prefer the AI-generated real-car body when it has streamed in; the procedural mesh is the fallback.
    const src = Vehicle.carBodies?.[CAR_BODY[kind]]
    const built: { root: THREE.Group; wheels: THREE.Group[]; turret?: THREE.Group } = src ? Vehicle.buildGeneratedBody(src, kind) : buildVehicleMesh(kind)
    this.root = built.root
    this.wheels = built.wheels
    this.turret = built.turret
    this.maxHealth = VEHICLE_STATS[kind].health
    this.health = this.maxHealth
    this.yaw = yaw
    this.pos.copy(at)
    this.halfExtents = CAR_EXT[kind]
    const [hx, hy, hz] = this.halfExtents
    this.body = physics.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(at.x, at.y + hy + 0.1, at.z))
    this.collider = physics.world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz), this.body)
    this.root.position.copy(at)
    this.root.rotation.y = yaw
  }

  /** Generated car bodies registered by the game once the stage stream delivers them. */
  static carBodies: Partial<Record<CarBodyKey, THREE.Object3D>> | null = null

  /** Swap the current (procedural) visuals for a generated car body once it streams in. */
  applyGeneratedBody(src: THREE.Object3D): void {
    const built = Vehicle.buildGeneratedBody(src, this.kind)
    while (this.root.children.length) this.root.remove(this.root.children[0])
    this.root.add(built.root)
    this.wheels.length = 0
    this.turret = undefined
  }

  /**
   * Wrap a generated GLB body for the drive model. Generated cars arrive normalized to length 1
   * along +X (front toward +X, wheels baked into the mesh), so the wrapper rotates them to the
   * game's -Z-forward convention, scales to real-world length, grounds the lowest point at y=0,
   * and returns no separate wheel groups (wheels are part of the body; spin is not animated).
   */
  private static buildGeneratedBody(src: THREE.Object3D, kind: VehicleKind): { root: THREE.Group; wheels: THREE.Group[] } {
    const clone = src.clone(true)
    clone.traverse(o => {
      const m = o as THREE.Mesh
      if (!m.isMesh) return
      m.castShadow = true
      m.receiveShadow = true
      m.frustumCulled = false
    })
    const holder = new THREE.Group()
    holder.add(clone)
    const bb = new THREE.Box3().setFromObject(holder)
    const size = bb.getSize(new THREE.Vector3())
    const s = CAR_LENGTH[kind] / Math.max(0.001, size.x)
    clone.scale.setScalar(s)
    // Rotate the holder (generated front faces +X; the drive model faces -Z: rotating +90° about Y
    // maps +X to -Z), then offset the holder so the body is centred on the origin and rests on y=0.
    // The offset must live on the holder, not the clone: clone.position is pre-rotation, so writing
    // the post-rotation centre into it would swing the body metres away from the vehicle origin.
    clone.rotation.y = Math.PI / 2
    const bb2 = new THREE.Box3().setFromObject(holder)
    const c2 = bb2.getCenter(new THREE.Vector3())
    holder.position.set(-c2.x, -bb2.min.y, -c2.z)
    const root = new THREE.Group()
    root.add(holder)
    return { root, wheels: [] }
  }

  get center(): THREE.Vector3 {
    return this.pos.clone().setY(this.pos.y + this.halfExtents[1])
  }

  get driverSeat(): THREE.Vector3 {
    // World position of the driver seat (used to place the player when exiting).
    const back = new THREE.Vector3(0, 0, 1).applyEuler(new THREE.Euler(0, this.yaw, 0))
    return this.pos.clone().addScaledVector(back, -1.6).setY(this.pos.y + 1.1)
  }

  /** AI-generated skin: repaint paintable materials with a generated colour. */
  applyPaint(color: string): void {
    const c = new THREE.Color(color)
    this.root.traverse(o => {
      const m = o as THREE.Mesh
      if (!m.isMesh) return
      const mats = Array.isArray(m.material) ? m.material : [m.material]
      for (const mat of mats) {
        const std = mat as THREE.MeshStandardMaterial
        if (!('color' in std) || !std.color) continue
        // Repaint body-coloured panels (mid-tone saturated colours), leave dark trim/glass alone.
        const hsl = { h: 0, s: 0, l: 0 }
        std.color.getHSL(hsl)
        if (hsl.l > 0.18 && hsl.l < 0.75 && hsl.s > 0.08) std.color.copy(c).multiplyScalar(0.85 + hsl.l * 0.3)
      }
    })
  }

  /** Damage from explosions/bullets; returns true when destroyed. */
  damage(amount: number): boolean {
    if (this.health <= 0) return false
    this.health -= amount
    return this.health <= 0
  }

  get destroyed(): boolean {
    return this.health <= 0
  }

  /**
   * Arcade drive step. `groundAt` samples terrain height; `blocked` reports whether the next pose
   * would penetrate a wall (raycast by the caller) so vehicles stop instead of clipping.
   */
  step(dt: number, input: VehicleInput, groundAt: (x: number, z: number, y: number) => number, blocked: (x: number, z: number) => boolean): void {
    const st = VEHICLE_STATS[this.kind]
    const throttle = input.throttle
    const accel = throttle > 0 ? st.accel : throttle < 0 ? st.accel * 0.55 : 0
    this.speed += throttle * accel * dt
    // Drag + rolling resistance.
    this.speed -= this.speed * (throttle !== 0 ? 0.35 : 1.4) * dt
    if (input.handbrake) this.speed -= this.speed * 2.6 * dt
    const maxF = st.maxSpeed
    const maxR = -st.maxSpeed * 0.38
    this.speed = Math.max(maxR, Math.min(maxF, this.speed))
    if (Math.abs(this.speed) < 0.05 && throttle === 0) this.speed = 0

    const steerTarget = input.steer * (this.speed >= 0 ? 1 : -1)
    this.steerVis += (steerTarget - this.steerVis) * Math.min(1, dt * 7)
    const turnRate = st.turn * Math.min(1, Math.abs(this.speed) / 6)
    this.yaw += this.steerVis * turnRate * dt * Math.sign(this.speed || 1) * (input.steer !== 0 ? 1 : 0) * (this.speed !== 0 ? 1 : 0)
    if (input.steer !== 0 && Math.abs(this.speed) > 0.4) {
      this.yaw += input.steer * turnRate * dt * (this.speed >= 0 ? 1 : -1) * Math.min(1, Math.abs(this.speed) / 8)
    }

    const fwdX = -Math.sin(this.yaw)
    const fwdZ = -Math.cos(this.yaw)
    let nx = this.pos.x + fwdX * this.speed * dt
    let nz = this.pos.z + fwdZ * this.speed * dt
    if (blocked(nx, nz)) {
      // Slide along walls: try each axis separately.
      if (!blocked(nx, this.pos.z)) nz = this.pos.z
      else if (!blocked(this.pos.x, nz)) nx = this.pos.x
      else {
        nx = this.pos.x
        nz = this.pos.z
        this.speed *= 0.25
      }
    }
    const gy = groundAt(nx, nz, this.pos.y + 3)
    // Sample slope for pitch/roll presentation.
    const e = 1.6
    const hF = groundAt(nx - fwdX * e, nz - fwdZ * e, gy + 3)
    const hB = groundAt(nx + fwdX * e, nz + fwdZ * e, gy + 3)
    const hL = groundAt(nx - fwdZ * e, nz + fwdX * e, gy + 3)
    const hR = groundAt(nx + fwdZ * e, nz - fwdX * e, gy + 3)
    const targetPitch = Math.atan2(hB - hF, e * 2) * 0.7
    const targetRoll = Math.atan2(hL - hR, e * 2) * 0.7
    this.pitch += (targetPitch - this.pitch) * Math.min(1, dt * 5)
    this.roll += (targetRoll - this.roll) * Math.min(1, dt * 5)
    this.pos.set(nx, Math.max(gy, this.pos.y - 6), nz)
    if (gy > this.pos.y) this.pos.y = gy

    this.wheelSpin += (this.speed * dt) / WHEEL_R
    this.syncBody()
  }

  private syncBody(): void {
    const [hx, hy] = this.halfExtents
    void hx
    this.body.setTranslation({ x: this.pos.x, y: this.pos.y + hy + 0.05, z: this.pos.z }, true)
    this.body.setNextKinematicTranslation({ x: this.pos.x, y: this.pos.y + hy + 0.05, z: this.pos.z })
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(this.pitch, this.yaw, this.roll, 'YXZ'))
    this.body.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true)
    this.body.setNextKinematicRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
  }

  render(): void {
    this.root.position.copy(this.pos)
    this.root.rotation.set(this.pitch, this.yaw, this.roll, 'YXZ')
    for (let i = 0; i < this.wheels.length; i += 1) {
      const w = this.wheels[i]
      // Front pair steers visually.
      const isFront = w.position.z < -0.8
      w.rotation.y = isFront ? -this.steerVis * 0.42 : 0
      w.rotation.x = this.wheelSpin
    }
    if (this.turret) this.turret.rotation.y = Math.sin(this.yaw * 0.7) * 0.2
  }

  dispose(physics: Physics): void {
    physics.world.removeCollider(this.collider, true)
    physics.world.removeRigidBody(this.body)
  }
}
