import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { WebSocketServer } from 'ws'

/**
 * Iron Rift Skyfall Ops — authoritative multiplayer service.
 *
 * Owns: rooms (6-char codes), seats, match phases (lobby → countdown → live → ended), the referee
 * (drop survival is decided by each client's own simulation but reported as an event the server
 * validates), text chat, WebRTC voice signalling relay, admin broadcasts / overlays / moderation,
 * and the shared leaderboard. Clients own their own soldier pose (position, yaw, pitch, vehicle)
 * and publish it ~20×/s; the server relays poses and referees kills, drops and match end.
 *
 * One process serves both the WebSocket game endpoint (`/ws`) and, when STATIC_ROOT is set, the
 * built static client (so a single Render service can host game + server together). The admin page
 * lives at `/admin` in the client; admin actions arrive over `/ws` with an admin token and over
 * REST under `/api/admin/*` (also token-gated).
 *
 * Protocol build: `ironrift-v1`.
 */
export const BUILD = 'ironrift-v1'
const MAX_ROOMS = 256
const MAX_CONNS = 1024
const MAX_SEATS = 16
const MAX_MSG = 32 * 1024
const RESUME_GRACE_MS = 90_000
const ROOM_IDLE_MS = 15 * 60_000
const POSE_BOUND = 4000
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'ironrift-admin-2026'

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '0.0.0.0'
const STATIC_ROOT = process.env.STATIC_ROOT || ''
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean))

const rooms = new Map() // code -> room
const connections = new Set()
const bans = new Set() // playerId (or name) banned by an admin
const leaderboard = [] // {name, score, kills, at}
const stats = { startedAt: Date.now(), matches: 0, kills: 0, peakConns: 0 }

function roomCode(rnd = Math.random) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = ''
  for (let i = 0; i < 6; i += 1) code += chars[Math.floor(rnd() * chars.length)]
  return code
}

function newRoom(hostSeat) {
  let code = roomCode()
  while (rooms.has(code)) code = roomCode()
  const room = {
    code,
    createdAt: Date.now(),
    lastActive: Date.now(),
    phase: 'lobby', // lobby | countdown | live | ended
    phaseEndsAt: 0,
    seats: new Map(), // seatId -> seat
    seq: 0,
    hostId: hostSeat ? hostSeat.id : null,
    settings: { mode: 'multi', mapSeed: 20261223, mapSize: 1600, aiCount: 8, fragLimit: 20, difficulty: 'normal' },
    chat: [], // recent messages (bounded)
    winner: null,
    dropDeadline: 0,
  }
  rooms.set(code, room)
  return room
}

function publicSeat(s) {
  return {
    id: s.id,
    name: s.name,
    admin: s.admin,
    sponsor: s.sponsor, // "(…)" badge text, e.g. "후원 10만원"
    color: s.color,
    connected: s.connected,
    ready: s.ready,
    kills: s.kills,
    deaths: s.deaths,
    alive: s.alive,
    pose: s.pose,
    vehicle: s.vehicle,
  }
}

function roomState(room, event) {
  const seats = {}
  for (const s of room.seats.values()) seats[s.id] = publicSeat(s)
  return {
    code: room.code,
    phase: room.phase,
    phaseEndsInMs: Math.max(0, room.phaseEndsAt - Date.now()),
    hostId: room.hostId,
    settings: room.settings,
    seats,
    winner: room.winner,
    seq: ++room.seq,
    ...(event ? { event } : {}),
  }
}

function send(ws, obj) {
  if (ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj))
    } catch {
      /* socket died mid-send */
    }
  }
}

function broadcast(room, obj, except = null) {
  for (const s of room.seats.values()) {
    if (s.ws && s.ws !== except) send(s.ws, obj)
  }
}

function roomMsg(room, event) {
  broadcast(room, { t: 'room', build: BUILD, room: roomState(room, event) })
}

function pushChat(room, msg) {
  room.chat.push(msg)
  if (room.chat.length > 80) room.chat.splice(0, room.chat.length - 80)
}

function systemChat(room, text) {
  const msg = { from: 'SYSTEM', text, at: Date.now(), kind: 'system' }
  pushChat(room, msg)
  broadcast(room, { t: 'chat', build: BUILD, msg })
}

