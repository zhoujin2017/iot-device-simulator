const mqtt = require('mqtt')
const net = require('node:net')
const { once } = require('node:events')
const { isDeepStrictEqual } = require('node:util')
const { defaults, accepts } = require('./engine')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function observe(fn, ms = 2500) {
  const end = Date.now() + ms
  do {
    const result = fn()
    if (result) return result
    await wait(16)
  } while (Date.now() < end)
  throw Error('等待 MQTT 消息超时')
}

// Use generated scalar values only, never copy the operator's current readings.
function example(field) {
  const t = field.valueType || {}
  if (field.access?.length && !field.access.includes('write')) return
  if (['int', 'long', 'int32', 'float', 'double'].includes(t.type)) {
    const trial = Number(t.min ?? 0) + Number(t.step || 1)
    return [trial, 0, 1, Number(t.min)].find((v) => accepts(field, v))
  }
  if (t.type === 'boolean') return true
  if (t.type === 'enum') {
    const raw = (t.elements || []).find((x) => String(x.value) === '1')?.value ?? t.elements?.[0]?.value
    if (raw == null) return
    return /int|long|double/.test(t.valueType) ? Number(raw) : raw
  }
}

module.exports = async function regression({ product, start, stop, report, send, expected }) {
  const id = 'qa-' + crypto.randomUUID()
  const d = { id, product: product.id, values: {}, interval: 0, mode: 'ok', delayMs: 0 }
  const field = product.fields.find(
    (f) =>
      example(f) !== undefined &&
      Number.isFinite(Number(example(f))) &&
      !/secret|token|password|key/i.test(f.id),
  )
  const sample = field ? { k: field.id, v: example(field) } : null
  const broker = require('aedes')()
  const listener = net.createServer(broker.handle)
  const root = 'qa/' + id + '/'
  const rows = [],
    messages = [],
    received = []
  let client
  async function step(name, run, skip) {
    if (skip) {
      rows.push({ name, status: 'skip', detail: skip })
      return
    }
    const started = Date.now()
    try {
      const detail = await run()
      rows.push({ name, status: 'pass', detail, ms: Date.now() - started })
    } catch (e) {
      rows.push({ name, status: 'fail', detail: e.message, ms: Date.now() - started })
    }
  }
  function demand(ok, text) {
    if (!ok) throw Error(text)
  }
  try {
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const url = 'mqtt://127.0.0.1:' + listener.address().port
    client = await mqtt.connectAsync(url, { reconnectPeriod: 0, connectTimeout: 3000 })
    client.on('message', (topic, b) =>
      messages.push({ path: topic.slice(root.length), ...JSON.parse(b) }),
    )
    await client.subscribeAsync(root + '#', { qos: 1 })
    start(d, { url, root, model: product, received })
    await step('设备上线与心跳', async () => {
      await observe(() => messages.find((p) => p.path === 'heartbeat' && p.data.status === '1'))
      return '收到在线心跳'
    })
    const readable = product.fields.find(
      (f) =>
        Object.hasOwn(defaults([f]), f.id) &&
        ['int', 'int32', 'long', 'double', 'float', 'boolean', 'enum'].includes(f.valueType?.type),
    )
    await step(
      '属性上报',
      async () => {
        const values = defaults([readable])
        report(d, values)
        await observe(() =>
          messages.some(
            (m) =>
              m.path === 'post/properties' &&
              m.data.some((r) => r.k === readable.id && isDeepStrictEqual(r.v, values[r.k])),
          ),
        )
        return readable.id + ' 上报值一致'
      },
      !readable && '没有可用的数值、布尔或枚举属性',
    )
    await step(
      '事件上报',
      async () => {
        const code = product.events[0]
        send(d, 'post/events', [{ code, type: 'system', level: 'info', data: {}, ts: Date.now() }])
        await observe(() => messages.some((m) => m.path === 'post/events' && m.data[0].code === code))
        return '收到 ' + code
      },
      !product.events.length && '模型未定义事件',
    )

    async function command(item, code, msgId = crypto.randomUUID()) {
      const offset = messages.length
      const before = structuredClone(d.values)
      const msg = { msgId, ver: '1.0', ts: Date.now(), data: [item] }
      await client.publishAsync(root + 'control/set', JSON.stringify(msg), { qos: 1 })
      const find = () =>
        messages.slice(offset).find((m) => m.path === 'control/reply' && m.data.originMsgId === msgId)
      if (!code) {
        await observe(() => received.includes(msgId))
        await wait(450)
        demand(!find(), '不响应模式仍收到回执')
        demand(isDeepStrictEqual(before, d.values), '不响应时修改了设备状态')
        return
      }
      const reply = await observe(find)
      demand(reply.data.code === code, '期望 ' + code + '，实际 ' + reply.data.code)
      if (code !== 200) demand(isDeepStrictEqual(before, d.values), '拒绝指令后修改了设备状态')
      return { offset, reply }
    }
    const noWrite = !sample && '没有可写的数值、布尔或枚举属性'
    const first = crypto.randomUUID()
    await step(
      '控制、关联回执与属性回报',
      async () => {
        const { offset, reply } = await command(sample, 200, first)
        const values = expected(d, { [sample.k]: sample.v })
        demand(isDeepStrictEqual(reply.data.results[0].actualValue, sample.v), '回执值不一致')
        await observe(() =>
          messages
            .slice(offset)
            .some(
              (m) =>
                m.path === 'post/properties' &&
                Object.entries(values).every(([k, v]) =>
                  m.data.some((x) => x.k === k && isDeepStrictEqual(x.v, v)),
                ),
            ),
        )
        return sample.k + ' · 200 · 回报一致'
      },
      noWrite,
    )
    await step(
      '重复下发',
      async () => {
        const { offset } = await command(sample, 200, first)
        await wait(130)
        demand(!messages.slice(offset).some((m) => m.path === 'post/properties'), '重复执行了属性上报')
        return '重发回执，未重复上报'
      },
      noWrite,
    )
    await step(
      '同 ID 不同指令',
      async () => {
        await command({ ...sample, expireTime: Date.now() + 5000 }, 409, first)
        return '409 · 拒绝冲突'
      },
      noWrite,
    )
    await step(
      '过期指令',
      async () => {
        await command({ ...sample, expireTime: Date.now() - 1000 }, 408)
        return '408 · 已过期'
      },
      noWrite,
    )
    await step('未定义属性', async () => {
      await command({ k: 'unknown-' + id, v: 0 }, 400)
      return '400 · 已拒绝'
    })
    const item = sample || { k: 'unknown-' + id, v: 0 }
    await step('延迟与失败响应', async () => {
      d.mode = 'fail'
      d.delayMs = 200
      const started = Date.now()
      await command(item, 500)
      demand(Date.now() - started >= 190, '延迟未生效')
      return '500 · 配置延迟 200 ms'
    })
    await step('不响应', async () => {
      d.mode = 'silent'
      d.delayMs = 0
      await command(item, null)
      return '450 ms 观察窗口内无回执'
    })
    return { product: product.id, finishedAt: new Date().toISOString(), rows }
  } finally {
    stop(d)
    client?.end(true)
    listener.close()
    broker.close()
  }
}
