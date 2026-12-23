import type { Audio } from '../engine/audio'
import type { I18n } from '../engine/i18n'
import { insertScore, type Quality, type SaveData, type SaveStore } from '../engine/save'
import type { GameEvents, GameMode, HudState, KillFeedEntry, RunSummary, ShardKind, StylePop, WaveBanner } from '../game/game'
import { RANK_COLOR, type Perk } from '../game/onslaught'
import { accuracy, formatClock, type Combatant, type MatchState, type Medal } from '../game/rules'
import type { HitKind } from '../game/weapons'
import { Sparks } from './sparks'

export type Screen = 'boot' | 'title' | 'hud' | 'pause' | 'settings' | 'controls' | 'results' | 'lobby' | 'admin'

export type UiActions = {
  play(mode: GameMode): void
  resume(): void
  restart(): void
  quit(): void
  settings(patch: Partial<SaveData>): void
  pickPerk(i: number): void
  // Warzone / multiplayer / admin hooks (wired in main.ts).
  playWarzone?(mode: 'single' | 'ai' | 'multi'): void
  openMultiplayer?(): void
  chatSend?(text: string): void
  chatOpen?(open: boolean): void
  adminAction?(action: string, payload?: Record<string, unknown>): void
  toggleVoice?(): void
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (html) e.innerHTML = html
  return e
}
const icon = (name: string, cls = '') => `<i class="ico ${cls}" style="--ico:url(assets/ui/icon_${name}.webp)"></i>`

const CONTROLS: [string, string][] = [
  ['W A S D', 'Move / drive'],
  ['Mouse', 'Look'],
  ['Left click', 'Fire'],
  ['Right click', 'Aim down sights'],
  ['R', 'Reload'],
  ['Shift', 'Sprint'],
  ['Space', 'Jump / handbrake in vehicle'],
  ['C / Ctrl', 'Hold to crouch behind cover · tap while running to slide'],
  ['G', 'Frag grenade'],
  ['F', 'Parachute — deploy while falling or you will not survive the drop'],
  ['E', 'Enter / exit vehicle'],
  ['T / Enter', 'Chat'],
  ['M', 'Full map — landmarks, players'],
  ['B', 'Toggle 1st / 3rd person camera'],
  ['X / 4', 'Cycle scope — off / 2x / 4x / 8x (hold RMB to aim)'],
  ['V', 'Overdrive (when the ring is full)'],
  ['1 / 2 / 3', 'Rifle / Shotgun / Rocket launcher · pick perks'],
  ['Wheel · Q', 'Cycle · last weapon'],
  ['Tab (hold)', 'Scoreboard (Deathmatch)'],
  ['Esc', 'Pause'],
]
const RANK_TITLE = ['DESTRUCTIVE', 'CHAOTIC', 'BRUTAL', 'ANARCHIC', 'SAVAGE', 'SADISTIC', 'RIFTBREAKER']
const RANK_LETTER = ['D', 'C', 'B', 'A', 'S', 'SS', 'SSS']
const TIPS = [
  'Kill fast and stylishly: headshots, slide kills, air kills and weapon swaps all feed the style meter.',
  'Enemies burst into Rift Shards. Green heals, blue plates armor, amber reloads. Get close to collect.',
  'Point-blank shotgun kills shower extra health shards. Aggression is your healing.',
  'Fill the Overdrive ring, then press F: +50% damage, faster fire and a bottomless magazine.',
  'Exo heavies carry a glowing power cell on their back. Flank them for triple damage.',
  'The Warden slams the ground in a ring. Jump over the shockwave.',
  'Hounds charge and self-destruct when badly damaged. Finish them or sidestep.',
]
const ordinal = (n: number) => `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`
const SHARD_COL: Record<ShardKind, string> = { health: '#5cff8a', armor: '#58c8ff', ammo: '#ffc23f' }

export class Ui {
  screen: Screen = 'boot'
  readonly adminEnabled: boolean
  private readonly root: HTMLElement
  private readonly screens = new Map<Screen, HTMLElement>()
  private stack: Screen[] = []
  private readonly E: Record<string, HTMLElement> = {}
  readonly sparks: Sparks
  private feed: HTMLElement[] = []
  private medalQueue: string[] = []
  private medalT = 0
  private hitT = 0
  private countdownEl!: HTMLElement
  private deathEl!: HTMLElement
  private board!: HTMLElement
  private boardRows = ''
  private lastKey = ''
  private armorRegenWas = false
  private armorWas = 0
  private regenSparkT = 0
  private lastRank = -1
  private lastReload = 0
  private lastOdReady = false
  private styleRows: HTMLElement[] = []
  private perkEls: HTMLElement[] = []
  private tipT = 0
  private tipI = 0
  mode: GameMode = 'onslaught'

  constructor(private readonly t: I18n, private readonly save: SaveStore, private readonly audio: Audio, private readonly actions: UiActions) {
    this.root = document.getElementById('ui')!
    // Admin UI exists ONLY on the /admin path. On the normal game path the
    // admin screen node is never created, so no login page can appear there.
    this.adminEnabled = location.pathname.replace(/\/$/, '') === '/admin'
    this.buildBoot()
    this.buildTitle()
    this.buildHud()
    this.buildLobby()
    if (this.adminEnabled) this.buildAdmin()
    this.buildPause()
    this.buildSettings()
    this.buildControls()
    this.buildResults()
    this.sparks = new Sparks(this.root)
    window.addEventListener('keydown', e => {
      if (e.code === 'Escape' && (this.screen === 'settings' || this.screen === 'controls')) this.back()
    })
  }

  private add(screen: Screen, node: HTMLElement): HTMLElement {
    node.classList.add('screen', `screen-${screen}`)
    node.hidden = true
    this.root.appendChild(node)
    this.screens.set(screen, node)
    return node
  }

  private button(label: string, onClick: () => void, cls = '', sub = ''): HTMLButtonElement {
    const b = el('button', `btn ${cls}`, `<span>${label}</span>${sub ? `<small>${sub}</small>` : ''}`)
    b.addEventListener('click', () => {
      this.audio.unlock()
      this.audio.play('ui_confirm', { volume: 0.7, jitter: 0 })
      const r = b.getBoundingClientRect()
      this.sparks.burst(r.left + r.width * 0.5, r.top + r.height * 0.5, { count: 40, speed: 420, color: '#ffb040' })
      onClick()
    })
    b.addEventListener('mouseenter', () => {
      this.audio.play('ui_hover', { volume: 0.35, jitter: 0.05 })
      const r = b.getBoundingClientRect()
      this.sparks.burst(r.left + 6, r.top + r.height / 2, { count: 10, speed: 200, color: '#ff9a2e', angle: Math.PI, spread: 1.2, life: 0.4 })
      this.sparks.burst(r.right - 6, r.top + r.height / 2, { count: 10, speed: 200, color: '#ff9a2e', angle: 0, spread: 1.2, life: 0.4 })
    })
    return b
  }

  show(screen: Screen): void {
    if (screen === 'admin' && !this.adminEnabled) return
    this.stack = []
    this.swap(screen)
  }
  push(screen: Screen): void {
    if (screen === 'admin' && !this.adminEnabled) return
    this.stack.push(this.screen)
    this.swap(screen)
  }
  back(): void {
    const prev = this.stack.pop()
    this.audio.play('ui_hover', { volume: 0.5, rate: 0.8 })
    if (prev) this.swap(prev)
  }

  private swap(screen: Screen): void {
    const overHud = screen === 'pause' || ((screen === 'settings' || screen === 'controls') && this.stack.includes('pause'))
    for (const [name, node] of this.screens) node.hidden = name !== screen && !(name === 'hud' && overHud)
    this.screen = screen
    document.body.dataset.screen = screen
    this.sparks.trickle(screen === 'title' || screen === 'boot' ? 26 : screen === 'results' ? 14 : 0)
    if (screen === 'title') this.refreshTitle()
  }

  /** Per-frame: animate the HUD spark layer (also on menus). */
  tick(dt: number): void {
    this.sparks.update(dt)
    if (this.screen === 'boot') {
      this.tipT -= dt
      if (this.tipT <= 0) {
        this.tipT = 4.5
        const tip = this.screens.get('boot')!.querySelector<HTMLElement>('.boot-tip')!
        tip.textContent = TIPS[this.tipI++ % TIPS.length]
        tip.classList.remove('in')
        void tip.offsetWidth
        tip.classList.add('in')
      }
    }
  }

  // ─── boot / loading ──────────────────────────────────────────────────
  private buildBoot(): void {
    const n = el('div', '', `
      <div class="boot-art"></div>
      <div class="boot-wrap">
        <div class="logo"><span class="logo-a">IRON RIFT</span><span class="logo-b">ONSLAUGHT</span></div>
        <div class="boot-bar"><i></i><b></b></div>
        <div class="boot-row"><span class="boot-label">INITIALISING RIFT</span><span class="boot-pct">0%</span></div>
        <div class="boot-tip"></div>
      </div>`)
    this.add('boot', n)
  }

