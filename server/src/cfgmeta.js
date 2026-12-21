/* cfgmeta.js — 配置字段的元数据（给「运行设置」页用）
 *
 * 为什么单独一份：config.default.json 只说明"值是什么"，页面还需要
 * "这是什么、怎么填、范围多少、改了有什么后果"。放在后端当单一事实来源，
 * 页面就不用再抄一遍字段表 —— 加一个配置项只改这里。
 *
 * key 用点路径（serial.port），页面按点路径读写扁平化的 values。
 * 默认值必须与 config.default.json 一致，selftest 里有断言盯着。
 */

export const GROUPS = [
  { id: 'transport', name: '数据来源', icon: '🔌', hint: '接真机走串口；没接硬件时用内置模拟从站' },
  { id: 'channels', name: '采集渠道', icon: '🛰️', hint: '多路叶子来源：每条 TCP 网关 / 串口各一条；留空 = 只用上面的单通道' },
  { id: 'serial', name: '串口参数', icon: '🔧', hint: '现场接真机主要改这一段；不通先把 A/B 对调试一次' },
  { id: 'poll', name: '轮询与超时', icon: '⏱️', hint: '读太快没意义（数据按采集周期更新），太慢页面数字旧' },
  { id: 'leaves', name: '叶子', icon: '🍃', hint: '上屏片数、排序规则、失效判定' },
  { id: 'mapping', name: '上屏映射', icon: '🗺️', hint: '叶子 → 风柜风口 / 房间' },
  { id: 'push', name: '推送', icon: '📡', hint: 'WebSocket 增量推送节奏' },
  { id: 'store', name: '存储', icon: '💾', hint: '历史采样落盘' },
  { id: 'simulate', name: '模拟从站', icon: '🧪', hint: '真实链路下可单独模拟叶子或 PLC；「数据来源 = 模拟」时全模拟' },
  { id: 'debug', name: '调试台', icon: '🔬', hint: '报文轨迹与回包存档' },
  { id: 'modbus', name: 'Modbus TCP', icon: '🌐', hint: '后端 → PLC 的以太网通道（读写点位 / 上报温湿度），默认只读' },
  { id: 'energy', name: '能耗累计', icon: '📊', hint: '日能耗计量方式与变频器累计电量倍率' },
  { id: 'linkage', name: '联动上报', icon: '🔁', hint: '定时把 485 采集的区域最高温湿度写给 PLC' },
  { id: 'server', name: '服务与安全', icon: '🖥️', hint: 'HTTP 端口、登录权限' },
  { id: 'log', name: '日志', icon: '📝', hint: '' }
];

const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];

/**
 * @typedef {Object} Field
 * @property {string} key    点路径
 * @property {string} group  分组 id
 * @property {string} label  显示名
 * @property {'text'|'number'|'switch'|'select'|'textarea'|'password'} type
 * @property {*}      def    出厂默认
 * @property {number} [min]
 * @property {number} [max]
 * @property {string} [unit]
 * @property {string} [hint]
 * @property {{v:*,t:string}[]} [options]
 * @property {boolean} [danger]  改动有风险，页面标红
 */