function leaderboardPush(name, score, kills) {
  const entry = { name: String(name).slice(0, 16), score: Math.max(0, Math.floor(score) || 0), kills: Math.max(0, Math.floor(kills) || 0), at: Date.now() }
  leaderboard.push(entry)
  leaderboard.sort((a, b) => b.score - a.score || a.at - b.at)
  if (leaderboard.length > 50) leaderboard.length = 50
}

function checkOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true // non-browser clients (tests, health checks)
  if (ALLOWED_ORIGINS.has(origin)) return true
  try {
    const o = new URL(origin)
    if (o.host === req.headers.host) return true
    // The static client may be served from the Webdev domain (manus.game) while this
    // authoritative server runs on Render — cross-origin game connections must pass.
    if (o.hostname.endsWith('.manus.game') || o.hostname.endsWith('.onrender.com')) return true
    if (o.hostname === 'localhost' || o.hostname === '127.0.0.1') return true
    return false
  } catch {
    return false
  }
}

function seatByResume(room, token) {
  for (const s of room.seats.values()) if (s.resume === token) return s
  return null
}

function attachSeat(room, ws, seat) {
  if (seat.ws && seat.ws !== ws) {
    try {
      seat.ws.close(4001, 'resumed elsewhere')
    } catch {}
  }
  seat.ws = ws
  seat.connected = true
  seat.lastSeen = Date.now()
  ws.__seat = seat
  ws.__room = room
}

function detachSeat(seat) {
  seat.ws = null
  seat.connected = false
  seat.disconnectedAt = Date.now()
  if (seat.vehicle) seat.vehicle = null
}

function startMatch(room) {
  room.phase = 'countdown'
  room.phaseEndsAt = Date.now() + 4000
  room.dropDeadline = Date.now() + 4000 + 14_000
  for (const s of room.seats.values()) {
    s.kills = 0
    s.deaths = 0
    s.alive = true
    s.pose = null
    s.vehicle = null
  }
  stats.matches += 1
  roomMsg(room, { kind: 'match_start' })
  systemChat(room, '경기가 시작됩니다! 북한 영공 침투 — 전투기 폭발, [F]로 낙하산을 펼쳐라!')
}

function endMatch(room, reason) {
  if (room.phase === 'ended') return
  room.phase = 'ended'
  room.phaseEndsAt = Date.now() + 6000
  let best = null
  for (const s of room.seats.values()) {
    leaderboardPush(s.name, s.kills * 100 - s.deaths * 25, s.kills)
    if (!best || s.kills > best.kills) best = s
  }
  room.winner = best ? { id: best.id, name: best.name, kills: best.kills } : null
  roomMsg(room, { kind: 'match_end', reason: reason || 'frag_limit' })
  systemChat(room, `경기 종료! 우승: ${room.winner ? room.winner.name : '없음'}`)
}

function refereeTick(room) {
  const now = Date.now()
  if (room.phase === 'countdown' && now >= room.phaseEndsAt) {
    room.phase = 'live'
    room.phaseEndsAt = 0
    roomMsg(room, { kind: 'drop_start' })
  }
  if (room.phase === 'live') {
    // Drop deadline: anyone still falling without a chute event dies by the fall.
    if (room.dropDeadline && now >= room.dropDeadline) {
      room.dropDeadline = 0
      for (const s of room.seats.values()) {
        if (s.connected && s.alive && s.pose && s.pose.falling && !s.pose.chute) {
          s.alive = false
          s.deaths += 1
          broadcast(room, { t: 'kill', build: BUILD, killer: null, victim: s.id, weapon: 'FALL', at: now })
          systemChat(room, `${s.name} 낙하산을 펴지 못해 추락사…`)
        }
      }
      roomMsg(room, { kind: 'drop_resolved' })
    }
    const fragLimit = room.settings.fragLimit || 20
    for (const s of room.seats.values()) {
      if (s.kills >= fragLimit) {
        endMatch(room, 'frag_limit')
        break
      }
    }
    const connectedSeats = [...room.seats.values()].filter(s => s.connected)
    const alive = connectedSeats.filter(s => s.alive)
    if (alive.length === 1 && connectedSeats.length > 1) {
      endMatch(room, 'last_alive')
    }
  }
  if (room.phase === 'ended' && now >= room.phaseEndsAt) {
    room.phase = 'lobby'
    room.winner = null
    for (const s of room.seats.values()) s.alive = true
    roomMsg(room, { kind: 'lobby' })
  }
}

