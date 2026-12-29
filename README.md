# IoT Lab · 设备模拟器

在硬件到货前，用浏览器模拟设备上线、上报、故障与控制回执。默认启动本地 MQTT Broker，无需云账号。示例包括热水器、壁挂炉、智能水阀、水浸传感器、门磁、烟感、人体感应器、紧急按钮、燃气报警器、温湿度计、水表和调光灯。

![使用示例物模型的调试页面](docs/demo.png)

## 快速开始

安装 Node.js 22.16 或更高版本，在项目目录运行以下命令。Windows 也可双击 start.cmd。

```sh
npm ci
npm start
```

打开 [本地控制台](http://127.0.0.1:8787)。首次运行无需 .env。页面底部的报文记录可展开查看完整 JSON。

### 用热水器试一次完整控制

1. 选择深圳的热水器 SZ-DEMO-001，点击「上线」。等待状态变成在线，查看 heartbeat。
2. 选择「本地模拟下发」，输入 `{"tempSet":45}`，点击「发送报文」。独立客户端会向 Broker 发布控制指令，订阅设备的回执和属性。
3. 查看 control/set 的 msgId 与 control/reply 的 originMsgId 是否一致，确认 post/properties 里 tempSet 为 45。可按消息 ID 检索，也可导出当前筛选结果。
4. 点击「模拟下一帧」或等待自动上报，观察出水温度每帧最多变化 2 ℃。选择「停止用水」并发送，温度会逐步回落。
5. 改为「模拟失败」或「不响应」并保存策略，重新下发。前者返回 500，后者触发超时。测完记得恢复正常响应。

### 使用自己的模型

- 点击「导入物模型」，选择 [风扇 JSON](examples/fan.json) 或自己的 JSON。支持单个产品、产品数组、带字符串 metadata 的产品对象。单个产品可在界面补充产品 ID 和名称。导入同 ID 模型会覆盖模型定义，已有设备保留原属性值。字段变化后可创建新实例。
- 在「创建设备」选择产品。单台填写完整设备 ID，批量会在前缀后追加 -001 等序号，单次最多 100 台。新设备初始为离线，自动上报默认关闭。
- 按产品名或设备 ID 搜索，点「批量操作」选择设备，可同时上下线、演进一帧或应用当前编辑区的间隔和响应策略。全选结果最多取前 100 台。切换城市不会关闭另一地的连接。
- 「事件上报」按模型填充事件样例，也支持自定义事件。场景和历史报文只填入编辑器，发送时才生成新消息。历史控制指令只允许在本地载入。
- 深圳、武汉为两个共享工作分组，设备 ID 全局唯一。每组最多保留 300 条内存日志。重启后设备离线，日志清空，配置及手动操作保存到本机 JSON。动态变化不会逐帧落盘。同一状态文件只供一个进程使用。

## MQTT 约定

本地 Broker 默认监听 `mqtt://127.0.0.1:18883`，仅供本机测试，无认证。可在其他本机客户端订阅 `yph/waterHtr/SZ-DEMO-001/#`。外部 Broker 需要实现相同的主题约定和 JSON 格式。设备主题由前缀、产品 ID、设备 ID 和以下后缀组成。

| 主题后缀 | 方向 | data |
| --- | --- | --- |
| heartbeat | 上行 | 连接成功后发送，此后每 60 秒一次 |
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
{"demo-001":{"clientId":"demo-001","username":"example-user","password":"replace-me"}}
```

已有测试设备时关闭 IOT_REGISTER，先同步产品，再按相同的设备 ID 创建本地实例。上线并发送属性，检查中台在线状态。选择「测试中台下发」填写一个可写属性，例如水阀 `{"power":0}`。验证流程先读取设备归属与在线状态，再调用 PUT /device-instance/{id}/property，核对下发、回执以及 GET /device-instance/{id}/property/{key} 的最新值与时间。水阀控制 power 对应状态 status。超时时请先检查报文和历史值，指令可能已经执行。

产品同步调用 POST /device-product/_query/no-paging，缺少模型时读取 GET /device-product/{id}。注册和激活依次调用 POST /device-instance 与 POST /device-instance/{id}/deploy。专用协议、子设备及非 MQTT 产品仅做本地模型演示。硬件精度、专用二进制协议、OTA 和网关绑定需要另行验证。

## Docker

为 .env 设置 SIM_KEY，运行 `docker compose up --build -d`，访问本地控制台后点击「访问码」。默认 Compose 只向宿主机开放本地 Web 端口，内置 Broker 仅在容器内访问，状态保存在命名卷。Compose 只传入 SIM_KEY，外部中台配置需自行在 compose.yaml 声明环境变量及只读挂载。

## 开发和发布

| 命令 | 验证范围 |
| --- | --- |
| npm test | 模型演进、注册激活替身、真实本地 MQTT、异常与重复指令、批量操作、关阀回读 |
| npm run test:ui | 浏览器端到端测试。Windows 使用 Edge，其他系统可先执行 node node_modules/playwright-core/cli.js install chromium |
| npm run test:live | 可选。只读同步远端产品。配置 IOT_SIM_DEVICE 后读取设备并在本地 Broker 验证属性，不向远端发报 |
| npm run release:check | 核对发布清单、常见敏感信息和 Git 已跟踪文件 |
| npm run bundle | 在 dist 下生成清单限定的源码压缩包，Windows 为 zip，其他系统为 tar.gz |

GitHub Actions 运行本地测试，不需要真实令牌。上传前检查清单和示例截图，避免将真实模型、日志、账号、内部地址或自定义状态文件带入公开仓库。建议从发布包解压目录创建仓库。项目未指定开源许可证，公开分发前请确认授权和许可方式。