/** @type {Field[]} */
export const SCHEMA = [
  /* ---- 数据来源 ---- */
  { key: 'transport.mode', group: 'transport', label: '数据来源', type: 'select', def: 'sim',
    options: [
      { v: 'sim', t: '内置模拟从站（未接硬件）' },
      { v: 'serial', t: '真实串口 RS-485' },
      { v: 'tcp', t: 'TCP 透传（串口服务器 / DTU）' }
    ],
    hint: '切成 serial 前先确认 COM 口与波特率；切成 tcp 前先确认网关 IP 与端口，否则采集会一直超时。三种模式的帧协议完全相同（0x41/0x42/0x43 + CRC），只换管道' },
  { key: 'transport.tcp.host', group: 'transport', label: '网关地址', type: 'text', def: '192.168.1.100',
    hint: '串口服务器 / DTU 的 IP，仅 transport.mode=tcp 时使用' },
  { key: 'transport.tcp.port', group: 'transport', label: '网关端口', type: 'number', def: 8899, min: 1, max: 65535,
    hint: '透传端口（工作端口），以网关说明书为准；注意别填成 502 —— 那是 Modbus TCP 的口，透传网关一般用别的端口' },

  /* ---- 采集渠道（多路叶子，v16 / v17 易操作版）----
   * 静态 schema 只有「渠道数量」一个字段；每条渠道自己的字段（名称 / 来源下拉框 / 网关地址 /
   * 串口号…）由 api.js 按当前渠道数 +1 个备用槽动态拼进 schema 下发 —— 页面照常按字段类型
   * 渲染（select 出下拉框、number 出数字框），不用改前端。
   * 槽位 key 形如 channels.c1.tcp.host，fieldOf() / classifyKeys() 都按前缀识别。 */
  { key: 'channels.count', group: 'channels', label: '渠道数量（0 = 单通道模式）', type: 'number', def: null,
    min: 0, max: 6,
    hint: '配 0 就是不用多渠道：只用上方「数据来源」的单通道配置。改成 N（最多 6）后保存并重启，' +
      '下方会出现 N 条渠道的设置项 + 1 条备用槽；每条渠道选数据来源（TCP 透传 / 真实串口 / 模拟），填各自地址。' +
      '叶子编号按渠道隔离：第 N 条渠道的叶子 S# = N×1000 + 原始 S#（如第 2 条渠道的 3 号叶子 = 2003）；' +
      '房间表按「渠道 1 全部叶子 → 渠道 2 全部叶子…」的顺序对应，「上屏叶子数」与房间数要 ≥ 所有渠道在册叶子总数。' +
      '同一串口号 / 同一网关地址写两条 = 配置错误，后一条不会启动；渠道互不拖累，一条断了不影响别的' },

  /* ---- 串口 ---- */
  { key: 'serial.port', group: 'serial', label: '串口号', type: 'text', def: 'COM3',
    placeholder: 'COM3', hint: '可用 GET /api/v1/serial/ports 查本机有哪些口' },
  { key: 'serial.baudRate', group: 'serial', label: '波特率', type: 'select', def: 9600,
    options: BAUDS.map(b => ({ v: b, t: String(b) })),
    hint: '两端必须一致；不在常用档位会告警' },
  { key: 'serial.dataBits', group: 'serial', label: '数据位', type: 'number', def: 8, min: 5, max: 8 },
  { key: 'serial.parity', group: 'serial', label: '校验位', type: 'select', def: 'none',
    options: ['none', 'even', 'odd', 'mark', 'space'].map(v => ({ v, t: v })) },
  { key: 'serial.stopBits', group: 'serial', label: '停止位', type: 'select', def: 1,
    options: [{ v: 1, t: '1' }, { v: 2, t: '2' }] },
  { key: 'serial.slaveId', group: 'serial', label: '从站地址', type: 'number', def: 1, min: 1, max: 247,
    hint: '485 总线上每个设备的地址' },
  { key: 'serial.reopenMs', group: 'serial', label: '重连间隔', type: 'number', def: 5000, min: 500, max: 3600000, unit: 'ms',
    hint: '链路没起来时，按这个间隔单独重试，不等下一个轮询周期' },
  { key: 'serial.discardEcho', group: 'serial', label: '剥离回显', type: 'switch', def: true,
    hint: '部分 USB-RS485 适配器会把自己发的字节回显回来，开着会自动剥掉' },

  /* ---- 轮询 ---- */
  { key: 'poll.intervalMs', group: 'poll', label: '轮询周期', type: 'number', def: 5000, min: 500, max: 3600000, unit: 'ms' },
  { key: 'poll.topologyIntervalMs', group: 'poll', label: '拓扑刷新间隔', type: 'number', def: 60000, min: 5000, max: 86400000, unit: 'ms',
    hint: '0x42 节点表 + 0x43 叶子表不必每轮都读' },
  { key: 'poll.timeoutMs', group: 'poll', label: '单帧超时', type: 'number', def: 1500, min: 100, max: 60000, unit: 'ms' },
  { key: 'poll.timeoutAllMs', group: 'poll', label: '取全部叶子超时', type: 'number', def: 3000, min: 200, max: 60000, unit: 'ms',
    hint: '0x41 一次拿很多片，回包长，超时要给足' },
  { key: 'poll.retry', group: 'poll', label: '超时重试次数', type: 'number', def: 2, min: 0, max: 5, unit: '次' },
  { key: 'poll.frameGapMs', group: 'poll', label: '帧间隔', type: 'number', def: 10, min: 0, max: 1000, unit: 'ms',
    hint: '两帧之间留 ≥ t3.5；9600 下 4ms 够，留 10ms 更稳' },
  { key: 'poll.maxCountPerRequest', group: 'poll', label: '单请求最大片数', type: 'number', def: 100, min: 1, max: 100, unit: '片',
    hint: '超过就按协议 §6.4 分条请求' },

  /* ---- 叶子 ---- */
  { key: 'leaves.count', group: 'leaves', label: '上屏叶子数', type: 'number', def: 8, min: 1, max: 255, unit: '片',
    hint: '只影响上屏多少片，不影响采集（采集按在册叶子全收）' },
  { key: 'leaves.sort', group: 'leaves', label: '排序规则', type: 'select', def: 'sid',
    options: [{ v: 'sid', t: '按 S# 升序（固定规则）' }, { v: 'node-then-sid', t: '先节点号后 S#' }],
    hint: '改这个等于改「第几片叶子上第几个风口」，现场对位前先确认' },
  { key: 'leaves.staleMs', group: 'leaves', label: '数据失效判定', type: 'number', def: 15000, min: 1000, max: 86400000, unit: 'ms',
    hint: '超过这个时长没更新就算 stale' },
  { key: 'leaves.onStale', group: 'leaves', label: '失效后处理', type: 'select', def: 'hold',
    options: [{ v: 'hold', t: '保留上一次的值（协议 §10 建议）' }, { v: 'null', t: '置空，页面显示 --' }] },

  /* ---- 映射 ---- */
  { key: 'mapping.cabinets', group: 'mapping', label: '风柜 / 风口映射', type: 'textarea', def: null,
    placeholder: '[{"id":"AHU-B1","ports":[{"fan":"K/B1","which":"inlet"},{"fan":"H/B1","which":"outlet"}]}]',
    hint: '表格里直接改：每台风柜填 ID + 进/出风口的电机编号，叶子 / PLC 用下拉选（不选 = 自动按顺序）。' +
      '要粘贴原始数组可点「JSON 源码模式」；留空则退回默认 4 风柜 / 8 风口。' +
      '新增 / 删除风柜建议走大屏「风柜群 → 新增风柜」（带校验和回收站），这里适合改绑定', danger: true },
  { key: 'mapping.zones', group: 'mapping', label: '房间映射', type: 'textarea', def: null,
    placeholder: '1#房间\n2#房间',
    hint: '一行一个房间，第 i 行 ↔ 第 i 片叶子。房间的名字 / 个数 / 顺序都由这张表决定，' +
      '可以随意改名（不用受前端默认那 8 个名字限制）；留空则退回默认 8 个房间。' +
      '改完保存后，已打开的大屏要刷新（F5）才换成新房间表', danger: true },

  /* ---- 推送 ---- */
  { key: 'push.intervalMs', group: 'push', label: '推送周期', type: 'number', def: 2000, min: 200, max: 60000, unit: 'ms' },
  { key: 'push.heartbeatMs', group: 'push', label: '心跳间隔', type: 'number', def: 30000, min: 5000, max: 600000, unit: 'ms' },
  { key: 'push.diffOnly', group: 'push', label: '只推变化', type: 'switch', def: true,
    hint: '关掉会推全量 —— 前端对字符串数组无法去重，房间行会翻倍，别关' },

  /* ---- 存储 ---- */
  { key: 'store.dir', group: 'store', label: '数据目录', type: 'text', def: 'data', hint: '相对 server/ 目录', restart: true },
  { key: 'store.historyEnabled', group: 'store', label: '记录历史', type: 'switch', def: true },
  { key: 'store.historyDepthPerLeaf', group: 'store', label: '每片保留条数', type: 'number', def: 2000, min: 10, max: 1000000, unit: '条' },
  { key: 'store.historyKeepDays', group: 'store', label: '历史保留天数', type: 'number', def: 90, min: 0, max: 3650, unit: '天', restart: true, hint: '按天历史文件超过这个天数会在启动时删除；0 = 永久保留' },

  /* ---- 模拟 ---- */
  { key: 'simulate.leafCount', group: 'simulate', label: '模拟叶子数', type: 'number', def: 8, min: 1, max: 255, unit: '片' },
  { key: 'sim.leaves', group: 'simulate', label: '叶子温湿度模拟', type: 'switch', def: false, restart: true,
    hint: '只把 485 叶子换成内置模拟从站（温度/湿度/CO₂ 是模拟值）；PLC 照常连真实设备，顶栏 PLC 徽标不受影响' },
  { key: 'sim.plc', group: 'simulate', label: 'PLC 数据模拟', type: 'switch', def: false, restart: true,
    hint: '只把 PLC 侧换成演示值：电机状态/功率/能耗节能按演示显示；叶子照常读真实' },
  { key: 'simulate.nodes', group: 'simulate', label: '模拟节点号', type: 'textarea', def: null,
    placeholder: '[17, 18, 21, 24]', hint: 'JSON 数组，十进制' },
  { key: 'simulate.batteryMode', group: 'simulate', label: '电量变化', type: 'select', def: 'drift',
    options: [{ v: 'drift', t: '缓慢下降' }, { v: 'fixed', t: '不动' }, { v: 'zero', t: '恒为 0' }] },
  { key: 'simulate.dropRate', group: 'simulate', label: '丢包率', type: 'number', def: 0, min: 0, max: 1,
    hint: '0~1，用来验证超时重试' },
  { key: 'simulate.offline', group: 'simulate', label: '模拟掉线', type: 'switch', def: false,
    hint: '开了就一直不回包，用来验证「链路断开」表现' },
  { key: 'simulate.jitter', group: 'simulate', label: '数值抖动', type: 'switch', def: true,
    hint: '关掉数值恒定，冒烟测试比对时用' },

  /* ---- 调试台 ---- */
  { key: 'debug.traceKeepDays', group: 'debug', label: '回包存档保留', type: 'number', def: 1, min: 0, max: 30, unit: '天',
    hint: '调试台每一帧收发都会落 data/frames-日期.ndjson，超过这个天数的存档在服务启动时清理；' +
      '0 = 不落盘（只留页面上的内存轨迹，重启即清）。存档在调试台「当日回包存档」里看' },

  /* ---- Modbus TCP ---- */
  { key: 'modbus.enabled', group: 'modbus', label: '启用 Modbus TCP', type: 'switch', def: false, restart: true,
    hint: '开 = 后端作为客户端连 PLC（192.0.2.10:502）读写点位；关 = 完全回到纯 485。采集器只在启动时创建，改完要重启服务' },
  { key: 'modbus.host', group: 'modbus', label: 'PLC 地址', type: 'text', def: '192.0.2.10', restart: true,
    placeholder: '192.0.2.10', hint: '点位表表头写的 IP，按现场实际改。改完要重启服务' },
  { key: 'modbus.port', group: 'modbus', label: 'PLC 端口', type: 'number', def: 502, min: 1, max: 65535, restart: true },
  { key: 'modbus.unit', group: 'modbus', label: '单元号', type: 'number', def: 1, min: 0, max: 255, restart: true,
    hint: 'Modbus 单元标识符，一般 1。改完要重启服务' },
  { key: 'modbus.timeoutMs', group: 'modbus', label: '单帧超时', type: 'number', def: 2000, min: 100, max: 60000, unit: 'ms', restart: true,
    hint: '传给了采集器构造时的 ModbusTcpClient，改完要重启服务' },
  { key: 'modbus.pollMs', group: 'modbus', label: '轮询周期', type: 'number', def: 5000, min: 200, max: 3600000, unit: 'ms', restart: true,
    hint: 'PLC 怕高频请求，别设太小；采集器启动时定死，改完要重启服务' },
  { key: 'modbus.maxReadRegs', group: 'modbus', label: '单次最大读取寄存器数', type: 'number', def: 100, min: 1, max: 125, restart: true,
    hint: '合并读取段的上限。台达 AS 系列实测最多 100，超了整段回「从站设备故障」；默认 100 兼容大多数 PLC，改完要重启服务' },
  { key: 'modbus.addrBase', group: 'modbus', label: '地址基址', type: 'select', def: 1, restart: true,
    options: [{ v: 1, t: '1-based（表内编号 - 1，默认）' }, { v: 0, t: '0-based（编号即地址）' }],
    hint: '现场读数整体错位一格时改这里；默认按点位表 1-based。映射表在启动时构建，改完要重启服务' },
  { key: 'modbus.boolFc', group: 'modbus', label: '布尔量功能码', type: 'select', def: 1,
    options: [{ v: 1, t: '0x01 读线圈' }, { v: 2, t: '0x02 读离散输入' }],
    hint: '现场 0x01 回 0x81 非法功能码就换成 0x02' },
  { key: 'modbus.writeEnabled', group: 'modbus', label: '允许写点位', type: 'switch', def: false, danger: true,
    hint: '写 PLC 会实际影响设备控制。默认只读，确认联调 OK 再开' },
  { key: 'modbus.verifyWrite', group: 'modbus', label: '写后回读确认', type: 'switch', def: true,
    hint: '写完读一次，PLC 把值改回去能当场发现' },
  { key: 'modbus.doWriteEnabled', group: 'modbus', label: '允许写 DO 输出', type: 'switch', def: false, danger: true,
    hint: 'DO 区（0x00041~60）是物理输出点，写它会直接启停风机、绕开 PLC 连锁。默认挡死' },

  /* ---- 能耗累计 ---- */
  { key: 'energy.partialMode', group: 'energy', label: '部分电机也累计', type: 'switch', def: false,
    hint: '关闭（默认）：8 台功率全部读到才累计，缺一台整轮跳过 —— 账目口径完整。开启：按台独立记账，哪台读到就累计哪台（坏的那台不计，恢复后自动接回）；试运行 / 有电机长时间故障时更实用，但缺台期间账偏小' },
  { key: 'energy.accountingMode', group: 'energy', label: '能耗计算方式', type: 'select', def: 'power-integral',
    options: [{ v: 'power-integral', t: '瞬时功率积分（默认）' }, { v: 'vfd-counter', t: '变频器累计电量表底差值' }],
    hint: '表底差值更接近抄表口径。切换前，必须由现场核对 energyKwh / energyMwh / energyGwh 三个读数及倍率，再填下方倍率。每台首次读数只建立起点，不把旧账重复记入' },
  { key: 'energy.counter.energyKwhFactor', group: 'energy', label: '累计度数倍率', type: 'number', def: 1, min: 0.000001, max: 1000000000, unit: 'kWh/计数',
    hint: '一个 energyKwh 寄存器计数代表多少 kWh。以 PLC 实读与变频器面板核对后填写' },
  { key: 'energy.counter.energyMwhFactor', group: 'energy', label: '累计千度数倍率', type: 'number', def: 1000, min: 0.000001, max: 1000000000, unit: 'kWh/计数',
    hint: '一个 energyMwh 寄存器计数代表多少 kWh。默认按单位 MWh 换算，现场确认后再启用表底法' },
  { key: 'energy.counter.energyGwhFactor', group: 'energy', label: '累计万度数倍率', type: 'number', def: 1000000, min: 0.000001, max: 1000000000, unit: 'kWh/计数',
    hint: '一个 energyGwh 寄存器计数代表多少 kWh。默认按单位 GWh 换算，现场确认后再启用表底法' },
  { key: 'energy.counter.maxPowerKw', group: 'energy', label: '单台功率合理上限', type: 'number', def: 300, min: 1, max: 10000, unit: 'kW',
    hint: '累计表底突然跳变导致折算功率超过此值时，程序不把它计入账本，而是重新建立该台读数基准' },

  /* ---- 联动上报 ---- */
  { key: 'linkage.enabled', group: 'linkage', label: '启用联动上报', type: 'switch', def: false,
    hint: '开 = 定时把 485 采集的区域最高温湿度写给 PLC（4x00291~298）' },
  { key: 'linkage.reportMs', group: 'linkage', label: '上报周期', type: 'number', def: 10000, min: 1000, max: 3600000, unit: 'ms',
    hint: '多久把区域最高温湿度写一次 PLC' },
  { key: 'linkage.zoneMap', group: 'linkage', label: '区域映射', type: 'textarea', def: null,
    placeholder: '1:S1,S2;2:S3,S4',
    hint: '可留空（默认 8 房间两两合并：区域1←房1+2 … 区域4←房7+8）；也可手写「区域号:S编号列表」覆盖' },
  { key: 'linkage.pushLimit', group: 'linkage', label: '温度上限同步下发', type: 'switch', def: true,
    hint: '前端改温度设定时，把上限写进 PLC 的「控制温度设置」（4x00301/308/315/322）' },

  /* ---- 服务 ---- */
  { key: 'server.host', group: 'server', label: '监听地址', type: 'text', def: '0.0.0.0',
    hint: '0.0.0.0 = 局域网也能访问；只想本机访问填 127.0.0.1', danger: true, restart: true },
  { key: 'server.port', group: 'server', label: 'HTTP 端口', type: 'number', def: 8080, min: 1, max: 65535,
    hint: '改端口要重启服务才生效', danger: true, restart: true },
  { key: 'server.cors', group: 'server', label: '允许跨域', type: 'switch', def: false,
    hint: '同源部署（大屏 / 设置页 / 接口都由本机 8080 提供）不需要它，默认关闭；' +
      '打开等于允许任意站点在浏览器里调用本服务的写接口。只有用 vite 开发服务器（5173）直连后端调试时才需要打开' },
  { key: 'server.openBrowser', group: 'server', label: '启动自动开窗', type: 'switch', def: true,
    hint: '一体机上建议开着' },
  { key: 'auth.enabled', group: 'server', label: '启用登录', type: 'switch', def: true },
  { key: 'server.screenKeyboard', group: 'server', label: '触摸屏键盘（点编辑框弹出）', type: 'switch', def: true, restart: false },
  { key: 'auth.tokenTtlMs', group: 'server', label: '登录有效期', type: 'number', def: 43200000, min: 60000, max: 2592000000, unit: 'ms' },

  /* ---- 日志 ---- */
  { key: 'log.level', group: 'log', label: '日志级别', type: 'select', def: 'info',
    options: ['error', 'warn', 'info', 'debug'].map(v => ({ v, t: v })),
    hint: '排查现场问题改成 debug，平时 info' },
  { key: 'log.toFile', group: 'log', label: '写日志文件', type: 'switch', def: true, restart: true },
  { key: 'log.dir', group: 'log', label: '日志目录', type: 'text', def: 'logs', hint: '相对 server/ 目录', restart: true },
  { key: 'log.keepDays', group: 'log', label: '日志保留', type: 'number', def: 7, min: 1, max: 365, unit: '天' }
];

