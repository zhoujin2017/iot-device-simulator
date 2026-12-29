// Original demo schemas. Use the model importer for product-specific definitions.
const number = (id, name, min, max, defaultValue, unit = '', write = false, step = 1) => ({
  id,
  name,
  defaultValue,
  access: write ? ['read', 'write'] : ['report'],
  valueType: { type: step === 1 ? 'int' : 'double', min, max, step, unit },
})
const flag = (id, name, off = '关闭', on = '开启', value = 0, write = false) => ({
  id,
  name,
  defaultValue: value,
  access: write ? ['read', 'write'] : ['report'],
  valueType: {
    type: 'enum',
    valueType: 'int',
    elements: [
      { value: 0, text: off },
      { value: 1, text: on },
    ],
  },
})
const power = flag('power', '电源', '关闭', '开启', 1, true)
const flame = flag('flame', '火焰', '熄灭', '燃烧', 1)
const temp = (id, name, v) => number(id, name, -20, 100, v, '℃', false, 0.1)
const battery = number('battery', '剩余电量', 0, 100, 92, '%')
const rssi = number('rssi', '信号强度', -110, -20, -58, 'dBm')
const model = (id, name, properties, code, event) => ({
  id,
  name,
  properties,
  events: [
    {
      id: code,
      name: event,
      valueType: { type: 'object', properties: [number('severity', '等级', 1, 3, 1)] },
    },
  ],
})
const sensor = (id, name, key, label) =>
  model(id, name, [flag(key, label, '正常', '触发'), battery, rssi], key, label)
module.exports = [
  model(
    'waterHtr',
    '热水器',
    [
      number('tempSet', '设定温度', 35, 65, 42, '℃', true),
      temp('outTemp', '出水温度', 32),
      power,
      flame,
      flag('flowStat', '水流', '停止', '流动', 1),
      flag('fanState', '风机', '停止', '运行', 1),
    ],
    'overheat',
    '出水温度过高',
  ),
  model(
    'stove',
    '壁挂炉',
    [
      power,
      flag('mode', '季节', '夏季', '冬季', 0, true),
      flag('waterFlow', '用水模式', '卫浴', '供暖'),
      flame,
      temp('heatTemp', '供暖温度', 39),
      temp('bathTemp', '卫浴温度', 32),
      number('heatSet', '供暖设定', 30, 80, 55, '℃', true),
      number('bathSet', '卫浴设定', 35, 60, 41, '℃', true),
    ],
    'ignition_error',
    '点火失败',
  ),
  model(
    'swv',
    '智能水阀',
    [
      { ...power, name: '阀门控制', access: ['write'] },
      flag('status', '阀门状态', '已关', '已开', 1),
      number('valveLvl', '开度', 0, 5, 5),
      battery,
      rssi,
    ],
    'blocked',
    '阀门卡阻',
  ),
  sensor('wls', '水浸传感器', 'submersion_state', '水浸'),
  sensor('door', '门磁传感器', 'door_state', '开门'),
  sensor('smoke', '烟雾传感器', 'smoke_state', '烟雾报警'),
  sensor('presence', '人体感应器', 'people_state', '检测到人员'),
  sensor('sos', '紧急按钮', 'seek_help_state', '紧急求助'),
  model(
    'gaa',
    '燃气报警器',
    [number('gasValue', '燃气浓度', 0, 100, 1, '%LEL'), battery, rssi],
    'gas_alarm',
    '浓度报警',
  ),
  model(
    'climate',
    '温湿度计',
    [
      temp('temperature', '温度', 24),
      number('humidity', '相对湿度', 0, 100, 55, '%', false, 0.1),
      battery,
      rssi,
    ],
    'high_humidity',
    '湿度过高',
  ),
  model(
    'meter',
    '智能水表',
    [number('totVol', '累计用水', 0, 999999, 120.5, 'm³', false, 0.1), battery, rssi],
    'continuous_flow',
    '持续用水',
  ),
  model(
    'lamp',
    '调光灯',
    [power, number('brightness', '亮度', 0, 100, 65, '%', true), rssi],
    'lamp_fault',
    '光源异常',
  ),
]