function handleMessage(room, seat, ws, msg) {
  const now = Date.now()
  room.lastActive = now
  seat.lastSeen = now
  switch (msg.t) {
    case 'ping':
      send(ws, { t: 'pong', build: BUILD, echo: msg.echo ?? null, at: now })
      return
    case 'pose': {
      if (room.phase !== 'live' && room.phase !== 'countdown' && room.phase !== 'lobby') return
      const p = msg.pose || {}
      const num = (v, d = 0) => (Number.isFinite(v) ? v : d)
      const pose = {
        x: Math.max(-POSE_BOUND, Math.min(POSE_BOUND, num(p.x))),
        y: Math.max(-100, Math.min(2000, num(p.y))),
        z: Math.max(-POSE_BOUND, Math.min(POSE_BOUND, num(p.z))),
        yaw: num(p.yaw),
        pitch: num(p.pitch),
        vx: Math.max(-120, Math.min(120, num(p.vx))),
        vz: Math.max(-120, Math.min(120, num(p.vz))),
        falling: !!p.falling,
        chute: !!p.chute,
        driving: !!p.driving,
        seq: Math.floor(num(p.seq)),
        at: now,
      }
      if (seat.lastPoseSeq !== undefined && pose.seq <= seat.lastPoseSeq) return
      seat.lastPoseSeq = pose.seq
      seat.pose = pose
      if (msg.vehicle && typeof msg.vehicle === 'object') {
        seat.vehicle = { kind: String(msg.vehicle.kind || 'jeep').slice(0, 12), speed: Math.max(-60, Math.min(60, num(msg.vehicle.speed))) }
      } else if (!pose.driving) seat.vehicle = null
      broadcast(room, { t: 'pose', build: BUILD, seat: seat.id, pose, vehicle: seat.vehicle }, ws)
      return
    }
    case 'chat': {
      const text = String(msg.text || '').trim().slice(0, 300)
      if (!text) return
      const m = { from: seat.name, fromId: seat.id, admin: seat.admin, sponsor: seat.sponsor, text, at: now, kind: 'chat' }
      pushChat(room, m)
      broadcast(room, { t: 'chat', build: BUILD, msg: m })
      return
    }
    case 'voice': {
      // WebRTC signalling relay: offer/answer/candidate between seats in the same room.
      if (!['offer', 'answer', 'candidate'].includes(msg.kind)) return
      const to = room.seats.get(msg.to)
      if (!to || !to.ws || to.id === seat.id) return
      send(to.ws, { t: 'voice', build: BUILD, from: seat.id, kind: msg.kind, payload: msg.payload ?? null })
      return
    }
    case 'ready': {
      seat.ready = !!msg.ready
      roomMsg(room, { kind: 'ready' })
      return
    }
    case 'start': {
      if (room.hostId !== seat.id && !seat.admin) {
        send(ws, { t: 'error', build: BUILD, code: 'not_host' })
        return
      }
      if (room.phase === 'lobby') startMatch(room)
      return
    }
    case 'settings': {
      if (room.hostId !== seat.id && !seat.admin) return
      const s = msg.settings || {}
      if (Number.isFinite(s.fragLimit)) room.settings.fragLimit = Math.max(1, Math.min(100, Math.floor(s.fragLimit)))
      if (Number.isFinite(s.aiCount)) room.settings.aiCount = Math.max(0, Math.min(40, Math.floor(s.aiCount)))
      if (Number.isFinite(s.mapSeed)) room.settings.mapSeed = Math.floor(s.mapSeed)
      if (Number.isFinite(s.mapSize)) room.settings.mapSize = Math.max(400, Math.min(4000, Math.floor(s.mapSize)))
      if (typeof s.mode === 'string') room.settings.mode = s.mode.slice(0, 16)
      if (typeof s.difficulty === 'string' && ['easy', 'normal', 'hard', 'nightmare'].includes(s.difficulty)) room.settings.difficulty = s.difficulty
      roomMsg(room, { kind: 'settings' })
      return
    }
    case 'kill': {
      // Referee: validate killer/victim seats, distance from last poses when available.
      const victim = room.seats.get(msg.victim)
      if (!victim || !victim.alive) return
      if (seat.pose && victim.pose) {
        const d = Math.hypot(seat.pose.x - victim.pose.x, seat.pose.y - victim.pose.y, seat.pose.z - victim.pose.z)
        if (d > 900) return // impossible shot — drop it
      }
      victim.alive = false
      victim.deaths += 1
      seat.kills += 1
      stats.kills += 1
      broadcast(room, { t: 'kill', build: BUILD, killer: seat.id, victim: victim.id, weapon: String(msg.weapon || 'M4').slice(0, 16), headshot: !!msg.headshot, at: now })
      roomMsg(room, { kind: 'kill' })
      return
    }
    case 'died': {
      if (!seat.alive) return
      seat.alive = false
      seat.deaths += 1
      const killer = room.seats.get(msg.killer)
      if (killer && killer.id !== seat.id) {
        killer.kills += 1
        stats.kills += 1
      }
      broadcast(room, { t: 'kill', build: BUILD, killer: msg.killer ?? null, victim: seat.id, weapon: String(msg.weapon || 'FALL').slice(0, 16), at: now }, ws)
      roomMsg(room, { kind: 'death' })
      return
    }
    case 'respawn': {
      seat.alive = true
      roomMsg(room, { kind: 'respawn' })
      return
    }
    case 'admin': {
      if (!seat.admin) {
        send(ws, { t: 'error', build: BUILD, code: 'forbidden' })
        return
      }
      handleAdmin(room, seat, ws, msg)
      return
    }
  }
}