export const SCHEMA_BY_KEY = new Map(SCHEMA.map(s => [s.key, s]));

/* ================= 采集渠道的动态槽位字段（v17 易操作版） =================
 *
 * 「渠道列表」不再是让现场手写 JSON 的 textarea，而是每条渠道一组现成字段：
 * 名称（文本）、数据来源（下拉框）、网关地址 / 端口、串口号 / 波特率（下拉框）/ 从站地址。
 * 这些字段不进静态 SCHEMA（渠道条数是运行期才知的），由 api.js 在 GET /api/v1/config 时
 * 按「当前渠道数 + 1 个备用槽」动态拼进 schema —— 页面照常按字段类型渲染，前端零改动。
 * 存储侧仍然只有一个 cfg.channels 数组（单一事实来源），槽位字段在保存时展开回数组。 */

export const MAX_CHANNELS = 6;

const CH_SLOT_RE = /^channels\.c(\d+)\.(name|mode|tcp\.host|tcp\.port|serial\.port|serial\.baudRate|serial\.slaveId)$/;

/** 第 i 条渠道（1 起）的那组字段。i 超出上限返回 [] */
export function channelSlotFields(i) {
  if (!(i >= 1 && i <= MAX_CHANNELS)) return [];
  const n = '渠道' + i;
  return [
    { key: `channels.c${i}.name`, group: 'channels', label: n + ' 名称', type: 'text', def: null,
      placeholder: n, hint: '只用于显示（日志 / leaves.json 的 ch 字段 / health），留空默认叫 ' + n },
    { key: `channels.c${i}.mode`, group: 'channels', label: n + ' 数据来源', type: 'select', def: 'tcp',
      options: [
        { v: 'tcp', t: 'TCP 透传（串口服务器 / DTU）' },
        { v: 'serial', t: '真实串口 RS-485' },
        { v: 'sim', t: '内置模拟从站（测试 / 演示）' }
      ],
      hint: n + ' 用哪条链路收叶子。每条渠道一条独立链路、各自轮询，互不拖累' },
    { key: `channels.c${i}.tcp.host`, group: 'channels', label: n + ' 网关地址', type: 'text', def: null,
      placeholder: '192.168.1.100', hint: '仅来源 = TCP 时使用；串口服务器 / DTU 的 IP' },
    { key: `channels.c${i}.tcp.port`, group: 'channels', label: n + ' 网关端口', type: 'number', def: 8899,
      min: 1, max: 65535, hint: '透传端口（工作端口），以网关说明书为准；别填成 502（那是 Modbus TCP 的口）' },
    { key: `channels.c${i}.serial.port`, group: 'channels', label: n + ' 串口号', type: 'text', def: null,
      placeholder: 'COM3', hint: '仅来源 = 串口时使用；留空继承「串口参数」段的串口号。可用 GET /api/v1/serial/ports 查本机口' },
    { key: `channels.c${i}.serial.baudRate`, group: 'channels', label: n + ' 波特率', type: 'select', def: null,
      options: [{ v: null, t: '（继承全局串口参数）' }].concat(BAUDS.map(b => ({ v: b, t: String(b) }))),
      hint: '留空（继承）则用「串口参数」段的波特率；这条渠道的网关 / 从站和别的渠道不同时才单独填' },
    { key: `channels.c${i}.serial.slaveId`, group: 'channels', label: n + ' 从站地址', type: 'number', def: null,
      min: 1, max: 247, hint: '留空继承全局；485 总线上集中器的地址' }
  ];
}

