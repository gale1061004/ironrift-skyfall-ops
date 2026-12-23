import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { WebSocket } from 'ws'

async function startServer(env = {}) {
  const child = spawn(process.execPath, ['authoritative_server.mjs'], {
    cwd: import.meta.dirname,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', ALLOWED_ORIGINS: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let errors = ''
  child.stderr.on('data', c => { errors += c })
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('startup timeout: ' + errors)), 10000)
    child.once('exit', code => { clearTimeout(timer); reject(new Error('server exit ' + code + ': ' + errors)) })
    let out = ''
    child.stdout.on('data', c => {
      out += c
      if (out.includes('\n')) {
        try { const v = JSON.parse(out.split('\n')[0]); clearTimeout(timer); resolve(v) } catch (e) { reject(e) }
      }
    })
  }).catch(e => { child.kill(); throw e })
  return { child, port: ready.port, url: `ws://127.0.0.1:${ready.port}/ws` }
}

function client(url, params = {}) {
  const q = new URLSearchParams(params)
  const ws = new WebSocket(`${url}?${q}`)
  const messages = []
  const waiters = new Set()
  ws.on('error', () => {})
  ws.on('message', b => {
    const v = JSON.parse(b.toString())
    messages.push(v)
    if (messages.length > 300) messages.shift()
    for (const w of [...waiters]) if (w.p(v)) { waiters.delete(w); clearTimeout(w.timer); w.res(v) }
  })
  const wait = (p, timeout = 6000) => {
    const found = messages.find(p)
    if (found) return Promise.resolve(found)
    return new Promise((res, rej) => {
      const w = { p, res, timer: setTimeout(() => { waiters.delete(w); rej(new Error('packet timeout')) }, timeout) }
      waiters.add(w)
    })
  }
  return { ws, messages, wait, send: o => ws.send(JSON.stringify(o)) }
}

test('health, welcome, room create/join, chat relay', { timeout: 20000 }, async () => {
  const { child, port, url } = await startServer()
  try {
    const h = await fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.json())
    assert.equal(h.ok, true)
    assert.equal(h.build, 'ironrift-v1')
    const a = client(url, { name: 'HOST' })
    const wa = await a.wait(m => m.t === 'welcome')
    assert.equal(wa.isHost, true)
    assert.equal(wa.build, 'ironrift-v1')
    const g = client(url, { name: 'GUEST', room: wa.room })
    const wg = await g.wait(m => m.t === 'welcome')
    assert.equal(wg.room, wa.room)
    assert.equal(wg.isHost, false)
    a.send({ t: 'chat', text: '안녕!' })
    const chat = await g.wait(m => m.t === 'chat' && m.msg?.text === '안녕!')
    assert.equal(chat.msg.from, 'HOST')
    a.ws.close(); g.ws.close()
  } finally { child.kill() }
})

test('host start transitions lobby -> countdown -> live, pose relay', { timeout: 25000 }, async () => {
  const { child, url } = await startServer()
  try {
    const a = client(url, { name: 'HOST' })
    const wa = await a.wait(m => m.t === 'welcome')
    const g = client(url, { name: 'GUEST', room: wa.room })
    await g.wait(m => m.t === 'welcome')
    a.send({ t: 'start' })
    await a.wait(m => m.t === 'room' && m.room.phase === 'countdown')
    await a.wait(m => m.t === 'room' && m.room.phase === 'live', 9000)
    a.send({ t: 'pose', pose: { x: 1, y: 2, z: 3, yaw: 0.5, pitch: 0, seq: 1 } })
    const relay = await g.wait(m => m.t === 'pose' && m.seat === wa.seatId)
    assert.equal(relay.pose.x, 1)
    a.ws.close(); g.ws.close()
  } finally { child.kill() }
})

test('admin sponsor pop (target/all), sponsor badge by nickname, kick by nickname', { timeout: 20000 }, async () => {
  const { child, url } = await startServer({ ADMIN_TOKEN: 'test-admin-token' })
  try {
    const admin = client(url, { name: 'ADMIN', admin: 'test-admin-token' })
    const wa = await admin.wait(m => m.t === 'welcome')
    assert.equal(wa.admin, true)
    const g = client(url, { name: 'GUEST', room: wa.room })
    await g.wait(m => m.t === 'welcome')
    admin.send({ t: 'admin', action: 'sponsor_pop', name: 'GUEST', text: '후원 5만원', all: false, target: 'GUEST' })
    const pop = await g.wait(m => m.t === 'sponsor_pop')
    assert.equal(pop.name, 'GUEST')
    assert.match(pop.text, /5만원/)
    admin.send({ t: 'admin', action: 'sponsor_pop', name: '전체', text: '감사합니다', all: true })
    await admin.wait(m => m.t === 'sponsor_pop' && m.all === true)
    admin.send({ t: 'admin', action: 'set_sponsor', target: 'GUEST', text: '후원 10만원' })
    const room = await g.wait(m => m.t === 'room' && Object.values(m.room.seats).some(s => s.sponsor === '후원 10만원'))
    assert.ok(room)
    admin.send({ t: 'admin', action: 'kick', target: 'GUEST' })
    await new Promise(res => g.ws.once('close', res))
    admin.ws.close(); g.ws.close()
  } finally { child.kill() }
})

test('16 seats max per room', { timeout: 30000 }, async () => {
  const { child, url } = await startServer()
  const socks = []
  try {
    const first = client(url, { name: 'P1' }); socks.push(first.ws)
    const w = await first.wait(m => m.t === 'welcome')
    for (let i = 2; i <= 16; i += 1) {
      const c = client(url, { name: `P${i}`, room: w.room }); socks.push(c.ws)
      await c.wait(m => m.t === 'welcome')
    }
    const over = client(url, { name: 'P17', room: w.room }); socks.push(over.ws)
    const err = await over.wait(m => m.t === 'error' && m.code === 'room_full', 8000)
    assert.equal(err.code, 'room_full')
  } finally { socks.forEach(s => { try { s.close() } catch {} }); child.kill() }
})

test('same-origin allowed, foreign origin refused', { timeout: 20000 }, async () => {
  const { child, port } = await startServer()
  try {
    const ok = new WebSocket(`ws://127.0.0.1:${port}/ws?name=A`, { headers: { Origin: `http://127.0.0.1:${port}` } })
    await new Promise((res, rej) => { ok.once('open', res); ok.once('error', rej) })
    ok.close()
    const bad = new WebSocket(`ws://127.0.0.1:${port}/ws?name=B`, { headers: { Origin: 'http://evil.example.com' } })
    const refused = await new Promise(res => {
      bad.once('error', () => res(true))
      bad.once('open', () => res(false))
      setTimeout(() => res(false), 4000)
    })
    assert.equal(refused, true)
    bad.close()
  } finally { child.kill() }
})
