const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const markers = Array.from({ length: 4 }, () => randomUUID())
async function start(t, name) {
  const file = 'state-settings-' + process.pid + '-' + name + '.json'
  const child = spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      STATE: file,
      PORT: '0',
      LOCAL_PORT: '0',
      TOPIC_ROOT: 'yph',
      SIM_HOST: '127.0.0.1',
      SIM_KEY: '',
      MODEL_FILE: '',
      MQTT_URL: '',
      MQTT_ACCOUNTS: '',
      MQTT_PASSWORD: markers[0],
      MQTT_USER: markers[1],
      IOT_TOKEN: markers[2],
      IOT_API: 'https://iot.example.org/api',
      IOT_REGISTER: '0',
      IOT_CONTROL: '0',
      IOT_SIM_DEVICE: '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const url = String((await once(child.stdout, 'data'))[0]).trim()
  const stop = async () => {
    if (child.exitCode == null && !child.killed) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
  t.after(async () => {
    await stop()
    if (fs.existsSync(file)) fs.unlinkSync(file)
  })
  async function call(op, data, params = {}) {
    const r = await fetch(url + '/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'SZ', id: 'SZ-DEMO-001', op, data, ...params }),
    })
    const j = await r.json()
    if (!r.ok) throw Error(j.error)
    return j
  }
  return { call, url, stop, file }
}
test('单项修改、跨实例导入、持久化、凭据隔离和失败回滚', { timeout: 60000 }, async (t) => {
  const source = await start(t, 'a'),
    target = await start(t, 'b')
  const a = source.call,
    b = target.call
  const initial = await a('state')
  assert.equal(initial.devices[0].values.tempSet, 42)
  await a('online')
  await a('deviceSettings', {
    values: { tempSet: 47 },
    mode: 'fail',
    interval: 17,
    dynamic: false,
    delayMs: 210,
  })
  await a('saveSettings', { defaults: { heartbeat: 30, interval: 15, delayMs: 300 } })
  await assert.rejects(a('deviceSettings', { delayMs: 30001 }), /延迟/)
  await assert.rejects(a('saveSettings', { defaults: { topicRoot: 'qa' } }), /下线/)
  await a('offline')
  await a('saveSettings', { defaults: { topicRoot: 'qa' }, credentials: { IOT_TOKEN: markers[3] } })
  const pack = await a('exportProfile', { scope: 'all' })
  assert.deepEqual(Object.keys(pack.groups), ['SZ', 'WH'])
  assert.equal(pack.groups.SZ.devices[0].values.tempSet, 47)
  assert.equal(pack.groups.SZ.devices[0].values.outTemp, 32)
  const addressed = await a('exportProfile', { scope: 'WH', withAddresses: true })
  const publicData = JSON.stringify([pack, addressed, await a('settings'), await a('state')])
  const persisted = fs.readFileSync(source.file, 'utf8')
  for (const marker of markers) {
    assert.ok(
      !publicData.includes(marker) && !persisted.includes(marker),
      '凭据不能出现在配置、快照或磁盘中',
    )
  }
  assert.doesNotMatch(JSON.stringify(pack), /iot.example.org|credentials|IOT_CONTROL/)
  assert.equal(addressed.connection.IOT_API, 'https://iot.example.org/api')
  const preview = await b('previewProfile', pack)
  assert.equal(preview.summary[0].replaced, 4)
  assert.equal((await b('state')).devices[0].values.tempSet, 42)
  await b('online')
  await assert.rejects(b('importProfile', pack), /下线/)
  const affected = (await b('previewProfile', pack)).affected
  assert.deepEqual(affected, ['SZ-DEMO-001'])
  await b('importProfile', pack, { disconnect: affected })
  const d = (await b('state')).devices[0]
  assert.equal(d.values.tempSet, 47)
  assert.equal(d.status, '离线')
  assert.equal(d.mode, 'fail')
  assert.equal(d.interval, 17)
  assert.equal(d.delayMs, 210)
  assert.equal(d.dynamic, false)
  const bad = structuredClone(pack)
  bad.groups.WH.devices[0].values.tempSet = 400
  bad.groups.SZ.devices[0].values.tempSet = 51
  await assert.rejects(b('importProfile', bad), /范围/)
  await assert.rejects(
    b('importProfile', { ...pack, credentials: { IOT_TOKEN: randomUUID() } }),
    /配置格式/,
  )
  const invalidEndpoint = new URL('https://example.org/api')
  invalidEndpoint.username = randomUUID()
  invalidEndpoint.password = randomUUID()
  await assert.rejects(b('saveSettings', { connection: { IOT_API: invalidEndpoint.href } }), /凭据/)
  assert.equal((await b('state')).devices[0].values.tempSet, 47)
  await target.stop()
  const c = (await start(t, 'b')).call
  assert.equal((await c('settings')).defaults.heartbeat, 30)
  assert.equal((await c('state')).topicRoot, 'qa')
  await c('create', undefined, { id: 'qa-stove', productId: 'stove' })
  assert.equal((await c('state')).devices[0].interval, 15)
  assert.equal((await c('state')).devices[0].delayMs, 300)
  await c('saveSettings', {
    connection: { MQTT_URL: 'mqtt://127.0.0.1:1883', IOT_API: 'https://another.example.org/api' },
  })
  assert.equal((await c('state')).external, true)
  assert.equal((await c('settings')).credentials.IOT_TOKEN, false)
  assert.equal((await c('settings')).credentials.MQTT_PASSWORD, false)
  await c('saveSettings', { connection: { MQTT_URL: '' } })
  assert.ok((await c('state')).localPort)
})

