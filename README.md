# IoT Lab · MQTT 设备模拟器

**[详细使用手册](docs/USER_GUIDE.md)** · [连接设置为什么为空](docs/USER_GUIDE.md#install) · [完整参数表](docs/USER_GUIDE.md#settings) · [测试中台联调](docs/USER_GUIDE.md#cloud) · [配置交接](docs/USER_GUIDE.md#share) · [故障排查](docs/USER_GUIDE.md#debug)

[![Simulator tests](https://github.com/zhoujin2017/iot-device-simulator/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/zhoujin2017/iot-device-simulator/actions/workflows/test.yml)
[![Node.js 22.16+](https://img.shields.io/badge/Node.js-22.16%2B-267443)](package.json)

**IoT device simulator for MQTT integration testing.** Run virtual devices in a browser, publish telemetry and events, and verify command replies without hardware or a cloud account.

[快速开始](#quick-start) · [一键回归](#一键回归与控制追踪) · [测试配置](#分发测试配置) · [English quick start](#english) · [自定义物模型](#models) · [MQTT.js 示例](#mqttjs) · [Docker](#docker) · [常见问题](#faq)

硬件还没到，开发和测试也能验证设备控制。以热水器为例，应用下发 45 ℃ 的设定值后，模拟器会自动回复指令、上报新设定值，再逐帧模拟水温变化。你可以分别检查**指令是否送达、设备是否执行、应用是否收到更新**。

## 快速开始 <a id="quick-start"></a>

需要 **Node.js 22.16+** 和 npm。默认模式自带本地 MQTT Broker，无需配置 `.env`。

```sh
git clone https://github.com/zhoujin2017/iot-device-simulator.git
cd iot-device-simulator
npm ci
npm start
```

打开 [http://127.0.0.1:8787](http://127.0.0.1:8787)。Windows 用户也可以[下载源码 ZIP](https://github.com/zhoujin2017/iot-device-simulator/archive/refs/heads/main.zip)，解压后双击 `start.cmd`。

1. 在「深圳」选择热水器 `SZ-DEMO-001`，点击「上线」，等到报文记录出现 `heartbeat`。
2. 选择「本地模拟下发」，输入 `{"tempSet":45}`，点击「发送报文」。
3. 在报文记录中找到下列三条消息。点击「模拟下一帧」可立即观察出水温度变化，默认每 10 秒自动上报一次。

| 消息 | 应看到的结果 |
| --- | --- |
| `control/set` | 指令中包含 `k: "tempSet"` 和 `v: 45` |
| `control/reply` | `data.code` 为 `200`，`data.originMsgId` 与下发的 `msgId` 一致 |
| `post/properties` | 先上报设定值 45，后续帧中 `outTemp` 每次最多变化 2 ℃，逐步接近目标 |

<details>
<summary>查看控制台截图 · 属性卡片、实时趋势和报文记录</summary>

![热水器的设定温度、实际出水温度曲线、控制策略和 MQTT 日志](docs/demo.png)

</details>

## English quick start <a id="english"></a>

Run the [four commands above](#quick-start) and open the [web console](http://127.0.0.1:8787). The UI labels are in Chinese. Select `SZ-DEMO-001` and click **上线** (Connect). Choose **本地模拟下发** (Send local command), enter `{"tempSet":45}`, then click **发送报文** (Send).

The device replies on `control/reply` and reports the new setpoint on `post/properties`. Match `data.originMsgId` to the command’s `msgId`. To test your own client, use the [MQTT.js example](#mqttjs) with the built-in broker at `mqtt://127.0.0.1:18883`. To try a custom device, import [fan.json](examples/fan.json) with **导入物模型** (Import model) and create an instance with **创建设备** (Create device).

Click **一键回归** (Regression) and **开始测试** (Run) to check a product with an isolated local broker. Download the JSON report with **下载报告**. Use **控制追踪** (Command trace) to inspect command replies and follow-up telemetry in a live session.

Open [Test settings](http://127.0.0.1:8787/settings) on the computer running Node.js. Edit a single property under **设备参数** and click **保存**. Use **导出配置** to share a device snapshot and **导入配置** to preview it before applying. Connection credentials stay local. Check custom fields and device IDs before sharing.

## 一键回归与控制追踪

选中设备，点击「一键回归」→「开始测试」。原设备不需要上线。测试会按选中产品的模型创建临时设备、独立 MQTT Broker 和测试客户端，结束后释放连接。即使调试台连接了外部 Broker，回归也只在本机运行。

| 检查内容 | 通过条件 |
| --- | --- |
| 心跳、属性、事件 | 客户端在对应主题收到模型支持的样例消息 |
| 正常控制 | 回执关联到原始消息，实际值正确，且收到预期的属性回报 |
| 重复和冲突 | 同一 ID 重发返回原回执且不重复上报，换成其他指令返回 409 |
| 过期和未知属性 | 分别返回 408、400，设备状态不变 |
| 延迟失败、不响应 | 模拟延迟 200 ms 后返回 500，或确认设备收到指令后在 450 ms 观察期内没有回执 |

一次最多检查 10 项。程序选取一个支持的可写属性做控制测试，缺少适用字段或事件时会标为「跳过」。点击「下载报告」可保存 JSON，包含产品 ID、完成时间、各项耗时、结果和原因。它验证本地模拟器的行为，外部平台入库、业务告警和真实硬件仍需单独联调。

### 复现延迟和超时

1. 在热水器调试页把「延迟」设为 `800` 毫秒，选择正常响应，保存策略并上线。在「本地模拟下发」中发送 `{"tempSet":46}`。
2. 展开「控制追踪」，点击「查看报文」。同一次接收、回执和属性回报共享一个本地追踪 ID。重复发送同一个 `msgId` 也可区分各次尝试。耗时从模拟器收到指令算到生成回执，不包括网络往返。
3. 将延迟改为 `6000` 毫秒再下发。页面等待 5 秒后提示超时，设备仍可能稍后执行。检查迟到的回执再决定是否重试。设备断开时会取消尚未执行的指令。结束后把延迟调回 0。

追踪统计只覆盖当前分组最近 300 条报文中的所选设备。点击「暂停刷新」可冻结报文快照，此时筛选与导出使用同一份快照，后台仍继续收发。页面在前台每两秒增量读取新日志，产品模型未变时不会重复下载。

## 分发测试配置

在运行 Node.js 服务的电脑上打开 [测试配置](http://127.0.0.1:8787/settings)，或点击调试台右上角的「测试配置」。配置接口只接受本机回环访问。使用远程共享页面或 Docker 端口转发时，请在服务端设置启动参数。

### 试一次单项修改

1. 打开「设备参数」，选择深圳的热水器 `SZ-DEMO-001`，搜索 `tempSet`。
2. 把设定温度改为 `47`，点击这一行的「保存」。点击「刷新当前值」，确认仍显示 `47`。其他属性不会被这次保存覆盖。
3. 返回调试页，让设备上线，点击「模拟下一帧」，在 `post/properties` 中核对设定值。保存本身不会立即发送报文。

| 页面 | 参数 | 生效范围 |
| --- | --- | --- |
| 设备参数 | 属性、上报间隔、固定值或动态模拟、响应模式、延迟（0–30000 ms） | 当前设备。若要保持指定的传感器值，选择「固定值」并保存设备策略 |
| 模拟策略 | 心跳间隔、主题前缀 | 两地共用。修改主题前缀前先下线所有设备 |
| 模拟策略 | 默认上报间隔、变化方式、响应策略、响应延迟 | 只影响之后创建的设备 |
| 连接设置 | MQTT 地址、客户端 ID 模板、中台 API、控制目标和凭据 | 当前服务。修改 MQTT 连接参数前先下线所有设备 |

### 把测试场景交给同事

1. **发送方**先保存修改，再点击「导出配置」，选择深圳、武汉或两地，下载 `*.iot-config.json`。默认不附带服务地址。需要一起分发时，勾选地址选项并核对客户端 ID 模板和指定设备 ID。
2. **接收方**先导出自己的配置作为备份，再点击「导入配置」选择文件。预览会列出新增、更新、全局策略和受影响的在线设备。核对后按需勾选同意下线，点击「确认导入」。
3. **验证**时，核对设备 ID、属性和目标环境，再手动上线。导入不会自动注册设备、发送报文或下发指令。若使用上面的热水器示例，接收方应能看到 `tempSet = 47`。

导入会合并同 ID 的产品和设备，保留包中未列出的实例。即使只导入一个分组，全局默认值和心跳也会作用于两地。设备 ID 跨组冲突、产品不匹配或属性越界时，整包会被拒绝。

> **分享前检查文件。** 配置包包含产品模型、事件样例、设备 ID、当前属性和策略。自定义字段可能含业务数据，仅向可信测试人员分发。不要把实际配置包、状态文件、账号文件或日志提交到 GitHub。

- 导出不会附带连接账号、密码、访问令牌、访问码、日志、文件路径或中台写入开关。导入带地址的包会关闭自动注册和中台控制，无地址的包保留本机连接设置。
- 页面输入的凭据只保留在当前服务进程中。重启后需重新输入，或使用本机 `.env`。切换连接地址后应核对对应凭据。
- 已保存的非凭据连接设置优先于启动默认值。页面切换 Broker 不会迁移当前状态文件。修改监听端口、账号文件路径或状态文件路径需更新 `.env` 并重启。

## 常用测试场景

| 测试目标 | 操作 | 观察点 |
| --- | --- | --- |
| 验证失败与超时 | 切换为「模拟失败」或「不响应」，保存策略后下发新指令 | 前者返回 500，后者不发回执。完成后切回「正常响应」 |
| 验证水阀关闭 | 让智能水阀上线，发送本地控制 `{"power":0}` | 回执成功，属性上报中 `status` 与 `valveLvl` 都变为 0 |
| 验证设备告警 | 选择水浸传感器，发送「发生水浸」预填属性，再单独发送「事件上报」 | 分别检查属性变化与事件消息，避免把两者混为一次上报 |
| 复现历史报文 | 按主题、消息 ID 或正文筛选，展开后点击「载入编辑器」 | 确认后手动发送，新报文使用新的消息 ID。可导出筛选结果 |
| 验证多设备行为 | 按产品或设备 ID 筛选，使用「批量操作」 | 最多选 100 台，上下线、上报下一帧或统一应用当前策略 |

## 自定义物模型 <a id="models"></a>

[内置 12 个示例产品](samples.js)涵盖热水器、壁挂炉、智能水阀、水浸传感器、门磁、烟感、人体感应器、紧急按钮、燃气报警器、温湿度计、水表和调光灯。动态变化规则见 [engine.js](engine.js)。

1. 点击「导入物模型」，选择 [examples/fan.json](examples/fan.json)。其中 `speed` 是可写整数，取值范围为 1–5，`stalled` 表示扇叶受阻。
2. 点击「创建设备」，选「风扇 / lab-fan」，填写设备 ID `fan-01`。新建设备默认为离线，自动上报间隔为 0。上线后可设置间隔并保存策略。
3. 用「本地模拟下发」发送 `{"speed":3}`，再发送 `{"speed":6}`，对比成功回执和越界错误。切换到「事件上报」可编辑并发送 `stalled`。

支持导入单个产品、产品数组或包含字符串 `metadata` 的产品。单个产品可在界面补充 ID 和名称。同 ID 导入会覆盖模型定义，已有实例保留原属性值。修改字段结构后建议新建设备。

批量创建会在前缀后追加 `-001` 等序号。深圳和武汉是两个共享分组，设备 ID 全局唯一，切换分组不会断开连接。每组保留最近 300 条内存日志。重启后设备离线、日志清空，配置和手动操作保存在本机 JSON，动态变化不逐帧落盘。

## MQTT.js 示例 <a id="mqttjs"></a>

先按[快速开始](#quick-start)用 Node.js 启动服务并让热水器上线。将以下代码保存为项目根目录的 `try-mqtt.cjs`，在另一个终端运行 `node try-mqtt.cjs`。项目已包含 MQTT.js 依赖。

```js
const mqtt = require('mqtt')
const root = 'yph/waterHtr/SZ-DEMO-001/'
const msgId = crypto.randomUUID()

async function main() {
  const client = await mqtt.connectAsync('mqtt://127.0.0.1:18883', {
    reconnectPeriod: 0, connectTimeout: 5000
  })
  try {
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No matching reply in 5s')), 5000)
      client.on('message', (_, payload) => {
        const { data } = JSON.parse(payload.toString())
        if (data?.originMsgId !== msgId) return
        clearTimeout(timer)
        resolve(data)
      })
    })
    const send = async () => {
      await client.subscribeAsync(root + 'control/reply', { qos: 1 })
      const command = { ver: '1.0', msgId, ts: Date.now(), data: [{ k: 'tempSet', v: 45 }] }
      await client.publishAsync(root + 'control/set', JSON.stringify(command), { qos: 1 })
    }
    const [result] = await Promise.all([reply, send()])
    console.log(result)
    if (result.code !== 200) process.exitCode = 1
  } finally {
    client.end(true)
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
```

也可以在 MQTTX 等客户端订阅 `yph/waterHtr/SZ-DEMO-001/#`，查看完整的上下行消息。

## MQTT 约定

本地 Broker 默认监听 `mqtt://127.0.0.1:18883`，仅供本机测试，无认证。可在其他本机客户端订阅 `yph/waterHtr/SZ-DEMO-001/#`。使用外部 Broker 时，对接应用需遵循相同的主题和 JSON 约定。设备主题由前缀、产品 ID、设备 ID 和以下后缀组成。

| 主题后缀 | 方向 | data |
| --- | --- | --- |
| heartbeat | 上行 | 连接成功后发送，默认每 60 秒一次，可在测试配置调整 |
| post/properties | 上行 | 属性数组，每项有 k、v、ts |
| post/events | 上行 | 包含 code、message、data 的事件数组 |
| control/set | 下行 | 控制项数组，每项有 k、v，可选 expireTime、execTime |
| control/reply | 上行 | originMsgId、code、message、results |

示例控制报文发送到 `yph/waterHtr/SZ-DEMO-001/control/set`，时间为毫秒。

```json
{"ver":"1.0","msgId":"example-1","data":[{"k":"tempSet","v":45}]}
```

每条新指令使用不同 msgId。同一设备会话最多缓存最近 100 个回执，5 分钟内相同 ID 与相同指令重发时直接返回缓存回执。相同 ID 的不同内容返回 409。其他返回码包括 200 成功、400 无效属性或值、408 过期、500 模拟失败、501 暂不支持未来调度。多属性指令逐项处理，部分失败时以 results 为准。

## 配置与测试中台

指定测试设备的事件上报会在外部 MQTT 和中台凭据配置齐全时查询设备日志，核对事件编码和消息 ID。事件历史入库与告警联动需要单独验收。同步控制接口超时时，模拟器会检查关联回执、中台日志与最新属性，不会自动重发。外部设备先回复控制，约 300 毫秒后上报仍有效的变更值。

复制 .env.example 为 .env，按需设置后重启。中台适配器使用固定的 HTTP 接口约定，平台不同可修改 server.js 的 api、action 和 platformCommand。默认不会写入中台。

| 变量 | 用法 |
| --- | --- |
| PORT、LOCAL_PORT、TOPIC_ROOT | Web 端口、内置 MQTT 端口、主题前缀。默认 8787、18883、yph |
| STATE、MODEL_FILE | 状态文件及首次初始化用的产品 JSON 数组。已有状态文件优先。默认本地 state.json，外部 MQTT 或开启注册时使用 state-testenv.json |
| SIM_HOST、SIM_KEY | 默认 127.0.0.1。共享访问必须配置随机 ASCII 访问码。仅在可信内网使用，建议配合 HTTPS 反向代理并保留 Host。所有持码用户可以操作两地设备 |
| IOT_API、IOT_TOKEN | 测试中台 API 根路径及 X-Access-Token。配置后可同步产品。建议使用专门的测试身份 |
| IOT_REGISTER | 设为 1 时新建设备会真实调用注册和激活。批量失败会保留成功项。移除本地设备不会删除中台设备 |
| MQTT_URL | 指定后关闭内置 Broker，使用指定的外部 Broker。优先使用 mqtts。仅使用分配给模拟器的独立账号和设备 ID |
| MQTT_ACCOUNTS | 账号 JSON 路径，推荐 private/mqtt-accounts.json。按设备 ID 读取，示例见下方 |
| MQTT_CLIENT_ID、MQTT_USER、MQTT_PASSWORD | 账号文件之外的参数，支持 {pKey} 和 {dKey}。各设备的 clientId 必须不同 |
| IOT_CONTROL、IOT_SIM_DEVICE | 设为 1 并指定单台授权模拟设备 ID 后，才能通过页面向 HTTPS 测试中台下发。对本机测试替身也支持回环 HTTP |

```json
{"demo-001":{"clientId":"demo-001","username":"","password":""}}
```

已有测试设备时关闭 IOT_REGISTER，先同步产品，再按相同的设备 ID 创建本地实例。上线并发送属性，检查中台在线状态。选择「测试中台下发」填写一个可写属性，例如水阀 `{"power":0}`。验证流程先读取设备归属与在线状态，再调用 PUT /device-instance/{id}/property，核对下发、回执以及 GET /device-instance/{id}/property/{key} 的最新值与时间。水阀控制 power 对应状态 status。超时时请先检查报文和历史值，指令可能已经执行。

产品同步调用 POST /device-product/_query/no-paging，缺少模型时读取 GET /device-product/{id}。注册和激活依次调用 POST /device-instance 与 POST /device-instance/{id}/deploy。专用协议、子设备及非 MQTT 产品仅做本地模型演示。硬件精度、专用二进制协议、OTA 和网关绑定需要另行验证。

## Docker

在项目目录的 `.env` 中设置非空随机访问码 `SIM_KEY`，运行 `docker compose up --build -d`，访问本地控制台后点击「访问码」。默认 Compose 只向宿主机开放本地 Web 端口，内置 Broker 仅在容器内访问，状态保存在命名卷。Compose 只传入 SIM_KEY，外部中台配置需自行在 compose.yaml 声明环境变量及只读挂载。

## 常见问题 <a id="faq"></a>

| 现象 | 检查方法 |
| --- | --- |
| 启动出现 `EADDRINUSE` | 检查 Web 端口 8787 和 MQTT 端口 18883 是否被占用。在 `.env` 调整 `PORT` 或 `LOCAL_PORT` 后重启，并同步调整客户端地址 |
| 页面正常，控制没有回执 | 确认设备在线、已保存正常响应策略、主题大小写一致。先订阅再发布，使用新的 `msgId`，关闭保留消息选项 |
| Docker 页面可用，宿主机连接 18883 失败 | 默认 Compose 仅映射 Web 端口。需要从宿主机使用 MQTT 客户端时，请用上方 Node.js 方式启动 |
| 修改 `MODEL_FILE` 后仍是旧模型 | 已有状态文件优先。可通过页面重新导入，或停止服务后为 `STATE` 指定新的文件路径 |
| 「同步中台产品」不可点击 | 在本机「连接设置」填写 API 根地址和访问令牌并保存，或配置 `IOT_API` 和 `IOT_TOKEN` 后重启。本地示例无需同步 |



## 开发和发布

| 命令 | 验证范围 |
| --- | --- |
| npm test | 回归隔离、增量同步、跨设备并行、断线取消、配置导入、凭据隔离、回滚、模型演进、注册激活替身、真实本地 MQTT、异常与重复指令、批量操作、关阀回读 |
| npm run test:ui | 浏览器端到端测试，覆盖回归报告下载、追踪筛选、暂停导出、逐项保存和配置导入。Windows 使用 Edge，其他系统可先执行 node node_modules/playwright-core/cli.js install chromium |
| npm run test:live | 可选。只读同步远端产品。配置 IOT_SIM_DEVICE 后读取设备并在本地 Broker 验证属性，不向远端发报 |
| npm run release:check | 核对发布清单、常见敏感信息和 Git 已跟踪文件 |
| npm run bundle | 在 dist 下生成清单限定的源码压缩包，Windows 为 zip，其他系统为 tar.gz |

[GitHub Actions](https://github.com/zhoujin2017/iot-device-simulator/actions/workflows/test.yml) 在本地模拟环境中运行测试，不需要云端令牌。提交问题时请附上 Node.js 版本、操作系统、复现步骤和脱敏后的报文。请勿上传真实模型、设备账号、令牌或内部地址。