function resolveSeats(room, target) {
  const key = String(target ?? '').trim()
  if (!key || key === 'all' || key === '전체' || key === '*') return [...room.seats.values()]
  const byId = room.seats.get(key)
  if (byId) return [byId]
  const byName = [...room.seats.values()].filter(s => s.name === key)
  return byName.length ? byName : []
}

function handleAdmin(room, seat, ws, msg) {
  const action = msg.action
  if (action === 'broadcast') {
    const text = String(msg.text || '').slice(0, 400)
    if (text) {
      broadcast(room, { t: 'announce', build: BUILD, text, at: Date.now() })
      systemChat(room, `📢 ${text}`)
    }
  } else if (action === 'overlay') {
    broadcast(room, { t: 'overlay', build: BUILD, text: String(msg.text || '').slice(0, 400) })
  } else if (action === 'kick') {
    for (const target of resolveSeats(room, msg.target)) {
      if (target.ws) target.ws.close(4003, 'kicked by admin')
    }
  } else if (action === 'ban') {
    for (const target of resolveSeats(room, msg.target)) {
      bans.add(target.id)
      bans.add(target.name)
      if (target.ws) target.ws.close(4004, 'banned by admin')
    }
  } else if (action === 'spawn_vehicle') {
    broadcast(room, { t: 'spawn_vehicle', build: BUILD, kind: String(msg.kind || 'jeep'), at: seat.pose ? { x: seat.pose.x + 4, y: seat.pose.y, z: seat.pose.z + 2 } : null })
  } else if (action === 'add_ai') {
    const n = Math.max(1, Math.min(20, Math.floor(msg.count) || 1))
    room.settings.aiCount = Math.max(0, Math.min(40, (room.settings.aiCount || 0) + n))
    broadcast(room, { t: 'add_ai', build: BUILD, count: n })
    systemChat(room, `관리자 AI ${n}명 투입`)
  } else if (action === 'set_sponsor') {
    const targets = resolveSeats(room, msg.target)
    const badge = String(msg.text || '').slice(0, 40) || null
    for (const target of targets) target.sponsor = badge
    if (targets.length) roomMsg(room, { kind: 'sponsor' })
  } else if (action === 'sponsor_pop') {
    const everyOne = msg.all === true || msg.all === 'true' || !String(msg.target || '').trim()
    const targets = everyOne ? [...room.seats.values()] : resolveSeats(room, msg.target || msg.name)
    const displayName = String(msg.name || targets[0]?.name || seat.name || '후원자').slice(0, 24)
    const text = String(msg.text || '후원 감사합니다!').slice(0, 120)
    if (everyOne) {
      broadcast(room, { t: 'sponsor_pop', build: BUILD, name: displayName, text, all: true })
    } else {
      for (const target of targets) {
        if (target.ws) send(target.ws, { t: 'sponsor_pop', build: BUILD, name: displayName, text, all: false })
      }
      if (!targets.length) broadcast(room, { t: 'sponsor_pop', build: BUILD, name: displayName, text, all: false })
    }
    systemChat(room, `🎉 후원 팝업: ${displayName} — ${text}`)
  } else if (action === 'set_difficulty') {
    const d = String(msg.difficulty || 'normal')
    if (['easy', 'normal', 'hard', 'nightmare'].includes(d)) {
      room.settings.difficulty = d
      roomMsg(room, { kind: 'settings' })
      systemChat(room, `AI 난이도: ${d}`)
    }
  } else if (action === 'start') {
    if (room.phase === 'lobby') startMatch(room)
  } else if (action === 'end') {
    endMatch(room, 'admin')
  }
  void ws
}

