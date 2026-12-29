const fs = require('node:fs'),
  http = require('node:http'),
  net = require('node:net')
const mqtt = require('mqtt'),
  env = { ...process.env }
const file =
  env.STATE || (env.MQTT_URL || env.IOT_REGISTER === '1' ? 'state-testenv.json' : 'state.json')
const { defaults, accepts, simulate } = require('./engine')
fs.mkdirSync(require('node:path').dirname(file), { recursive: true })
const save = (state = db) => {
  fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
}
const sessions = new Map(),
  logs = { SZ: [], WH: [] }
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
const model = (d) => db[d.site].products.find((p) => p.id === d.product)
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
const base = (d) => settings.current().topicRoot + '/' + d.product + '/' + d.id + '/'
const packet = (data) => ({ ver: '1.0', msgId: crypto.randomUUID(), ts: Date.now(), data })
function log(d, dir, path, body) {
  const list = logs[d.site]
  list.unshift({ time: Date.now(), id: d.id, dir, topic: base(d) + path, body })
  list.length = Math.min(300, list.length)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(read, reason, ms = 5000) {
  const end = Date.now() + ms
  do {
    const result = await read()
    if (result) return result
    await sleep(150)
  } while (Date.now() < end)
  throw Error(reason)
}
async function localCommand(d, data) {
  const client = await mqtt.connectAsync(url, { reconnectPeriod: 0, connectTimeout: 4000 })
  const msg = packet(Object.entries(data).map(([k, v]) => ({ k, v })))
  const root = base(d)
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
    await client.publishAsync(root + 'control/set', JSON.stringify(msg), { qos: 1 })
    await until(() => reply, '本地 MQTT 控制超时，未收到对应回执')
    check(reply.code === 200, '设备返回失败 ' + reply.code)
    const values = expected(d, data)
    await until(
      () =>
        reports.some((arr) =>
          Object.entries(values).every(([k, v]) =>
            arr.some((f) => f.k === k && String(f.v) === String(v)),
          ),
        ),
      '已收到回执，未收到预期属性',
    )
    return { message: '本地 MQTT 已验证下发、关联回执和属性回报 · ' + msg.msgId }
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
  const time = Date.now()
  const result = await api(path + '/property', data, 'PUT')
  const replies = Array.isArray(result) ? result : [result]
  check(
    replies.some((r) => r && Object.hasOwn(r, key) && String(r[key]) === String(v)),
    '中台未返回预期控制结果',
  )
  const history = () => logs[d.site].filter((x) => x.id === d.id && x.time >= time)
  const cmd = await until(
    () =>
      history().find(
        (x) =>
          x.dir === '接收' &&
          x.topic.endsWith('/control/set') &&
          Array.isArray(x.body?.data) &&
          x.body.data.some((item) => item.k === key && String(item.v) === String(v)),
      ),
    '未观察到匹配的 MQTT 下发',
  )
  await until(
    () =>
      history().some(
        (x) =>
          x.dir === '发送' &&
          x.topic.endsWith('/control/reply') &&
          x.body.data.originMsgId === cmd.body.msgId &&
          x.body.data.code === 200,
      ),
    '未观察到关联回执',
  )
  await until(
    async () => {
      const row = await latest()
      return (
        Number(row.timestamp) > Number(before.timestamp || 0) &&
        String(row.value ?? row.numberValue ?? row.stringValue) === String(value)
      )
    },
    '控制已回执，未回读到更新后的中台属性',
    12000,
  )
  return {
    message:
      (live ? '测试中台' : '本地测试服务') +
      '已验证下发、回执、属性回读 ' +
      property +
      ' = ' +
      value +
      ' · ' +
      cmd.body.msgId,
  }
}
function send(d, path, data) {
  const s = sessions.get(d)
  check(s?.ready, '设备未连接')
  const body = packet(data)
  s.client.publish(base(d) + path, JSON.stringify(body), { qos: 1 }, (err) => {
    log(d, err ? '失败' : '发送', path, err?.message || body)
  })
}
function report(d, values = d.values) {
  check(object(values) && Object.keys(values).length, '属性须为非空 JSON 对象')
  send(
    d,
    'post/properties',
    Object.entries(values).map(([k, v]) => ({ k, v, ts: Date.now() })),
  )
  d.values = { ...d.values, ...values }
}
function receive(d, msg) {
  log(d, '接收', 'control/set', msg)
  check(msg?.msgId && Array.isArray(msg.data) && msg.data.length, '控制格式错误')
  if (d.mode === 'silent') return
  const replies = sessions.get(d).replies
  const signature = JSON.stringify(msg.data)
  const prior = replies.get(msg.msgId)
  if (prior && Date.now() - prior.time < 300000) {
    if (prior.signature === signature) return send(d, 'control/reply', prior.body)
    return send(d, 'control/reply', {
      originMsgId: msg.msgId,
      code: 409,
      message: 'duplicate msgId',
      results: [],
    })
  }
  const changes = new Map()
  const results = msg.data.map(({ k, v, expireTime, execTime }) => {
    const field = model(d).fields.find((f) => f.id === k)
    const code =
      d.mode === 'fail'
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
  send(d, 'control/reply', body)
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
    report(d, reported)
    save()
  }
}
function stop(d) {
  const s = sessions.get(d)
  sessions.delete(d)
  s?.client.end(true)
}
function connect(d) {
  if (sessions.has(d)) return
  const fill = (x) => x?.replaceAll('{dKey}', d.id).replaceAll('{pKey}', d.product)
  const accounts =
    env.MQTT_URL && env.MQTT_ACCOUNTS
      ? JSON.parse(fs.readFileSync(env.MQTT_ACCOUNTS, 'utf8').replace(/^\uFEFF/, ''))
      : null
  const auth = accounts && Object.hasOwn(accounts, d.id) ? accounts[d.id] : null
  check(!accounts || object(auth), '未配置该设备的 MQTT 账号')
  const clientId = env.MQTT_URL ? auth?.clientId || fill(env.MQTT_CLIENT_ID) || d.id : d.id
  check(
    ![...sessions.values()].some((s) => s.clientId === clientId),
    'MQTT Client ID 已被其他模拟设备使用',
  )
  const client = mqtt.connect(url, {
    clientId,
    username: env.MQTT_URL ? auth?.username || fill(env.MQTT_USER) : undefined,
    password: env.MQTT_URL ? auth?.password || fill(env.MQTT_PASSWORD) : undefined,
    reconnectPeriod: 5000,
    resubscribe: false,
  })
  const s = { client, clientId, ready: false, replies: new Map() }
  sessions.set(d, s)
  const error = (e) => {
    log(d, '异常', '', e.message)
    if ([4, 5, 134, 135].includes(e.code) && sessions.get(d) === s) stop(d)
  }
  client.on('error', error).on('close', () => {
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
    if (s.ready) {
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
  { site, op, id, productId, count = 1, data, interval, mode, dynamic, ids },
  deferSave = false,
) {
  check(['SZ', 'WH'].includes(site), '城市错误')
  const c = db[site],
    d = c.devices.find((x) => x.id === id)
  if (op === 'state')
    return {
      products: c.products,
      devices: c.devices.map((x) => ({
        ...x,
        status: sessions.get(x)?.ready ? '在线' : sessions.has(x) ? '连接中' : '离线',
      })),
      logs: logs[site],
      topicRoot: settings.current().topicRoot,
      external: !!env.MQTT_URL,
      controlDevice: env.IOT_CONTROL === '1' ? env.IOT_SIM_DEVICE : undefined,
      localPort: env.MQTT_URL ? undefined : Number(new URL(url).port),
      canSync: !!(env.IOT_API && env.IOT_TOKEN),
      register: env.IOT_REGISTER === '1',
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
        await action({ site, id: key, op: data.action, mode, interval, dynamic }, true)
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
      case 'event':
        check(data?.code, '请输入事件编码')
        send(d, 'post/events', [{ type: 'system', level: 'info', ...data, ts: Date.now() }])
        break
      case 'control':
        check(
          sessions.get(d)?.ready && object(data) && Object.keys(data).length,
          '需要在线设备和非空控制属性',
        )
        return env.MQTT_URL ? platformCommand(d, data) : localCommand(d, data)
      case 'config':
        check(
          Number.isInteger(interval) && interval >= 0 && ['ok', 'fail', 'silent'].includes(mode),
          '配置无效',
        )
        Object.assign(d, { interval, mode, dynamic: dynamic !== false })
        break
      default:
        throw Error('未知操作')
    }
  }
  if (!deferSave && !['online', 'offline', 'event'].includes(op)) save()
  return {}
}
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
    const task =
      input.op === 'state'
        ? action(input)
        : queue.then(() => (config ? settings.handle(input) : action(input)))
    if (input.op !== 'state') queue = task.catch(() => {})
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