test('独立回归不改变原设备、配置、日志或在线状态', { timeout: 45000 }, async (t) => {
  const { call } = await start(t, 'probe')
  const before = await call('state')
  const hot = await call('regression')
  assert.equal(hot.rows.length, 10)
  assert.ok(
    hot.rows.every((x) => x.status === 'pass'),
    JSON.stringify(hot.rows),
  )
  const sensor = await call('regression', null, { id: 'SZ-DEMO-004' })
  assert.equal(sensor.rows.filter((x) => x.status === 'skip').length, 4)
  assert.ok(!sensor.rows.some((x) => x.status === 'fail'))
  const after = await call('state')
  assert.deepEqual(after, before)
  assert.equal((await call('settings')).online, 0)
})

test('增量刷新、跨设备并行、控制追踪与断线取消', { timeout: 45000 }, async (t) => {
  const { call } = await start(t, 'trace')
  const state = () => call('state')
  const until = async (predicate) => {
    for (let i = 0; i < 80; i++) {
      const s = await state()
      if (predicate(s)) return s
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.fail('等待设备状态超时')
  }
  const before = await state()
  const delta = await call('state', null, { cursor: before.cursor })
  assert.equal(delta.products, undefined)
  assert.deepEqual(delta.logs, [])
  assert.equal((await call('state', null, { site: 'WH', cursor: before.cursor })).incremental, false)
  await call('config', null, { interval: 0, mode: 'ok', delayMs: 1300 })
  await call('online')
  await until((s) => s.devices[0].status === '在线')
  let done = false
  const task = call('control', { tempSet: 48 }).then((result) => {
    done = true
    return result
  })
  const waiting = await until((s) => s.logs.some((l) => l.dir === '接收'))
  assert.equal(waiting.devices[0].values.tempSet, 42)
  await call('deviceSettings', { interval: 23 }, { id: 'SZ-DEMO-002' })
  assert.equal(done, false, '其他设备的设置不应被慢响应阻塞')
  await task
  const updated = await call('state', null, { cursor: before.cursor })
  const flow = updated.logs.filter((l) => l.traceId)
  assert.equal(flow.length, 3)
  assert.equal(new Set(flow.map((l) => l.traceId)).size, 1)
  assert.ok(flow.some((l) => l.elapsedMs >= 1250))
  assert.equal(updated.devices[0].values.tempSet, 48)
  const mqtt = require('mqtt')
  const client = await mqtt.connectAsync('mqtt://127.0.0.1:' + updated.localPort, { reconnectPeriod: 0 })
  t.after(() => client.end(true))
  await client.publishAsync(
    'yph/waterHtr/SZ-DEMO-001/control/set',
    JSON.stringify({ msgId: 'cancel', data: [{ k: 'tempSet', v: 38 }] }),
  )
  await until((s) => s.logs.some((l) => l.body.msgId === 'cancel'))
  await call('offline')
  await call('online')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal((await state()).devices[0].values.tempSet, 48)
  await call('offline')
})
