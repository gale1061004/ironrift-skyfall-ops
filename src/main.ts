import './styles/main.css'
import { Audio } from './engine/audio'
import { I18n } from './engine/i18n'
import { Input } from './engine/input'
import { GameLoop } from './engine/loop'
import { SAVE_KEY, SaveStore, type SaveData } from './engine/save'
import type { Game, GameMode, WarMode } from './game/game'
import type { VehicleKind } from './game/vehicles'
import { NetClient, type NetRoomState } from './net/client'
import { RemoteRenderer } from './net/remotes'
import { Ui } from './ui/ui'

/**
 * Boot flow (staged streaming):
 *  1. The loading screen (with its painted backdrop) shows immediately.
 *  2. Code, Rapier WASM, the arena library and Stage 1 (rifle, shotgun, robot rig, VFX atlases,
 *     core SFX) load in parallel — exactly what the title screen and Wave 1 need.
 *  3. Title screen appears. Stages 2–4 (drones, heavies, boss) stream in the background one file at
 *     a time, pausing whenever combat heats up (many enemies/particles or rising frame time).
 *     Before a wave needs a stage, the game calls ensure(), which jumps it to the front.
 */
async function boot(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#game')!
  const firstRun = safeGet(SAVE_KEY) === null
  const save = new SaveStore()
  const i18n = new I18n()
  const input = new Input(canvas)
  const audio = new Audio()
  let game: Game | undefined
  let lockLostAt = 0
  const applySettings = (d: SaveData) => {
    input.sensitivity = d.sensitivity
    input.invertY = d.invertY
    audio.setVolumes(d.musicVolume, d.sfxVolume, d.muted)
    if (game) {
      game.reducedMotion = d.reducedMotion
      game.fovSetting = d.fov
    }
  }
  // ─── multiplayer state ───────────────────────────────────────────────
  const storedName = safeGet('ironrift:name') || save.data.playerName || 'PLAYER'
  const playerId = safeGet('ironrift:playerId') || (() => {
    const id = `p-${Math.random().toString(36).slice(2, 10)}`
    try { localStorage.setItem('ironrift:playerId', id) } catch {}
    return id
  })()
  let adminToken = safeGet('ironrift:admin') || ''
  let myName = storedName
  let myColor = safeGet('ironrift:color') || '#ffd35c'
  let net: NetClient | null = null
  let remotes: RemoteRenderer | null = null
  let chatHeld = false
  let lastLobbySlot = -1
  const isAdminPath = location.pathname.replace(/\/$/, '') === '/admin'
  const urlRoom = new URLSearchParams(location.search).get('room')?.toUpperCase() || ''
  const applyRoomState = (rs: NetRoomState) => {
    const seats = Object.values(rs.seats || {})
    const ranked = [...seats].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths || a.name.localeCompare(b.name))
    const names = ranked.map((s, i) => `${i + 1}. ${s.name}${s.sponsor ? ` (${s.sponsor})` : ''}${s.admin ? ' 👑' : ''} · ${s.kills}킬/${s.deaths}데스${s.connected ? '' : ' (오프라인)'}${rs.hostId === s.id ? ' · 방장' : ''}`).join('\n')
    ui.setLobbyRoom(rs.code, names || '참가자 없음')
    ui.setLobbyStatus(`방 ${rs.code} · ${rs.phase}${rs.hostId && net && rs.hostId === net.seatId ? ' · 당신은 방장입니다' : ''}`)
    if (net?.admin) ui.setAdminStatus(`관리자 로그인됨 · 방 ${rs.code} · ${seats.filter(s => s.connected).length}명 접속`)
    // 3D 대기섬: seat the local player on their ring slot (once per seat index); hide panels on start.
    if (game && rs.phase === 'lobby' && game.mode === 'lobby' && net) {
      const ids = Object.keys(rs.seats || {})
      const myIdx = ids.indexOf(net.seatId)
      if (myIdx >= 0 && myIdx !== lastLobbySlot) {
        lastLobbySlot = myIdx
        game.placeLobbySlot(myIdx)
      }
    }
    if ((rs.phase === 'countdown' || rs.phase === 'live') && ui.screen === 'lobby') {
      ui.show('hud')
      if (game && game.mode === 'lobby') {
        game.startWarzone({ mode: 'multi', aiCount: (rs.settings?.aiCount ?? 8) })
      }
    }
  }
  const handleAdminIntent = (action: string, payload: Record<string, unknown> = {}) => {
    if (action === '__create_room__') {
      if (!net) net = makeNet()
      net.setOpts({ name: myName, color: myColor, playerId, adminToken })
      lastLobbySlot = -1
      ui.setLobbyStatus('새 방 만드는 중…')
      void net.createRoom()
      return
    }
    if (action === '__join_room__') {
      const code = String(payload.code || '').toUpperCase()
      if (!code) return
      if (!net) {
        net = makeNet()
      }
      net.setOpts({ name: myName, color: myColor, playerId, adminToken })
      void net.connect(code)
      ui.setLobbyStatus(`방 ${code} 참가 시도 중…`)
      return
    }
    if (action === '__leave_room__') {
      net?.disconnect()
      net = null
      game?.clearRemotePlayers()
      game?.toTitle()
      ui.setLobbyRoom('', '')
      ui.setLobbyStatus('서버에 연결되지 않음')
      ui.show('title')
      input.unlockPointer()
      return
    }
    if (action === '__host_start__') {
      net?.startMatch()
      return
    }
    if (action === '__admin_login__') {
      adminToken = String(payload.token || '')
      try { localStorage.setItem('ironrift:admin', adminToken) } catch {}
      ui.setAdminStatus(adminToken ? '관리자 토큰 저장됨 — 방에 참가하면 관리자 권한이 적용됩니다' : '토큰 없음')
      if (!net) net = makeNet()
      net.setOpts({ name: myName, color: myColor, playerId, adminToken })
      void net.connect(net.room || urlRoom)
      return
    }
    if (action === '__admin_logout__') {
      adminToken = ''
      try { localStorage.removeItem('ironrift:admin') } catch {}
      net?.disconnect()
      net = null
      ui.setAdminStatus('관리자 로그아웃')
      return
    }
    if (action === '__regen_map__') {
      const size = Number(payload.size) || 1600
      const seed = Number(payload.seed) || 20261223
      const mountain = Number(payload.mountain) || 1
      const townDensity = Number(payload.townDensity) || 1
      if (game) {
        game.regenerateMap({ size, seed, mountain, waterLevel: game.mapParams.waterLevel, townDensity, roadCount: game.mapParams.roadCount })
        ui.showOverlayText(`새 맵 생성: ${size}m · 시드 ${seed}`)
      }
      net?.updateSettings({ mapSeed: seed, mapSize: size })
      return
    }
    if (action === '__set_character__') {
      const weapon = (['rifle', 'shotgun', 'rocket'].includes(String(payload.weapon)) ? String(payload.weapon) : 'rifle') as 'rifle' | 'shotgun' | 'rocket'
      const armor = Math.max(50, Math.min(300, Number(payload.armor) || 150))
      const speed = Math.max(0.7, Math.min(1.4, Number(payload.speed) || 1))
      const color = String(payload.color || '#ffd35c')
      myColor = color
      try { localStorage.setItem('ironrift:color', color) } catch {}
      if (game) {
        game.loadout = { weapon, armor, speed, color }
        game.applyLoadout()
      }
      ui.showOverlayText(`캐릭터 적용: ${weapon} · 방어구 ${armor} · 속도 x${speed}`)
      return
    }
    if (action === '__set_nick__') {
      const name = String(payload.name || '').trim().slice(0, 16)
      if (!name) return
      myName = name
      try { localStorage.setItem('ironrift:name', name) } catch {}
      save.update({ playerName: name })
      if (game) game.playerName = name
      if (!net) net = makeNet()
      net.setOpts({ name: myName, color: myColor, playerId, adminToken })
      void net.connect(net.room || urlRoom)
      return
    }
    if (action === '__skin__') {
      // High-quality AI skin prompt (site-owned generator): recolor the soldier/vehicle.
      const hues = ['#ffd35c', '#ff5c78', '#58c8ff', '#5cff8a', '#c58cff', '#ffb040', '#4affd2', '#ffffff']
      myColor = hues[Math.floor(Math.random() * hues.length)]
      try { localStorage.setItem('ironrift:color', myColor) } catch {}
      if (game) {
        game.applySkin(myColor)
      }
      ui.showOverlayText('AI 스킨 생성 완료 — 캐릭터·차량에 적용되었습니다')
      return
    }
    if (action === '__difficulty__') {
      const d = (['easy', 'normal', 'hard', 'nightmare'].includes(String(payload.difficulty)) ? String(payload.difficulty) : 'normal') as 'easy' | 'normal' | 'hard' | 'nightmare'
      game?.setDifficulty(d)
      net?.updateSettings({ difficulty: d })
      return
    }
    if (action === '__sponsor_pop__') {
      // Local/demo sponsor pop (also sent to the room by the server when connected).
      const who = String(payload.name || myName)
      const amt = String(payload.text || '후원 감사합니다!')
      ui.showSponsorPop(who, amt, payload.all === true || payload.all === 'true')
      if (net?.connected) net.adminAction('sponsor_pop', payload)
      return
    }
    // Server admin actions (broadcast/overlay/kick/ban/set_sponsor/spawn_vehicle/add_ai/start/end).
    net?.adminAction(action, payload)
    if (action === 'spawn_vehicle' && game) {
      const kind = (['buggy', 'jeep', 'truck'].includes(String(payload.kind)) ? String(payload.kind) : 'jeep') as VehicleKind
      game.adminSpawnVehicle(kind)
    }
    if (action === 'add_ai' && game) {
      game.adminAddAi(Math.max(1, Math.min(20, Number(payload.count) || 1)))
    }
  }
  const makeNet = (): NetClient => {
    const c = new NetClient(
      {
        onWelcome: info => {
          ui.setLobbyStatus(`방 ${info.room} 참가 완료${info.isHost ? ' · 당신은 방장입니다' : ''}`)
          if (info.admin) ui.setAdminStatus(`관리자 로그인됨 · 방 ${info.room}`)
          if (game) {
            game.playerName = myName
          }
          const rs = c.state
          if (rs) applyRoomState(rs)
        },
        onRoom: rs => {
          applyRoomState(rs)
          const d = (rs.settings as { difficulty?: string })?.difficulty
          if (d && ['easy', 'normal', 'hard', 'nightmare'].includes(d)) game?.setDifficulty(d as 'easy' | 'normal' | 'hard' | 'nightmare')
        },
        onChat: m => {
          ui.appendChat(m.from || 'PLAYER', m.text || '', { admin: !!m.admin, sponsor: m.sponsor ?? null, system: m.kind === 'system' })
        },
        onKill: (killer, victim, weapon) => {
          if (!game || !net) return
          const kName = killer ? (net.state?.seats[killer]?.name ?? 'PLAYER') : 'WORLD'
          const vName = victim === net.seatId ? 'YOU' : (net.state?.seats[victim]?.name ?? 'PLAYER')
          ui.events.killfeed({
            killer: kName,
            victim: vName,
            weapon,
            headshot: false,
            killerIsPlayer: killer === net.seatId,
            victimIsPlayer: victim === net.seatId,
            killerColor: killer ? (net.state?.seats[killer]?.color ?? '#ffd35c') : '#ccc',
            victimColor: victim === net.seatId ? '#ffffff' : (net.state?.seats[victim]?.color ?? '#ccc'),
          })
          if (victim === net.seatId) {
            // Remote death: respawn after a short delay handled by the server phase.
            window.setTimeout(() => net?.reportRespawn(), 3000)
          }
        },
        onAnnounce: text => ui.showAnnounce(text),
        onOverlay: text => ui.showOverlayText(text),
        onSponsorPop: (name, text, everyOne) => ui.showSponsorPop(name, text, everyOne),
        onSpawnVehicle: (kind, at) => {
          if (!game) return
          const k = (['buggy', 'jeep', 'truck'].includes(kind) ? kind : 'jeep') as VehicleKind
          void at
          game.adminSpawnVehicle(k)
        },
        onAddAi: n => game?.adminAddAi(n),
        onError: code => {
          ui.setLobbyStatus(code === 'not_configured' ? '멀티플레이 서버가 설정되지 않았습니다 (bootstrap.json signalingUrl)' : `오류: ${code}`)
          ui.events.message(code === 'not_configured' ? '멀티플레이 서버 미설정' : `오류: ${code}`, 'warn')
        },
        onConnection: connected => {
          if (connected) {
            ui.setLobbyStatus(c.room ? `서버 연결됨 · 방 ${c.room} 참가 중` : '서버 연결됨 — 방 배정 대기 중…')
          } else {
            ui.setLobbyStatus('연결 끊김 — 재연결 시도 중…')
          }
        },
      },
      { name: myName, color: myColor, playerId, adminToken },
    )
    if (game) c.attachGame(game)
    return c
  }
  const startMatch = (mode?: GameMode) => {
    if (!game) return
    audio.unlock()
    audio.retryMusic()
    ui.resetHud()
    game.start(mode ?? game.gameMode)
    ui.show('hud')
    loop.resetAccumulator()
    input.lockPointer()
  }
  const startWarzone = (mode: WarMode) => {
    if (!game) return
    audio.unlock()
    audio.retryMusic()
    ui.resetHud()
    game.playerName = myName
    game.startWarzone({ mode, aiCount: mode === 'ai' ? 14 : mode === 'multi' ? 8 : 0 })
    ui.show('hud')
    loop.resetAccumulator()
    input.lockPointer()
  }
  const toggleVoice = async () => {
    if (!net) net = makeNet()
    if (game && !net.connected) net.attachGame(game)
    if (net.voiceOn) {
      net.disableVoice()
      ui.setVoiceLabel(false)
      ui.events.message('음성채팅 끔')
      return
    }
    const ok = await net.enableVoice()
    ui.setVoiceLabel(ok)
    ui.events.message(ok ? '음성채팅 켜짐 — 방 참가자와 통화됩니다' : '마이크 권한이 거부되었습니다', ok ? 'good' : 'warn')
  }
  const pause = () => {
    if (game?.mode !== 'playing' && game?.mode !== 'countdown') return
    if (game.choosingPerk) return
    game.pause()
    ui.show('pause')
    input.unlockPointer()
  }
  const resume = () => {
    if (game?.mode !== 'paused') return
    game.resume()
    ui.show('hud')
    loop.resetAccumulator()
    if (!game.choosingPerk) input.lockPointer()
  }
  const pickPerk = (i: number) => {
    if (!game?.choosingPerk) return
    game.choosePerk(i)
    if (game.mode === 'playing') input.lockPointer()
  }
  const ui = new Ui(i18n, save, audio, {
    play: mode => startMatch(mode),
    playWarzone: mode => startWarzone(mode),
    openMultiplayer: () => {
      ui.push('lobby')
      if (!net) net = makeNet()
      if (game) {
        net.attachGame(game)
        if (game.mode !== 'lobby' && game.mode !== 'playing' && game.mode !== 'countdown') {
          game.enterLobbyIsland(0)
        }
      }
      if (!net.connected) {
        ui.setLobbyStatus('서버 연결 중…')
        void net.connect(urlRoom)
      } else {
        ui.setLobbyStatus(`서버 연결됨 · 방 ${net.room} 참가 중`)
      }
      input.lockPointer()
    },
    chatSend: text => {
      if (net?.connected) net.sendChat(text)
      else ui.appendChat(myName, text)
    },
    chatOpen: open => {
      chatHeld = open
      if (open) input.unlockPointer()
    },
    adminAction: (action, payload) => handleAdminIntent(action, payload || {}),
    toggleVoice: () => void toggleVoice(),
    restart: () => startMatch(),
    resume,
    quit: () => {
      game?.toTitle()
      ui.resetHud()
      ui.show('title')
      input.unlockPointer()
    },
    settings: patch => {
      const qualityChanged = patch.quality !== undefined && patch.quality !== save.data.quality
      save.update(patch)
      applySettings(save.data)
      if (qualityChanged && game) {
        game.renderer.applyQuality(save.data.quality)
        game.setQuality()
      }
    },
    pickPerk,
  })
  ui.show('boot')
  applySettings(save.data)
  // Keep the spark layer and loading tips alive while the heavy modules download.
  let bootRaf = 0
  let bootLast = performance.now()
  const bootTick = (now: number) => {
    ui.tick(Math.min(0.05, (now - bootLast) / 1000))
    bootLast = now
    bootRaf = requestAnimationFrame(bootTick)
  }
  bootRaf = requestAnimationFrame(bootTick)

  const parts = { code: 0, library: 0, stage: 0 }
  const progress = (label?: string) => ui.setBootProgress(0.04 + parts.code * 0.16 + parts.library * 0.5 + parts.stage * 0.3, label)
  progress('INITIALISING RIFT')
  const [{ Game }, { Renderer, suggestQuality }, physics, { Assets }, { loadLibrary }, { StageLoader }] = await Promise.all([
    import('./game/game'),
    import('./engine/renderer'),
    import('./engine/physics'),
    import('./engine/assets'),
    import('./game/library'),
    import('./game/stages'),
    document.fonts.ready,
  ])
  await physics.initPhysics()
  parts.code = 1
  progress('BUILDING ARENA')
  if (firstRun) {
    save.update({ quality: suggestQuality() })
    ui.refreshSettings()
  }
  const renderer = new Renderer(canvas, save.data.quality)
  const assets = new Assets()
  const aniso = renderer.gl.capabilities.getMaxAnisotropy()
  const loader = new StageLoader(assets, audio, aniso)
  const [lib] = await Promise.all([
    loadLibrary(assets, aniso, p => {
      parts.library = p
      progress()
    }),
    loader.boot(p => {
      parts.stage = p
      progress(p < 1 ? 'ARMING WAVE 1' : undefined)
    }),
  ])
  progress('CALIBRATING OPTICS')
  game = new Game(renderer, input, audio, lib, loader.staged, loader, {
    ...ui.events,
    perks: offer => {
      ui.events.perks(offer)
      // Free the cursor so the perk cards can be clicked; re-lock after the pick.
      if (offer) input.unlockPointer()
    },
    perkChosen: i => ui.perkChosen(i),
    ended: (match, summary) => {
      input.unlockPointer()
      ui.showResults(match, game!.standings(), summary)
    },
  })
  applySettings(save.data)
  const g = game
  g.playerName = myName
  // Remote soldier rendering + net callbacks into the live game.
  remotes = new RemoteRenderer(g.scene)
  if (!net) net = makeNet()
  net.attachGame(g)
  g.onLocalDeath = weapon => {
    if (net?.connected) net.reportDeath(null, weapon)
  }
  g.onLanded = () => {
    if (net?.connected) net.reportRespawn()
  }
  if (isAdminPath) {
    ui.setAdminStatus(adminToken ? '관리자 토큰이 저장되어 있습니다' : '관리자 아님 — 토큰을 입력하세요')
  }
  if (urlRoom) {
    // Invite link: go straight to the 3D lobby island instead of sitting on the title screen
    // (the room join itself happens over the socket below).
    ui.push('lobby')
    if (g.mode !== 'lobby') g.enterLobbyIsland(0)
    ui.setLobbyStatus(`방 ${urlRoom} 참가 시도 중…`)
    void net.connect(urlRoom)
  }
  if (import.meta.env.DEV) {
    const [{ registerGameTuning }, { tuning }] = await Promise.all([import('../scripts/manus-tuning/adapter.js'), import('./game/tuning')])
    await registerGameTuning(tuning)
  }
  // Warm up shaders for every material present so the first explosion does not hitch.
  renderer.gl.compile(g.scene, g.camera)

  // Background streaming waits while the fight is heavy (enemy/VFX counts or slow frames).
  let frameAvg = 16
  loader.isBusy = () => g.isBusy() || frameAvg > 21 || document.hidden
  const loop = new GameLoop({
    step: dt => g.step(dt),
    render: (alpha, frameSeconds) => {
      frameAvg += (Math.min(0.1, frameSeconds) * 1000 - frameAvg) * 0.05
      // Real frame time drives the VFX budget (bulk emitters shed particles when frames run long).
      g.fx.frameTime(frameSeconds * 1000)
      input.update()
      if (input.consume('pause') && performance.now() - lockLostAt > 300) {
        if (g.mode === 'playing' || g.mode === 'countdown') pause()
        else if (g.mode === 'paused' && ui.screen === 'pause') resume()
      }
      // Keyboard perk selection (1–3) while the perk cards are up.
      if (g.choosingPerk) {
        if (input.consume('slot1')) pickPerk(0)
        else if (input.consume('slot2')) pickPerk(1)
        else if (input.consume('slot3')) pickPerk(2)
      }
      // T / Enter opens chat (never while a perk pick or menu owns the keyboard).
      if (!chatHeld && !g.choosingPerk && (g.mode === 'playing' || g.mode === 'countdown') && input.consume('chat')) {
        ui.openChat()
      }
      // N toggles voice inside the game (works under pointer lock, no click needed).
      if (!chatHeld && !g.choosingPerk && (g.mode === 'playing' || g.mode === 'countdown') && input.consume('voice')) {
        void toggleVoice()
      }
      remotes?.sync(g, frameSeconds)
      if (g.mapOpen) ui.drawFullMap(g.mapSnapshot())
      g.render(alpha, frameSeconds)
      ui.tick(frameSeconds)
      if (g.mode === 'playing' || g.mode === 'countdown' || g.mode === 'ended' || g.mode === 'paused') {
        const pxPerRad = window.innerHeight / 2 / Math.tan((g.camera.fov * Math.PI) / 360)
        ui.updateHud(g.hud(), g.standings(), input.held('scoreboard'), pxPerRad, frameSeconds)
      }
    },
  })
  cancelAnimationFrame(bootRaf)
  ui.setBootProgress(1, 'READY')
  loop.start()
  document.addEventListener('pointerlockchange', () => {
    // Browsers release pointer lock on Escape without delivering the key: treat that as pause.
    if (!document.pointerLockElement && (g.mode === 'playing' || g.mode === 'countdown') && input.method === 'keyboard' && !g.choosingPerk) {
      lockLostAt = performance.now()
      pause()
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause()
  })
  window.addEventListener('game:pause', pause)
  canvas.addEventListener('click', () => {
    if ((g.mode === 'playing' || g.mode === 'countdown') && !g.choosingPerk) input.lockPointer()
  })
  // First gesture unlocks audio and (re)starts music blocked by the autoplay policy.
  const gesture = () => {
    audio.unlock()
    audio.retryMusic()
  }
  window.addEventListener('pointerdown', gesture)
  window.addEventListener('keydown', gesture)
  window.setTimeout(() => {
    if (isAdminPath) {
      ui.show('title')
      ui.push('admin')
    } else {
      ui.show('title')
    }
    document.getElementById('boot-ph')?.remove()
    audio.playMusic('title', 1.5)
    // Background streaming starts once the title is up.
    window.setTimeout(() => loader.startBackground(), 600)
  }, 250)
  // Debug/test hook (read-only use): smoke tests inspect match state through it.
  ;(window as unknown as { __game: unknown }).__game = { game: g, ui, input, save, loader, audio }
}

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

boot().catch(err => {
  console.error(err)
  const el = document.getElementById('ui')
  if (el) el.innerHTML = `<div class="fatal">Failed to start: ${String((err as Error)?.message ?? err).replace(/[<>&]/g, '')}</div>`
})