/** 槽位 key → 字段定义（给 PUT/POST 的 coerce 和 GET 的 display 用） */
export function channelSlotFieldOf(key) {
  const m = CH_SLOT_RE.exec(key);
  if (!m) return null;
  return channelSlotFields(Number(m[1])).find(f => f.key === key) || null;
}

/** 静态 SCHEMA + 前 count 条渠道的槽位字段（GET /api/v1/config 下发用） */
export function schemaWithSlots(count) {
  const n = Math.max(0, Math.min(MAX_CHANNELS, count | 0));
  let out = SCHEMA;
  for (let i = 1; i <= n; i++) out = out.concat(channelSlotFields(i));
  return out;
}

/**
 * 改了之后**必须重启进程**才生效的字段（其余都能热生效）。
 * 判据很实在：监听 socket、已打开的文件句柄、进程启动时就定好的目录 —— 这些
 * 没法在运行中换掉。以前不分青红皂白一律重启，改个轮询周期也要等 5 秒黑屏，
 * 现场还以为"改了没生效"。
 */
export const RESTART_KEYS = new Set([
  'server.port',        /* 监听端口，socket 已占用 */
  'server.host',        /* 监听地址 */
  'store.dir',          /* 历史目录，store 启动时已解析并建好 */
  'store.historyKeepDays', /* 只在启动时清理一次旧历史文件，改完要重启才扫一遍 */
  'log.dir',            /* 日志目录，文件句柄已开 */
  'log.toFile',         /* 同上 */
  'modbus.enabled',     /* 采集器建不建，启动时定死 */
  'modbus.host',        /* 连接目标，采集器构造时已定 */
  'modbus.port',        /* 同上 */
  'modbus.unit',        /* 同上 */
  /* 同一类"假热生效"：这三个也是在采集器构造 / 点位表构建时定死的
     （collector.js:115 的 timeoutMs、stats/轮询用的 pollMs、applyEdits 用的 addrBase），
     保存后同样回"已热生效"但实际不生效，一并归入重启类。 */
  'modbus.timeoutMs',   /* ModbusTcpClient 构造参数 */
  'modbus.pollMs',      /* 采集器启动时读取并用于定时轮询 */
  'modbus.maxReadRegs', /* 合并段上限，采集器构造时读取 */
  'modbus.addrBase',    /* 点位表在启动时按这个基址换算地址 */
  'energy.accountingMode',
  'energy.counter.energyKwhFactor',
  'energy.counter.energyMwhFactor',
  'energy.counter.energyGwhFactor',
  'energy.counter.maxPowerKw'
  /* 渠道字段不在这里：classifyKeys 按前缀 channels.c* / channels.count 统一归重启类 */
]);

