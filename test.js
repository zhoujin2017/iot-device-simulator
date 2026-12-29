const test = require('node:test'),
  assert = require('node:assert/strict'),
  mqtt = require('mqtt')
const { once } = require('node:events'),
  fs = require('node:fs'),
  http = require('node:http')
test('产品同步、跨城隔离、注册激活、真实 MQTT 控制及回报', { timeout: 45000 }, async (t) => {
  const requests = []
  const mock = http
    .createServer((req, res) => {
      requests.push(req.url)
      res.end(
        JSON.stringify({
          success: true,
          result: [
            {
              id: 'heater',
              metadata: JSON.stringify({
                properties: [{ id: 'power', valueType: { type: 'int' } }],
                events: [{ id: 'alarm' }],
              }),
            },
          ],
        }),
      )
    })
    .listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(() => mock.close())
  const file = 'state-test-' + process.pid + '.json'
  const child = require('node:child_process').spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      TOPIC_ROOT: 'yph',
      MODEL_FILE: '',
      IOT_CONTROL: '1',
      PORT: '0',
      STATE: file,
      LOCAL_PORT: '0',
      MQTT_URL: '',
      MQTT_ACCOUNTS: '',
      SIM_KEY: '',
      SIM_HOST: '127.0.0.1',
      IOT_API: 'http://127.0.0.1:' + mock.address().port,
      IOT_TOKEN: 'test',
      IOT_REGISTER: '1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(async () => {
    child.kill()
    await once(child, 'exit')
    if (fs.existsSync(file)) fs.unlinkSync(file)
  })
  const url = String((await once(child.stdout, 'data'))[0]).trim()
  async function api(op, args = {}) {
    const r = await fetch(url + '/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'SZ', op, id: 'test', ...args }),
    })
    const j = await r.json()
    assert.ok(r.ok, j.error)
    return j
  }
  await api('sync')
  await api('create', { productId: 'heater' })
  assert.equal(requests[2], '/device-instance/test/deploy')
  assert.equal((await api('state', { site: 'WH' })).devices.length, 0)
  const c = await mqtt.connectAsync('mqtt://127.0.0.1:' + (await api('state')).localPort, {
    reconnectPeriod: 0,
  })
  t.after(() => c.end(true))
  const topic = 'yph/heater/test/',
    received = []
  await c.subscribeAsync(topic + '#')
  c.on('message', (k, b) => received.push([k.slice(topic.length), JSON.parse(b)]))
  async function wait(path, n = 0) {
    for (let i = 0; i < 100; i++) {
      const row = received.filter((x) => x[0] === path)[n]
      if (row) return row[1].data
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.fail(path)
  }
  await api('online')
  await wait('heartbeat')
  await api('event', { data: { code: 'alarm' } })
  assert.equal((await wait('post/events'))[0].code, 'alarm')
  const control = (v, msgId = 'cmd') =>
    c.publishAsync(topic + 'control/set', JSON.stringify({ msgId, data: [{ k: 'power', v }] }))
  await control(1)
  assert.equal((await wait('control/reply')).originMsgId, 'cmd')
  assert.equal((await wait('post/properties'))[0].v, 1)
  await api('config', { mode: 'fail', interval: 1 })
  await control(0, 'failure')
  assert.equal((await wait('control/reply', 1)).code, 500)
  assert.equal((await wait('post/properties', 1))[0].v, 1)
  await api('config', { mode: 'ok', interval: 0 })
  await c.publishAsync(
    topic + 'control/set',
    JSON.stringify({ msgId: 'past', data: [{ k: 'power', v: 0, expireTime: Date.now() - 1000 }] }),
  )
  assert.equal((await wait('control/reply', 2)).code, 408)
  await api('config', { mode: 'silent', interval: 0 })
  await control(0)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(received.filter((x) => x[0] === 'control/reply').length, 3)
  assert.equal((await api('state')).devices[0].values.power, 1)
  await api('config', { mode: 'ok', interval: 0 })
  const result = await api('control', { data: { power: 0 } })
  assert.match(result.message, /关联回执/)
  const injected = received.filter((x) => x[0] === 'control/set').at(-1)[1]
  assert.ok(result.message.endsWith(injected.msgId))
  assert.equal((await api('state')).devices[0].values.power, 0)

  await control(1)
  assert.equal((await wait('control/reply', 4)).code, 200)
  assert.equal((await api('state')).devices[0].values.power, 0, '重发不得覆盖新状态')
  await control(0)
  assert.equal((await wait('control/reply', 5)).code, 409)
  await api('offline')
  await api('create', { id: 'group', productId: 'heater', count: 2 })
  const ids = ['group-001', 'group-002']
  for (const action of ['online', 'offline']) {
    const res = await api('batch', { ids, data: { action } })
    assert.equal(res.errors.length, 0)
  }
  for (const row of (await api('state')).devices) assert.equal(row.status, '离线')
  await assert.rejects(
    api('import', { data: { id: 'abc', properties: [{ id: 'k' }, { id: 'k' }] } }),
    /重复/,
  )
  await assert.rejects(api('create', { id: 'group', productId: 'heater', count: 3 }), /重复/)
  assert.equal((await api('state')).devices.length, 3)
})