  setBootProgress(p: number, label?: string): void {
    const n = this.screens.get('boot')!
    const v = Math.max(0.02, Math.min(1, p))
    n.querySelector<HTMLElement>('.boot-bar i')!.style.transform = `scaleX(${v})`
    n.querySelector<HTMLElement>('.boot-bar b')!.style.left = `${v * 100}%`
    n.querySelector('.boot-pct')!.textContent = `${Math.round(v * 100)}%`
    if (label) n.querySelector('.boot-label')!.textContent = label
    const bar = n.querySelector<HTMLElement>('.boot-bar')!.getBoundingClientRect()
    if (bar.width && Math.random() < 0.6) this.sparks.burst(bar.left + bar.width * v, bar.top + bar.height / 2, { count: 6, speed: 260, angle: -Math.PI / 2, spread: 2.2, life: 0.5 })
  }

  // ─── title ───────────────────────────────────────────────────────────
  private buildTitle(): void {
    const n = el('div', '', `
      <div class="title-art"></div>
      <div class="title-left">
        <div class="kicker">SKYFALL OPS · HUGE WARZONE · MULTIPLAYER</div>
        <div class="logo big"><span class="logo-a">IRON RIFT</span><span class="logo-b">ONSLAUGHT</span></div>
        <div class="tagline">북한 침투 강하 — 전투기가 폭발하면 [F]로 낙하산을 펼쳐라. 1600m 전장과 차량, AI 대전과 멀티 대전.</div>
        <div class="menu"></div>
        <div class="best"></div>
      </div>
      <div class="title-foot">Iron Rift Skyfall Ops · WASD + mouse · gamepad supported · 음성채팅은 멀티 로비에서 켭니다</div>`)
    n.querySelector('.menu')!.append(
      this.button('싱글 대전', () => this.actions.playWarzone?.('single'), 'primary', '혼자 강하 · 맵 탐색 · 차량 운전'),
      this.button('AI 대전', () => this.actions.playWarzone?.('ai'), '', 'AI 병사들과의 전투'),
      this.button('멀티플레이 대전', () => this.actions.openMultiplayer?.(), '', '방 코드 · 대기섬 · 음성채팅'),
      this.button('ONSLAUGHT', () => this.actions.play('onslaught'), '', '8 waves · boss fight'),
      this.button('DEATHMATCH', () => this.actions.play('deathmatch'), '', '6-bot free-for-all'),
      this.button(this.t.t('menu.controls'), () => this.push('controls')),
      this.button(this.t.t('menu.settings'), () => this.push('settings')),
    )
    this.add('title', n)
  }

  private refreshTitle(): void {
    const n = this.screens.get('title')!
    const lb = this.save.data.leaderboard
    const o = lb.find(e => e.name === 'ONSLAUGHT')
    const d = lb.find(e => e.name !== 'ONSLAUGHT')
    const parts: string[] = []
    if (o) parts.push(`ONSLAUGHT BEST <b>${o.score.toLocaleString('en-US')}</b>`)
    if (d) parts.push(`DEATHMATCH BEST <b>${d.score.toLocaleString('en-US')}</b>`)
    n.querySelector('.best')!.innerHTML = parts.join(' &nbsp;·&nbsp; ')
  }

  setFragLimit(_n: number): void {}

  // ─── HUD ─────────────────────────────────────────────────────────────
  private buildHud(): void {
    const n = el('div', '', `
      <div class="od-frame"></div>
      <div class="lowhp"></div>
      <div class="xh-wrap">
        <svg class="od-ring" viewBox="0 0 100 100"><circle class="od-bg" cx="50" cy="50" r="44"/><circle class="od-fg" cx="50" cy="50" r="44"/></svg>
        <div class="od-lbl">OVERDRIVE</div>
        <div class="xhair"><i class="t"></i><i class="b"></i><i class="l"></i><i class="r"></i><b></b></div>
        <div class="hitmark"><i></i><i></i><i></i><i></i></div>
      </div>
      <div class="dmg-ring"></div>
      <div class="reload"><i></i></div>
      <div class="ammo-warn"></div>
      <div class="top-dm">
        <div class="score-me"><span class="lbl">${this.t.t('hud.you')}</span><span class="val" data-k="kills">0</span></div>
        <div class="clock"><span data-k="clock">6:00</span><small data-k="limit"></small></div>
        <div class="score-lead"><span class="lbl" data-k="leaderName">${this.t.t('hud.leader')}</span><span class="val" data-k="leaderKills">0</span></div>
      </div>
      <div class="place" data-k="place"></div>
      <div class="wave-info"><span class="wi-wave" data-k="wave">WAVE 1/8</span><span class="wi-sep"></span><span class="wi-left">${icon('skull')}<b data-k="left">0</b></span><span class="wi-sep"></span><span class="wi-time" data-k="rtime">0:00</span></div>
      <div class="bossbar">${icon('skull', 'boss-skull')}<div class="bb-name">THE WARDEN</div>
        <div class="bb-segs"><div class="bb-seg"><i></i><small>PHASE 1</small></div><div class="bb-seg"><i></i><small>PHASE 2</small></div><div class="bb-seg"><i></i><small>PHASE 3</small></div></div></div>
      <div class="banner"><div class="bn-in"><div class="bn-title"></div><div class="bn-sub"></div></div></div>
      <div class="feed"></div>
      <div class="style">
        <div class="st-rank"><span class="st-letter" data-k="rank">D</span></div>
        <div class="st-title" data-k="rtitle">DESTRUCTIVE</div>
        <div class="st-mult" data-k="mult">x1.0</div>
        <div class="st-bar"><i data-k="rfill"></i></div>
        <div class="st-list"></div>
        <div class="st-score"><small>SCORE</small><b data-k="score">0</b></div>
      </div>
      <div class="medal"></div>
      <div class="msg"></div>
      <div class="pickups"></div>
      <div class="loadtag">SYNCING WAVE DATA</div>
      <div class="perks"><div class="pk-head">CHOOSE AN AUGMENT <small>PRESS 1 · 2 · 3 OR CLICK</small></div><div class="pk-cards"></div></div>
      <div class="vitals panel-cut">
        <div class="vital ar">${icon('shield', 'v-ico')}<div class="v-num" data-k="ar">0</div><div class="v-bar"><i data-k="arBar"></i><b class="v-shine"></b><span class="v-seg"></span></div><div class="v-lbl"><small class="v-regen">RECHARGING</small>ARMOR</div></div>
        <div class="vital hp">${icon('plus', 'v-ico')}<div class="v-num" data-k="hp">100</div><div class="v-bar"><em data-k="hpGhost"></em><i data-k="hpBar"></i><span class="v-seg"></span></div><div class="v-lbl">HEALTH</div></div>
      </div>
      <div class="weapon panel-cut">
        <div class="w-icon" data-k="wicon"></div>
        <div class="w-ammo"><span data-k="mag">30</span><small>/ <span data-k="reserve">150</span></small></div>
        <div class="w-name" data-k="wname"></div>
        <div class="w-nades" data-k="nades"></div>
        <div class="w-slots">
          <div class="slot" data-slot="rifle"><em>1</em>${icon('rifle')}</div>
          <div class="slot" data-slot="shotgun"><em>2</em>${icon('shotgun')}</div>
          <div class="slot" data-slot="rocket"><em>3</em>${icon('rocket')}</div>
        </div>
      </div>
      <div class="protect">${this.t.t('hud.protect')}</div>
      <div class="countdown"></div>
      <div class="death"><div class="d-lbl">${this.t.t('hud.eliminated')}</div><div class="d-name"></div><div class="d-weap"></div><div class="d-timer"></div></div>
      <div class="board"><h3>${this.t.t('hud.scoreboard')}</h3><table><thead><tr><th>#</th><th>${this.t.t('board.name')}</th><th>${this.t.t('board.kills')}</th><th>${this.t.t('board.deaths')}</th></tr></thead><tbody></tbody></table></div>
      <div class="announce" data-k="announce"></div>
      <div class="overlay-text" data-k="overlayText"></div>
      <div class="chat-box">
        <div class="chat-head">채팅 <small>[T] 입력 · Enter 전송</small></div>
        <div class="chat-log" data-k="chatLog"><div class="chat-line sys">채팅에 연결됨 — [T]를 눌러 입력하세요</div></div>
        <input class="chat-input" data-k="chatInput" type="text" maxlength="300" placeholder="메시지 입력 후 Enter" autocomplete="off" />
      </div>
      <button class="voice-btn" data-k="voiceBtn" type="button">🎤 음성 끔 [N]</button>
      <div class="war-hud">
        <div class="war-weather" data-k="weatherHud"></div>
        <div class="war-batt" data-k="batteryHud"></div>
        <div class="war-cam" data-k="cameraHud"></div>
      </div>
      <div class="scope-overlay" data-k="scopeOverlay"><i class="sc-ring"></i><i class="sc-h"></i><i class="sc-v"></i><span class="sc-lbl" data-k="scopeLbl"></span></div>
      <div class="fullmap" data-k="fullmap">
        <div class="fullmap-head"><b>전장 지도</b><span data-k="fullmapInfo"></span><small>[M] 닫기</small></div>
        <canvas class="fullmap-canvas" data-k="fullmapCanvas" width="640" height="640"></canvas>
        <div class="fullmap-legend">★ 랜드마크 · ▲ 나 · ● 참가자 · ◆ AI</div>
      </div>
      <div class="sponsor-pop" data-k="sponsorPop"><div class="sp-title"></div><div class="sp-name"></div><div class="sp-amt"></div></div>`)
    // Health/armor glyphs are CSS shapes (no icon files needed).
    n.querySelectorAll<HTMLElement>('.v-ico').forEach(e => e.removeAttribute('style'))
    n.querySelectorAll<HTMLElement>('[data-k]').forEach(e => (this.E[e.dataset.k!] = e))
    for (const c of ['xhair', 'hitmark', 'dmg-ring', 'reload', 'ammo-warn', 'feed', 'medal', 'msg', 'pickups', 'weapon', 'protect', 'lowhp', 'style', 'st-list', 'bossbar', 'banner', 'perks', 'pk-cards', 'od-ring', 'od-lbl', 'vitals', 'loadtag', 'wave-info', 'top-dm', 'st-rank', 'xh-wrap', 'chat-box'])
      this.E[c] = n.querySelector(`.${c}`)!
    this.countdownEl = n.querySelector('.countdown')!
    this.deathEl = n.querySelector('.death')!
    this.board = n.querySelector('.board')!
    // Chat input: Enter sends, Esc closes. Pointer events only while the box is open.
    const chatInput = this.E.chatInput as HTMLInputElement
    chatInput.addEventListener('keydown', e => {
      e.stopPropagation()
      if (e.key === 'Enter') {
        const text = chatInput.value.trim()
        if (text) this.actions.chatSend?.(text)
        chatInput.value = ''
        this.closeChat()
      } else if (e.key === 'Escape') {
        this.closeChat()
      }
    })
    this.E.voiceBtn.addEventListener('click', () => this.actions.toggleVoice?.())
    this.add('hud', n)
  }

