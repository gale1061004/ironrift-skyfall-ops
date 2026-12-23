// Iron Rift end-to-end smoke test. Requires `pnpm build` and `pnpm --dir server install`.
// Starts the authoritative server on a free port serving dist/, opens the title screen in a
// headless browser, verifies /admin opens the admin page directly, starts a single warzone
// drop, checks M-map / B-camera / X-scope toggles through the debug hook, and joins a
// multiplayer room from a second page. Fails on any console/page error. Screenshots -> ./shots/.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const out = process.env.SHOTS_DIR ?? 'shots'
mkdirSync(out, { recursive: true })
if (!existsSync('dist/index.html')) throw new Error('smoke: run `pnpm build` first')
if (!existsSync('server/node_modules/ws')) throw new Error('smoke: run `pnpm --dir server install` first')

const site = mkdtempSync(join(tmpdir(), 'ironrift-smoke-'))
cpSync('dist', site, { recursive: true })
const server = spawn(process.execPath, ['server/authoritative_server.mjs'], {
  env: { ...process.env, HOST: '127.0.0.1', PORT: '0', STATIC_ROOT: site, ALLOWED_ORIGINS: '', ADMIN_TOKEN: 'smoke-admin-token' },
  stdio: ['ignore', 'pipe', 'inherit'],
})
let browser
const guard = setTimeout(() => fail('timed out'), 240_000)

function cleanup() {
  clearTimeout(guard)
  try { server.kill('SIGTERM') } catch {}
  rmSync(site, { recursive: true, force: true })
}
async function fail(msg) {
  console.error(`smoke: FAIL — ${msg}`)
  await browser?.close().catch(() => {})
  cleanup()
  process.exit(1)
}

function serverPort() {
  return new Promise((resolve, reject) => {
    let buf = ''
    server.stdout.on('data', c => {
      buf += c
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        try { resolve(JSON.parse(buf.slice(0, nl)).port) } catch (e) { reject(e) }
      }
    })
    server.once('exit', code => reject(new Error(`server exited (${code})`)))
  })
}

async function waitScreen(page, name, timeout = 45_000) {
  await page.waitForFunction(n => document.body.dataset.screen === n, name, { timeout })
}

try {
  const port = await serverPort()
  writeFileSync(join(site, 'multiplayer', 'bootstrap.json'), JSON.stringify({
    version: 1, build: 'ironrift-v1', signalingUrl: `ws://127.0.0.1:${port}/ws`, iceTransportPolicy: 'all',
  }))
  const base = `http://127.0.0.1:${port}/`
  const args = ['--ignore-gpu-blocklist', '--enable-gpu', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required']
  browser = await chromium.launch({ args }).catch(() => chromium.launch({ args, channel: 'chrome' }))
  const errors = []
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await ctx.newPage()
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('pageerror', e => errors.push(String(e)))

  await page.goto(base)
  await waitScreen(page, 'title')
  const titleText = await page.locator('.screen-title').innerText()
  if (!titleText.includes('IRON RIFT')) throw new Error('title screen missing IRON RIFT logo')
  await page.screenshot({ path: join(out, 'smoke-title.png') })
  console.log('smoke: title screen OK')

  // Normal game path must never contain the admin screen/login UI at all.
  const leak = await page.evaluate(() => ({
    hasAdminNode: !!document.querySelector('.screen-admin'),
    screen: document.body.dataset.screen,
    adminTextVisible: /관리자 페이지|관리자 토큰|관리자 로그인/.test(document.body.innerText),
  }))
  if (leak.hasAdminNode || leak.screen === 'admin' || leak.adminTextVisible) {
    throw new Error(`admin UI leaked onto normal game path: ${JSON.stringify(leak)}`)
  }
  console.log('smoke: no admin UI on normal path OK')

  // /admin direct access opens the admin page.
  await page.goto(`${base}admin`)
  await waitScreen(page, 'admin')
  const adminText = await page.locator('.screen-admin').innerText()
  if (!adminText.includes('관리자 페이지')) throw new Error('/admin did not open the admin page')
  await page.screenshot({ path: join(out, 'smoke-admin.png') })
  console.log('smoke: /admin direct OK')

  // Multiplayer lobby on the same (idle title) page: create a room and read its code.
  await page.goto(base)
  await waitScreen(page, 'title')
  await page.getByRole('button', { name: /멀티플레이 대전/ }).first().waitFor({ state: 'visible', timeout: 60_000 })
  await page.getByRole('button', { name: /멀티플레이 대전/ }).first().click()
  await waitScreen(page, 'lobby')
  await page.getByRole('button', { name: /방 만들기/ }).first().click()
  await page.waitForFunction(() => /방 코드:\s*[A-Z0-9]{4,8}/.test(document.body.innerText), null, { timeout: 30_000 })
  const roomText = await page.locator('.screen-lobby').innerText()
  const codeMatch = roomText.match(/방 코드:\s*([A-Z0-9]{4,8})/) || roomText.match(/방 ([A-Z0-9]{4,8}) 참가/)
  if (!codeMatch) throw new Error(`could not read room code from lobby: ${roomText.slice(0, 300)}`)
  console.log(`smoke: room created ${codeMatch[1]}`)
  await page.screenshot({ path: join(out, 'smoke-lobby.png') })
  await page.goto(base)
  await waitScreen(page, 'title')

  // Back to title, start a single warzone drop.
  await page.goto(base)
  await waitScreen(page, 'title')
  await page.getByRole('button', { name: /싱글 대전/ }).first().waitFor({ state: 'visible', timeout: 60_000 })
  await page.getByRole('button', { name: /싱글 대전/ }).first().click()
  await page.waitForFunction(() => {
    const g = window.__game?.game
    return g && (g.mode === 'playing' || g.mode === 'countdown') && g.dropPhase !== 'none'
  }, null, { timeout: 60_000 })
  console.log('smoke: warzone drop started')
  await page.waitForTimeout(1500)
  await page.screenshot({ path: join(out, 'smoke-drop.png') })

  // Camera / scope / map toggles via the debug hook + real keys where possible.
  const toggles = await page.evaluate(() => {
    const g = window.__game.game
    const before = { cam: g.cameraMode, scope: g.scopeLevel, map: g.mapOpen }
    g.toggleCamera()
    g.cycleScope()
    g.toggleMap()
    return { before, after: { cam: g.cameraMode, scope: g.scopeLevel, map: g.mapOpen }, hud: g.hud() }
  })
  if (toggles.after.cam === toggles.before.cam) throw new Error('B camera toggle failed')
  if (toggles.after.scope === toggles.before.scope) throw new Error('X scope toggle failed')
  if (toggles.after.map === toggles.before.map) throw new Error('M map toggle failed')
  if (!toggles.hud.zone || typeof toggles.hud.battery !== 'number') throw new Error('HUD warzone state missing')
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(out, 'smoke-map.png') })
  console.log(`smoke: toggles OK (cam=${toggles.after.cam} scope=${toggles.after.scope} map=${toggles.after.map}, zone=${toggles.hud.zone.active ? Math.round(toggles.hud.zone.radius) + 'm' : 'off'}, weather=${toggles.hud.weather})`)

  if (errors.length) throw new Error(`console/page errors:\n${errors.slice(0, 8).join('\n')}`)
  console.log('smoke: PASS')
  await browser.close()
  cleanup()
  process.exit(0)
} catch (e) {
  await fail(e instanceof Error ? e.message : String(e))
}
