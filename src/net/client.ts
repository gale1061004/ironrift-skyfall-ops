import type { Game } from '../game/game'

/**
 * Iron Rift multiplayer client for the `ironrift-v1` server protocol.
 *
 * Connects to `/ws?room=CODE&name=..&color=..&playerId=..&admin=..&resume=..`, owns the local
 * soldier pose (~20 Hz), relays remote poses into `Game.remotePlayers`, sends chat and kills to the
 * referee, and negotiates WebRTC voice with peers in the same room (mesh, offer/answer/candidate
 * relayed by the server). No external signalling server needed.
 */
export type NetSeat = {
  id: string
  name: string
  admin: boolean
  sponsor: string | null
  color: string
  connected: boolean
  ready: boolean
  kills: number
  deaths: number
  alive: boolean
}

export type NetEvents = {
  onWelcome?(info: { room: string; seatId: string; resumeToken: string; isHost: boolean; admin: boolean; rules: Record<string, unknown> }): void
  onRoom?(state: NetRoomState): void
  onChat?(msg: { from: string; fromId?: string; admin?: boolean; sponsor?: string | null; text: string; at: number; kind: string }): void
  onKill?(killer: string | null, victim: string, weapon: string, headshot: boolean): void
  onAnnounce?(text: string): void
  onOverlay?(text: string): void
  onSponsorPop?(name: string, text: string, everyOne: boolean): void
  onSpawnVehicle?(kind: string, at: { x: number; y: number; z: number } | null): void
  onAddAi?(count: number): void
  onError?(code: string): void
  onConnection?(connected: boolean): void
}

export type NetRoomState = {
  code: string
  phase: 'lobby' | 'countdown' | 'live' | 'ended'
  phaseEndsInMs: number
  hostId: string | null
  settings: { mode: string; mapSeed: number; mapSize: number; aiCount: number; fragLimit: number; difficulty?: string }
  seats: Record<string, NetSeat>
  winner: { id: string; name: string; kills: number } | null
  seq: number
  event?: { kind: string; seat?: string; reason?: string }
}

const BUILD = 'ironrift-v1'

export class NetClient {
  ws: WebSocket | null = null
  room = ''
  seatId = ''
  resumeToken = ''
  isHost = false
  admin = false
  connected = false
  state: NetRoomState | null = null
  private poseSeq = 0
  private poseTimer = 0
  private pingTimer = 0
  private reconnectTimer = 0
  private closedByUser = false
  private generation = 0
  private voiceEnabled = false
  private localStream: MediaStream | null = null
  private peers = new Map<string, RTCPeerConnection>()
  private audioEls = new Map<string, HTMLAudioElement>()
  /** ICE candidates that arrived before the peer had a remote description (early-trickle race). */
  private pendingIce = new Map<string, RTCIceCandidateInit[]>()
  private game: Game | null = null
  private opts: { name: string; color: string; playerId: string; adminToken: string }

  constructor(
    private readonly events: NetEvents,
    opts: { name: string; color: string; playerId: string; adminToken: string },
  ) {
    this.opts = opts
  }

  setOpts(opts: { name: string; color: string; playerId: string; adminToken: string }): void {
    this.opts = opts
  }

  attachGame(game: Game): void {
    this.game = game
  }

