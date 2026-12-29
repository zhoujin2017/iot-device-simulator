const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const env = process.env
;(async () => {
  assert.ok(env.IOT_API?.startsWith('https://') && env.IOT_TOKEN, '请配置 HTTPS IOT_API 和 IOT_TOKEN')
  const file = 'state-live-' + process.pid + '.json'
  const child = require('node:child_process').spawn(process.execPath, ['server.js'], {
    env: {
      ...env,
      TOPIC_ROOT: 'yph',
      PORT: '0',
      STATE: file,
      LOCAL_PORT: '0',
      MODEL_FILE: '',
      MQTT_URL: '',
      SIM_HOST: '127.0.0.1',
      SIM_KEY: '',
      IOT_REGISTER: '0',
      MQTT_ACCOUNTS: '',
      IOT_CONTROL: '0',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    const url = String((await once(child.stdout, 'data'))[0]).trim()
    async function request(op, params = {}) {
      const r = await fetch(url + '/api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, site: 'SZ', ...params }),
      })
      const j = await r.json()
      assert.ok(r.ok, j.error)
      return j
    }
    console.log((await request('sync')).message)
    const id = env.IOT_SIM_DEVICE
    if (!id) return
    assert.match(id, /^[a-zA-Z0-9_-]{1,80}$/)
    const info = await fetch(env.IOT_API.replace(/\/$/, '') + '/device-instance/' + id, {
      headers: { 'X-Access-Token': env.IOT_TOKEN },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
    assert.ok(info.ok, '设备查询失败 HTTP ' + info.status)
    const { result } = await info.json()
    assert.equal(result?.id, id)
    const productId = result.productId
    await request('create', { id, productId })
    await request('online', { id })
    for (let i = 0; i < 40; i++) {
      if ((await request('state')).devices.find((x) => x.id === id)?.status === '在线') break
      await new Promise((r) => setTimeout(r, 150))
    }
    await request('step', { id })
    for (let i = 0; i < 40; i++) {
      const state = await request('state')
      if (
        state.logs.some(
          (row) => row.id === id && row.dir === '发送' && row.topic.endsWith('post/properties'),
        )
      ) {
        console.log('设备读取与本地 MQTT 属性发送成功。远端未写入。')
        return
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    throw Error('本地属性发送超时')
  } finally {
    child.kill()
    if (fs.existsSync(file)) fs.unlinkSync(file)
  }
})().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