/** 改了之后要重开链路才生效的字段（数据来源 / 串口参数 / 网关地址 + 模拟从站参数，重建 transport 即可） */
export const RELINK_KEYS = new Set([
  'transport.mode', 'transport.tcp.host', 'transport.tcp.port',
  'serial.port', 'serial.baudRate', 'serial.dataBits',
  'serial.parity', 'serial.stopBits', 'serial.slaveId',
  'simulate.leafCount', 'simulate.nodes', 'simulate.batteryMode',
  'simulate.dropRate', 'simulate.offline', 'simulate.jitter'
]);

/**
 * 改了之后要**刷新页面（F5）**才看得见的字段。
 * 后端下一份全量就是新的了，但已经打开的大屏手里还是旧房间表；
 * 而 WebSocket 增量是"按名字就地合并"，表达不了改名 / 删房间（推过去只会新旧行并存）。
 */
export const RELOAD_KEYS = new Set([
  'mapping.zones'
]);

/** 一组 key 里哪些必须重启 / 哪些要重开链路 / 哪些要刷新页面 */
export function classifyKeys(keys) {
  const restart = [], relink = [], reload = [];
  (keys || []).forEach(k => {
    /* 渠道字段（channels.count 与全部槽位）不逐个登记：前缀统一归重启类 ——
       Collector 在启动时按渠道表建死，改渠道数量 / 目标都必须重启 */
    if (RESTART_KEYS.has(k) || k === 'channels.count' || k.startsWith('channels.c')) restart.push(k);
    else if (RELINK_KEYS.has(k)) relink.push(k);
    else if (RELOAD_KEYS.has(k)) reload.push(k);
  });
  return { restart, relink, reload };
}