  /** Build the ws URL from the committed bootstrap (published) or the dev env override. */
  static async endpoint(): Promise<string> {
    try {
      const r = await fetch('./multiplayer/bootstrap.json', { cache: 'no-store' })
      if (r.ok) {
        const j = (await r.json()) as { signalingUrl?: string }
        if (j.signalingUrl) {
          // The static client may be served from the Webdev domain while the authoritative
          // server lives on Render — a relative /ws would then hit a host with no WS server
          // and loop on "연결 끊김 — 재연결 시도 중...".
          if (location.host.endsWith('.manus.game')) return 'wss://ironrift.onrender.com/ws'
          if (j.signalingUrl.startsWith('/')) {
            const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
            return `${proto}//${location.host}${j.signalingUrl}`
          }
          return j.signalingUrl
        }
      }
    } catch {
      /* fall through */
    }
    const env = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_SIGNALING_URL
    if (env) return env
    // Same-origin fallback: one Render service serves the static client + /ws together.
    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${proto}//${location.host}/ws`
    } catch {
      return ''
    }
  }

  async connect(roomCode: string): Promise<boolean> {
    this.closedByUser = false
    const base = await NetClient.endpoint()
    if (!base) {
      this.events.onError?.('not_configured')
      return false
    }
    const url = new URL(base)
    url.searchParams.set('name', this.opts.name)
    url.searchParams.set('color', this.opts.color)
    url.searchParams.set('playerId', this.opts.playerId)
    if (this.opts.adminToken) url.searchParams.set('admin', this.opts.adminToken)
    if (roomCode) url.searchParams.set('room', roomCode.toUpperCase())
    if (this.resumeToken && roomCode && roomCode.toUpperCase() === this.room) url.searchParams.set('resume', this.resumeToken)
    return this.open(url.toString(), roomCode)
  }

  /** Leave any current room and join a brand-new one (server assigns the code). */
  async createRoom(): Promise<boolean> {
    window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = 0
    this.room = ''
    this.seatId = ''
    this.resumeToken = ''
    this.isHost = false
    this.admin = false
    this.state = null
    this.connected = false
    return this.connect('')
  }

  private open(url: string, roomCode: string): boolean {
    this.closeSocketOnly()
    this.generation += 1
    const gen = this.generation
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch {
      this.events.onError?.('connect_failed')
      return false
    }
    this.ws = ws
    ws.onopen = () => {
      if (gen !== this.generation) return
      this.connected = true
      this.events.onConnection?.(true)
      this.startPoseLoop()
      this.startPingLoop()
    }
    ws.onmessage = ev => {
      if (gen !== this.generation) return
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>
        this.handle(msg)
      } catch {
        /* ignore malformed */
      }
    }
    ws.onclose = ev => {
      if (gen !== this.generation) return
      this.connected = false
      this.events.onConnection?.(false)
      this.stopLoops()
      if (this.voiceEnabled) this.teardownVoice()
      if (!this.closedByUser && ev.code !== 4001 && ev.code !== 4003 && ev.code !== 4004 && ev.code !== 1013) {
        window.clearTimeout(this.reconnectTimer)
        this.reconnectTimer = window.setTimeout(() => {
          if (gen !== this.generation) return
          if (!this.closedByUser) void this.connect(roomCode || this.room)
        }, 2500)
      }
    }
    ws.onerror = () => {
      if (gen !== this.generation) return
      try {
        ws.close()
      } catch {}
    }
    return true
  }

  private closeSocketOnly(): void {
    this.generation += 1
    window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = 0
    if (this.ws) {
      try {
        this.ws.onclose = null
        this.ws.close()
      } catch {}
      this.ws = null
    }
  }

  disconnect(): void {
    this.closedByUser = true
    this.stopLoops()
    if (this.voiceEnabled) this.teardownVoice()
    this.closeSocketOnly()
    this.connected = false
    this.events.onConnection?.(false)
  }

  private send(obj: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(obj))
      } catch {}
    }
  }

  private startPoseLoop(): void {
    this.stopPoseLoop()
    this.poseTimer = window.setInterval(() => {
      if (!this.game || !this.connected) return
      const phase = this.state?.phase
      if (phase !== 'live' && phase !== 'countdown' && phase !== 'lobby') return
      const p = this.game.localPose()
      this.poseSeq += 1
      this.send({ t: 'pose', pose: { ...p, seq: this.poseSeq }, vehicle: p.vehicle })
    }, 50)
  }

  private stopPoseLoop(): void {
    if (this.poseTimer) window.clearInterval(this.poseTimer)
    this.poseTimer = 0
  }

  private startPingLoop(): void {
    this.stopPingLoop()
    this.pingTimer = window.setInterval(() => this.send({ t: 'ping', echo: Date.now() }), 1000)
  }

  private stopPingLoop(): void {
    if (this.pingTimer) window.clearInterval(this.pingTimer)
    this.pingTimer = 0
  }

  private stopLoops(): void {
    this.stopPoseLoop()
    this.stopPingLoop()
  }

  private handle(msg: Record<string, unknown>): void {
    const t = String(msg.t || '')
    if (t === 'welcome') {
      this.room = String(msg.room || '')
      this.seatId = String(msg.seatId || '')
      this.resumeToken = String(msg.resumeToken || '')
      this.isHost = !!msg.isHost
      this.admin = !!msg.admin
      const rs = msg.roomState as NetRoomState | undefined
      if (rs) {
        this.state = rs
        this.syncRemoteSeats(rs)
      }
      const chat = (msg.chat as Array<Record<string, unknown>>) || []
      for (const c of chat) this.events.onChat?.(c as never)
      this.events.onWelcome?.({
        room: this.room,
        seatId: this.seatId,
        resumeToken: this.resumeToken,
        isHost: this.isHost,
        admin: this.admin,
        rules: (msg.rules as Record<string, unknown>) || {},
      })
      if (this.voiceEnabled) void this.ensureVoiceMesh()
    } else if (t === 'room') {
      const rs = msg.room as NetRoomState
      if (rs) {
        this.state = rs
        this.syncRemoteSeats(rs)
        this.events.onRoom?.(rs)
        // A seat that enables voice later never triggers our mesh build again unless we re-check
        // on every room update (the first side to enable has nobody to offer to yet).
        if (this.voiceEnabled) void this.ensureVoiceMesh()
        if (rs.event?.kind === 'match_end') this.game?.clearRemotePlayers()
      }
    } else if (t === 'pose') {
      const seat = String(msg.seat || '')
      const pose = msg.pose as { x: number; y: number; z: number; yaw: number; pitch: number; falling?: boolean; chute?: boolean; driving?: boolean } | undefined
      const vehicle = (msg.vehicle as { kind: string; speed: number } | null) || null
      if (seat && pose && this.game) {
        const s = this.state?.seats?.[seat]
        this.game.setRemotePose(seat, { ...pose, vehicle }, { name: s?.name, sponsor: s?.sponsor, color: s?.color, alive: s?.alive })
      }
    } else if (t === 'chat') {
      this.events.onChat?.(msg.msg as never)
    } else if (t === 'kill') {
      const killer = (msg.killer as string | null) ?? null
      const victim = String(msg.victim || '')
      const weapon = String(msg.weapon || 'M4')
      this.events.onKill?.(killer, victim, weapon, !!msg.headshot)
      if (this.game) {
        if (victim && victim !== this.seatId) this.game.killRemotePlayer(victim)
      }
    } else if (t === 'announce') {
      this.events.onAnnounce?.(String(msg.text || ''))
    } else if (t === 'overlay') {
      this.events.onOverlay?.(String(msg.text || ''))
    } else if (t === 'sponsor_pop') {
      this.events.onSponsorPop?.(String(msg.name || '후원자'), String(msg.text || '후원 감사합니다!'), !!msg.all)
    } else if (t === 'spawn_vehicle') {
      this.events.onSpawnVehicle?.(String(msg.kind || 'jeep'), (msg.at as { x: number; y: number; z: number } | null) || null)
    } else if (t === 'add_ai') {
      this.events.onAddAi?.(Number(msg.count) || 1)
    } else if (t === 'voice') {
      void this.handleVoiceSignal(String(msg.from || ''), String(msg.kind || ''), msg.payload)
    } else if (t === 'error') {
      this.events.onError?.(String(msg.code || 'error'))
    } else if (t === 'pong') {
      /* latency bookkeeping only */
    }
  }

  private syncRemoteSeats(rs: NetRoomState): void {
    if (!this.game) return
    for (const [id, s] of Object.entries(rs.seats || {})) {
      if (id === this.seatId) continue
      const prev = this.game.remotePlayers.get(id)
      if (!prev) {
        this.game.setRemotePose(id, { x: 0, y: -50, z: 0, yaw: 0, pitch: 0 }, { name: s.name, sponsor: s.sponsor, color: s.color, alive: s.alive })
      } else {
        prev.name = s.name
        prev.sponsor = s.sponsor
        prev.color = s.color
        prev.alive = s.alive
      }
      if (!s.connected && prev) {
        // Keep the ghost for the resume grace window; the server expires the seat later.
      }
    }
    for (const id of [...this.game.remotePlayers.keys()]) {
      if (!rs.seats[id]) this.game.removeRemotePlayer(id)
    }
  }

  // ─── public actions ────────────────────────────────────────────────────

  sendChat(text: string): void {
    const clean = text.trim().slice(0, 300)
    if (!clean) return
    this.send({ t: 'chat', text: clean })
  }

  setReady(ready: boolean): void {
    this.send({ t: 'ready', ready })
  }

  startMatch(): void {
    this.send({ t: 'start' })
  }

  updateSettings(settings: Partial<NetRoomState['settings']>): void {
    this.send({ t: 'settings', settings })
  }

  reportKill(victimSeat: string, weapon: string, headshot = false): void {
    this.send({ t: 'kill', victim: victimSeat, weapon, headshot })
  }

  reportDeath(killerSeat: string | null, weapon: string): void {
    this.send({ t: 'died', killer: killerSeat, weapon })
  }

  reportRespawn(): void {
    this.send({ t: 'respawn' })
  }

  adminAction(action: string, extra: Record<string, unknown> = {}): void {
    this.send({ t: 'admin', action, ...extra })
  }

  // ─── voice (WebRTC mesh through the server relay) ──────────────────────

  get voiceOn(): boolean {
    return this.voiceEnabled
  }

  async enableVoice(): Promise<boolean> {
    if (this.voiceEnabled) return true
    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
    } catch {
      return false
    }
    this.voiceEnabled = true
    if (this.connected) await this.ensureVoiceMesh()
    return true
  }

  disableVoice(): void {
    this.voiceEnabled = false
    this.teardownVoice()
  }

  private async ensureVoiceMesh(): Promise<void> {
    if (!this.voiceEnabled || !this.localStream || !this.state) return
    for (const id of Object.keys(this.state.seats)) {
      if (id === this.seatId) continue
      if (!this.peers.has(id)) await this.makePeer(id, id < this.seatId)
    }
  }

  private async makePeer(peerId: string, initiator: boolean): Promise<RTCPeerConnection | null> {
    if (!this.localStream) return null
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] })
    this.peers.set(peerId, pc)
    for (const track of this.localStream.getTracks()) pc.addTrack(track, this.localStream)
    pc.onicecandidate = ev => {
      if (ev.candidate) this.send({ t: 'voice', to: peerId, kind: 'candidate', payload: ev.candidate.toJSON() })
    }
    pc.ontrack = ev => {
      const stream = ev.streams[0]
      if (!stream) return
      let el = this.audioEls.get(peerId)
      if (!el) {
        el = document.createElement('audio')
        el.autoplay = true
        document.body.appendChild(el)
        this.audioEls.set(peerId, el)
      }
      el.srcObject = stream
      void el.play().catch(() => undefined)
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.peers.delete(peerId)
      }
    }
    if (initiator) {
      try {
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        this.send({ t: 'voice', to: peerId, kind: 'offer', payload: offer })
      } catch {
        /* peer gone */
      }
    }
    return pc
  }

  private async handleVoiceSignal(from: string, kind: string, payload: unknown): Promise<void> {
    if (!from || from === this.seatId) return
    let pc = this.peers.get(from)
    if (!pc) {
      if (!this.voiceEnabled || !this.localStream) return
      pc = (await this.makePeer(from, false)) ?? undefined
      if (!pc) return
    }
    try {
      if (kind === 'offer') {
        // Glare: both sides offered at once. The smaller seat id keeps its offer (same rule as
        // ensureVoiceMesh), the other side rolls back and answers instead of failing setRemote.
        if (pc.signalingState === 'have-local-offer') {
          if (this.seatId < from) return
          await pc.setLocalDescription({ type: 'rollback' })
        }
        await pc.setRemoteDescription(payload as RTCSessionDescriptionInit)
        await this.flushIce(from, pc)
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        this.send({ t: 'voice', to: from, kind: 'answer', payload: answer })
      } else if (kind === 'answer') {
        await pc.setRemoteDescription(payload as RTCSessionDescriptionInit)
        await this.flushIce(from, pc)
      } else if (kind === 'candidate' && payload) {
        // Candidates can beat the offer/answer: queue them until a remote description exists.
        if (!pc.remoteDescription) {
          const q = this.pendingIce.get(from) ?? []
          q.push(payload as RTCIceCandidateInit)
          this.pendingIce.set(from, q)
        } else {
          await pc.addIceCandidate(payload as RTCIceCandidateInit)
        }
      }
    } catch {
      /* stale signal */
    }
  }

  private async flushIce(peerId: string, pc: RTCPeerConnection): Promise<void> {
    const q = this.pendingIce.get(peerId)
    if (!q) return
    this.pendingIce.delete(peerId)
    for (const cand of q) {
      try {
        await pc.addIceCandidate(cand)
      } catch {
        /* stale candidate */
      }
    }
  }

  private teardownVoice(): void {
    for (const pc of this.peers.values()) {
      try {
        pc.close()
      } catch {}
    }
    this.peers.clear()
    this.pendingIce.clear()
    for (const el of this.audioEls.values()) el.remove()
    this.audioEls.clear()
    if (this.localStream) {
      for (const t of this.localStream.getTracks()) t.stop()
      this.localStream = null
    }
  }
}

export const NET_BUILD = BUILD