// ─── HTTP (health, admin REST, optional static client) ─────────────────────
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.glb': 'model/gltf-binary', '.hdr': 'application/octet-stream', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' }

function json(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function adminStats() {
  let players = 0
  for (const r of rooms.values()) for (const s of r.seats.values()) if (s.connected) players += 1
  return {
    build: BUILD,
    uptimeMs: Date.now() - stats.startedAt,
    rooms: rooms.size,
    players,
    connections: connections.size,
    peakConnections: stats.peakConns,
    matches: stats.matches,
    kills: stats.kills,
    banned: [...bans],
    leaderboard: leaderboard.slice(0, 20),
    roomList: [...rooms.values()].map(r => ({
      code: r.code,
      phase: r.phase,
      players: [...r.seats.values()].filter(s => s.connected).length,
      host: r.seats.get(r.hostId)?.name || null,
      settings: r.settings,
    })),
  }
}

const httpServer = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost')
  const path = url.pathname
  if (path === '/healthz') return json(res, 200, { ok: true, build: BUILD })
  if (path === '/api/stats') return json(res, 200, adminStats())
  if (path === '/api/leaderboard') return json(res, 200, { build: BUILD, leaderboard: leaderboard.slice(0, 20) })
  if (path.startsWith('/api/admin/')) {
    const token = req.headers['x-admin-token'] || url.searchParams.get('token') || ''
    if (token !== ADMIN_TOKEN) return json(res, 403, { ok: false, error: 'forbidden' })
    if (path === '/api/admin/stats') return json(res, 200, adminStats())
    if (path === '/api/admin/rooms') return json(res, 200, { rooms: adminStats().roomList })
    if (path === '/api/admin/bans' && req.method === 'GET') return json(res, 200, { bans: [...bans] })
    if (path === '/api/admin/bans' && req.method === 'POST') {
      let body = ''
      req.on('data', c => (body += c))
      req.on('end', () => {
        try {
          const v = JSON.parse(body || '{}')
          if (v.id) bans.add(String(v.id))
          if (v.name) bans.add(String(v.name))
          if (v.remove && v.id) bans.delete(String(v.id))
          json(res, 200, { ok: true, bans: [...bans] })
        } catch {
          json(res, 400, { ok: false })
        }
      })
      return
    }
    return json(res, 404, { ok: false })
  }
  if (STATIC_ROOT && req.method === 'GET') {
    const rel = path === '/' ? '/index.html' : path === '/admin' ? '/index.html' : path
    const file = normalize(join(STATIC_ROOT, rel))
    if (!file.startsWith(normalize(STATIC_ROOT)) || !existsSync(file)) {
      // SPA fallback for client routes such as /admin.
      const index = join(STATIC_ROOT, 'index.html')
      if (existsSync(index)) {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(readFileSync(index))
        return
      }
      return json(res, 404, { ok: false })
    }
    const ext = extname(file)
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
    res.end(readFileSync(file))
    return
  }
  json(res, 404, { ok: false })
})

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG })
httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://localhost')
  if (url.pathname !== '/ws') {
    socket.destroy()
    return
  }
  if (!checkOrigin(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
    return
  }
  if (connections.size >= MAX_CONNS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
})

