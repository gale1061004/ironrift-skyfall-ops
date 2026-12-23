import * as THREE from 'three'
import { RAPIER, type Physics } from '../engine/physics'
import { pbr, worldBox, type Library } from './library'
import { BLOCKED, NavGrid } from './nav'

/**
 * Huge procedural open battlefield (the "Iron Rift" warzone): kilometres of rolling terrain with
 * mountains, a lake, a road network radiating from the central forward base, villages, a military
 * compound, forests and rock fields. Everything is a pure function of the map seed + parameters, so
 * the administrator page can regenerate a whole new warzone from one seed string.
 *
 * Sizes: default 1600 m × 1600 m (2.56 km²) with a 4000 m fog horizon — vehicles and the parachute
 * drop finally have room to breathe. The nav grid runs at 2 m cells over the full extent.
 */
export type MapParams = {
  /** World extent in metres (square). */
  size: number
  /** Deterministic seed. */
  seed: number
  /** Mountain amplitude multiplier (0.4 calm … 2.2 alpine). */
  mountain: number
  /** Water level in metres. */
  waterLevel: number
  /** Village density multiplier. */
  townDensity: number
  /** Number of roads radiating from the base. */
  roadCount: number
}

export const DEFAULT_MAP: MapParams = { size: 1600, seed: 20261223, mountain: 1, waterLevel: 2.4, townDensity: 1, roadCount: 6 }

export type Obstacle = { x: number; z: number; r: number }
export type Landmark = { name: string; pos: THREE.Vector3 }

export type WorldMap = {
  group: THREE.Group
  nav: NavGrid
  size: number
  waterLevel: number
  /** Analytic terrain height (matches the mesh + collider exactly). */
  heightAt(x: number, z: number): number
  spawns: THREE.Vector3[]
  vehicleSpawns: { pos: THREE.Vector3; yaw: number }[]
  landmarks: Landmark[]
  /** Road centre-line samples (minimap + AI routing hints). */
  roadPoints: THREE.Vector3[]
  obstacles: Obstacle[]
  update(t: number): void
  dispose(): void
}