  /** Armor recharge juice: shimmer + travelling sparks while charging, flash and burst when full or broken. */
  private armorFx(h: HudState, dt: number): void {
    const row = this.E.arBar.closest('.vital') as HTMLElement
    row.classList.toggle('regen', h.armorRegen)
    row.classList.toggle('broken', h.armor <= 0)
    row.style.setProperty('--wait', String(h.armorRegen || h.armor >= h.maxArmor ? 1 : h.armorWait))
    const bar = this.E.arBar.parentElement!.getBoundingClientRect()
    const edgeX = bar.left + bar.width * (h.armor / h.maxArmor), cy = bar.top + bar.height / 2
    if (h.armorRegen && !this.armorRegenWas) {
      { this.audio.cue('armorRegen', 0.5); this.audio.play('armor_recharge', { volume: 0.55 }) }
      this.sparks.burst(edgeX, cy, { count: 10, speed: 160, color: '#7fe3ff', life: 0.35, gravity: -40 })
    }
    if (h.armorRegen) {
      this.regenSparkT -= dt
      if (this.regenSparkT <= 0) {
        this.regenSparkT = 0.045
        this.sparks.burst(edgeX, cy + (Math.random() - 0.5) * bar.height, { count: 2, speed: 90, color: Math.random() < 0.5 ? '#b8f3ff' : '#3fc6ff', life: 0.3, gravity: -60 })
      }
    }
    if (this.armorWas < h.maxArmor && h.armor >= h.maxArmor && this.armorRegenWas) {
      this.audio.cue('armorFull', 0.8)
      this.sparks.burst(bar.left + bar.width / 2, cy, { count: 26, speed: 260, color: '#9eeaff', life: 0.45, gravity: 60 })
      this.flashClass(row, 'full', 450)
    }
    if (this.armorWas > 0 && h.armor <= 0) {
      this.sparks.burst(bar.left + 10, cy, { count: 22, speed: 340, color: '#5fd0ff', life: 0.5, gravity: 420 })
      this.flashClass(row, 'shatter', 500)
    }
    this.armorRegenWas = h.armorRegen
    this.armorWas = h.armor
  }
  private flashClass(e: HTMLElement, c: string, ms: number): void {
    e.classList.remove(c); void e.offsetWidth; e.classList.add(c)
    window.setTimeout(() => e.classList.remove(c), ms)
  }
  private center(e: HTMLElement): [number, number] {
    const r = e.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2]
  }

  /** Per-frame HUD update. `pxPerRad` converts spread angles to screen pixels. */
  updateHud(h: HudState, board: Combatant[], showBoard: boolean, pxPerRad: number, dt: number): void {
    const E = this.E
    const set = (k: string, v: string) => {
      const e = E[k]
      if (e && e.textContent !== v) e.textContent = v
    }
    const ons = h.gameMode === 'onslaught'
    document.body.dataset.mode = h.gameMode
    // Deathmatch header.
    if (!ons) {
      set('kills', String(h.kills))
      set('clock', formatClock(h.timeLeft))
      set('limit', this.t.t('hud.limit', { n: h.fragLimit }))
      set('leaderName', h.leaderName === 'YOU' ? this.t.t('hud.leader') : h.leaderName)
      set('leaderKills', String(h.leaderKills))
      set('place', `${ordinal(h.place)} PLACE`)
      E.clock.parentElement?.classList.toggle('urgent', h.timeLeft < 30)
      E.place.classList.toggle('first', h.place === 1)
    } else {
      set('wave', `WAVE ${h.wave}/${h.waves}`)
      set('left', String(h.enemiesLeft))
      set('rtime', formatClock(h.runTime))
      // Style meter.
      if (h.rank !== this.lastRank) {
        const up = h.rank > this.lastRank && this.lastRank >= 0
        this.lastRank = h.rank
        set('rank', RANK_LETTER[h.rank])
        set('rtitle', RANK_TITLE[h.rank])
        E.style.style.setProperty('--rc', RANK_COLOR[h.rank])
        E.style.dataset.rank = String(h.rank)
        const r = E['st-rank']
        r.classList.remove('pop', 'drop')
        void r.offsetWidth
        r.classList.add(up ? 'pop' : 'drop')
        if (up) {
          const [x, y] = this.center(r)
          this.sparks.burst(x, y, { count: 70, speed: 520, color: RANK_COLOR[h.rank], life: 0.8 })
          this.sparks.burst(x, y, { count: 8, kind: 'glow', speed: 60, size: 10, color: RANK_COLOR[h.rank], life: 0.5, gravity: 0 })
        }
      }
      set('mult', `x${h.mult.toFixed(1)}`)
      E.rfill.style.transform = `scaleX(${h.rankFill})`
      set('score', h.score.toLocaleString('en-US'))
      // Overdrive ring around the crosshair.
      const C = 2 * Math.PI * 44
      const fg = E['od-ring'].querySelector<SVGCircleElement>('.od-fg')!
      const v = h.overdriveActive > 0 ? h.overdriveActive : h.overdrive
      fg.style.strokeDashoffset = String(C * (1 - v))
      const ready = h.overdrive >= 1 && h.overdriveActive <= 0
      E['xh-wrap'].classList.toggle('od-ready', ready)
      E['xh-wrap'].classList.toggle('od-on', h.overdriveActive > 0)
      document.body.classList.toggle('overdrive', h.overdriveActive > 0)
      if (ready && !this.lastOdReady) {
        const [x, y] = this.center(E['od-ring'])
        this.sparks.burst(x, y, { count: 50, speed: 380, color: '#ffb020', life: 0.7 })
      }
      this.lastOdReady = ready
      // Boss.
      E.bossbar.classList.toggle('on', !!h.boss)
      if (h.boss) {
        const segs = E.bossbar.querySelectorAll<HTMLElement>('.bb-seg i')
        segs.forEach((s, i) => {
          const f = Math.max(0, Math.min(1, (h.boss!.health - (2 - i) / 3) * 3))
          s.style.transform = `scaleX(${f})`
        })
      }
    }
    // Vitals.
    set('hp', String(h.health))
    set('ar', String(h.armor))
    E.hpBar.style.transform = `scaleX(${h.health / h.maxHealth})`
    E.arBar.style.transform = `scaleX(${h.armor / h.maxArmor})`
    this.armorFx(h, dt)
    const ghost = parseFloat(E.hpGhost.dataset.v ?? '1')
    const g = Math.max(h.health / h.maxHealth, ghost - dt * 0.5)
    E.hpGhost.dataset.v = String(g)
    E.hpGhost.style.transform = `scaleX(${g})`
    E.hp.parentElement!.classList.toggle('low', h.health <= 35)
    // Weapon.
    set('mag', String(h.mag))
    set('reserve', String(h.reserve))
    set('wname', h.weaponName)
    E.mag.classList.toggle('low', h.lowAmmo)
    const key = `${h.weapon}|${h.owned.rifle}${h.owned.shotgun}${h.owned.rocket}|${h.grenades}|${h.grenadesUnlocked}`
    if (key !== this.lastKey) {
      const prevW = this.lastKey.split('|')[0]
      this.lastKey = key
      E.weapon.querySelectorAll<HTMLElement>('.slot').forEach(s => {
        s.classList.toggle('active', s.dataset.slot === h.weapon)
        s.classList.toggle('locked', !h.owned[s.dataset.slot as 'rifle'])
      })
      E.wicon.innerHTML = icon(h.weapon)
      E.nades.innerHTML = h.grenadesUnlocked ? Array.from({ length: Math.max(h.grenades, 0) }, () => icon('grenade')).join('') + '<kbd>G</kbd>' : ''
      if (prevW && prevW !== h.weapon) {
        const [x, y] = this.center(E.wicon)
        this.sparks.burst(x, y, { count: 16, speed: 260, color: '#ffb040', life: 0.45 })
      }
    }
    // Crosshair gap follows the real spread cone.
    const gap = Math.max(4, Math.min(80, Math.tan(h.spread) * pxPerRad))
    E.xhair.style.setProperty('--gap', `${gap.toFixed(1)}px`)
    // Rifle (red dot) and shotgun (ghost ring) aim through their real sights: no HUD reticle at ADS.
    const sighted = h.weapon !== 'rocket'
    const adsHide = sighted ? Math.max(0, 1 - h.ads * 8) : Math.max(0, 1 - h.ads * 1.6)
    E.xhair.style.opacity = String(h.alive ? adsHide * (h.sprinting ? 0.35 : 1) : 0)
    E['od-ring'].style.opacity = ons && h.alive ? String(sighted ? adsHide : 0.35 + (1 - h.ads) * 0.65) : '0'
    E['od-lbl'].style.opacity = ons && h.alive && (h.overdrive >= 1 || h.overdriveActive > 0) ? '1' : '0'
    E.reload.style.opacity = h.reloading > 0 ? '1' : '0'
    ;(E.reload.firstElementChild as HTMLElement).style.transform = `scaleX(${h.reloading})`
    if (this.lastReload > 0 && h.reloading === 0) {
      const [x, y] = this.center(E.mag)
      this.sparks.burst(x, y, { count: 22, speed: 300, color: '#ffc23f', life: 0.5 })
    }
    this.lastReload = h.reloading
    const warn = h.reloading > 0 ? '' : h.mag === 0 && h.reserve === 0 ? this.t.t('hud.noAmmo') : h.lowAmmo ? this.t.t('hud.reload') : ''
    if (E['ammo-warn'].textContent !== warn) E['ammo-warn'].textContent = warn
    E.protect.style.opacity = h.protect > 0 && h.alive && !ons ? '1' : '0'
    E.lowhp.style.opacity = h.alive ? String(Math.max(0, 1 - h.health / 35) * 0.35) : '0'
    this.deathEl.classList.toggle('on', !h.alive && !ons)
    if (!h.alive && !ons) this.deathEl.querySelector('.d-timer')!.textContent = this.t.t('hud.respawn', { s: Math.ceil(h.respawnIn) })
    this.hitT = Math.max(0, this.hitT - dt)
    E.hitmark.style.opacity = String(Math.min(1, this.hitT * 5))
    this.medalT -= dt
    if (this.medalT <= 0 && this.medalQueue.length) {
      const text = this.medalQueue.shift()!
      const m = E.medal
      m.textContent = text
      m.classList.remove('pop')
      void m.offsetWidth
      m.classList.add('pop')
      this.medalT = 1.1
      const [x, y] = this.center(m)
      this.sparks.burst(x, y, { count: 30, speed: 360, color: '#ffc23f' })
    }
    // Warzone HUD: weather / battery / camera / scope / map.
    {
      const wh = E.weatherHud as HTMLElement | undefined
      if (wh) wh.textContent = `날씨: ${h.weather} · 난이도: ${h.difficulty === 'easy' ? '쉬움' : h.difficulty === 'hard' ? '어려움' : h.difficulty === 'nightmare' ? '악몽' : '보통'}`
      const bh = E.batteryHud as HTMLElement | undefined
      if (bh) {
        const showBatt = h.battery < 0.99
        bh.style.display = showBatt ? 'block' : 'none'
        bh.innerHTML = `🔋 배터리 <span class="batt-bar"><i style="width:${Math.round(h.battery * 100)}%"></i></span> ${Math.round(h.battery * 100)}%`
      }
      const ch = E.cameraHud as HTMLElement | undefined
      if (ch) ch.textContent = `${h.cameraMode === 'third' ? '3인칭' : '1인칭'}${h.scope > 0 ? ` · 스코프 ${[0, 2, 4, 8][h.scope]}x` : ''} · [B]카메라 [X]스코프 [M]지도`
      const so = E.scopeOverlay as HTMLElement | undefined
      if (so) {
        const on = h.scope > 0 && h.ads > 0.35 && h.alive
        so.classList.toggle('on', on)
        const lbl = E.scopeLbl as HTMLElement | undefined
        if (lbl) lbl.textContent = on ? `${[0, 2, 4, 8][h.scope]}x` : ''
      }
      const fm = E.fullmap as HTMLElement | undefined
      if (fm) fm.classList.toggle('on', !!h.mapOpen)
    }
    this.board.classList.toggle('on', showBoard && !ons)
    if (showBoard && !ons) {
      const rows = board.map((c, i) => `<tr class="${c.isPlayer ? 'me' : ''}"><td>${i + 1}</td><td>${c.name}</td><td>${c.kills}</td><td>${c.deaths}</td></tr>`).join('')
      if (rows !== this.boardRows) {
        this.boardRows = rows
        this.board.querySelector('tbody')!.innerHTML = rows
      }
    }
  }

  private showPerks(offer: Perk[] | null): void {
    const box = this.E.perks
    const cards = this.E['pk-cards']
    if (!offer) {
      box.classList.remove('on')
      return
    }
    cards.innerHTML = ''
    this.perkEls = offer.map((p, i) => {
      const c = el('button', 'pk-card', `<div class="pk-name">${p.name}</div><div class="pk-art">${icon(p.id)}</div><div class="pk-desc">${p.desc}</div><kbd>${i + 1}</kbd>`)
      c.style.setProperty('--d', `${i * 0.09}s`)
      c.addEventListener('mouseenter', () => {
        this.audio.play('ui_hover', { volume: 0.4 })
        const r = c.getBoundingClientRect()
        this.sparks.streak(r.left, r.right, r.top, { count: 18, speed: 240, life: 0.5 })
      })
      c.addEventListener('click', () => this.actions.pickPerk(i))
      cards.appendChild(c)
      return c
    })
    box.classList.add('on')
    window.setTimeout(() => {
      for (const c of this.perkEls) {
        const r = c.getBoundingClientRect()
        this.sparks.streak(r.left, r.right, r.bottom, { count: 30, speed: 260, life: 0.6 })
      }
    }, 250)
  }

  /** Visual feedback when a perk is chosen (called before the game hides the cards). */
  perkChosen(i: number): void {
    const c = this.perkEls[i]
    if (!c) return
    c.classList.add('chosen')
    const [x, y] = this.center(c)
    this.sparks.burst(x, y, { count: 90, speed: 620, color: '#ffb020', life: 0.9 })
    this.sparks.burst(x, y, { count: 6, kind: 'glow', size: 16, speed: 40, gravity: 0, color: '#ff9a2e' })
  }

  readonly events: Omit<GameEvents, 'ended'> = {
    hitmarker: (kind: HitKind) => {
      if (kind === 'prop') return
      const m = this.E.hitmark
      m.className = `hitmark ${kind}`
      this.hitT = kind === 'kill' ? 0.45 : 0.22
      m.classList.remove('pulse')
      void m.offsetWidth
      m.classList.add('pulse')
      const cx = window.innerWidth / 2
      const cy = window.innerHeight / 2
      if (kind === 'kill') this.sparks.burst(cx, cy, { count: 34, speed: 520, color: '#ff4a2a', life: 0.45, gravity: 200 })
      else if (kind === 'head') this.sparks.burst(cx, cy, { count: 16, speed: 420, color: '#ffe38a', life: 0.35, gravity: 150 })
      else this.sparks.burst(cx, cy, { count: kind === 'armor' ? 5 : 7, speed: 300, color: kind === 'armor' ? '#58c8ff' : '#ffffff', life: 0.25, gravity: 100 })
      if (kind === 'body') this.audio.play('hitmarker', { volume: 0.55, jitter: 0.08 })
      else if (kind === 'armor') this.audio.cue('armorHit', 0.9)
      else if (kind === 'head') this.audio.play('headshot', { volume: 0.55 })
    },
    damage: (angle: number, amount: number) => {
      const ring = this.E['dmg-ring']
      const arc = el('i')
      arc.style.transform = `rotate(${(-angle * 180) / Math.PI}deg)`
      arc.style.setProperty('--a', String(Math.min(1, 0.45 + amount / 30)))
      ring.appendChild(arc)
      window.setTimeout(() => arc.remove(), 1300)
      while (ring.children.length > 6) ring.firstElementChild?.remove()
      const R = Math.min(window.innerWidth, window.innerHeight) * 0.22
      const x = window.innerWidth / 2 + Math.sin(-angle) * -R
      const y = window.innerHeight / 2 - Math.cos(-angle) * R
      this.sparks.burst(x, y, { count: Math.min(24, 6 + amount), speed: 260, color: '#ff3020', life: 0.5 })
      const v = this.E.vitals
      v.classList.remove('hurt')
      void v.offsetWidth
      v.classList.add('hurt')
    },
    killfeed: (e: KillFeedEntry) => {
      const row = el('div', `kf ${e.killerIsPlayer ? 'mine' : ''} ${e.victimIsPlayer ? 'me-dead' : ''}`)
      const same = e.killer === e.victim
      const w = { M4: 'rifle', M870: 'shotgun', 'RPG-X': 'rocket', FRAG: 'grenade' }[e.weapon]
      const wHtml = w ? icon(w, 'kf-ico') : `<span class="w">${e.weapon}</span>`
      row.innerHTML = same
        ? `<b style="color:${e.victimColor}">${e.victim}</b>${wHtml}<span class="self">self-destructed</span>`
        : `<b style="color:${e.killerColor}">${e.killer}</b>${wHtml}${e.headshot ? '<span class="hs">◎</span>' : ''}<span class="v" style="color:${e.victimColor}">${e.victim}</span>`
      this.E.feed.prepend(row)
      this.feed.unshift(row)
      while (this.feed.length > 5) this.feed.pop()!.remove()
      window.setTimeout(() => {
        row.classList.add('out')
        window.setTimeout(() => row.remove(), 400)
      }, 5200)
    },
    medals: (list: Medal[]) => {
      for (const m of list) this.medalQueue.push(this.t.t(`medal.${m}`))
    },
    message: (text: string, tone = 'info') => {
      const m = this.E.msg
      m.textContent = text
      m.dataset.tone = tone
      m.classList.remove('pop')
      void m.offsetWidth
      m.classList.add('pop')
    },
    pickup: (label: string, color: string) => {
      const p = el('div', 'pk', label)
      p.style.setProperty('--c', color)
      this.E.pickups.appendChild(p)
      window.setTimeout(() => p.remove(), 1800)
      window.requestAnimationFrame(() => {
        const [x, y] = this.center(p)
        this.sparks.burst(x, y, { count: 20, speed: 280, color })
      })
    },
    died: (killer: string, weapon: string) => {
      this.deathEl.querySelector('.d-name')!.textContent = killer
      this.deathEl.querySelector('.d-weap')!.textContent = weapon
    },
    respawned: () => {
      this.deathEl.classList.remove('on')
    },
    countdown: (n: number) => {
      const c = this.countdownEl
      c.textContent = n > 0 ? String(n) : this.t.t('hud.fight')
      c.className = `countdown on ${n === 0 ? 'go' : ''}`
      void c.offsetWidth
      c.classList.add('pop')
      this.sparks.burst(window.innerWidth / 2, window.innerHeight * 0.36, { count: n === 0 ? 80 : 24, speed: n === 0 ? 700 : 340, color: n === 0 ? '#ff9a2e' : '#ffd08a' })
      if (n === 0) window.setTimeout(() => (c.className = 'countdown'), 900)
    },
    style: (p: StylePop) => {
      const list = this.E['st-list']
      const row = el('div', 'st-row', `<span>+${p.label}</span><b>${p.points}</b>`)
      list.prepend(row)
      this.styleRows.unshift(row)
      while (this.styleRows.length > 4) this.styleRows.pop()!.remove()
      window.setTimeout(() => {
        row.classList.add('out')
        window.setTimeout(() => row.remove(), 400)
        this.styleRows = this.styleRows.filter(r => r !== row)
      }, 2600)
      const r = row.getBoundingClientRect()
      this.sparks.burst(r.left, r.top + r.height / 2, { count: 10, speed: 260, color: RANK_COLOR[p.rank], angle: Math.PI, spread: 1.4, life: 0.45 })
      const s = this.E.style
      s.classList.remove('bump')
      void s.offsetWidth
      s.classList.add('bump')
    },
    wave: (b: WaveBanner) => {
      const bn = this.E.banner
      bn.querySelector('.bn-title')!.textContent = b.title
      bn.querySelector('.bn-sub')!.textContent = b.subtitle
      bn.className = `banner on ${b.kind}`
      const hold = b.kind === 'victory' ? 4200 : b.kind === 'boss' ? 3600 : 2800
      window.setTimeout(() => {
        if (bn.querySelector('.bn-title')!.textContent === b.title) bn.classList.remove('on')
      }, hold)
      const burst = () => {
        const r = bn.querySelector('.bn-in')!.getBoundingClientRect()
        const col = b.kind === 'clear' || b.kind === 'victory' ? '#ffd35c' : b.kind === 'boss' || b.kind === 'phase' ? '#ff3a1a' : '#ff9a2e'
        this.sparks.burst(r.left, r.top + r.height / 2, { count: 60, speed: 620, angle: Math.PI, spread: 0.8, color: col, life: 0.8, gravity: 120 })
        this.sparks.burst(r.right, r.top + r.height / 2, { count: 60, speed: 620, angle: 0, spread: 0.8, color: col, life: 0.8, gravity: 120 })
        this.sparks.streak(r.left, r.right, r.bottom, { count: 40, speed: 200, color: col })
      }
      window.setTimeout(burst, 120)
      window.setTimeout(burst, 700)
    },
    perks: (offer: Perk[] | null) => this.showPerks(offer),
    overdrive: (on: boolean) => {
      const [x, y] = this.center(this.E['od-ring'])
      if (on) {
        this.sparks.burst(x, y, { count: 140, speed: 900, color: '#ffb020', life: 0.9, gravity: 0, drag: 2 })
        this.sparks.burst(x, y, { count: 10, kind: 'glow', size: 22, speed: 80, gravity: 0, color: '#ff8a1a' })
      } else this.sparks.burst(x, y, { count: 30, speed: 300, color: '#aa7a3a', life: 0.5 })
    },
    shard: (kind: ShardKind) => {
      const target = kind === 'ammo' ? this.E.mag : kind === 'health' ? this.E.hpBar : this.E.arBar
      const r = target.getBoundingClientRect()
      const x = kind === 'ammo' ? r.left + r.width / 2 : r.left + r.width
      this.sparks.burst(x, r.top + r.height / 2, { count: 9, speed: 200, color: SHARD_COL[kind], life: 0.4 })
      const host = kind === 'ammo' ? this.E.weapon : this.E.vitals
      host.classList.remove(`gain-${kind}`)
      void host.offsetWidth
      host.classList.add(`gain-${kind}`)
    },
    loading: (text: string | null) => {
      this.E.loadtag.classList.toggle('on', !!text)
      if (text) this.E.loadtag.textContent = text
    },
  }

  resetHud(): void {
    this.E.feed.innerHTML = ''
    this.feed = []
    this.medalQueue = []
    this.E['dmg-ring'].innerHTML = ''
    this.E.pickups.innerHTML = ''
    this.E['st-list'].innerHTML = ''
    this.styleRows = []
    this.E.banner.className = 'banner'
    this.E.perks.classList.remove('on')
    this.E.loadtag.classList.remove('on')
    this.E.bossbar.classList.remove('on')
    this.deathEl.classList.remove('on')
    this.countdownEl.className = 'countdown'
    this.lastRank = -1
    this.lastKey = ''
    document.body.classList.remove('overdrive')
    this.sparks.clear()
  }

  // ─── multiplayer lobby / chat / admin ──────────────────────────────────
  private chatOpenFlag = false
  private chatLines: string[] = []

  private buildLobby(): void {
    const n = el('div', '', `
      <div class="lobby-hud-top">
        <div class="lobby-title">대기섬 <small>멀티플레이 로비 · 3D</small></div>
        <div class="lobby-status" data-k="lobbyStatus">서버에 연결되지 않음</div>
        <div class="lobby-room" data-k="lobbyRoom"></div>
        <div class="lobby-invite" data-k="lobbyInvite"></div>
      </div>
      <div class="lobby-panel-left panel-cut">
        <div class="lobby-panel-head">참가자 · 랭킹 <small>[Tab] 점수판</small></div>
        <div class="lobby-seats" data-k="lobbySeats"></div>
        <label class="lrow"><span>닉네임</span><input data-k="nick" type="text" maxlength="16" placeholder="PLAYER" autocomplete="off"/></label>
        <label class="lrow"><span>방 코드</span><input data-k="roomCode" type="text" maxlength="8" placeholder="ABC123" autocomplete="off"/></label>
        <div class="menu row-start">
          <button class="btn primary" data-k="createRoom" type="button"><span>방 만들기</span></button>
          <button class="btn" data-k="joinRoom" type="button"><span>방 참가</span></button>
          <button class="btn" data-k="leaveRoom" type="button"><span>나가기</span></button>
        </div>
        <div class="menu row-start">
          <button class="btn primary" data-k="hostStart" type="button"><span>방장: 게임 시작</span></button>
          <button class="btn" data-k="voiceToggle2" type="button"><span>음성채팅 켜기</span></button>
          <button class="btn" data-k="skinBtn" type="button"><span>스킨 생성</span></button>
        </div>
        <div class="hint">WASD 이동 · 마우스 둘러보기 · 방장이 시작하면 강하가 시작됩니다. [F] 낙하산</div>
        <div class="menu row-end"><button class="btn" data-k="lobbyBack" type="button"><span>뒤로</span></button></div>
      </div>
      <div class="lobby-chat">
        <div class="chat-head">채팅 <small>[T] 입력 · Enter 전송</small></div>
        <div class="lobby-chatlog" data-k="lobbyChat"></div>
        <input class="chat-input lobby-chat-input" data-k="lobbyChatInput" type="text" maxlength="300" placeholder="메시지 입력 후 Enter" autocomplete="off"/>
      </div>`)
    n.querySelectorAll<HTMLElement>('[data-k]').forEach(e => (this.E[`lobby-${e.dataset.k}`] = e))
    ;(this.E['lobby-createRoom'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('__create_room__'))
    ;(this.E['lobby-joinRoom'] as HTMLButtonElement).addEventListener('click', () => {
      const code = ((this.E['lobby-roomCode'] as HTMLInputElement).value || '').trim().toUpperCase()
      if (code) this.actions.adminAction?.('__join_room__', { code })
    })
    ;(this.E['lobby-leaveRoom'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('__leave_room__'))
    ;(this.E['lobby-hostStart'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('__host_start__'))
    ;(this.E['lobby-voiceToggle2'] as HTMLButtonElement).addEventListener('click', () => this.actions.toggleVoice?.())
    ;(this.E['lobby-skinBtn'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('__skin__'))
    ;(this.E['lobby-nick'] as HTMLInputElement).addEventListener('change', e => {
      const v = (e.target as HTMLInputElement).value.trim().slice(0, 16)
      if (v) this.actions.adminAction?.('__set_nick__', { name: v })
    })
    ;(this.E['lobby-lobbyChatInput'] as HTMLInputElement).addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        const inp = e.target as HTMLInputElement
        const text = inp.value.trim()
        if (text) this.actions.chatSend?.(text)
        inp.value = ''
      }
      e.stopPropagation()
    })
    ;(this.E['lobby-lobbyBack'] as HTMLButtonElement).addEventListener('click', () => this.back())
    this.add('lobby', n)
  }

  private buildAdmin(): void {
    const n = el('div', 'panel-screen', `
      <div class="panel panel-cut wide admin-panel">
        <h2>관리자 페이지 <small>/admin</small></h2>
        <div class="admin-grid">
          <section class="admin-sec">
            <h3>계정 / 세션</h3>
            <label class="lrow"><span>관리자 토큰</span><input data-k="admToken" type="password" placeholder="ADMIN_TOKEN" autocomplete="off"/></label>
            <div class="menu row-start">
              <button class="btn primary" data-k="admLogin" type="button"><span>관리자 로그인</span></button>
              <button class="btn" data-k="admLogout" type="button"><span>로그아웃</span></button>
            </div>
            <div class="admin-status" data-k="admStatus">관리자 아님</div>
            <h3>닉네임 · 후원 표시</h3>
            <label class="lrow"><span>대상</span><input data-k="admTarget" type="text" placeholder="seat id 또는 닉네임" autocomplete="off"/></label>
            <label class="lrow"><span>후원 문구</span><input data-k="admSponsor" type="text" maxlength="40" placeholder="예: 후원 10만원" autocomplete="off"/></label>
            <div class="menu row-start">
              <button class="btn" data-k="admSponsorApply" type="button"><span>후원 표시 적용</span></button>
              <button class="btn" data-k="admSponsorPop" type="button"><span>후원 팝업(대상)</span></button>
              <button class="btn" data-k="admSponsorPopAll" type="button"><span>후원 팝업(전체)</span></button>
            </div>
            <label class="lrow"><span>AI 난이도</span><select data-k="admDifficulty"><option value="easy">쉬움</option><option value="normal" selected>보통</option><option value="hard">어려움</option><option value="nightmare">악몽</option></select></label>
            <div class="menu row-start">
              <button class="btn" data-k="admKick" type="button"><span>추방</span></button>
              <button class="btn danger" data-k="admBan" type="button"><span>차단</span></button>
            </div>
            <h3>공지 · 하단 텍스트</h3>
            <label class="lrow"><span>공지</span><input data-k="admBroadcast" type="text" maxlength="400" placeholder="전원 공지" autocomplete="off"/></label>
            <label class="lrow"><span>하단 텍스트</span><input data-k="admOverlay" type="text" maxlength="400" placeholder="하단 오버레이 문구" autocomplete="off"/></label>
            <div class="menu row-start">
              <button class="btn" data-k="admBroadcastBtn" type="button"><span>공지 보내기</span></button>
              <button class="btn" data-k="admOverlayBtn" type="button"><span>하단 텍스트 설정</span></button>
            </div>
          </section>
          <section class="admin-sec">
            <h3>맵 생성</h3>
            <label class="lrow"><span>맵 크기(m)</span><input data-k="admMapSize" type="number" min="400" max="4000" step="100" value="1600"/></label>
            <label class="lrow"><span>시드</span><input data-k="admMapSeed" type="number" step="1" value="20261223"/></label>
            <label class="lrow"><span>산 높이</span><input data-k="admMapMountain" type="number" min="0.4" max="2.2" step="0.1" value="1"/></label>
            <label class="lrow"><span>마을 밀도</span><input data-k="admMapTown" type="number" min="0.2" max="3" step="0.1" value="1"/></label>
            <div class="menu row-start">
              <button class="btn primary" data-k="admMapApply" type="button"><span>맵 재생성</span></button>
            </div>
            <h3>캐릭터 생성</h3>
            <label class="lrow"><span>주무기</span><select data-k="admCharWeapon"><option value="rifle">라이플</option><option value="shotgun">샷건</option><option value="rocket">로켓</option></select></label>
            <label class="lrow"><span>방어구</span><input data-k="admCharArmor" type="number" min="50" max="300" step="10" value="150"/></label>
            <label class="lrow"><span>속도 배율</span><input data-k="admCharSpeed" type="number" min="0.7" max="1.4" step="0.05" value="1"/></label>
            <label class="lrow"><span>색상</span><input data-k="admCharColor" type="color" value="#ffd35c"/></label>
            <div class="menu row-start">
              <button class="btn" data-k="admCharApply" type="button"><span>캐릭터 적용</span></button>
              <button class="btn" data-k="admSkin" type="button"><span>스킨 AI 생성</span></button>
            </div>
            <h3>AI · 차량 · 방</h3>
            <label class="lrow"><span>AI 추가</span><input data-k="admAiCount" type="number" min="1" max="20" step="1" value="4"/></label>
            <div class="menu row-start">
              <button class="btn" data-k="admAiAdd" type="button"><span>AI 추가</span></button>
              <button class="btn" data-k="admVehBuggy" type="button"><span>버기 스폰</span></button>
              <button class="btn" data-k="admVehJeep" type="button"><span>지프 스폰</span></button>
              <button class="btn" data-k="admVehTruck" type="button"><span>트럭 스폰</span></button>
            </div>
            <div class="menu row-start">
              <button class="btn primary" data-k="admStart" type="button"><span>게임 시작</span></button>
              <button class="btn danger" data-k="admEnd" type="button"><span>게임 종료</span></button>
            </div>
            <div class="admin-chatlog" data-k="admChat"></div>
          </section>
        </div>
        <div class="menu row-end"><button class="btn" data-k="admBack" type="button"><span>뒤로</span></button></div>
      </div>`)
    n.querySelectorAll<HTMLElement>('[data-k]').forEach(e => (this.E[`adm-${e.dataset.k}`] = e))
    const val = (k: string) => ((this.E[`adm-${k}`] as HTMLInputElement)?.value || '').trim()
    const num = (k: string, d: number) => {
      const v = parseFloat(val(k))
      return Number.isFinite(v) ? v : d
    }
    ;(this.E['adm-admLogin'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('__admin_login__', { token: val('admToken') }))
    ;(this.E['adm-admLogout'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('__admin_logout__'))
    ;(this.E['adm-admSponsorApply'] as HTMLButtonElement).addEventListener('click', () =>
      this.actions.adminAction?.('set_sponsor', { target: val('admTarget'), text: val('admSponsor') }),
    )
    ;(this.E['adm-admSponsorPop'] as HTMLButtonElement).addEventListener('click', () =>
      this.actions.adminAction?.('__sponsor_pop__', { target: val('admTarget'), name: val('admTarget') || '후원자', text: val('admSponsor') || '후원 감사합니다!', all: false }),
    )
    ;(this.E['adm-admSponsorPopAll'] as HTMLButtonElement).addEventListener('click', () =>
      this.actions.adminAction?.('__sponsor_pop__', { name: val('admTarget') || '전체', text: val('admSponsor') || '후원 감사합니다!', all: true }),
    )
    ;(this.E['adm-admDifficulty'] as HTMLSelectElement)?.addEventListener('change', e =>
      this.actions.adminAction?.('__difficulty__', { difficulty: (e.target as HTMLSelectElement).value }),
    )
    ;(this.E['adm-admKick'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('kick', { target: val('admTarget') }))
    ;(this.E['adm-admBan'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('ban', { target: val('admTarget') }))
    ;(this.E['adm-admBroadcastBtn'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('broadcast', { text: val('admBroadcast') }))
    ;(this.E['adm-admOverlayBtn'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('overlay', { text: val('admOverlay') }))
    ;(this.E['adm-admMapApply'] as HTMLButtonElement).addEventListener('click', () =>
      this.actions.adminAction?.('__regen_map__', {
        size: num('admMapSize', 1600),
        seed: Math.floor(num('admMapSeed', 20261223)),
        mountain: num('admMapMountain', 1),
        townDensity: num('admMapTown', 1),
      }),
    )
    ;(this.E['adm-admCharApply'] as HTMLButtonElement).addEventListener('click', () =>
      this.actions.adminAction?.('__set_character__', {
        weapon: val('admCharWeapon') || 'rifle',
        armor: num('admCharArmor', 150),
        speed: num('admCharSpeed', 1),
        color: val('admCharColor') || '#ffd35c',
      }),
    )
    ;(this.E['adm-admSkin'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('__skin__'))
    ;(this.E['adm-admAiAdd'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('add_ai', { count: Math.floor(num('admAiCount', 4)) }))
    ;(this.E['adm-admVehBuggy'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('spawn_vehicle', { kind: 'buggy' }))
    ;(this.E['adm-admVehJeep'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('spawn_vehicle', { kind: 'jeep' }))
    ;(this.E['adm-admVehTruck'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('spawn_vehicle', { kind: 'truck' }))
    ;(this.E['adm-admStart'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('start'))
    ;(this.E['adm-admEnd'] as HTMLButtonElement).addEventListener('click', () => this.actions.adminAction?.('end'))
    ;(this.E['adm-admBack'] as HTMLButtonElement).addEventListener('click', () => this.back())
    this.add('admin', n)
  }

  setLobbyStatus(text: string): void {
    const e = this.E['lobby-lobbyStatus']
    if (e) e.textContent = text
  }

  setLobbyRoom(code: string, seatsText: string): void {
    const e = this.E['lobby-lobbyRoom']
    if (e) e.textContent = code ? `방 코드: ${code}` : ''
    const s = this.E['lobby-lobbySeats']
    if (s) s.textContent = seatsText
    const inp = this.E['lobby-roomCode'] as HTMLInputElement | undefined
    if (inp && code && (!inp.value || inp.dataset.room === inp.value)) { inp.value = code; inp.dataset.room = code }
    const inv = this.E['lobby-lobbyInvite'] as HTMLElement | undefined
    if (inv) {
      if (code) {
        const link = `${location.origin}${location.pathname.replace(/\/admin$/, '')}?room=${code}`
        inv.innerHTML = ''
        const codeEl = document.createElement('code')
        codeEl.textContent = code
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = '초대 링크 복사'
        btn.addEventListener('click', () => {
          const done = () => { btn.textContent = '복사됨!' }
          if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(link).then(done, done)
          else done()
        })
        const linkEl = document.createElement('span')
        linkEl.style.cssText = 'color:#9fb0bd;font-size:11px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
        linkEl.textContent = link
        linkEl.title = link
        inv.append(codeEl, btn, linkEl)
      } else {
        inv.innerHTML = ''
      }
    }
  }

  setAdminStatus(text: string): void {
    const e = this.E['adm-admStatus']
    if (e) e.textContent = text
  }

  setVoiceLabel(on: boolean): void {
    const b = this.E.voiceBtn as HTMLButtonElement | undefined
    if (b) { b.textContent = on ? '🎤 음성 켬 [N]' : '🎤 음성 끔 [N]'; b.classList.toggle('on', on) }
    const b2 = this.E['lobby-voiceToggle2'] as HTMLButtonElement | undefined
    if (b2) b2.textContent = on ? '음성채팅 끄기' : '음성채팅 켜기'
  }

  appendChat(from: string, text: string, opts?: { admin?: boolean; sponsor?: string | null; system?: boolean }): void {
    const badge = opts?.sponsor ? ` (${opts.sponsor})` : opts?.admin ? ' (관리자)' : ''
    const line = opts?.system ? text : `${from}${badge}: ${text}`
    this.chatLines.push(line)
    if (this.chatLines.length > 60) this.chatLines.shift()
    const log = this.E.chatLog
    if (log) {
      const row = el('div', `chat-line ${opts?.system ? 'sys' : ''} ${opts?.admin ? 'adm' : ''}`, line)
      log.appendChild(row)
      while (log.children.length > 60) log.firstElementChild?.remove()
      log.scrollTop = log.scrollHeight
    }
    const lobby = this.E['lobby-lobbyChat']
    if (lobby) {
      const row = el('div', `chat-line ${opts?.system ? 'sys' : ''} ${opts?.admin ? 'adm' : ''}`, line)
      lobby.appendChild(row)
      while (lobby.children.length > 60) lobby.firstElementChild?.remove()
      lobby.scrollTop = lobby.scrollHeight
    }
    const adm = this.E['adm-admChat']
    if (adm) {
      const row = el('div', `chat-line ${opts?.system ? 'sys' : ''} ${opts?.admin ? 'adm' : ''}`, line)
      adm.appendChild(row)
      while (adm.children.length > 60) adm.firstElementChild?.remove()
      adm.scrollTop = adm.scrollHeight
    }
  }

  openChat(): void {
    this.chatOpenFlag = true
    this.E['chat-box']?.classList.add('open')
    this.actions.chatOpen?.(true)
    window.setTimeout(() => (this.E.chatInput as HTMLInputElement)?.focus(), 30)
  }

  closeChat(): void {
    this.chatOpenFlag = false
    this.E['chat-box']?.classList.remove('open')
    this.actions.chatOpen?.(false)
    ;(this.E.chatInput as HTMLInputElement)?.blur()
  }

  get isChatOpen(): boolean {
    return this.chatOpenFlag
  }

  showAnnounce(text: string): void {
    const e = this.E.announce
    if (!e) return
    e.textContent = text
    e.classList.add('on')
    window.setTimeout(() => e.classList.remove('on'), 6000)
  }

  showOverlayText(text: string): void {
    const e = this.E.overlayText
    if (e) e.textContent = text
  }

  /** 유튜브 후원 같은 모션 연출: 특정 참가자 또는 전원에게 후원 팝업. */
  showSponsorPop(name: string, amountText: string, everyOne = false): void {
    const pop = this.E.sponsorPop as HTMLElement | undefined
    if (!pop) return
    pop.querySelector('.sp-title')!.textContent = everyOne ? '🎉 전체 후원 감사합니다!' : '🎉 후원 감사합니다!'
    pop.querySelector('.sp-name')!.textContent = name
    pop.querySelector('.sp-amt')!.textContent = amountText
    pop.classList.remove('on')
    void pop.offsetWidth
    pop.classList.add('on')
    const [x, y] = this.center(pop)
    this.sparks.burst(x, y, { count: 90, speed: 620, color: '#ffd35c', life: 0.9 })
    this.sparks.burst(x, y, { count: 40, speed: 420, color: '#ff5c9a', life: 0.8 })
    window.setTimeout(() => pop.classList.remove('on'), 5200)
  }

  /** Draw the M-key full map from a game snapshot. */
  drawFullMap(snap: { size: number; landmarks: { name: string; x: number; z: number }[]; player: { x: number; z: number; yaw: number }; remotes: { x: number; z: number }[]; bots: { x: number; z: number }[] }): void {
    const canvas = this.E.fullmapCanvas as HTMLCanvasElement | undefined
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const W = canvas.width
    const H = canvas.height
    const half = snap.size / 2
    const px = (x: number) => ((x + half) / snap.size) * W
    const pz = (z: number) => ((z + half) / snap.size) * H
    ctx.fillStyle = '#16202b'
    ctx.fillRect(0, 0, W, H)
    ctx.strokeStyle = 'rgba(255,255,255,0.07)'
    ctx.lineWidth = 1
    for (let i = 1; i < 8; i += 1) {
      ctx.beginPath(); ctx.moveTo((W / 8) * i, 0); ctx.lineTo((W / 8) * i, H); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(0, (H / 8) * i); ctx.lineTo(W, (H / 8) * i); ctx.stroke()
    }
    // Landmarks.
    ctx.font = '600 11px system-ui, sans-serif'
    for (const l of snap.landmarks) {
      ctx.fillStyle = '#ffd35c'
      ctx.fillText('★', px(l.x) - 5, pz(l.z) + 4)
      ctx.fillStyle = 'rgba(255,255,255,0.85)'
      ctx.fillText(l.name, px(l.x) + 8, pz(l.z) + 4)
    }
    // Bots.
    ctx.fillStyle = '#ff5c5c'
    for (const b of snap.bots) { ctx.beginPath(); ctx.arc(px(b.x), pz(b.z), 4, 0, Math.PI * 2); ctx.fill() }
    // Remotes.
    ctx.fillStyle = '#58c8ff'
    for (const r of snap.remotes) { ctx.beginPath(); ctx.arc(px(r.x), pz(r.z), 5, 0, Math.PI * 2); ctx.fill() }
    // Player arrow.
    const x = px(snap.player.x)
    const z = pz(snap.player.z)
    ctx.save()
    ctx.translate(x, z)
    ctx.rotate(snap.player.yaw + Math.PI)
    ctx.fillStyle = '#ffffff'
    ctx.beginPath(); ctx.moveTo(0, -10); ctx.lineTo(7, 8); ctx.lineTo(-7, 8); ctx.closePath(); ctx.fill()
    ctx.restore()
    const info = this.E.fullmapInfo as HTMLElement | undefined
    if (info) info.textContent = `맵 ${snap.size}m`
  }

  // ─── pause ───────────────────────────────────────────────────────────
  private buildPause(): void {
    const n = el('div', 'panel-screen', `<div class="panel panel-cut"><h2>${this.t.t('menu.paused')}</h2><div class="menu"></div><div class="hint">Click Resume to recapture the mouse</div></div>`)
    n.querySelector('.menu')!.append(
      this.button(this.t.t('menu.resume'), () => this.actions.resume(), 'primary'),
      this.button(this.t.t('menu.restart'), () => this.actions.restart()),
      this.button(this.t.t('menu.controls'), () => this.push('controls')),
      this.button(this.t.t('menu.settings'), () => this.push('settings')),
      this.button(this.t.t('menu.quit'), () => this.actions.quit()),
    )
    this.add('pause', n)
  }

  // ─── settings ────────────────────────────────────────────────────────
  private buildSettings(): void {
    const n = el('div', 'panel-screen', `<div class="panel panel-cut wide"><h2>${this.t.t('settings.title')}</h2><div class="rows"></div><div class="menu row-end"></div></div>`)
    this.add('settings', n)
    this.refreshSettings()
    n.querySelector('.menu')!.append(this.button(this.t.t('menu.back'), () => this.back()))
  }

  refreshSettings(): void {
    const n = this.screens.get('settings')!
    const rows = n.querySelector('.rows')!
    rows.innerHTML = ''
    const d = this.save.data
    const slider = (label: string, value: number, min: number, max: number, step: number, fmt: (v: number) => string, on: (v: number) => void) => {
      const r = el('label', 'row', `<span>${label}</span><input type="range" min="${min}" max="${max}" step="${step}" value="${value}"/><output>${fmt(value)}</output>`)
      const input = r.querySelector('input')!
      input.addEventListener('input', () => {
        const v = parseFloat(input.value)
        r.querySelector('output')!.textContent = fmt(v)
        on(v)
      })
      rows.appendChild(r)
    }
    const toggle = (label: string, value: boolean, on: (v: boolean) => void) => {
      const r = el('label', 'row toggle', `<span>${label}</span><input type="checkbox" ${value ? 'checked' : ''}/><i></i>`)
      const input = r.querySelector('input')!
      input.addEventListener('change', () => {
        this.audio.play('ui_confirm', { volume: 0.5 })
        on(input.checked)
      })
      rows.appendChild(r)
    }
    slider(this.t.t('settings.sensitivity'), d.sensitivity, 0.2, 3, 0.05, v => v.toFixed(2), v => this.actions.settings({ sensitivity: v }))
    slider(this.t.t('settings.fov'), d.fov, 70, 120, 1, v => `${v}°`, v => this.actions.settings({ fov: v }))
    slider(this.t.t('settings.sfx'), d.sfxVolume, 0, 1, 0.05, v => `${Math.round(v * 100)}%`, v => this.actions.settings({ sfxVolume: v }))
    slider(this.t.t('settings.music'), d.musicVolume, 0, 1, 0.05, v => `${Math.round(v * 100)}%`, v => this.actions.settings({ musicVolume: v }))
    const q = el('div', 'row seg', `<span>${this.t.t('settings.quality')}</span><div class="segs"></div>`)
    for (const level of ['low', 'medium', 'high'] as Quality[]) {
      const b = el('button', `seg-btn ${d.quality === level ? 'on' : ''}`, this.t.t(`settings.quality.${level}`))
      b.addEventListener('click', () => {
        this.audio.play('ui_confirm', { volume: 0.5 })
        this.actions.settings({ quality: level })
        q.querySelectorAll('.seg-btn').forEach(x => x.classList.toggle('on', x === b))
      })
      q.querySelector('.segs')!.appendChild(b)
    }
    rows.appendChild(q)
    toggle(this.t.t('settings.invertY'), d.invertY, v => this.actions.settings({ invertY: v }))
    toggle(this.t.t('settings.reducedMotion'), d.reducedMotion, v => this.actions.settings({ reducedMotion: v }))
    toggle(this.t.t('settings.muted'), d.muted, v => this.actions.settings({ muted: v }))
  }

  // ─── controls ────────────────────────────────────────────────────────
  private buildControls(): void {
    const rows = CONTROLS.map(([k, a]) => `<div class="ctl"><kbd>${k}</kbd><span>${a}</span></div>`).join('')
    const n = el('div', 'panel-screen', `<div class="panel panel-cut wide"><h2>${this.t.t('controls.title')}</h2><div class="ctls">${rows}</div>
      <div class="tips"><b>How to survive</b> Push forward: enemies drop Rift Shards (green health, blue armor, amber ammo) that pull toward you when you are close. Stylish kills (headshots, slides, air kills, weapon swaps, long shots) raise your rank from D to SSS and multiply your score. Taking hits drops your rank. Fill the Overdrive ring and press F. Pick an augment after every wave.</div>
      <div class="menu row-end"></div></div>`)
    n.querySelector('.menu')!.append(this.button(this.t.t('menu.back'), () => this.back()))
    this.add('controls', n)
  }

  // ─── results ─────────────────────────────────────────────────────────
  private buildResults(): void {
    const n = el('div', 'panel-screen', `<div class="panel panel-cut results"><div class="r-head"></div><div class="r-sub"></div><div class="r-stats"></div><div class="r-board"></div><div class="menu"></div></div>`)
    n.querySelector('.menu')!.append(
      this.button(this.t.t('menu.again'), () => this.actions.restart(), 'primary'),
      this.button(this.t.t('menu.title'), () => this.actions.quit()),
    )
    this.add('results', n)
  }

  showResults(m: MatchState, board: Combatant[], s?: RunSummary): void {
    const n = this.screens.get('results')!
    const stat = (label: string, value: string, big = false) => `<div class="stat ${big ? 'big' : ''}"><small>${label}</small><b>${value}</b></div>`
    const head = n.querySelector<HTMLElement>('.r-head')!
    if (s) {
      let best = false
      if (!s.unranked) {
        const prev = this.save.data.leaderboard.find(e => e.name === 'ONSLAUGHT')?.score ?? 0
        const r = insertScore(this.save.data.leaderboard, { name: 'ONSLAUGHT', score: s.score, seconds: Math.round(s.time), at: Date.now() })
        this.save.update({ leaderboard: r.board })
        best = s.score > prev
      }
      head.textContent = s.won ? 'RIFT SEALED' : 'OVERRUN'
      head.className = `r-head ${s.won ? 'won' : 'lost'}`
      n.querySelector('.r-sub')!.textContent = s.won ? `All ${s.waves} waves cleared · The Warden is down` : `Fell on wave ${s.wave} of ${s.waves}`
      n.querySelector('.r-stats')!.innerHTML = [
        stat('WAVE', `${s.wave}/${s.waves}`),
        stat('KILLS', String(s.kills)),
        stat('HEADSHOTS', String(s.headshots)),
        stat('ACCURACY', `${Math.round(s.accuracy * 100)}%`),
        stat('BEST RANK', s.bestRank === 'RIFTBREAKER' ? 'SSS' : s.bestRank),
        stat('TIME', formatClock(s.time)),
        stat('SCORE', s.score.toLocaleString('en-US'), true),
      ].join('') + (best ? `<div class="r-best">${this.t.t('result.best')}</div>` : '') + (s.unranked ? `<div class="r-best dim">${this.t.t('result.unranked')}</div>` : '')
      n.querySelector('.r-board')!.innerHTML = ''
    } else {
      const won = m.phase === 'won'
      const me = m.combatants[0]
      const place = board.findIndex(c => c.isPlayer) + 1
      let best = false
      if (!m.unranked) {
        const prev = this.save.data.leaderboard.find(e => e.name !== 'ONSLAUGHT')?.score ?? 0
        const r = insertScore(this.save.data.leaderboard, { name: 'DEATHMATCH', score: m.score, seconds: Math.round(m.elapsed), at: Date.now() })
        this.save.update({ leaderboard: r.board })
        best = m.score > prev
      }
      head.textContent = this.t.t(won ? 'result.won' : 'result.lost')
      head.className = `r-head ${won ? 'won' : 'lost'}`
      n.querySelector('.r-sub')!.textContent = `${this.t.t(m.endReason === 'frags' ? 'result.frags' : 'result.time')} · ${this.t.t('result.place', { place: ordinal(place), total: board.length })}`
      n.querySelector('.r-stats')!.innerHTML = [
        stat(this.t.t('result.kills'), String(me.kills)),
        stat(this.t.t('result.deaths'), String(me.deaths)),
        stat(this.t.t('result.accuracy'), `${Math.round(accuracy(m) * 100)}%`),
        stat(this.t.t('result.headshots'), String(m.stats.headshots)),
        stat(this.t.t('result.streak'), String(m.stats.bestStreak)),
        stat(this.t.t('result.damage'), String(Math.round(m.stats.damageDealt))),
        stat(this.t.t('result.score'), m.score.toLocaleString('en-US'), true),
      ].join('') + (best ? `<div class="r-best">${this.t.t('result.best')}</div>` : '') + (m.unranked ? `<div class="r-best dim">${this.t.t('result.unranked')}</div>` : '')
      n.querySelector('.r-board')!.innerHTML = `<table>${board.map((c, i) => `<tr class="${c.isPlayer ? 'me' : ''}"><td>${i + 1}</td><td>${c.name}</td><td>${c.kills}</td><td>${c.deaths}</td></tr>`).join('')}</table>`
    }
    this.show('results')
    window.setTimeout(() => {
      const [x, y] = this.center(head)
      const won = head.classList.contains('won')
      this.sparks.burst(x, y, { count: 120, speed: 700, color: won ? '#ffd35c' : '#ff3a1a', life: 1 })
    }, 80)
  }
}