/** 0/1/'0'/'1'/true/false/'on'/'off' 归一成布尔（配置里存 true/false，页面用 1/0） */
export function isTrue(v) {
  if (v === true || v === 1) return true;
  if (v == null || v === false || v === 0 || v === '') return false;
  const s = String(v).trim().toLowerCase();
  return !(s === 'false' || s === '0' || s === 'off' || s === 'no' || s === '');
}

/* ---------------- 扁平化 ↔ 嵌套 ---------------- */

/** { 'serial.port': 'COM3' } → { serial: { port: 'COM3' } } */
export function unflatten(flat) {
  const out = {};
  Object.keys(flat).forEach(k => {
    const parts = k.split('.');
    let cur = out;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = flat[k];
  });
  return out;
}

/** { serial: { port: 'COM3' } } → { 'serial.port': 'COM3' }（只取 SCHEMA 里登记过的键） */
export function flatten(cfg, schema = SCHEMA) {
  const out = {};
  schema.forEach(s => {
    const parts = s.key.split('.');
    let cur = cfg;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object') { cur = undefined; break; }
      cur = cur[p];
    }
    out[s.key] = cur === undefined ? null : cur;
  });
  return out;
}

/** 页面里的文本框有两种口径：大多数是 JSON，但下面这两个的提示/占位符写的是纯文本 */
const LINE_ARRAY_KEYS = new Set(['mapping.zones']);     /* 一行一项 → 字符串数组 */
const PLAIN_TEXT_KEYS = new Set(['linkage.zoneMap']);    /* 原样文本（normalize 里会 String() 一次） */

