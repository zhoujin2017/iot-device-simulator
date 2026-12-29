const fs = require('node:fs')
const { execFileSync, spawnSync } = require('node:child_process')
const assert = require('node:assert/strict')
const files = [
  '.dockerignore',
  '.env.example',
  '.github/workflows/test.yml',
  '.gitignore',
  'Dockerfile',
  'README.md',
  'compose.yaml',
  'docs/demo.png',
  'docs/USER_GUIDE.md',
  'engine.js',
  'examples/fan.json',
  'index.html',
  'live-test.js',
  'package-lock.json',
  'package.json',
  'release-check.js',
  'regression.js',
  'samples.js',
  'server.js',
  'settings.js',
  'settings.html',
  'settings-test.js',
  'start.cmd',
  'test.js',
  'ui-test.js',
]
for (const file of files) {
  assert.ok(fs.lstatSync(file).isFile(), file)
  if (file.endsWith('.png')) continue
  const body = fs.readFileSync(file, 'utf8')
  assert.ok(
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:IOT_TOKEN|SIM_KEY|MQTT_PASSWORD)\s*=\s*["']?[A-Za-z0-9_+/=-]{24,}|\b(?:ghp_|github_pat_)[a-zA-Z0-9_]{20,}|\b[0-9a-f]{32}\b/i.test(
      body,
    ),
    '检查文件中的疑似密钥 ' + file,
  )
}
if (fs.existsSync('.git')) {
  const tracked = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  assert.equal(tracked.status, 0)
  const unknown = tracked.stdout.split('\0').filter((x) => x && !files.includes(x))
  assert.deepEqual(unknown, [], '有文件不在允许发布的清单中 ' + unknown.join(', '))
}
console.log('发布清单已核对，共 ' + files.length + ' 个文件')
if (process.argv.includes('--bundle')) {
  fs.mkdirSync('dist', { recursive: true })
  const zip = process.platform === 'win32'
  const target = 'dist/' + require('./package.json').name + (zip ? '.zip' : '.tar.gz')
  execFileSync('tar', [zip ? '-acf' : '-czf', target, ...files])
  const paths = execFileSync('tar', ['-tf', target], { encoding: 'utf8' }).trim().split(/\r?\n/)
  assert.deepEqual(paths.sort(), files.sort())
  console.log(target)
}
