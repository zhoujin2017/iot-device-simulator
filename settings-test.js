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
  await a('deviceSettings', { values: { tempSet: 47 }, mode: 'fail', interval: 17, dynamic: false })
  await a('saveSettings', { defaults: { heartbeat: 30, interval: 15 } })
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
    assert.ok(!publicData.includes(marker) && !persisted.includes(marker), '凭据不能出现在配置、快照或磁盘中')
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
  await assert.rejects(
    b('saveSettings', { connection: { IOT_API: invalidEndpoint.href } }),
    /凭据/,
  )
  assert.equal((await b('state')).devices[0].values.tempSet, 47)
  await target.stop()
  const c = (await start(t, 'b')).call
  assert.equal((await c('settings')).defaults.heartbeat, 30)
  assert.equal((await c('state')).topicRoot, 'qa')
  await c('create', undefined, { id: 'qa-stove', productId: 'stove' })
  assert.equal((await c('state')).devices[0].interval, 15)
  await c('saveSettings', {
    connection: { MQTT_URL: 'mqtt://127.0.0.1:1883', IOT_API: 'https://another.example.org/api' },
  })
  assert.equal((await c('state')).external, true)
  assert.equal((await c('settings')).credentials.IOT_TOKEN, false)
  assert.equal((await c('settings')).credentials.MQTT_PASSWORD, false)
  await c('saveSettings', { connection: { MQTT_URL: '' } })
  assert.ok((await c('state')).localPort)
})
