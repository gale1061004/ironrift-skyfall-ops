import * as THREE from 'three'
import type { Game } from '../game/game'
import { buildVehicleMesh } from '../game/vehicles'
import { wornPaint } from '../game/robot'

/**
 * Renders remote multiplayer soldiers from `Game.remotePlayers` poses: a simple soldier body
 * (torso/legs/head/gun), a floating name plate with the sponsor badge in parentheses, a parachute
 * canopy while descending, and a vehicle mesh while driving. Poses are interpolated toward the
 * latest relayed position so 20 Hz updates stay smooth.
 */
type RemoteView = {
  root: THREE.Group
  body: THREE.Group
  chute: THREE.Group
  vehicle: THREE.Group | null
  vehicleKind: string | null
  label: THREE.Sprite
  labelCanvas: HTMLCanvasElement
  labelCtx: CanvasRenderingContext2D
  labelText: string
  lastPos: THREE.Vector3
  targetPos: THREE.Vector3
}

function soldierMesh(color: string): THREE.Group {
  const g = new THREE.Group()
  const suit = wornPaint(color, { chip: 0.3, grime: 0.4, scale: 12 }, { metalness: 0.15, roughness: 0.7 })
  const dark = new THREE.MeshStandardMaterial({ color: '#23262a', roughness: 0.85 })
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.72, 0.3), suit)
  torso.position.y = 1.12
  const vest = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.4, 0.36), dark)
  vest.position.y = 1.18
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 10), suit)
  head.position.y = 1.68
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.19, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55), dark)
  helmet.position.y = 1.72
  const legL = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.78, 0.22), dark)
  legL.position.set(-0.14, 0.39, 0)
  const legR = legL.clone()
  legR.position.x = 0.14
  const armL = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.62, 0.16), suit)
  armL.position.set(-0.34, 1.15, 0.05)
  armL.rotation.x = -0.5
  const armR = armL.clone()
  armR.position.x = 0.34
  const gun = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.12, 0.85), dark)
  gun.position.set(0.18, 1.32, -0.45)
  const pack = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.5, 0.18), suit)
  pack.position.set(0, 1.2, 0.24)
  g.add(torso, vest, head, helmet, legL, legR, armL, armR, gun, pack)
  g.traverse(o => {
    o.castShadow = true
  })
  return g
}

function chuteMesh(): THREE.Group {
  const g = new THREE.Group()
  const canopyMat = new THREE.MeshStandardMaterial({ color: '#d84838', roughness: 0.8, side: THREE.DoubleSide })
  const canopy = new THREE.Mesh(new THREE.SphereGeometry(2.6, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.42), canopyMat)
  canopy.scale.y = 0.55
  canopy.position.y = 3.4
  g.add(canopy)
  const lineMat = new THREE.LineBasicMaterial({ color: '#222222' })
  for (const [x, z] of [[-1.8, -1.2], [1.8, -1.2], [-1.8, 1.2], [1.8, 1.2]] as const) {
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(x, 3.1, z), new THREE.Vector3(x * 0.12, 1.55, z * 0.12)])
    g.add(new THREE.Line(geo, lineMat))
  }
  return g
}

function makeLabel(): { sprite: THREE.Sprite; canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = 512
  canvas.height = 128
  const ctx = canvas.getContext('2d')!
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false })
  const sprite = new THREE.Sprite(mat)
  sprite.scale.set(3.4, 0.85, 1)
  sprite.renderOrder = 999
  return { sprite, canvas, ctx }
}

function drawLabel(v: RemoteView, name: string, sponsor: string | null, alive: boolean): void {
  const text = sponsor ? `${name} (${sponsor})` : name
  if (text === v.labelText && alive === v.body.visible) return
  v.labelText = text
  const ctx = v.labelCtx
  const canvas = v.labelCanvas
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = 'rgba(8,10,12,0.55)'
  ctx.beginPath()
  ctx.roundRect(36, 22, canvas.width - 72, 84, 18)
  ctx.fill()
  ctx.strokeStyle = alive ? 'rgba(255,211,92,0.9)' : 'rgba(255,80,80,0.9)'
  ctx.lineWidth = 4
  ctx.stroke()
  ctx.font = '700 44px system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#ffffff'
  const display = text.length > 22 ? text.slice(0, 22) : text
  ctx.fillText(display, canvas.width / 2, 64)
  const tex = (v.label.material as THREE.SpriteMaterial).map
  if (tex) tex.needsUpdate = true
}

export class RemoteRenderer {
  private views = new Map<string, RemoteView>()
  private scene: THREE.Scene

  constructor(scene: THREE.Scene) {
    this.scene = scene
  }

  sync(game: Game, dt: number): void {
    const players = game.remotePlayers
    // Remove stale views.
    for (const [id, v] of [...this.views]) {
      if (!players.has(id)) {
        this.scene.remove(v.root)
        this.views.delete(id)
      }
    }
    for (const [id, p] of players) {
      let v = this.views.get(id)
      if (!v) {
        const { sprite, canvas, ctx } = makeLabel()
        const body = soldierMesh(p.color)
        const chute = chuteMesh()
        chute.visible = false
        const root = new THREE.Group()
        root.add(body, chute, sprite)
        sprite.position.y = 2.45
        this.scene.add(root)
        v = {
          root,
          body,
          chute,
          vehicle: null,
          vehicleKind: null,
          label: sprite,
          labelCanvas: canvas,
          labelCtx: ctx,
          labelText: '',
          lastPos: p.pos.clone(),
          targetPos: p.pos.clone(),
        }
        this.views.set(id, v)
      }
      v.targetPos.copy(p.pos)
      // Smooth toward the relayed pose; snap on teleports (respawn / big jumps).
      const dist = v.lastPos.distanceTo(v.targetPos)
      if (dist > 30) v.lastPos.copy(v.targetPos)
      else v.lastPos.lerp(v.targetPos, Math.min(1, dt * 10))
      v.root.position.copy(v.lastPos)
      v.root.rotation.y = p.yaw
      v.body.visible = p.alive && !p.driving
      v.body.rotation.x = p.falling && !p.chute ? 0.5 : 0
      v.chute.visible = p.alive && (p.falling || p.chute)
      // Vehicle swap.
      const wantVehicle = p.driving && p.vehicle ? p.vehicle : null
      if (wantVehicle !== v.vehicleKind) {
        if (v.vehicle) {
          v.root.remove(v.vehicle)
          v.vehicle = null
        }
        v.vehicleKind = wantVehicle
        if (wantVehicle) {
          const kind = (['buggy', 'jeep', 'truck'].includes(wantVehicle) ? wantVehicle : 'jeep') as 'buggy' | 'jeep' | 'truck'
          v.vehicle = buildVehicleMesh(kind).root
          v.vehicle.visible = p.alive
          v.root.add(v.vehicle)
        }
      }
      if (v.vehicle) v.vehicle.visible = p.alive
      v.label.visible = p.alive
      drawLabel(v, p.name, p.sponsor, p.alive)
    }
  }

  dispose(): void {
    for (const v of this.views.values()) this.scene.remove(v.root)
    this.views.clear()
  }
}