const { defaults, accepts, simulate } = require('./engine')
const models = require('./samples')
test('全量物模型连续 100 次演进均符合属性范围和类型', () => {
  assert.ok(models.length >= 12)
  for (const m of models) {
    const d = { product: m.id, values: defaults(m.properties) }
    assert.ok(Object.keys(d.values).length || m.events.length, m.id)
    for (let i = 0; i < 100; i++) {
      for (const f of m.properties)
        if (Object.hasOwn(d.values, f.id)) {
          assert.ok(accepts(f, d.values[f.id]), m.id + ' ' + f.id + ' ' + d.values[f.id])
        }
      d.values = simulate(d, m.properties)
    }
  }
})
test('热水器升温、停机降温、越界与无效枚举', () => {
  const p = models.find((x) => x.id === 'waterHtr')
  const d = { product: p.id, values: defaults(p.properties) }
  for (let i = 0; i < 10; i++) d.values = simulate(d, p.properties)
  assert.equal(d.values.outTemp, 42)
  d.values.power = 0
  d.values = simulate(d, p.properties)
  assert.equal(d.values.outTemp, 40)
  assert.equal(d.values.flame, 0)
  assert.equal(
    accepts(
      p.properties.find((f) => f.id === 'tempSet'),
      66,
    ),
    false,
  )
  assert.equal(
    accepts(
      p.properties.find((f) => f.id === 'power'),
      9,
    ),
    false,
  )
})

