const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
;(async () => {
  const file = 'state-ui-' + process.pid + '.json'
  const child = require('node:child_process').spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      TOPIC_ROOT: 'yph',
      MODEL_FILE: '',
      PORT: '0',
      STATE: file,
      LOCAL_PORT: '0',
      MQTT_URL: '',
      MQTT_ACCOUNTS: '',
      SIM_KEY: '',
      SIM_HOST: '127.0.0.1',
      IOT_REGISTER: '0',
      IOT_API: '',
      IOT_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let browser
  try {
    const url = String((await once(child.stdout, 'data'))[0]).trim()
    browser = await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
      headless: true,
    })
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    page.setDefaultTimeout(15000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(url)
    await page.waitForSelector('#cards b')
    await page.click('#checkBtn')
    await page.click('#runChecks')
    await page.waitForSelector('#checkInfo:text("10 项通过")')
    await page.screenshot({ path: 'dist-regression-preview.png' })
    const reportDownload = page.waitForEvent('download')
    await page.click('#reportDownload')
    const report = JSON.parse(fs.readFileSync(await (await reportDownload).path(), 'utf8'))
    assert.equal(report.rows.length, 10)
    assert.equal(report.product, 'waterHtr')
    await page.click('#closeChecks')
    await page.fill('#delayMs', '240')
    await Promise.all([
      page.waitForResponse((r) => r.request().postData()?.includes('"op":"config"')),
      page.click('#config'),
    ])
    await page.click('#toggle')
    await page.waitForSelector('#status.online')
    await page.click('#step')
    await page.selectOption('#op', 'control')
    await page.fill('#payload', '{"tempSet":46}')
    await page.click('#send')
    await page.waitForSelector('#feed summary:text("control/reply")')
    assert.match(await page.innerText('#cards'), /46/)
    await page.click('#traceSummary')
    await page.waitForSelector('#traceList .trace:has-text("已上报")')
    await page.click('#traceList button')
    await page.waitForSelector('#hits:text("3 条")')
    await page.click('#pause')
    await page.fill('#findLog', '')
    const frozen = await page.locator('#feed .log').count()
    await page.click('#step')
    const messages = page.waitForEvent('download')
    await page.click('#download')
    const snapshot = JSON.parse(fs.readFileSync(await (await messages).path(), 'utf8'))
    assert.equal(snapshot.length, frozen)
    await page.click('#pause')
    await page.click('#traceSummary')
    await page.selectOption('#op', 'event')
    await page.click('#send')
    await page.waitForSelector('#feed summary:text("post/events")')
    await page.selectOption('#op', 'report')
    await page.click('#cards button')
    await page.fill('#payload', '{"tempSet":95}')
    await page.click('#send')
    await page.waitForSelector('#note:text("范围")')
    await page.fill('#payload', '{"tempSet":43}')
    await page.click('#send')
    await page.waitForSelector('#cards b:text("43")')
    await page.click('#cases button:text("开始用水")')
    await page.click('#send')
    for (let i = 0; i < 4; i++) {
      await Promise.all([
        page.waitForResponse((r) => r.request().postData()?.includes('"op":"step"')),
        page.click('#step'),
      ])
    }
    await page.waitForSelector('#trend:not([hidden])')
    await page.waitForTimeout(350)
    await page.screenshot({ path: 'preview.png', fullPage: true })
    await page.fill('#findLog', 'control/set')
    await page.waitForSelector('#hits:text("1 条")')
    await page.click('#feed summary')
    await page.click('#feed button')
    assert.equal(JSON.parse(await page.inputValue('#payload')).tempSet, 46)
    await page.fill('#findLog', '')
    await page.selectOption('#site', 'WH')
    await page.waitForSelector('#title:text("WH-DEMO")')
    await page.click('#add')
    await page.selectOption('#product', 'stove')
    await page.fill('#prefix', 'WH-QA')
    await page.fill('#count', '2')
    await page.click('#submit')
    await page.waitForSelector('#title:text("WH-QA-002")')
    await page.fill('#search', 'wh-qa')
    await page.click('#batchBtn')
    await page.click('#all')
    await page.waitForSelector('#chosen:text("2 台")')
    page.on('dialog', (d) => d.accept())
    await page.click('#applyBatch')
    await page.waitForFunction(() => document.querySelectorAll('#list .online').length === 2)
    await page.selectOption('#batchAction', 'offline')
    await page.click('#applyBatch')
    await page.waitForFunction(() => document.querySelectorAll('#list .online').length === 0)
    await page.click('#batchBtn')
    await page.click('#settingsBtn')
    await page.waitForSelector('#device')
    assert.equal(await page.inputValue('#site'), 'WH')
    await page.selectOption('#device', 'WH-DEMO-001')
    await page.fill('#search', 'tempSet')
    await page.fill('[aria-label="tempSet"]', '49')
    await page.click('[data-key="tempSet"] button')
    await page.waitForSelector('#msg:text("已保存")')
    await page.click('[data-tab="policy"]')
    await page.fill('#heartbeat', '35')
    await page.fill('#defaultDelay', '120')
    await page.click('#saveDefaults')
    await page.waitForSelector('#msg:text("模拟策略已保存")')
    await page.click('#export')
    await page.selectOption('#scope', 'WH')
    const download = page.waitForEvent('download')
    await page.click('#download')
    const filePath = await (await download).path()
    const pack = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    assert.equal(pack.groups.WH.devices.find((d) => d.id === 'WH-DEMO-001').values.tempSet, 49)
    assert.equal(pack.defaults.heartbeat, 35)
    assert.equal(pack.defaults.delayMs, 120)
    await page.setInputFiles('#file', {
      name: 'qa.iot-config.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(pack)),
    })
    await page.waitForSelector('#preview[open]')
    await page.click('#apply')
    await page.waitForSelector('#msg:text("配置导入成功")')
    await page.click('[data-tab="devices"]')
    await page.click('#reload')
    await page.waitForSelector('#msg:text("已刷新")')
    await page.fill('#search', '')
    await page.screenshot({ path: 'dist-settings-preview.png', fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.click('#back')
    await page.waitForSelector('#title:text("WH-QA-002")')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.deepEqual(errors, [])
    console.log('PASS 控制、事件、量程、属性、检索回填、城市切换、批量创建与上下线、移动布局')
  } finally {
    await browser?.close()
    child.kill()
    if (fs.existsSync(file)) fs.unlinkSync(file)
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