/** 页面提交的字符串值 → 真正的类型（textarea 里的 JSON、switch 的布尔、number 的数值） */
export function coerce(field, raw) {
  /* switch 必须回真正的布尔：配置里存的就是 true/false，而 normalize 里
     判断开关用的是"是不是 false"。以前这里回 1/0，0 !== false 会被判成「开」，
     于是设置页上所有开关都关不掉 —— 改完看起来"没生效"，根因就在这。 */
  if (field.type === 'switch') return isTrue(raw);
  if (field.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(field.label + '（' + field.key + '）需要是数字');
    if (field.min != null && n < field.min) throw new Error(field.label + ' 不能小于 ' + field.min);
    if (field.max != null && n > field.max) throw new Error(field.label + ' 不能大于 ' + field.max);
    return n;
  }
  if (field.type === 'textarea') {
    if (raw == null || String(raw).trim() === '') return null;
    const text = String(raw);
    /* ★ 这两个字段的 hint / placeholder 写的就是纯文本（「一行一个房间」「区域号:S编号列表」），
       而以前这里一律当 JSON 解析 —— 现场照着提示填，保存必回 400「不是合法 JSON」。
       以 [ 或 { 开头的仍走严格 JSON：写坏了要当场报错，不能静默吞成一行房间名。 */
    const looksJson = /^[\[{]/.test(text.trim());
    if (!looksJson && LINE_ARRAY_KEYS.has(field.key)) {
      return text.split(/\r?\n/).map(s => s.trim()).filter(s => s !== '');
    }
    if (!looksJson && PLAIN_TEXT_KEYS.has(field.key)) return text;
    try { return JSON.parse(text); }
    catch (e) { throw new Error(field.label + ' 不是合法 JSON：' + e.message); }
  }
  if (field.type === 'password') return String(raw == null ? '' : raw);
  return String(raw);
}

/** 页面显示用的字符串（textarea → JSON 文本，switch → '1'/'0'） */
export function display(field, val) {
  if (val == null) return '';
  if (typeof val === 'boolean' && field.type !== 'switch') return val ? '1' : '0';
  /* switch 必须归一成 '1'/'0'：配置里存的是 true/false，页面拿 Number() 判开关，
     直接回 "true" 会被判成「关」，而且和页面写回的 0/1 一比对就全成了"已改动" */
  if (field.type === 'switch') return Number(val) ? '1' : '0';
  if (field.type === 'textarea') {
    try { return typeof val === 'string' ? val : JSON.stringify(val); }
    catch (e) { return String(val); }
  }
  return String(val);
}