wss.on('connection', (ws, req) => {
  connections.add(ws)
  stats.peakConns = Math.max(stats.peakConns, connections.size)
  const url = new URL(req.url || '/', 'http://localhost')
  const wantRoom = (url.searchParams.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
  const resume = url.searchParams.get('resume') || ''
  const name = (url.searchParams.get('name') || 'PLAYER').slice(0, 16)
  const adminToken = url.searchParams.get('admin') || ''
  const isAdmin = adminToken === ADMIN_TOKEN
  const playerId = url.searchParams.get('playerId') || ''
  const color = (url.searchParams.get('color') || '#ffd35c').slice(0, 12)

  if (bans.has(playerId) || bans.has(name)) {
    send(ws, { t: 'error', build: BUILD, code: 'banned' })
    ws.close(4004, 'banned')
    return
  }

  let room = wantRoom ? rooms.get(wantRoom) : null
  let seat = null
  if (room && resume) seat = seatByResume(room, resume)
  if (!room) {
    if (rooms.size >= MAX_ROOMS) {
      send(ws, { t: 'error', build: BUILD, code: 'server_full' })
      ws.close(1013, 'full')
      return
    }
    room = newRoom(null)
    seat = {
      id: randomUUID().slice(0, 8),
      resume: randomUUID(),
      name,
      admin: isAdmin,
      sponsor: isAdmin ? '관리자' : null,
      color,
      ws: null,
      connected: false,
      ready: false,
      kills: 0,
      deaths: 0,
      alive: true,
      pose: null,
      vehicle: null,
      lastPoseSeq: -1,
      lastSeen: Date.now(),
    }
    room.hostId = seat.id
    room.seats.set(seat.id, seat)
  } else {
    if (room.seats.size >= MAX_SEATS && !seat) {
      send(ws, { t: 'error', build: BUILD, code: 'room_full' })
      ws.close(1013, 'room full')
      return
    }
    if (!seat) {
      seat = {
        id: randomUUID().slice(0, 8),
        resume: randomUUID(),
        name,
        admin: isAdmin,
        sponsor: isAdmin ? '관리자' : null,
        color,
        ws: null,
        connected: false,
        ready: false,
        kills: 0,
        deaths: 0,
        alive: true,
        pose: null,
        vehicle: null,
        lastPoseSeq: -1,
        lastSeen: Date.now(),
      }
      room.seats.set(seat.id, seat)
    } else {
      seat.name = name || seat.name
      seat.admin = seat.admin || isAdmin
    }
  }
  attachSeat(room, ws, seat)
  send(ws, {
    t: 'welcome',
    build: BUILD,
    room: room.code,
    seatId: seat.id,
    resumeToken: seat.resume,
    isHost: room.hostId === seat.id,
    admin: seat.admin,
    rules: { fragLimit: room.settings.fragLimit, mapSeed: room.settings.mapSeed, mapSize: room.settings.mapSize, aiCount: room.settings.aiCount, mode: room.settings.mode, difficulty: room.settings.difficulty || 'normal' },
    roomState: roomState(room),
    chat: room.chat.slice(-30),
  })
  roomMsg(room, { kind: 'join', seat: seat.id })
  systemChat(room, `${seat.name} 입장`)

  const pingTimer = setInterval(() => {
    if (ws.readyState === 1) {
      try {
        ws.ping()
      } catch {}
    }
  }, 25_000)

  ws.on('message', raw => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return
    const now = Date.now()
    seat.__msgWindow = seat.__msgWindow || []
    seat.__msgWindow.push(now)
    while (seat.__msgWindow.length && now - seat.__msgWindow[0] > 1000) seat.__msgWindow.shift()
    if (seat.__msgWindow.length > 400) return
    handleMessage(room, seat, ws, msg)
  })
  ws.on('close', () => {
    clearInterval(pingTimer)
    connections.delete(ws)
    if (seat.ws === ws) detachSeat(seat)
    roomMsg(room, { kind: 'leave', seat: seat.id })
  })
  ws.on('error', () => {
    connections.delete(ws)
  })
})

// Periodic referee + housekeeping.
setInterval(() => {
  const now = Date.now()
  for (const room of [...rooms.values()]) {
    refereeTick(room)
    // Drop seats whose resume grace expired.
    for (const s of [...room.seats.values()]) {
      if (!s.connected && s.disconnectedAt && now - s.disconnectedAt > RESUME_GRACE_MS) {
        room.seats.delete(s.id)
        if (room.hostId === s.id) {
          const next = [...room.seats.values()][0]
          room.hostId = next ? next.id : null
        }
        roomMsg(room, { kind: 'expire', seat: s.id })
      }
    }
    if (room.seats.size === 0 && now - room.lastActive > ROOM_IDLE_MS) rooms.delete(room.code)
    else if (room.seats.size === 0 && now - room.createdAt > 60_000) rooms.delete(room.code)
  }
}, 500)

httpServer.listen(PORT, HOST, () => {
  const actualPort = httpServer.address()?.port ?? PORT
  console.log(JSON.stringify({ service: 'ironrift', build: BUILD, port: actualPort, host: HOST, staticRoot: STATIC_ROOT || null }))
})

export { adminStats }
