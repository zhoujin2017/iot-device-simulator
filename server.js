const fs = require('node:fs'),
  http = require('node:http'),
  net = require('node:net')
const mqtt = require('mqtt'),
  env = { ...process.env }
const file =
  env.STATE || (env.MQTT_URL || env.IOT_REGISTER === '1' ? 'state-testenv.json' : 'state.json')
const { defaults, accepts, simulate } = require('./engine')
const { strategy } = require('./settings')
const { isDeepStrictEqual } = require('node:util')
const regression = require('./regression')
fs.mkdirSync(require('node:path').dirname(file), { recursive: true })
const save = (state = db) => {
  fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
}
const sessions = new Map(),
  logs = { SZ: [], WH: [] }
const probes = new WeakMap()
const productVersions = new WeakMap()
const boot = crypto.randomUUID()
let sequence = 0
const sameValue = (a, b) =>
  isDeepStrictEqual(a, b) ||
  (!object(a) && !object(b) && !Array.isArray(a) && !Array.isArray(b) && String(a) === String(b))
const valid = (x) => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(x)
const check = (v, m) => {
  if (!v) throw Error(m)
}
const object = (v) => v && typeof v === 'object' && !Array.isArray(v)
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v)
function product(p) {
  const m = parse(p.metadata || p)
  check(valid(p.id) && (m.properties?.length || m.events?.length), '缺少物模型')
  for (const rows of [m.properties ?? [], m.events ?? []]) {
    check(
      Array.isArray(rows) &&
        rows.every(
          (x) =>
            typeof x?.id === 'string' &&
            x.id.trim() &&
            !['__proto__', 'constructor', 'prototype'].includes(x.id),
        ),
      '属性或事件 ID 无效',
    )
    check(new Set(rows.map((x) => x.id)).size === rows.length, '物模型有重复的属性或事件 ID')
  }
  const fields = (m.properties || []).map((x) => ({
    id: x.id,
    name: x.name,
    valueType: x.valueType,
    access: x.access || x.expands?.type,
    defaultValue: x.defaultValue,
  }))
  const events = (m.events || []).map((e) => e.id)
  for (const f of fields) {
    const t = f.valueType || {}
    check(!t.elements || Array.isArray(t.elements), '枚举定义无效 ' + f.id)
    check(
      [t.min, t.max, t.step].every((v) => v == null || Number.isFinite(Number(v))) &&
        (t.min == null || t.max == null || Number(t.min) <= Number(t.max)) &&
        (t.step == null || Number(t.step) >= 0),
      '属性范围无效 ' + f.id,
    )
  }
  const examples = Object.fromEntries(
    (m.events || []).map((e) => [
      e.id,
      { code: e.id, message: e.name || e.id, data: defaults(e.valueType?.properties || []) },
    ]),
  )
  const localOnly = !!(
    (p.accessName && !p.accessName.includes('统一协议')) ||
    (p.transportProtocol && p.transportProtocol !== 'MQTT') ||
    (p.deviceType?.value || p.deviceType) === 'childrenDevice'
  )
  return {
    id: p.id,
    name: p.name || p.id,
    values: defaults(fields),
    events,
    examples,
    fields,
    localOnly,
  }
}
function city(site) {
  const products = (
    env.MODEL_FILE
      ? JSON.parse(fs.readFileSync(env.MODEL_FILE, 'utf8').replace(/^\uFEFF/, ''))
      : require('./samples')
  )
    .map(product)
    .sort((a, b) => Number(b.id === 'waterHtr') - Number(a.id === 'waterHtr'))
  const devices =
    env.MQTT_URL || env.IOT_REGISTER === '1'
      ? []
      : ['waterHtr', 'stove', 'swv', 'wls']
          .filter((id) => products.some((p) => p.id === id))
          .map((id, i) => ({
            site,
            id: site + '-DEMO-00' + (i + 1),
            product: id,
            values: structuredClone(products.find((p) => p.id === id).values),
            mode: 'ok',
            dynamic: true,
            interval: 10,
            demo: true,
          }))
  return { products, devices }
}
const db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { SZ: city('SZ'), WH: city('WH') }
const settings = require('./settings')({ db, env, product, sessions, write: save, changeBroker, stop })
const model = (d) => probes.get(d)?.model ?? db[d.site].products.find((p) => p.id === d.product)
async function api(path, body, method = body ? 'POST' : 'GET') {
  check(env.IOT_API && env.IOT_TOKEN, '请配置 IOT_API 和 IOT_TOKEN')
  const r = await fetch(env.IOT_API.replace(/\/$/, '') + path, {
    method,
    headers: { 'X-Access-Token': env.IOT_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  })
  check(r.status !== 401, '中台登录已失效（401），请在配置页更新令牌')
  const raw = await r.text(),
    j = raw ? JSON.parse(raw) : {}
  check(
    r.ok && j.success !== false && (!j.status || Number(j.status) === 200),
    j.message || '中台请求失败 ' + r.status,
  )
  return j.result ?? j
}
check(
  /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(settings.current().topicRoot),
  'TOPIC_ROOT 必须是有效的 MQTT 主题前缀',
)
const base = (d) =>
  probes.get(d)?.root ?? settings.current().topicRoot + '/' + d.product + '/' + d.id + '/'
const packet = (data) => ({ ver: '1.0', msgId: crypto.randomUUID(), ts: Date.now(), data })
function log(d, dir, path, body, link) {
  if (probes.has(d)) {
    if (dir === '接收') probes.get(d).received.push(body.msgId)
    return
  }
  const list = logs[d.site]
  list.unshift({
    seq: ++sequence,
    time: Date.now(),
    id: d.id,
    dir,
    topic: base(d) + path,
    body,
    ...link,
  })
  list.length = Math.min(300, list.length)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(read, reason, ms = 5000, interval = 150) {
  const end = Date.now() + ms
  do {
    const result = await read()
    if (result) return result
    await sleep(interval)
  } while (Date.now() < end)
  throw Error(reason)
}
async function localCommand(d, data) {
  const session = sessions.get(d)
  const root = base(d)
  const client = await mqtt.connectAsync(url, { reconnectPeriod: 0, connectTimeout: 4000 })
  const msg = packet(Object.entries(data).map(([k, v]) => ({ k, v })))
  let reply
  const reports = []
  try {
    client.on('message', (topic, buf) => {
      try {
        const p = JSON.parse(buf)
        if (topic === root + 'control/reply' && p.data?.originMsgId === msg.msgId) reply = p.data
        if (topic === root + 'post/properties' && reply && Array.isArray(p.data)) reports.push(p.data)
      } catch {}
    })
    await client.subscribeAsync([root + 'control/reply', root + 'post/properties'], { qos: 1 })
    check(sessions.get(d) === session && session.ready, '设备连接已变更，未下发')
    const started = Date.now()
    await client.publishAsync(root + 'control/set', JSON.stringify(msg), { qos: 1 })
    await until(() => reply, '等待回执超过 5 秒，请核对迟到的回执再决定是否重试 · ' + msg.msgId)
    check(reply.code === 200, '设备返回失败 ' + reply.code + ' · ' + msg.msgId)
    const values = expected(d, data)
    await until(
      () =>
        reports.some((arr) =>
          Object.entries(values).every(([k, v]) => arr.some((f) => f.k === k && sameValue(f.v, v))),
        ),
      '已收到回执，未收到预期属性',
    )
    return {
      message:
        '本地 MQTT 已验证下发、关联回执和属性回报 · ' + (Date.now() - started) + ' ms · ' + msg.msgId,
    }
  } finally {
    client.end(true)
  }
}
function expected(d, data) {
  const values = { ...data }
  if (d.product === 'swv' && Object.hasOwn(values, 'power')) {
    values.status = Number(values.power)
    delete values.power
  }
  return values
}
async function confirmPlatformLog(d, match, reason) {
  return until(
    async () => {
      const page = await api('/device-instance/' + d.id + '/logs?pageSize=50')
      return page.data?.some((row) => {
        try {
          const m = parse(row.content)
          return (!m.deviceId || m.deviceId === d.id) && match(m)
        } catch {
          return false
        }
      })
    },
    reason,
    7000,
    750,
  )
}
async function platformCommand(d, data) {
  const host = new URL(env.MQTT_URL).hostname
  const live = env.IOT_CONTROL === '1' && env.IOT_API?.startsWith('https://')
  const loopback = /^http:\/\/127\.0\.0\.1:\d+\/api$/.test(env.IOT_API) && host === '127.0.0.1'
  check(
    (live || (loopback && env.IOT_CONTROL === '1')) && d.id === env.IOT_SIM_DEVICE,
    '仅允许配置的测试模拟设备下发',
  )
  const entries = Object.entries(data)
  check(entries.length === 1, '每次验证一个可写属性')
  const [[key, v]] = entries
  const f = model(d).fields.find((x) => x.id === key)
  check(f?.access?.includes('write') && accepts(f, v), '属性不可写或值超出物模型范围')
  const path = '/device-instance/' + d.id
  const info = await api(path)
  check(info.id === d.id && info.productId === d.product, '中台设备或产品不匹配')
  check((info.state?.value ?? info.state) === 'online', '中台尚未判定设备在线')
  const [[property, value]] = Object.entries(expected(d, data))
  const latest = () => api(path + '/property/' + encodeURIComponent(property))
  const before = await latest()
  const startSeq = sequence
  let timedOut = false
  try {
    const result = await api(path + '/property', data, 'PUT')
    const replies = Array.isArray(result) ? result : [result]
    check(
      replies.some((r) => r && Object.hasOwn(r, key) && sameValue(r[key], v)),
      '中台未返回预期控制结果',
    )
  } catch (e) {
    if (e.name !== 'TimeoutError' && !/^timeout$/i.test(e.message)) throw e
    timedOut = true
  }
  const history = () => logs[d.site].filter((x) => x.id === d.id && x.seq > startSeq)
  const cmd = await until(
    () =>
      history().find(
        (x) =>
          x.dir === '接收' &&
          x.topic.endsWith('/control/set') &&
          Array.isArray(x.body?.data) &&
          x.body.data.some((item) => item?.k === key && sameValue(item.v, v)),
      ),
    '未观察到匹配的 MQTT 下发',
  )
  await until(
    () =>
      history().some(
        (x) =>
          x.dir === '发送' &&
          x.topic.endsWith('/control/reply') &&
          x.traceId === cmd.traceId &&
          x.body.data.originMsgId === cmd.body.msgId &&
          x.body.data.code === 200,
      ),
    '未观察到关联回执',
  )
  if (timedOut) {
    const messageId = String(cmd.body.msgId).replace(/^wp:/, '')
    await confirmPlatformLog(
      d,
      (m) =>
        m.messageType === 'WRITE_PROPERTY_REPLY' &&
        m.messageId === messageId &&
        m.success === true &&
        sameValue(m.properties?.[key], v),
      '同步接口超时，未查到中台成功回执，请检查设备日志后再操作',
    )
  }
  await until(
    async () => {
      const row = await latest()
      return (
        Number(row.timestamp) > Number(before.timestamp || 0) &&
        sameValue(row.value ?? row.numberValue ?? row.stringValue, value)
      )
    },
    '控制已回执，未回读到更新后的中台属性',
    12000,
  )
  return {
    message:
      (timedOut ? '同步接口超时，已通过中台日志核验，未重发。' : '') +
      (live ? '测试中台' : '本地测试服务') +
      '已验证下发、回执、属性回读 ' +
      property +
      ' = ' +
      value +
      ' · ' +
      cmd.body.msgId,
  }
}
function send(d, path, data, link) {
  const s = sessions.get(d)
  check(s?.ready, '设备未连接')
  const body = packet(data)
  s.client.publish(base(d) + path, JSON.stringify(body), { qos: 1 }, (err) => {
    if (sessions.get(d) !== s) return
    log(d, err ? '失败' : '发送', path, err?.message || body, link)
  })
  return body.msgId
}
function report(d, values = d.values, link) {
  check(object(values) && Object.keys(values).length, '属性须为非空 JSON 对象')
  send(
    d,
    'post/properties',
    Object.entries(values).map(([k, v]) => ({ k, v, ts: Date.now() })),
    link,
  )
  d.values = { ...d.values, ...values }
}
function receive(d, msg) {
  const traceId = crypto.randomUUID()
  const start = Date.now()
  log(d, '接收', 'control/set', msg, { traceId, mode: d.mode, delayMs: d.delayMs || 0 })
  check(
    ((typeof msg?.msgId === 'string' && msg.msgId.length > 0) || Number.isSafeInteger(msg?.msgId)) &&
      Array.isArray(msg.data) &&
      msg.data.length &&
      msg.data.every(object),
    '控制格式错误',
  )
  if (d.mode === 'silent') return
  const s = sessions.get(d)
  const mode = d.mode
  const execute = () => {
    if (sessions.get(d) !== s || !s.ready) return
    const link = { traceId, elapsedMs: Date.now() - start, commandId: msg.msgId }
    try {
      executeCommand(d, msg, mode, link)
    } catch (e) {
      log(d, '异常', 'control/set', e.message, link)
    }
  }
  if (!d.delayMs) return execute()
  check(s.timers.size < 256, '等待执行的指令过多')
  const timer = setTimeout(() => {
    s.timers.delete(timer)
    execute()
  }, d.delayMs)
  s.timers.set(timer, () =>
    log(d, '异常', 'control/set', '连接关闭，已取消待执行指令', {
      traceId,
      cancelled: true,
      commandId: msg.msgId,
    }),
  )
}
function executeCommand(d, msg, mode, link) {
  const replies = sessions.get(d).replies
  const signature = JSON.stringify(msg.data)
  const prior = replies.get(msg.msgId)
  if (prior && Date.now() - prior.time < 300000) {
    if (prior.signature === signature)
      return send(d, 'control/reply', prior.body, { ...link, duplicate: true })
    return send(
      d,
      'control/reply',
      {
        originMsgId: msg.msgId,
        code: 409,
        message: 'duplicate msgId',
        results: [],
      },
      link,
    )
  }
  const changes = new Map()
  const results = msg.data.map(({ k, v, expireTime, execTime }) => {
    const field = model(d).fields.find((f) => f.id === k)
    const code =
      mode === 'fail'
        ? 500
        : !field ||
            (field.access?.length && !field.access.includes('write')) ||
            v === undefined ||
            !accepts(field, v)
          ? 400
          : expireTime > 0 && expireTime < Date.now()
            ? 408
            : execTime > Date.now()
              ? 501
              : 200
    if (code === 200) changes.set(k, v)
    return { id: k, value: v, actualValue: code === 200 ? v : d.values[k], code }
  })
  const code = results.find((x) => x.code !== 200)?.code || 200
  const body = {
    originMsgId: msg.msgId,
    code,
    message: code === 200 ? 'success' : 'failed',
    results,
  }
  if (replies.size >= 100) replies.delete(replies.keys().next().value)
  replies.set(msg.msgId, { body, signature, time: Date.now() })
  send(d, 'control/reply', body, link)
  if (changes.size) {
    const reported = Object.fromEntries(changes)
    if (d.product === 'swv' && changes.has('power')) {
      reported.status = Number(changes.get('power'))
      reported.valveLvl = reported.status ? 5 : 0
      delete reported.power
    }
    if (d.product === 'waterHtr' && changes.has('power') && !Number(changes.get('power'))) {
      reported.flame = 0
      reported.fanState = 0
    }
    // Some gateways lose one of two records with identical timestamps.
    // Apply changes now, then report only values that are still current.
    if (env.MQTT_URL && !probes.has(d)) {
      const s = sessions.get(d)
      Object.assign(d.values, reported)
      const timer = setTimeout(() => {
        s.timers.delete(timer)
        if (sessions.get(d) !== s || !s.ready) return
        const current = Object.fromEntries(
          Object.entries(reported).filter(([k, v]) => sameValue(d.values[k], v)),
        )
        if (Object.keys(current).length) report(d, current, link)
      }, 300)
      s.timers.set(timer, () => log(d, '异常', 'post/properties', '连接关闭，已取消属性回报', link))
    } else report(d, reported, link)
    if (!probes.has(d)) save()
  }
}
function cancelPending(s) {
  for (const [timer, cancel] of s.timers) {
    clearTimeout(timer)
    cancel()
  }
  s.timers.clear()
}
function stop(d) {
  const s = sessions.get(d)
  if (s) cancelPending(s)
  sessions.delete(d)
  s?.client.end(true)
}
function connect(d) {
  if (sessions.has(d)) return
  const probe = probes.get(d)
  const external = !probe && !!env.MQTT_URL
  const fill = (x) => x?.replaceAll('{dKey}', d.id).replaceAll('{pKey}', d.product)
  const accounts =
    external && env.MQTT_ACCOUNTS
      ? JSON.parse(fs.readFileSync(env.MQTT_ACCOUNTS, 'utf8').replace(/^\uFEFF/, ''))
      : null
  const auth = accounts && Object.hasOwn(accounts, d.id) ? accounts[d.id] : null
  check(!accounts || object(auth), '未配置该设备的 MQTT 账号')
  const clientId = external ? auth?.clientId || fill(env.MQTT_CLIENT_ID) || d.id : d.id
  check(
    ![...sessions.values()].some((s) => s.clientId === clientId),
    'MQTT Client ID 已被其他模拟设备使用',
  )
  const client = mqtt.connect(probe?.url ?? url, {
    clientId,
    username: external ? auth?.username || fill(env.MQTT_USER) : undefined,
    password: external ? auth?.password || fill(env.MQTT_PASSWORD) : undefined,
    reconnectPeriod: probe ? 0 : 5000,
    resubscribe: false,
  })
  const s = { client, clientId, ready: false, replies: new Map(), timers: new Map() }
  sessions.set(d, s)
  const error = (e) => {
    log(d, '异常', '', e.message)
    if ([4, 5, 134, 135].includes(e.code) && sessions.get(d) === s) stop(d)
  }
  client.on('error', error).on('close', () => {
    cancelPending(s)
    s.ready = false
  })
  client.on('connect', () =>
    client.subscribe(base(d) + 'control/set', { qos: 1 }, (err, g) => {
      if (err || g?.[0]?.qos === 128) {
        error(err || Error('订阅被拒绝'))
        if (sessions.get(d) === s) stop(d)
        return
      }
      if (sessions.get(d) !== s) return
      s.ready = true
      s.last = s.beat = Date.now()
      send(d, 'heartbeat', { status: '1', rssi: -52, fwVer: 'SIM-1.0' })
    }),
  )
  client.on('message', (topic, b, p) => {
    if (p.retain || sessions.get(d) !== s || topic !== base(d) + 'control/set') return
    try {
      receive(d, JSON.parse(b))
    } catch (e) {
      error(e)
    }
  })
}
setInterval(() => {
  for (const [d, s] of sessions)
    if (s.ready && !probes.has(d)) {
      const now = Date.now()
      if (now - s.beat >= settings.current().heartbeat * 1000) {
        send(d, 'heartbeat', { status: '1', rssi: -52 })
        s.beat = now
      }
      if (d.interval && now - s.last >= d.interval * 1000) {
        if (Object.keys(d.values).length) report(d, d.dynamic ? simulate(d, model(d).fields) : d.values)
        s.last = now
      }
    }
}, 1000)
async function action(
  { site, op, id, productId, count = 1, data, interval, mode, dynamic, ids, delayMs, cursor },
  deferSave = false,
) {
  check(['SZ', 'WH'].includes(site), '城市错误')
  const c = db[site],
    d = c.devices.find((x) => x.id === id)
  if (op === 'state') {
    if (!productVersions.has(c.products)) productVersions.set(c.products, crypto.randomUUID())
    const productVersion = productVersions.get(c.products)
    const incremental =
      cursor?.boot === boot &&
      cursor.site === site &&
      Number.isSafeInteger(cursor.seq) &&
      cursor.seq >= 0 &&
      cursor.seq <= sequence
    return {
      cursor: { boot, site, seq: sequence, productVersion },
      incremental,
      products: incremental && cursor.productVersion === productVersion ? undefined : c.products,
      devices: c.devices.map((x) => ({
        ...x,
        status: sessions.get(x)?.ready ? '在线' : sessions.has(x) ? '连接中' : '离线',
      })),
      logs: incremental ? logs[site].filter((x) => x.seq > cursor.seq) : logs[site],
      topicRoot: settings.current().topicRoot,
      external: !!env.MQTT_URL,
      controlDevice: env.IOT_CONTROL === '1' ? env.IOT_SIM_DEVICE : undefined,
      localPort: env.MQTT_URL ? undefined : Number(new URL(url).port),
      canSync: !!(env.IOT_API && env.IOT_TOKEN),
      register: env.IOT_REGISTER === '1',
    }
  }
  if (op === 'batch') {
    check(
      ['online', 'offline', 'step', 'config'].includes(data?.action) &&
        Array.isArray(ids) &&
        ids.length > 0 &&
        ids.length <= 100,
      '批量操作需要选择 1–100 台设备',
    )
    const errors = []
    for (const key of new Set(ids)) {
      try {
        await action({ site, id: key, op: data.action, mode, interval, dynamic, delayMs }, true)
      } catch (e) {
        errors.push(key + ' ' + e.message)
      }
    }
    if (['config', 'step'].includes(data.action)) save()
    return {
      errors,
      message:
        '已受理 ' +
        (new Set(ids).size - errors.length) +
        ' 台' +
        (errors.length ? '，失败 ' + errors.length + ' 台 · ' + errors.slice(0, 3).join(' / ') : ''),
    }
  }
  if (op === 'sync' || op === 'import') {
    const rows =
      op === 'sync'
        ? await api('/device-product/_query/no-paging?paging=false', { paging: false })
        : Array.isArray(data)
          ? data
          : [data]
    check(Array.isArray(rows) && rows.length, '没有产品')
    const products = [],
      skipped = []
    for (let p of rows) {
      try {
        if (op === 'sync' && !p.metadata && !p.properties && valid(p.id))
          p = await api('/device-product/' + p.id)
        products.push(product(p))
      } catch (e) {
        if (op === 'import') throw e
        skipped.push(p.id)
      }
    }
    check(products.length, '无可用物模型')
    check(new Set(products.map((p) => p.id)).size === products.length, '存在重复的产品 ID')
    check(
      !c.devices.some(
        (x) =>
          sessions.has(x) && products.some((p) => p.id === x.product && p.localOnly && env.MQTT_URL),
      ),
      '请先将受影响的外部设备下线',
    )
    c.products = [...products, ...c.products.filter((x) => !products.some((y) => y.id === x.id))]
    save()
    return {
      message:
        '已载入 ' +
        products.length +
        ' 个产品' +
        (skipped.length ? '，跳过缺失或无效模型 ' + skipped.join(', ') : ''),
    }
  } else if (op === 'create') {
    const p = c.products.find((x) => x.id === productId)
    check(p && Number.isInteger(count) && count >= 1 && count <= 100, '选择产品，数量 1–100')
    const prefix = id || site + '-' + Date.now()
    check(
      valid(prefix) && prefix.length + (count > 1 ? 4 : 0) <= 80,
      '设备 ID 仅支持字母、数字、下划线和短横线，最长 80 位',
    )
    const existing = new Set([db.SZ, db.WH].flatMap((x) => x.devices.map((y) => y.id)))
    for (let i = 1; i <= count; i++) {
      const key = prefix + (count === 1 ? '' : '-' + String(i).padStart(3, '0'))
      check(!existing.has(key), '设备 ID 重复 ' + key)
    }
    for (let i = 1; i <= count; i++) {
      const key = prefix + (count === 1 ? '' : '-' + String(i).padStart(3, '0'))
      check(
        valid(key) && ![db.SZ, db.WH].some((x) => x.devices.some((y) => y.id === key)),
        '设备 ID 重复或无效 ' + key,
      )
      const item = {
        site,
        id: key,
        product: p.id,
        values: structuredClone(p.values),
        mode: settings.current().mode,
        interval: settings.current().interval,
        delayMs: settings.current().delayMs,
        dynamic: settings.current().dynamic,
      }
      if (env.IOT_REGISTER === '1') {
        await api('/device-instance', {
          id: key,
          name: site + '-SIM-' + key,
          productId: p.id,
          configuration: {},
        })
        item.pending = true
      }
      c.devices.unshift(item)
      if (item.pending) save()
      if (item.pending) {
        await api('/device-instance/' + key + '/deploy', {})
        delete item.pending
        save()
      }
    }
  } else {
    check(d, '未找到设备')
    switch (op) {
      case 'deploy':
        check(d.pending, '无需激活')
        await api('/device-instance/' + id + '/deploy', {})
        delete d.pending
        break
      case 'online':
        check(!d.pending, '先激活设备')
        check(
          !env.MQTT_URL || (!d.demo && !model(d).localOnly),
          '示例设备、子设备和专用协议仅支持本地模拟',
        )
        connect(d)
        break
      case 'offline':
        stop(d)
        break
      case 'remove':
        stop(d)
        c.devices.splice(c.devices.indexOf(d), 1)
        break
      case 'report':
        check(object(data), '请输入 JSON 对象')
        for (const [k, v] of Object.entries(data)) {
          const f = model(d).fields.find((x) => x.id === k)
          check(f && accepts(f, v), '属性不存在或超出模型范围 ' + k)
        }
        report(d, data)
        break
      case 'step':
        report(d, simulate(d, model(d).fields))
        break
      case 'event': {
        check(data?.code, '请输入事件编码')
        const msgId = send(d, 'post/events', [
          { type: 'system', level: 'info', ...data, ts: Date.now() },
        ])
        if (env.MQTT_URL && env.IOT_API && env.IOT_TOKEN && d.id === env.IOT_SIM_DEVICE) {
          await confirmPlatformLog(
            d,
            (m) => m.messageType === 'EVENT' && m.messageId === msgId && m.event === data.code,
            '已发起上报，未在中台日志中确认事件',
          )
          return { message: '中台日志已确认事件 ' + data.code + ' · ' + msgId }
        }
        break
      }
      case 'regression':
        check(!runningProbe, '已有回归测试正在运行，请稍后再试')
        runningProbe = true
        try {
          return await regression({
            product: structuredClone(model(d)),
            start: (test, ctx) => {
              probes.set(test, ctx)
              connect(test)
            },
            stop,
            send,
            report,
            expected,
          })
        } finally {
          runningProbe = false
        }
      case 'control':
        check(
          sessions.get(d)?.ready && object(data) && Object.keys(data).length,
          '需要在线设备和非空控制属性',
        )
        return env.MQTT_URL ? platformCommand(d, data) : localCommand(d, data)
      case 'config':
        Object.assign(
          d,
          strategy({ interval, mode, dynamic: dynamic !== false, delayMs: delayMs ?? d.delayMs }),
        )
        break
      default:
        throw Error('未知操作')
    }
  }
  if (!deferSave && !['online', 'offline', 'event'].includes(op)) save()
  return {}
}
let runningProbe = false
const commands = new Set()
let url = env.MQTT_URL,
  queue = Promise.resolve()
const web = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (req.url === '/health') return res.end('ok')
  if (req.url === '/' || req.url.split('?')[0] === '/settings') {
    res.setHeader('Content-Type', 'text/html;charset=utf-8')
    return res.end(fs.readFileSync(req.url === '/' ? 'index.html' : 'settings.html'))
  }
  res.setHeader('Content-Type', 'application/json')
  try {
    check(
      req.url === '/api' &&
        req.method === 'POST' &&
        req.headers['content-type']?.split(';')[0].trim() === 'application/json',
      '请求无效',
    )
    check(!req.headers.origin || new URL(req.headers.origin).host === req.headers.host, '无效来源')
    check(!env.SIM_KEY || req.headers['x-key'] === env.SIM_KEY, '访问码错误')
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      raw += chunk
      check(raw.length < 5000000, '报文过大')
    }
    const input = JSON.parse(raw)
    const config = [
      'settings',
      'deviceSettings',
      'exportProfile',
      'previewProfile',
      'importProfile',
      'saveSettings',
    ].includes(input.op)
    if (config) {
      check(
        ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
          /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host),
        '配置仅限在服务所在电脑通过 localhost 或 127.0.0.1 操作',
      )
      check(['SZ', 'WH'].includes(input.site), '城市错误')
    }
    // Keep slow device replies off the shared mutation queue. External writes
    // still serialize with configuration changes to keep their endpoint fixed.
    const independent =
      input.op === 'state' || input.op === 'regression' || (input.op === 'control' && !env.MQTT_URL)
    let task
    if (independent) {
      if (input.op === 'control') {
        const key = input.site + '/' + input.id
        check(!commands.has(key), '该设备有未完成的下发，请等待回执')
        commands.add(key)
        task = action(input).finally(() => commands.delete(key))
      } else task = action(input)
    } else {
      task = queue.then(() => (config ? settings.handle(input) : action(input)))
      queue = task.catch(() => {})
    }
    res.end(JSON.stringify(await task))
  } catch (e) {
    res.statusCode = 400
    res.end(JSON.stringify({ error: e.message }))
  }
})
function start() {
  const host = env.SIM_HOST || '127.0.0.1'
  check(host === '127.0.0.1' || env.SIM_KEY, '共享访问需要 SIM_KEY')
  web.listen(Number(env.PORT || 8787), host, () =>
    console.log('http://' + host + ':' + web.address().port),
  )
}
let local
async function changeBroker(target, commit) {
  let staged
  if (!target) {
    const broker = require('aedes')()
    const listener = net.createServer(broker.handle)
    staged = { listener, broker }
    try {
      await new Promise((resolve, reject) =>
        listener.once('error', reject).listen(Number(env.LOCAL_PORT || 18883), '127.0.0.1', resolve),
      )
    } catch (e) {
      broker.close()
      throw e
    }
    target = 'mqtt://127.0.0.1:' + listener.address().port
  }
  try {
    commit()
  } catch (e) {
    staged?.listener.close()
    staged?.broker.close()
    throw e
  }
  local?.listener.close()
  local?.broker.close()
  local = staged
  url = target
}
changeBroker(url, () => {})
  .then(start)
  .catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