/** Deterministic PRNG (mulberry32) so a seed always builds the same warzone. */
export function mulberry(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hash2(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

function valueNoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  const xf = x - xi
  const yf = y - yi
  const u = xf * xf * (3 - 2 * xf)
  const v = yf * yf * (3 - 2 * yf)
  const a = hash2(xi, yi, seed)
  const b = hash2(xi + 1, yi, seed)
  const c = hash2(xi, yi + 1, seed)
  const d = hash2(xi + 1, yi + 1, seed)
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

function fbm(x: number, y: number, seed: number): number {
  let sum = 0
  let amp = 0.5
  let freq = 1
  for (let i = 0; i < 5; i += 1) {
    sum += amp * valueNoise(x * freq, y * freq, seed + i * 101)
    amp *= 0.5
    freq *= 2.13
  }
  return sum // ~0..1
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/** Tileable grass/dirt canvas texture for the terrain (vertex colours carry the macro variation). */
function groundTexture(): THREE.CanvasTexture {
  const s = 256
  const c = document.createElement('canvas')
  c.width = c.height = s
  const g = c.getContext('2d')!
  const img = g.createImageData(s, s)
  const rnd = mulberry(777)
  const cells: number[] = []
  for (let i = 0; i < 32 * 32; i += 1) cells.push(rnd())
  for (let y = 0; y < s; y += 1) {
    for (let x = 0; x < s; x += 1) {
      const i = (y * s + x) * 4
      const n = cells[Math.floor(y / 8) * 32 + Math.floor(x / 8)] * 0.55 + rnd() * 0.45
      const dry = valueNoise(x * 0.02, y * 0.02, 9)
      img.data[i] = 92 + n * 46 + dry * 34
      img.data[i + 1] = 104 + n * 40 + dry * 8
      img.data[i + 2] = 58 + n * 26
      img.data[i + 3] = 255
    }
  }
  g.putImageData(img, 0, 0)
  const tex = new THREE.CanvasTexture(c)
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.repeat.set(220, 220)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.anisotropy = 4
  return tex
}

/** Asphalt strip texture with a worn centre line. */
function roadTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 128
  c.height = 256
  const g = c.getContext('2d')!
  g.fillStyle = '#333336'
  g.fillRect(0, 0, 128, 256)
  const rnd = mulberry(31)
  for (let i = 0; i < 2600; i += 1) {
    const v = 40 + rnd() * 30
    g.fillStyle = `rgb(${v},${v},${v + 3})`
    g.fillRect(rnd() * 128, rnd() * 256, 2, 2)
  }
  g.fillStyle = 'rgba(235,220,170,0.85)'
  g.fillRect(60, 0, 8, 256)
  g.fillStyle = 'rgba(235,220,170,0.5)'
  g.fillRect(6, 0, 4, 256)
  g.fillRect(118, 0, 4, 256)
  const tex = new THREE.CanvasTexture(c)
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.colorSpace = THREE.SRGBColorSpace
  tex.anisotropy = 4
  return tex
}

export function buildWorldMap(physics: Physics, lib: Library, params: MapParams): WorldMap {
  const { size, seed } = params
  const half = size / 2
  const water = params.waterLevel
  const rnd = mulberry(seed)
  const group = new THREE.Group()
  const colliders: RAPIER.Collider[] = []
  const geometries: THREE.BufferGeometry[] = []
  const obstacles: Obstacle[] = []

  // ─── analytic height field ──────────────────────────────────────────────
  const lakeX = -half * 0.42
  const lakeZ = half * 0.38
  const lakeR = size * 0.16
  const heightAt = (x: number, z: number): number => {
    const distC = Math.hypot(x, z)
    const edge = smoothstep(size * 0.62, size * 0.5, distC) // island falloff (1 inside)
    let h = (fbm(x * 0.0016 + 7, z * 0.0016 + 3, seed) - 0.42) * 95 * params.mountain
    h += (fbm(x * 0.012, z * 0.012, seed + 55) - 0.5) * 7
    // Ridge ring toward the north so the horizon has teeth.
    const north = smoothstep(0.1, 0.9, -z / half)
    h += north * (fbm(x * 0.004, z * 0.004, seed + 99) - 0.35) * 70 * params.mountain
    h *= 0.25 + 0.75 * edge
    // Lake depression south-west.
    const dl = Math.hypot(x - lakeX, z - lakeZ)
    const lakeK = smoothstep(lakeR, lakeR * 0.45, dl)
    h = h * (1 - lakeK) + (water - 3.2) * lakeK
    // Flat parade ground at the centre base.
    const flat = smoothstep(95, 42, distC)
    // The base must sit above the waterline: at 0.4 m the parade ground (and every vehicle parked
    // there) was under the 2.4 m water plane, so the lobby island and fleet looked submerged.
    const baseH = Math.max(4.2, water + 1.8)
    h = h * (1 - flat) + baseH * flat
    // Gentle sea floor falloff so the shoreline reads.
    h -= (1 - edge) * 14
    return h
  }

  // ─── terrain mesh + trimesh collider ────────────────────────────────────
  const SEG = 176
  const terrGeo = new THREE.PlaneGeometry(size, size, SEG, SEG)
  terrGeo.rotateX(-Math.PI / 2)
  const pos = terrGeo.getAttribute('position') as THREE.BufferAttribute
  const colors = new Float32Array(pos.count * 3)
  const cSand = new THREE.Color('#b49b6d')
  const cGrass = new THREE.Color('#5d6f3f')
  const cDry = new THREE.Color('#8a7f52')
  const cRock = new THREE.Color('#6d6a66')
  const cSnow = new THREE.Color('#e8ecf0')
  const tmpC = new THREE.Color()
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i)
    const z = pos.getZ(i)
    const h = heightAt(x, z)
    pos.setY(i, h)
    const e = 1.6
    const slope = Math.abs(heightAt(x + e, z) - h) + Math.abs(heightAt(x, z + e) - h)
    const dry = fbm(x * 0.008, z * 0.008, seed + 7)
    tmpC.copy(cGrass).lerp(cDry, smoothstep(0.42, 0.72, dry))
    if (h < water + 1.6) tmpC.lerp(cSand, smoothstep(water + 1.6, water + 0.2, h))
    tmpC.lerp(cRock, smoothstep(1.1, 2.6, slope))
    tmpC.lerp(cSnow, smoothstep(46, 78, h))
    const shade = 0.9 + hash2(Math.round(x * 0.5), Math.round(z * 0.5), seed) * 0.18
    colors[i * 3] = tmpC.r * shade
    colors[i * 3 + 1] = tmpC.g * shade
    colors[i * 3 + 2] = tmpC.b * shade
  }
  terrGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  terrGeo.computeVertexNormals()
  geometries.push(terrGeo)
  const terrMat = new THREE.MeshStandardMaterial({ map: groundTexture(), vertexColors: true, roughness: 1, metalness: 0 })
  const terrain = new THREE.Mesh(terrGeo, terrMat)
  terrain.receiveShadow = true
  group.add(terrain)
  {
    const verts = new Float32Array(pos.array)
    const idx = terrGeo.getIndex()!.array
    const indices = new Uint32Array(idx)
    colliders.push(physics.world.createCollider(RAPIER.ColliderDesc.trimesh(verts, indices)))
    // Safety floor far below (water bed / gaps).
    colliders.push(physics.world.createCollider(RAPIER.ColliderDesc.cuboid(size, 1, size).setTranslation(0, -26, 0)))
  }

  // ─── water ──────────────────────────────────────────────────────────────
  const waterGeo = new THREE.PlaneGeometry(size * 1.6, size * 1.6)
  waterGeo.rotateX(-Math.PI / 2)
  geometries.push(waterGeo)
  const waterMat = new THREE.MeshStandardMaterial({
    color: '#17506e', transparent: true, opacity: 0.8, roughness: 0.18, metalness: 0.05, envMapIntensity: 1.4,
  })
  const waterMesh = new THREE.Mesh(waterGeo, waterMat)
  waterMesh.position.y = water
  group.add(waterMesh)

  // ─── roads ──────────────────────────────────────────────────────────────
  const roadPoints: THREE.Vector3[] = []
  const roadMat = new THREE.MeshStandardMaterial({ map: roadTexture(), roughness: 0.94, metalness: 0 })
  const roadPolys: { x: number; z: number }[][] = []
  const roadRng = mulberry(seed + 1234)
  for (let r = 0; r < params.roadCount; r += 1) {
    const ang = (r / params.roadCount) * Math.PI * 2 + roadRng() * 0.5
    const pts: { x: number; z: number }[] = [{ x: 0, z: 0 }]
    let a = ang
    let d = 90
    while (d < half * 0.94) {
      a += (roadRng() - 0.5) * 0.24
      d += 110 + roadRng() * 90
      pts.push({ x: Math.cos(a) * d, z: Math.sin(a) * d })
    }
    roadPolys.push(pts)
    for (let i = 0; i < pts.length - 1; i += 1) {
      const p0 = pts[i]
      const p1 = pts[i + 1]
      const segLen = Math.hypot(p1.x - p0.x, p1.z - p0.z)
      const steps = Math.max(2, Math.round(segLen / 26))
      const dx = (p1.x - p0.x) / segLen
      const dz = (p1.z - p0.z) / segLen
      const nx = -dz
      const nz = dx
      const verts: number[] = []
      const uvs: number[] = []
      const idxs: number[] = []
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps
        const cx = p0.x + (p1.x - p0.x) * t
        const cz = p0.z + (p1.z - p0.z) * t
        const w = 3.8
        for (const side of [-1, 1]) {
          const vx = cx + nx * w * side
          const vz = cz + nz * w * side
          verts.push(vx, heightAt(vx, vz) + 0.09, vz)
          uvs.push(side < 0 ? 0 : 1, (d0(pts, i) + segLen * t) / 9)
        }
        if (s > 0) {
          const b = (s - 1) * 2
          idxs.push(b, b + 1, b + 2, b + 1, b + 3, b + 2)
        }
        if (s % 2 === 0) roadPoints.push(new THREE.Vector3(cx, heightAt(cx, cz), cz))
      }
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
      g.setIndex(idxs)
      g.computeVertexNormals()
      geometries.push(g)
      const m = new THREE.Mesh(g, roadMat)
      m.receiveShadow = true
      group.add(m)
    }
  }
  function d0(pts: { x: number; z: number }[], upTo: number): number {
    let s = 0
    for (let i = 0; i < upTo; i += 1) s += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z)
    return s
  }

  // ─── shared materials ───────────────────────────────────────────────────
  const wallMat = pbr(lib.sets.concrete_wall_008, { color: '#b8b2a4', roughness: 0.95 })
  const wallMat2 = pbr(lib.sets.concrete_wall_008, { color: '#8f8a7c', roughness: 0.95 })
  const roofMat = pbr(lib.sets.rusty_metal_02, { color: '#6e6257', roughness: 0.8, metalness: 0.3 })
  const trunkMat = new THREE.MeshStandardMaterial({ color: '#4a3a28', roughness: 1 })
  const leafMat = new THREE.MeshStandardMaterial({ color: '#3d5a2a', roughness: 1 })
  const rockMat = pbr(lib.sets.concrete_floor_worn_001, { color: '#7b766e', roughness: 1 })

  const addCollider = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, rotY = 0) => {
    const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy, cz)
    if (rotY) desc.setRotation({ x: 0, y: Math.sin(rotY / 2), z: 0, w: Math.cos(rotY / 2) })
    colliders.push(physics.world.createCollider(desc))
  }
  const box = (mat: THREE.Material, x: number, y: number, z: number, w: number, h: number, d: number, rotY = 0, collide = true) => {
    const m = new THREE.Mesh(worldBox(w, h, d, 4), mat)
    m.position.set(x, y, z)
    m.rotation.y = rotY
    m.castShadow = true
    m.receiveShadow = true
    group.add(m)
    if (collide) {
      addCollider(x, y, z, w / 2, h / 2, d / 2, rotY)
      obstacles.push({ x, z, r: Math.max(w, d) * 0.62 })
    }
    return m
  }

  // ─── central forward base ───────────────────────────────────────────────
  const landmarks: Landmark[] = [{ name: '전방기지 IRON RIFT', pos: new THREE.Vector3(0, 0, 0) }]
  {
    const g0 = heightAt(0, 0)
    // Perimeter wall with a gate gap on the south road.
    const W = 58
    const wallH = 3.4
    for (let s = -W; s <= W; s += 8) {
      if (Math.abs(s) > 6) box(wallMat2, s, g0 + wallH / 2, -W, 8, wallH, 1.2)
      box(wallMat2, s, g0 + wallH / 2, W, 8, wallH, 1.2)
      box(wallMat2, -W, g0 + wallH / 2, s, 1.2, wallH, 8)
      box(wallMat2, W, g0 + wallH / 2, s, 1.2, wallH, 8)
    }
    // HQ block + barracks + hangar.
    box(wallMat, -26, g0 + 4, -30, 20, 8, 14)
    box(roofMat, -26, g0 + 8.6, -30, 21, 1.2, 15)
    box(wallMat2, 30, g0 + 3, -26, 16, 6, 12)
    box(roofMat, 30, g0 + 6.6, -26, 17, 1.2, 13)
    const hangar = box(roofMat, 28, g0 + 3.4, 24, 22, 6.8, 16)
    hangar.material = roofMat
    // Watchtowers.
    for (const [tx, tz] of [[-W, -W], [W, -W], [-W, W], [W, W]] as const) {
      box(trunkMat, tx, g0 + 5, tz, 1.6, 10, 1.6)
      box(wallMat2, tx, g0 + 10.6, tz, 4.4, 1.6, 4.4)
      box(roofMat, tx, g0 + 12, tz, 5.2, 0.5, 5.2)
    }
    // Fuel tanks + crate stacks + sandbag lines.
    for (const [fx, fz] of [[-38, 18], [-31, 24], [-38, 30]] as const) {
      const tank = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 2.6, 5, 18), roofMat)
      tank.position.set(fx, g0 + 2.5, fz)
      tank.castShadow = true
      group.add(tank)
      colliders.push(physics.world.createCollider(RAPIER.ColliderDesc.cylinder(2.5, 2.6).setTranslation(fx, g0 + 2.5, fz)))
      obstacles.push({ x: fx, z: fz, r: 3 })
    }
    const crateMats = [lib.models.old_military_crate, lib.models.wooden_military_crate, lib.models.ammo_box]
    for (let i = 0; i < 14; i += 1) {
      const cx = -18 + rnd() * 40
      const cz = 8 + rnd() * 30
      const src = crateMats[i % crateMats.length].scene
      const c = src.clone(true)
      const bb = new THREE.Box3().setFromObject(c)
      const sz = bb.getSize(new THREE.Vector3())
      const s = 1.1 / Math.max(sz.y, 0.01)
      c.scale.setScalar(s)
      c.position.set(cx, heightAt(cx, cz) + (sz.y * s) / 2, cz)
      c.rotation.y = rnd() * Math.PI
      c.traverse(o => {
        o.castShadow = true
        o.receiveShadow = true
      })
      group.add(c)
      obstacles.push({ x: cx, z: cz, r: 1.2 })
    }
    // Floodlight poles.
    for (const [lx, lz] of [[-40, -40], [40, -40], [-40, 40], [40, 40], [0, 0]] as const) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 7, 8), trunkMat)
      pole.position.set(lx, g0 + 3.5, lz)
      pole.castShadow = true
      group.add(pole)
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.3, 0.3), new THREE.MeshBasicMaterial({ color: new THREE.Color(2.2, 2, 1.6), toneMapped: false }))
      head.position.set(lx, g0 + 7.1, lz)
      group.add(head)
    }
  }

  // ─── villages ───────────────────────────────────────────────────────────
  const townRng = mulberry(seed + 555)
  const townCount = Math.round((3 + params.townDensity * 4) * (size / 1600))
  const townCenters: { x: number; z: number; r: number }[] = []
  for (let t = 0; t < townCount; t += 1) {
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const a = townRng() * Math.PI * 2
      const d = 180 + townRng() * (half * 0.72)
      const x = Math.cos(a) * d
      const z = Math.sin(a) * d
      const h = heightAt(x, z)
      if (h < water + 1 || h > 42) continue
      if (Math.hypot(x - lakeX, z - lakeZ) < lakeR * 1.15) continue
      if (townCenters.some(tc => Math.hypot(x - tc.x, z - tc.z) < 190)) continue
      const r = 26 + townRng() * 22
      townCenters.push({ x, z, r })
      landmarks.push({ name: `마을 ${t + 1}호`, pos: new THREE.Vector3(x, h, z) })
      const houses = 6 + Math.floor(townRng() * 8)
      for (let i = 0; i < houses; i += 1) {
        const ha = townRng() * Math.PI * 2
        const hd = townRng() * r
        const hx = x + Math.cos(ha) * hd
        const hz = z + Math.sin(ha) * hd
        const hw = 6 + townRng() * 7
        const hh = 3.2 + townRng() * 4.2
        const hd2 = 6 + townRng() * 6
        const rot = Math.floor(townRng() * 4) * (Math.PI / 2) + (townRng() - 0.5) * 0.2
        const gy = heightAt(hx, hz)
        box(townRng() > 0.5 ? wallMat : wallMat2, hx, gy + hh / 2 - 0.2, hz, hw, hh, hd2, rot)
        box(roofMat, hx, gy + hh + 0.25, hz, hw + 0.8, 0.5, hd2 + 0.8, rot)
      }
      break
    }
  }

  // ─── forest + rocks (instanced) ─────────────────────────────────────────
  const nearRoad = (x: number, z: number) => roadPoints.some(p => Math.abs(p.x - x) < 9 && Math.abs(p.z - z) < 9)
  const treeRng = mulberry(seed + 909)
  const treeCount = Math.round(420 * (size / 1600) * (size / 1600))
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.28, 2.6, 6)
  trunkGeo.translate(0, 1.3, 0)
  const leafGeo = new THREE.ConeGeometry(1.9, 5.2, 7)
  leafGeo.translate(0, 4.6, 0)
  geometries.push(trunkGeo, leafGeo)
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, treeCount)
  const leaves = new THREE.InstancedMesh(leafGeo, leafMat, treeCount)
  trunks.castShadow = leaves.castShadow = true
  {
    const m4 = new THREE.Matrix4()
    const q = new THREE.Quaternion()
    const e = new THREE.Euler()
    let placed = 0
    let guard = 0
    while (placed < treeCount && guard < treeCount * 14) {
      guard += 1
      const x = (treeRng() - 0.5) * size * 0.96
      const z = (treeRng() - 0.5) * size * 0.96
      const h = heightAt(x, z)
      if (h < water + 0.6 || h > 44) continue
      if (Math.hypot(x, z) < 70) continue
      if (nearRoad(x, z)) continue
      if (townCenters.some(tc => Math.hypot(x - tc.x, z - tc.z) < tc.r + 6)) continue
      const s = 0.8 + treeRng() * 0.9
      e.set((treeRng() - 0.5) * 0.08, treeRng() * Math.PI * 2, (treeRng() - 0.5) * 0.08)
      q.setFromEuler(e)
      m4.compose(new THREE.Vector3(x, h - 0.15, z), q, new THREE.Vector3(s, s * (0.9 + treeRng() * 0.4), s))
      trunks.setMatrixAt(placed, m4)
      leaves.setMatrixAt(placed, m4)
      placed += 1
    }
    trunks.count = leaves.count = placed
    trunks.instanceMatrix.needsUpdate = true
    leaves.instanceMatrix.needsUpdate = true
  }
  group.add(trunks, leaves)

  const rockGeo = new THREE.DodecahedronGeometry(1, 0)
  geometries.push(rockGeo)
  const rockCount = 150
  const rocks = new THREE.InstancedMesh(rockGeo, rockMat, rockCount)
  rocks.castShadow = true
  rocks.receiveShadow = true
  {
    const m4 = new THREE.Matrix4()
    const q = new THREE.Quaternion()
    const e = new THREE.Euler()
    const rockRng = mulberry(seed + 31337)
    for (let i = 0; i < rockCount; i += 1) {
      const x = (rockRng() - 0.5) * size * 0.94
      const z = (rockRng() - 0.5) * size * 0.94
      const h = heightAt(x, z)
      const s = 0.6 + rockRng() * 2.6
      e.set(rockRng() * 3, rockRng() * 3, rockRng() * 3)
      q.setFromEuler(e)
      m4.compose(new THREE.Vector3(x, h + s * 0.2, z), q, new THREE.Vector3(s, s * (0.6 + rockRng() * 0.5), s))
      rocks.setMatrixAt(i, m4)
      if (s > 1.6) obstacles.push({ x, z, r: s * 0.9 })
    }
    rocks.instanceMatrix.needsUpdate = true
  }
  group.add(rocks)

  // ─── navigation grid (2 m cells) ────────────────────────────────────────
  const cell = 2
  const cols = Math.floor(size / cell)
  const rows = cols
  const nav = new NavGrid(cols, rows, cell, -half, -half)
  for (let cz = 0; cz < rows; cz += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      const x = -half + (cx + 0.5) * cell
      const z = -half + (cz + 0.5) * cell
      const h = heightAt(x, z)
      nav.heights[cz * cols + cx] = h < water + 0.25 ? BLOCKED : h
    }
  }
  for (const ob of obstacles) {
    const [cx, cz] = nav.cellOf(ob.x, ob.z)
    const rr = Math.max(1, Math.ceil(ob.r / cell))
    for (let dz = -rr; dz <= rr; dz += 1) {
      for (let dx = -rr; dx <= rr; dx += 1) {
        if (dx * dx + dz * dz > rr * rr) continue
        if (nav.inside(cx + dx, cz + dz)) nav.heights[nav.index(cx + dx, cz + dz)] = BLOCKED
      }
    }
  }
  nav.computeEdges()

  // ─── spawns ─────────────────────────────────────────────────────────────
  const spawns: THREE.Vector3[] = []
  const spawnRng = mulberry(seed + 4242)
  // Base ring.
  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * Math.PI * 2
    const x = Math.cos(a) * 34
    const z = Math.sin(a) * 34
    spawns.push(new THREE.Vector3(x, heightAt(x, z), z))
  }
  // Road points across the whole map.
  for (const p of roadPoints) {
    if (Math.hypot(p.x, p.z) > 120) spawns.push(p.clone())
  }
  // Random field points (drop scatter uses these too).
  for (let i = 0; i < 40; i += 1) {
    const x = (spawnRng() - 0.5) * size * 0.85
    const z = (spawnRng() - 0.5) * size * 0.85
    const h = heightAt(x, z)
    if (h > water + 0.5) spawns.push(new THREE.Vector3(x, h, z))
  }
  const vehicleSpawns: { pos: THREE.Vector3; yaw: number }[] = []
  for (const [vx, vz] of [[-12, -8], [14, -10], [-16, 14], [18, 16], [0, -34], [-30, -20]] as const) {
    vehicleSpawns.push({ pos: new THREE.Vector3(vx, heightAt(vx, vz), vz), yaw: spawnRng() * Math.PI * 2 })
  }
  for (const tc of townCenters) {
    vehicleSpawns.push({ pos: new THREE.Vector3(tc.x + 6, heightAt(tc.x + 6, tc.z + 4), tc.z + 4), yaw: spawnRng() * Math.PI * 2 })
    spawns.push(new THREE.Vector3(tc.x, heightAt(tc.x, tc.z), tc.z))
  }
  for (const p of roadPoints) {
    if (roadPoints.indexOf(p) % 9 === 0 && Math.hypot(p.x, p.z) > 200) {
      vehicleSpawns.push({ pos: p.clone().add(new THREE.Vector3(6, 0, 0)), yaw: spawnRng() * Math.PI * 2 })
    }
  }

  const update = (t: number) => {
    waterMesh.position.y = water + Math.sin(t * 0.5) * 0.06
  }
  const dispose = () => {
    for (const c of colliders) physics.world.removeCollider(c, true)
    for (const g of geometries) g.dispose()
    terrMat.dispose()
    waterMat.dispose()
    roadMat.dispose()
  }
  return { group, nav, size, waterLevel: water, heightAt, spawns, vehicleSpawns, landmarks, roadPoints, obstacles, update, dispose }
}
