const presets = {
  tempSet: 42,
  heatSet: 55,
  bathSet: 41,
  outTemp: 32,
  heatTemp: 39,
  bathTemp: 32,
  temperature: 24,
  humidity: 55,
  t1: 24,
  power: 1,
  enable: 1,
  flame: 1,
  flowStat: 1,
  fanState: 1,
  guardSta: 1,
  useTime: 30,
  vlvOnl: 1,
  vlvStat: 1,
  battery: 92,
  batteryCapacity: 92,
  batPct: 92,
  rssi: -58,
  rssi4g: -75,
  wifiDbm: -60,
  csq: 24,
  batVolt: 3.6,
  brightness: 65,
  curtain_level: 45,
  color_temperature: 4000,
  fwVer: 'SIM-1.0',
  hwVer: 'V1',
  model: 'SIM',
  devModel: 'SIM',
  wifi_ssid: 'SIM-LAB',
  ip: '192.0.2.10',
  netmask: '255.255.255.0',
  gateway: '192.0.2.1',
  totVol: 120.5,
  fwdVol: 120.5,
  storTot: 32000,
  storAvl: 24000,
  commType: '4G',
  rsrp: -87,
  rsrq: -10,
  snr: 15,
  gasValue: 1,
  life: true,
}
function bound(v, t) {
  const step = Number(t.step) || (/^int|long/.test(t.type) ? 1 : 0.1),
    base = Number(t.min ?? 0)
  const rounded = base + Math.round((v - base) / step) * step
  return Math.max(Number(t.min ?? -Infinity), Math.min(Number(t.max ?? Infinity), +rounded.toFixed(6)))
}
function initial(f) {
  const t = f.valueType || {},
    k = f.id,
    v = f.defaultValue ?? (Object.hasOwn(presets, k) ? presets[k] : undefined)
  if (t.type === 'enum') {
    const x = t.elements?.find((e) => String(e.value) === String(v)) ?? t.elements?.[0]
    return x ? (/int|long|double/.test(t.valueType) ? Number(x.value) : x.value) : (v ?? 0)
  }
  if (t.type === 'boolean') return !!v
  if (t.type === 'string') return String(v ?? '')
  if (t.type === 'date' || /^(timestamp|meterTs)$/.test(k)) return Date.now()
  if (t.type === 'geoPoint') return { lon: 114.06, lat: 22.54 }
  if (t.type === 'object') return defaults(t.properties || [])
  if (t.type === 'array') return []
  if (t.type === 'binary') return ''
  const fallback = /温度/.test(f.name) ? 24 : /湿度/.test(f.name) ? 55 : /电量/.test(f.name) ? 92 : 0
  return bound(Number(v ?? fallback), t)
}
function defaults(fields) {
  return Object.fromEntries(
    fields
      .filter(
        (f) =>
          !(
            /password|secret|token/i.test(f.id) ||
            f.valueType?.type === 'binary' ||
            (f.access?.length === 1 && f.access.includes('write'))
          ),
      )
      .map((f) => [f.id, initial(f)]),
  )
}
function accepts(f, v) {
  const t = f?.valueType || {}
  if (t.type === 'enum')
    return !t.elements?.length || t.elements.some((e) => String(e.value) === String(v))
  if (['int', 'int32', 'long', 'double', 'float'].includes(t.type))
    return (
      Number.isFinite(v) &&
      (!/^int|long/.test(t.type) || Number.isInteger(v)) &&
      (t.min == null || v >= +t.min) &&
      (t.max == null || v <= +t.max) &&
      (!+t.step || Math.abs(bound(v, t) - v) < 1e-6)
    )
  if (t.type === 'object')
    return (
      !!v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      (t.properties || []).every((x) => !Object.hasOwn(v, x.id) || accepts(x, v[x.id]))
    )
  if (t.type === 'array') return Array.isArray(v)
  if (t.type === 'date')
    return Number.isFinite(v) || (typeof v === 'string' && Number.isFinite(Date.parse(v)))
  if (['boolean', 'string'].includes(t.type)) return typeof v === t.type
  return true
}
function simulate(d, fields) {
  const a = { ...d.values },
    on = Number(a.power) === 1
  const approach = (k, target) => {
    if (Number.isFinite(a[k]) && Number.isFinite(target))
      a[k] += Math.sign(target - a[k]) * Math.min(2, Math.abs(target - a[k]))
  }
  if (d.product === 'waterHtr') {
    const hot = on && +a.flowStat === 1
    a.flame = a.fanState = +hot
    approach('outTemp', hot ? +a.tempSet : 22)
    a.zeroStat = on && +a.zeroCold ? 1 : 0
    a.boostSta = on && +a.boost ? 1 : 0
  }
  if (d.product === 'stove') {
    const bath = on && +a.waterFlow === 0,
      heat = on && !bath && +a.mode === 1
    approach('bathTemp', bath ? +a.bathSet : 22)
    approach('heatTemp', heat ? +a.heatSet : 22)
    a.flame = +(bath || heat)
  }
  if (d.product === 'swv') {
    const open = a.power == null ? +a.status === 1 : on
    a.status = +open
    a.valveLvl = open ? 5 : 0
  }
  for (const f of fields) {
    const k = f.id,
      t = f.valueType || {}
    if (!Object.hasOwn(d.values, k) || !Number.isFinite(a[k])) continue
    if (
      ['rssi', 'rssi4g', 'wifiDbm', 'csq', 't1', 'temperature', 'humidity', 'gasValue', 'temp'].includes(
        k,
      )
    ) {
      const center = presets[k] ?? 24
      a[k] += (center - a[k]) * 0.2 + (Math.random() - 0.5) * (k.startsWith('rssi') ? 6 : 1.2)
    }
    if (['fwdVol', 'totVol'].includes(k)) a[k] += 0.1
    if (['timestamp', 'meterTs'].includes(k)) a[k] = Date.now()
    if (t.type === 'enum' && typeof d.values[k] === 'string') a[k] = String(a[k])
    if (['double', 'float', 'int', 'int32', 'long'].includes(t.type)) a[k] = bound(a[k], t)
  }
  return Object.fromEntries(Object.keys(d.values).map((k) => [k, a[k]]))
}
module.exports = { defaults, accepts, simulate }