test('本地 HTTP 中台替身经独立 MQTT Broker 下发并回读水阀状态', { timeout: 45000 }, async (t) => {
  const broker = require('aedes')()
  const listener = require('node:net').createServer(broker.handle).listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const mqttUrl = 'mqtt://127.0.0.1:' + listener.address().port
  const cloud = await mqtt.connectAsync(mqttUrl, { reconnectPeriod: 0 })
  const id = 'WH-VALVE-TEST',
    root = 'yph/swv/' + id + '/',
    path = '/api/device-instance/' + id
  let latest = { timestamp: 0, value: 1 },
    pending,
    online = false
  const seen = []
  const records = []
  let writes = 0
  await cloud.subscribeAsync(root + '#')
  cloud.on('message', (topic, buf) => {
    const p = JSON.parse(buf)
    seen.push(topic.slice(root.length))
    if (topic === root + 'heartbeat') online = true
    if (topic === root + 'post/events')
      records.push({
        content: JSON.stringify({ messageType: 'EVENT', event: p.data[0].code, messageId: p.msgId }),
      })
    if (topic === root + 'control/reply' && p.data.originMsgId === 'wp:qa-43') {
      records.push({
        content: JSON.stringify({
          messageType: 'WRITE_PROPERTY_REPLY',
          messageId: 'qa-43',
          success: true,
          properties: { power: p.data.results[0].actualValue },
        }),
      })
      pending.writeHead(504).end(JSON.stringify({ message: 'Timeout' }))
    }
    if (topic === root + 'control/reply' && p.data.originMsgId === 'qa-42' && p.data.code === 200) {
      pending?.end(JSON.stringify({ status: 200, result: [{ power: p.data.results[0].actualValue }] }))
    }
    if (topic === root + 'post/properties') {
      const row = p.data.find((f) => f.k === 'status')
      if (row) latest = { timestamp: row.ts, value: row.v }
    }
  })
  const mock = http
    .createServer(async (req, res) => {
      if (req.headers['x-access-token'] !== 'test') return res.writeHead(401).end()
      if (req.url === path)
        return res.end(
          JSON.stringify({
            result: { id, productId: 'swv', state: { value: online ? 'online' : 'offline' } },
          }),
        )
      if (req.url === path + '/property/status') return res.end(JSON.stringify({ result: latest }))
      if (req.url === path + '/logs?pageSize=50')
        return res.end(JSON.stringify({ result: { data: records } }))
      if (req.method === 'PUT' && req.url === path + '/property') {
        let raw = ''
        for await (const part of req) raw += part
        pending = res
        return cloud.publish(
          root + 'control/set',
          JSON.stringify({
            msgId: ++writes === 1 ? 'qa-42' : 'wp:qa-43',
            data: [{ k: 'power', v: JSON.parse(raw).power }],
          }),
          { qos: 1 },
        )
      }
      res.writeHead(404).end()
    })
    .listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const file = 'state-cloud-' + process.pid + '.json'
  const child = require('node:child_process').spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      TOPIC_ROOT: 'yph',
      MODEL_FILE: '',
      IOT_CONTROL: '1',
      PORT: '0',
      STATE: file,
      SIM_HOST: '127.0.0.1',
      SIM_KEY: '',
      IOT_REGISTER: '0',
      MQTT_URL: mqttUrl,
      MQTT_ACCOUNTS: '',
      MQTT_USER: '',
      MQTT_PASSWORD: '',
      MQTT_CLIENT_ID: '',
      IOT_API: 'http://127.0.0.1:' + mock.address().port + '/api',
      IOT_TOKEN: 'test',
      IOT_SIM_DEVICE: id,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(async () => {
    child.kill()
    cloud.end(true)
    broker.close()
    listener.close()
    mock.close()
    if (fs.existsSync(file)) fs.unlinkSync(file)
  })
  const url = String((await once(child.stdout, 'data'))[0]).trim()
  async function op(name, params = {}) {
    const r = await fetch(url + '/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: name, site: 'WH', id, ...params }),
    })
    const j = await r.json()
    assert.ok(r.ok, j.error)
    return j
  }
  await op('create', { productId: 'swv' })
  await op('online')
  for (let i = 0; !online && i < 100; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(online)
  await op('report', { data: { status: 1, valveLvl: 5 } })
  for (let i = 0; !latest.timestamp && i < 100; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(latest.timestamp)
  const result = await op('control', { data: { power: 0 } })
  assert.match(result.message, /status = 0.*qa-42/)
  assert.equal(latest.value, 0)
  assert.deepEqual(seen, [
    'heartbeat',
    'post/properties',
    'control/set',
    'control/reply',
    'post/properties',
  ])
  assert.match((await op('control', { data: { power: 1 } })).message, /同步接口超时.*未重发.*qa-43/)
  assert.equal(writes, 2)
  assert.equal(latest.value, 1)
  assert.match((await op('event', { data: { code: 'simCheck' } })).message, /已确认事件 simCheck/)
  await op('offline')
})
