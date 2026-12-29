const { accepts } = require('./engine')
const sites = ['SZ', 'WH']
const sensitive =
  /pass(word|wd)?|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie|密钥|密码|口令/i
const valid = (x) => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(x)
function check(ok, message) {
  if (!ok) throw Error(message)
}
function object(x) {
  return !!x && typeof x === 'object' && !Array.isArray(x)
}
function keys(x, allowed) {
  check(object(x) && Object.keys(x).every((k) => allowed.includes(k)), '配置格式错误，含不支持的参数')
}
function strategy(x) {
  check(
    Number.isInteger(x.interval) && x.interval >= 0 && x.interval <= 86400,
    '上报间隔为 0–86400 秒的整数',
  )
  check(
    typeof x.dynamic === 'boolean' && ['ok', 'fail', 'silent'].includes(x.mode),
    '响应或模拟策略无效',
  )
  const delayMs = x.delayMs ?? 0
  check(Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= 30000, '响应延迟应为 0–30000 毫秒的整数')
  return { interval: x.interval, dynamic: x.dynamic, mode: x.mode, delayMs }
}
function clean(x) {
  if (Array.isArray(x)) return x.filter((f) => !object(f) || !sensitive.test(f.id || '')).map(clean)
  if (!object(x)) return x
  return Object.fromEntries(
    Object.entries(x)
      .filter(([k]) => !sensitive.test(k))
      .map(([k, v]) => [k, clean(v)]),
  )
}
function endpoint(value, broker) {
  if (!value) return ''
  const msg = broker
    ? 'MQTT 地址需使用 mqtt:// 或 mqtts://，账号请分开填写'
    : '中台地址需使用 HTTPS 或本机 HTTP，不能带凭据或查询参数'
  let u
  try {
    u = new URL(value)
  } catch {
    throw Error(msg)
  }
  check(!u.username && !u.password && !u.search && !u.hash && u.hostname, msg)
  check(
    broker
      ? ['mqtt:', 'mqtts:'].includes(u.protocol) && ['', '/'].includes(u.pathname)
      : u.protocol === 'https:' ||
          (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname)),
    msg,
  )
  return u.href.replace(/\/$/, '')
}
function settingsService({ db, env, product, sessions, write, changeBroker, stop }) {
  const initial = { ...env }
  const defaults = {
    interval: 0,
    delayMs: 0,
    dynamic: true,
    mode: 'ok',
    heartbeat: 60,
    topicRoot: env.TOPIC_ROOT || 'yph',
  }
  const connectionKeys = [
    'MQTT_URL',
    'MQTT_CLIENT_ID',
    'IOT_API',
    'IOT_SIM_DEVICE',
    'IOT_CONTROL',
    'IOT_REGISTER',
  ]
  const secretKeys = ['IOT_TOKEN', 'MQTT_USER', 'MQTT_PASSWORD']
  function applyEnv(values) {
    const brokerChanged = (env.MQTT_URL || '') !== values.MQTT_URL
    if (brokerChanged) {
      for (const k of ['MQTT_USER', 'MQTT_PASSWORD', 'MQTT_ACCOUNTS'])
        env[k] = values.MQTT_URL === initial.MQTT_URL ? initial[k] : ''
    }
    if ((env.IOT_API || '') !== values.IOT_API)
      env.IOT_TOKEN = values.IOT_API === initial.IOT_API ? initial.IOT_TOKEN : ''
    Object.assign(env, values)
  }
  if (db.settings?.connection) applyEnv(db.settings.connection)
  const current = () => ({ ...defaults, ...db.settings?.defaults })
  const connection = () =>
    Object.fromEntries(
      connectionKeys.map((k) => [k, env[k] || (['IOT_CONTROL', 'IOT_REGISTER'].includes(k) ? '0' : '')]),
    )
  function info() {
    const safe = connection()
    for (const k of ['MQTT_URL', 'IOT_API']) {
      try {
        safe[k] = endpoint(safe[k], k === 'MQTT_URL')
      } catch {
        safe[k] = ''
      }
    }
    return {
      defaults: current(),
      connection: safe,
      credentials: Object.fromEntries([...secretKeys, 'MQTT_ACCOUNTS'].map((k) => [k, !!env[k]])),
      online: [...sessions.keys()].filter((d) => d.site).length,
    }
  }
  function profile(scope, withAddresses) {
    const groups = {}
    for (const site of sites.filter((s) => s === scope || scope === 'all')) {
      const c = db[site]
      groups[site] = {
        products: c.products.map((p) => ({
          id: p.id,
          name: p.name,
          localOnly: p.localOnly,
          properties: clean(p.fields),
          events: p.events.map((id) => ({
            id,
            name: p.examples[id]?.message,
            example: clean(p.examples[id]?.data),
          })),
        })),
        devices: c.devices.map((d) => ({
          id: d.id,
          product: d.product,
          values: clean(d.values),
          demo: !!d.demo,
          ...strategy(d),
        })),
      }
    }
    const out = { version: 1, defaults: current(), groups }
    if (withAddresses) {
      const { IOT_API, MQTT_URL, MQTT_CLIENT_ID, IOT_SIM_DEVICE } = info().connection
      out.connection = { IOT_API, MQTT_URL, MQTT_CLIENT_ID, IOT_SIM_DEVICE }
    }
    return out
  }
  function validateValues(p, values) {
    check(object(values), '属性值须为 JSON 对象')
    for (const [k, v] of Object.entries(values)) {
      const f = p.fields.find((x) => x.id === k)
      check(f && !sensitive.test(k) && accepts(f, v), '属性不存在或超出范围 ' + p.id + '.' + k)
    }
  }
  function plan(data) {
    keys(data, ['version', 'defaults', 'groups', 'connection'])
    check(data.version === 1, '仅支持版本 1 的配置包')
    const groups = data.groups
    keys(groups, sites)
    check(Object.keys(groups).length > 0, '请选择至少一个分组')
    const next = structuredClone(db),
      summary = []
    for (const [site, g] of Object.entries(groups)) {
      keys(g, ['products', 'devices'])
      check(Array.isArray(g.products) && Array.isArray(g.devices), '缺少产品或设备列表')
      const city = next[site]
      const models = new Map()
      for (const raw of g.products) {
        const p = product(raw)
        check(!models.has(p.id), '重复产品 ' + p.id)
        p.localOnly = !!(
          raw.localOnly ||
          p.localOnly ||
          city.products.find((x) => x.id === p.id)?.localOnly
        )
        for (const event of raw.events || [])
          if (object(event.example)) p.examples[event.id].data = clean(event.example)
        models.set(p.id, p)
      }
      city.products = [...models.values(), ...city.products.filter((p) => !models.has(p.id))]
      const devices = new Map()
      let replaced = 0
      for (const d of g.devices) {
        keys(d, ['id', 'product', 'values', 'interval', 'mode', 'dynamic', 'demo', 'delayMs'])
        check(valid(d.id) && !devices.has(d.id), '设备 ID 无效或重复 ' + d.id)
        const p = models.get(d.product)
        check(p, '缺少对应产品 ' + d.product)
        const old = city.devices.find((x) => x.id === d.id)
        check(!old || old.product === d.product, '同名设备产品不一致 ' + d.id)
        if (old) replaced++
        validateValues(p, d.values)
        devices.set(d.id, {
          site,
          id: d.id,
          product: d.product,
          values: d.values,
          ...strategy(d),
          demo: !!(old?.demo || d.demo),
          pending: !!old?.pending,
        })
      }
      city.devices = [...devices.values(), ...city.devices.filter((d) => !devices.has(d.id))]
      summary.push({ site, models: models.size, added: devices.size - replaced, replaced })
    }
    const ids = sites.flatMap((s) => next[s].devices.map((d) => d.id))
    check(new Set(ids).size === ids.length, '两地设备 ID 不能重复')
    return { next, summary }
  }
  async function handle({ op, data, site, id, disconnect }) {
    if (op === 'settings') return info()
    if (op === 'exportProfile') return profile(data?.scope || site, !!data?.withAddresses)
    if (op === 'deviceSettings') {
      const city = db[site],
        d = city.devices.find((x) => x.id === id)
      check(d, '设备不存在')
      keys(data, ['values', 'mode', 'dynamic', 'interval', 'delayMs'])
      const values = data.values || {}
      validateValues(
        city.products.find((x) => x.id === d.product),
        values,
      )
      const updated = { ...d, ...strategy({ ...d, ...data }), values: { ...d.values, ...values } }
      write({ ...db, [site]: { ...city, devices: city.devices.map((x) => (x === d ? updated : x)) } })
      Object.assign(d, updated)
      return { message: '设备参数已保存，下次上报生效' }
    }
    const importing = op === 'previewProfile' || op === 'importProfile'
    if (!importing) keys(data, ['defaults', 'connection', 'credentials'])
    const { next, summary } = importing ? plan(data) : { next: { ...db } }
    const patch = data.defaults ?? {}
    keys(patch, Object.keys(defaults))
    const opts = { ...current(), ...patch }
    strategy(opts)
    check(
      Number.isInteger(opts.heartbeat) && opts.heartbeat >= 1 && opts.heartbeat <= 86400,
      '心跳间隔应为 1–86400 秒',
    )
    check(
      typeof opts.topicRoot === 'string' && /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(opts.topicRoot),
      '主题前缀无效',
    )
    const changes = data.connection ?? {}
    keys(changes, importing ? connectionKeys.slice(0, 4) : connectionKeys)
    const creds = data.credentials ?? {}
    keys(creds, secretKeys)
    for (const v of [...Object.values(changes), ...Object.values(creds)])
      check(typeof v === 'string' && v.length <= 8192 && !/[\r\n]/.test(v), '连接参数无效')
    const newConn = { ...connection(), ...changes }
    if ('MQTT_URL' in changes) newConn.MQTT_URL = endpoint(newConn.MQTT_URL, true)
    if ('IOT_API' in changes) newConn.IOT_API = endpoint(newConn.IOT_API, false)
    const changed = (k) => newConn[k] !== connection()[k]
    const mqttChange =
      changed('MQTT_URL') ||
      changed('MQTT_CLIENT_ID') ||
      Object.keys(creds).some((k) => k.startsWith('MQTT_'))
    if (Object.keys(changes).length) {
      endpoint(newConn.MQTT_URL, true)
      endpoint(newConn.IOT_API, false)
    }
    if (importing && data.connection) {
      newConn.IOT_REGISTER = '0'
      newConn.IOT_CONTROL = '0'
    }
    check(
      ['0', '1'].includes(newConn.IOT_REGISTER) && ['0', '1'].includes(newConn.IOT_CONTROL),
      '中台开关值无效',
    )
    if (newConn.IOT_CONTROL === '1')
      check(
        valid(newConn.IOT_SIM_DEVICE) && newConn.MQTT_URL && newConn.IOT_API,
        '下发需要中台地址、MQTT 地址和指定的设备 ID',
      )
    if (newConn.IOT_REGISTER === '1') check(newConn.IOT_API, '注册需要中台地址')
    const affected = [...sessions.keys()].filter(
      (d) => d.site && (mqttChange || opts.topicRoot !== current().topicRoot || !!data.groups?.[d.site]),
    )
    if (op === 'previewProfile')
      return { summary, defaults: opts, affected: affected.map((d) => d.id), addresses: data.connection }
    check(
      !affected.length ||
        (importing && Array.isArray(disconnect) && affected.every((d) => disconnect.includes(d.id))),
      '请先下线受影响设备：' +
        affected
          .slice(0, 4)
          .map((x) => x.id)
          .join('、'),
    )
    next.settings = { ...db.settings, defaults: opts }
    if (Object.keys(changes).length) next.settings.connection = newConn
    if (changed('MQTT_URL')) await changeBroker(newConn.MQTT_URL, () => write(next))
    else write(next)
    for (const d of affected) stop(d)
    db.settings = next.settings
    if (importing) for (const site of Object.keys(data.groups)) db[site] = next[site]
    applyEnv(newConn)
    Object.assign(env, creds)
    return { message: importing ? '配置导入成功，导入的设备保持离线' : '配置已保存', ...info() }
  }
  return { current, handle }
}
module.exports = settingsService
module.exports.strategy = strategy
