/* points.js — Modbus TCP 点位表 —— 示例站点空调小系统项目（PLC：台达 AS228T，IP 192.0.2.10）
 *
 * 《PLC设备ModbusTCP 通讯点位表.xls》的代码化。表格里每一行在这里对应一条记录，
 * 地址、数据类型、系数、单位、读写权限全部照抄，采集器 / 写接口只认这里的定义。
 *
 * ## 地址写法（最容易错的一处）
 *   0x00001  线圈/离散输入区（十进制续号，0x 只是厂家书写习惯，别按十六进制解析）
 *   4x00211  保持寄存器区（1-based，PDU 地址 = 编号 - 1，即 4x00211 → 210）
 *   统一换算：addr = 编号 - addrBase，addrBase 默认 1。
 *
 * ## 设备 / 区域
 *   设备 1:K/B1 2:H/B1 3:K/B2 4:H/B2 5:K/B3 6:H/B3 7:K/A 8:H/A
 *   区域 B1（1、2）B2（3、4）B3（5、6）A（7、8）
 *   每设备 5 DI 反馈 + 2 DO 输出 + 8 电气量；每区域 2 最高温湿 + 7 控制参数；另有 2 全局参数。
 *
 * 完整歧义清单见 AMBIGUOUS（随接口返回，便于现场对表复核）。
 */

/* ================================================================== *
 * 一、表结构常量
 * ================================================================== */

export const DEVICES = [
  { id: 1, tag: '1:K/B1', zone: 1 },
  { id: 2, tag: '2:H/B1', zone: 1 },
  { id: 3, tag: '3:K/B2', zone: 2 },
  { id: 4, tag: '4:H/B2', zone: 2 },
  { id: 5, tag: '5:K/B3', zone: 3 },
  { id: 6, tag: '6:H/B3', zone: 3 },
  { id: 7, tag: '7:K/A', zone: 4 },
  { id: 8, tag: '8:H/A', zone: 4 },
];

export const ZONES = [
  { id: 1, tag: 'K、H/B1' },
  { id: 2, tag: 'K、H/B2' },
  { id: 3, tag: 'K、H/B3' },
  { id: 4, tag: 'K、H/A' },
];

/** DO 输出区：0x00041~0x00060（Y0.0~Y1.7 / M40~M59）。
 *
 * ★ 按点表口径标「只读」：这 20 个是 PLC 的物理输出点，由 PLC 程序自己驱动，
 *   上位机不该写。点表里 R/W 的点一共只有 38 个（全局 2 + 区域最高温湿 8 +
 *   区域控制参数 28）；DO 区在 AS228T 页，不是主表的可写参数。
 *   历史上这里被误标成 R/W，接口就会报「可写 58」——多出来的 20 个正是它。
 *   写保护另有两道闸（modbus.writeEnabled / modbus.doWriteEnabled），但口径必须先是对的。
 */
const DO_SLOTS = [
  {
    from: 41, kind: 'perDevice', field: 'vfdOut', name: '变频输出',
    labels: { 0: '停止', 1: '运行' },
    note: '写 1 = 强制变频输出吸合，绕开 PLC 连锁逻辑',
    remark: '主表未列 0/1 含义，按输出点常规暂定：0：停止 / 1：运行',
  },
  {
    from: 49, kind: 'perDevice', field: 'mainsOut', name: '工频输出',
    labels: { 0: '停止', 1: '运行' },
    note: '写 1 = 强制工频输出吸合，风机当场启动',
    remark: '主表未列 0/1 含义，按输出点常规暂定：0：停止 / 1：运行',
  },
  {
    from: 57, kind: 'spare', name: '备用输出',
    labels: { 0: '断开', 1: '吸合' },
    note: '表里只剩"备用"两个字，Y1.4~Y1.6，用途待厂家确认',
    remark: '表内原文仅"备用"，Y1.4~Y1.6，用途待厂家确认',
  },
  {
    from: 60, kind: 'system', field: 'faultOut', name: '总故障输出',
    labels: { 0: '无', 1: '有' },
    note: 'Y1.7，上一版表写"备用"，2026-10-21 版明确为总故障输出',
    remark: '表内原文：总故障输出（上一版表此处为"备用"）',
  },
];

const boolRemark = (labels) => `0：${labels[0]} / 1：${labels[1]}`;

const BOOL_SLOTS = [
  { slot: 1, field: 'mode', name: 'PLC控制模式反馈', labels: { 0: '按钮控制', 1: 'PLC控制' } },
  { slot: 2, field: 'runMains', name: '工频运行反馈', labels: { 0: '停止', 1: '运行' } },
  { slot: 3, field: 'runVfd', name: '变频运行反馈', labels: { 0: '停止', 1: '运行' } },
  { slot: 4, field: 'faultMains', name: '工频故障反馈', labels: { 0: '无故障', 1: '有故障' } },
  { slot: 5, field: 'faultVfd', name: '变频故障反馈', labels: { 0: '无故障', 1: '有故障' } },
];

const ELEC_SLOTS = [
  { offset: 0, field: 'current', name: '输出电流', unit: 'A', scale: 0.01, min: 0, max: 600, remark: '1234代表是12.34A' },
  { offset: 1, field: 'freq', name: '输出频率', unit: 'HZ', scale: 0.01, min: 0, max: 50, remark: '1234代表是12.34HZ' },
  { offset: 2, field: 'voltage', name: '输出电压', unit: 'V', scale: 0.1, min: 0, max: 500, remark: '1234代表是123.4V' },
  { offset: 3, field: 'powerNow', name: '输出功率', unit: 'kW', scale: 0.1, min: 0, max: 300, remark: '1234代表是12.34Kw（点表原文）；现场实测寄存器按kW×10存储，系数修正为0.1' },
  { offset: 4, field: 'speed', name: '输出转速', unit: 'rpm', scale: 1, min: 0, max: 6000, remark: '表内未给数值说明，系数暂定 1' },
  { offset: 5, field: 'energyKwh', name: '累计运转度数', unit: 'kW·h', scale: 1, min: 0, max: 32767, remark: '表内未给数值说明，系数暂定 1' },
  { offset: 6, field: 'energyMwh', name: '累计千度数', unit: 'MW·h', scale: 1, min: 0, max: 32767, remark: '表内未给数值说明，系数暂定 1' },
  { offset: 7, field: 'energyGwh', name: '累计万度数', unit: 'GW·h', scale: 1, min: 0, max: 32767, remark: '表内未给数值说明，系数暂定 1' },
];

const ZONE_SLOTS = [
  { offset: 0, field: 'tempMax', name: '区域最高温度', unit: '℃', scale: 0.1, rw: 'R/W', min: -40, max: 100, remark: '234代表是23.4℃' },
  { offset: 1, field: 'humMax', name: '区域最高湿度', unit: '%', scale: 0.1, rw: 'R/W', min: 0, max: 100, remark: '789代表是78.9%' },
];

const GLOBAL_SLOTS = [
  { offset: 0, field: 'freqLoadPeriod', name: '频率加载周期', unit: '秒', scale: 0.1, rw: 'R/W', min: 0, max: 3276, remark: '123代表是12.3秒', preset: '出厂初始值 5（按 0.1 系数 = 0.5 秒，换算存疑）' },
  { offset: 1, field: 'freqUnloadPeriod', name: '频率卸载周期', unit: '秒', scale: 0.1, rw: 'R/W', min: 0, max: 3276, remark: '123代表是12.3秒', preset: '出厂初始值 5（按 0.1 系数 = 0.5 秒，换算存疑）' },
];

const ZONE_PARAM_SLOTS = [
  { offset: 0, field: 'tempSet', name: '控制温度设置', unit: '℃', scale: 0.1, rw: 'R/W', min: -40, max: 100, remark: '234代表是23.4℃', preset: '出厂初始值 270（=27.0℃）' },
  { offset: 1, field: 'tempDev', name: '温度偏差设置', unit: '℃', scale: 0.1, rw: 'R/W', min: 0, max: 20, remark: '234代表是23.4℃', preset: '出厂初始值 10（=1.0℃）' },
  { offset: 2, field: 'humSet', name: '控制湿度设置', unit: '%', scale: 0.1, rw: 'R/W', min: 0, max: 100, remark: '789代表是78.9%', preset: '出厂初始值 800（=80.0%）' },
  { offset: 3, field: 'humDev', name: '湿度偏差设置', unit: '%', scale: 0.1, rw: 'R/W', min: 0, max: 50, remark: '789代表是78.9%', preset: '出厂初始值 50（=5.0%）' },
  { offset: 4, field: 'freqMax', name: '最高频率设置', unit: 'HZ', scale: 0.01, rw: 'R/W', min: 0, max: 50, remark: '1234代表是12.34HZ', preset: '出厂初始值 5000（=50.00HZ）' },
  { offset: 5, field: 'freqMin', name: '最低频率设置', unit: 'HZ', scale: 0.01, rw: 'R/W', min: 0, max: 50, remark: '1234代表是12.34HZ', preset: '出厂初始值 2500（=25.00HZ）' },
  { offset: 6, field: 'freqManual', name: '手动给定频率', unit: 'HZ', scale: 0.01, rw: 'R/W', min: 0, max: 50, remark: '1234代表是12.34HZ', preset: '出厂初始值 4200（=42.00HZ）' },
];

/* ================================================================== *
 * 二、地址基址
 * ================================================================== */

const REG_BASE_DEV = 211;
const REG_STRIDE_DEV = 10;
const REG_BASE_ZONE_MEASURE = 291;
const ZONE_MEASURE_STRIDE = 2;
const REG_BASE_ZONE_PARAM = 301;
const ZONE_PARAM_STRIDE = 7;
const REG_BASE_GLOBAL = 299;
const BIT_BASE_DEV = 1;
const BIT_STRIDE_DEV = 5;

export const RESERVED_WINDOWS = [
  { from: 219, to: 220, note: '设备 1 的两格预留' },
  { from: 229, to: 230, note: '设备 2 的两格预留' },
  { from: 239, to: 240, note: '设备 3 的两格预留' },
  { from: 249, to: 250, note: '设备 4 的两格预留' },
  { from: 259, to: 260, note: '设备 5 的两格预留' },
  { from: 269, to: 270, note: '设备 6 的两格预留' },
  { from: 279, to: 280, note: '设备 7 的两格预留' },
];

export const KNOWN_GAPS = [
  {
    what: '工频启动 M100~M107（8 台设备各一个）',
    where: 'AS228T 表 DO 区下方，只有 PLC 内部继电器号，没有 Modbus 地址',
    impact: '正规的"让 PLC 去启动风机"要走这些点，现在做不到。要厂家补 M100~M107 的 4x/0x 地址',
  },
  {
    what: '参数初始化 M110、工频故障汇总 M60、变频故障汇总 M61',
    where: 'AS228T 表 DO 区下方，同样只有内部继电器号，无 Modbus 地址',
    impact: '无法触发参数初始化，也无法直接读两个"故障汇总"（要靠 8 台设备的故障反馈自己算）',
  },
  {
    what: '通讯频率给定 D100~D107（8 台设备各一个）',
    where: '只在 AS228T 表出现，主表无对应的 4x 地址',
    impact: '无法按台给定频率；目前只能用「手动给定频率」4x00307/314/321/328（按区域，不按台）',
  },
  {
    what: '4x00289、4x00290',
    where: '按"每台 10 个编号"的规律应当在设备 8 之后，但表内未列出',
    impact: '按不存在处理，不读；若实际存在，补进 RESERVED_WINDOWS 即可',
  },
];

/* ================================================================== *
 * 三、生成点位表
 * ================================================================== */

const pduAddr = (no, base) => (base === 1 ? no - 1 : no);

const fmtRegNo = (no) => `4x${String(no).padStart(5, '0')}`;
const fmtBitNo = (no) => `0x${String(no).padStart(5, '0')}`;

export const plcBitAddr = (noRaw) => {
  const n = Number(noRaw);
  if (!Number.isInteger(n)) return null;
  if (n >= 1 && n <= 40) {
    const i = n - 1;
    return `X${Math.floor(i / 16)}.${i % 16}`;
  }
  if (n >= 41 && n <= 60) {
    const j = n - 41;
    return j < 12 ? `Y0.${j}` : `Y1.${j - 12}`;
  }
  return null;
};

export const plcWord = (noRaw) => {
  const n = Number(noRaw);
  if (!Number.isInteger(n)) return null;
  if (n >= 1 && n <= 60) return `M${n - 1}`;
  if (n >= 211 && n <= 328) return `D${n - 1}`;
  return null;
};

export function buildPointTable({ addrBase = 1, boolFc = 0x01 } = {}) {
  const base = Number(addrBase) === 0 ? 0 : 1;
  const fc = Number(boolFc) === 0x02 ? 0x02 : 0x01;
  const out = [];

  /* 布尔量：40 个反馈，全部只读 */
  for (const dev of DEVICES) {
    for (const slotDef of BOOL_SLOTS) {
      const no = BIT_BASE_DEV + (dev.id - 1) * BIT_STRIDE_DEV + (slotDef.slot - 1);
      out.push({
        key: `cab${dev.id}.${slotDef.field}`,
        name: slotDef.name,
        group: 'bool',
        device: dev.id,
        deviceTag: dev.tag,
        zone: dev.zone,
        no: fmtBitNo(no),
        noRaw: no,
        addr: pduAddr(no, base),
        fc,
        type: 'bit',
        scale: 1,
        unit: '',
        rw: 'R',
        labels: slotDef.labels,
        min: 0,
        max: 1,
        remark: boolRemark(slotDef.labels),
        plcAddr: plcBitAddr(no),
        plcReg: plcWord(no),
      });
    }
  }

  /* DO 输出区：0x00041~0x00060，共 20 个 */
  for (const s of DO_SLOTS) {
    const targets =
      s.kind === 'perDevice'
        ? DEVICES.map((dev) => ({
            no: s.from + (dev.id - 1),
            key: `cab${dev.id}.${s.field}`,
            name: `${dev.tag} ${s.name}`,
            device: dev.id,
            zone: dev.zone,
          }))
        : s.kind === 'spare'
          ? [57, 58, 59].map((no, i) => ({
              no,
              key: `sys.spare${i + 1}`,
              name: `${s.name} ${i + 1}`,
              device: null,
              zone: null,
            }))
          : [{ no: s.from, key: `sys.${s.field}`, name: s.name, device: null, zone: null }];

    for (const t of targets) {
      out.push({
        key: t.key,
        name: t.name,
        group: 'do',
        device: t.device,
        deviceTag: t.device ? DEVICES[t.device - 1].tag : '系统',
        zone: t.zone,
        no: fmtBitNo(t.no),
        noRaw: t.no,
        addr: pduAddr(t.no, base),
        fc,
        type: 'bit',
        scale: 1,
        unit: '',
        /* 只读：DO 区是 PLC 物理输出点（详见 DO_SLOTS 上方注释） */
        rw: 'R',
        labels: s.labels,
        min: 0,
        max: 1,
        risky: true,
        note: s.note,
        remark: s.remark ?? null,
        plcAddr: plcBitAddr(t.no),
        plcReg: plcWord(t.no),
      });
    }
  }

  /* 电气量：8 台 × 8 路，全部只读 */
  for (const dev of DEVICES) {
    for (const s of ELEC_SLOTS) {
      const no = REG_BASE_DEV + (dev.id - 1) * REG_STRIDE_DEV + s.offset;
      out.push({
        key: `cab${dev.id}.${s.field}`,
        name: `${dev.tag} ${s.name}`,
        group: 'elec',
        device: dev.id,
        deviceTag: dev.tag,
        zone: dev.zone,
        no: fmtRegNo(no),
        noRaw: no,
        addr: pduAddr(no, base),
        fc: 0x03,
        type: 'i16',
        scale: s.scale,
        unit: s.unit,
        rw: 'R',
        min: s.min,
        max: s.max,
        remark: s.remark ?? null,
        preset: s.preset ?? null,
        plcAddr: null,
        plcReg: plcWord(no),
      });
    }
  }

  /* 全局参数：4x00299~4x00300，2 个，R/W */
  for (const s of GLOBAL_SLOTS) {
    const no = REG_BASE_GLOBAL + s.offset;
    out.push({
      key: `global.${s.field}`,
      name: s.name,
      group: 'global',
      device: null,
      deviceTag: '系统',
      zone: null,
      no: fmtRegNo(no),
      noRaw: no,
      addr: pduAddr(no, base),
      fc: 0x03,
      type: 'i16',
      scale: s.scale,
      unit: s.unit,
      rw: s.rw,
      min: s.min,
      max: s.max,
      remark: s.remark ?? null,
      preset: s.preset ?? null,
      plcAddr: null,
      plcReg: plcWord(no),
    });
  }

  /* 区域最高温湿：4 区 × 2（表内是 R/W，别当成只读） */
  for (const zone of ZONES) {
    for (const s of ZONE_SLOTS) {
      const no = REG_BASE_ZONE_MEASURE + (zone.id - 1) * ZONE_MEASURE_STRIDE + s.offset;
      out.push({
        key: `zone${zone.id}.${s.field}`,
        name: `${zone.tag} ${s.name}`,
        group: 'zone-measure',
        device: null,
        deviceTag: zone.tag,
        zone: zone.id,
        no: fmtRegNo(no),
        noRaw: no,
        addr: pduAddr(no, base),
        fc: 0x03,
        type: 'i16',
        scale: s.scale,
        unit: s.unit,
        rw: s.rw,
        min: s.min,
        max: s.max,
        remark: s.remark ?? null,
        preset: s.preset ?? null,
        plcAddr: null,
        plcReg: plcWord(no),
      });
    }
  }

  /* 区域控制参数：4 区 × 7，可读可写 */
  for (const zone of ZONES) {
    for (const s of ZONE_PARAM_SLOTS) {
      const no = REG_BASE_ZONE_PARAM + (zone.id - 1) * ZONE_PARAM_STRIDE + s.offset;
      out.push({
        key: `zone${zone.id}.${s.field}`,
        name: `${zone.tag} ${s.name}`,
        group: 'zone-param',
        device: null,
        deviceTag: zone.tag,
        zone: zone.id,
        no: fmtRegNo(no),
        noRaw: no,
        addr: pduAddr(no, base),
        fc: 0x03,
        type: 'i16',
        scale: s.scale,
        unit: s.unit,
        rw: s.rw,
        min: s.min,
        max: s.max,
        remark: s.remark ?? null,
        preset: s.preset ?? null,
        plcAddr: null,
        plcReg: plcWord(no),
      });
    }
  }

  return out;
}

export const POINTS = buildPointTable();

export const POINTS_BY_KEY = new Map(POINTS.map((p) => [p.key, p]));

export function findPoint(key, table = POINTS) {
  if (!key) return null;
  if (table === POINTS) return POINTS_BY_KEY.get(String(key)) ?? null;
  return table.find((p) => p.key === String(key)) ?? null;
}

/* ================================================================== *
 * 三之二、控制逻辑页（xls 第二个 sheet）
 * ================================================================== */

export const CONTROL_LOGIC = [
  { name: '设定温度', symbol: 'PV', preset: '27℃', settable: '可设置', logic: '当 SV > PV 或 SR > SV，逐步上调至最高频率；当 SV < PV-AV 且 SR < PR-RV，逐步下调至最低频率', point: 'zone{1-4}.tempSet' },
  { name: '控制温度偏差', symbol: 'AV', preset: '1℃', settable: '可设置', logic: '和 PV 一起决定下调的门槛（SV < PV-AV 才开始降频）', point: 'zone{1-4}.tempDev' },
  { name: '控制范围区域内最高温度', symbol: 'SV', preset: '/', settable: '', logic: '实测值，不是设置项：取本区域各探头的最高温度', point: 'zone{1-4}.tempMax' },
  { name: '设定湿度', symbol: 'PR', preset: '0.8', settable: '可设置', logic: '0.8 是比例写法（=80%），AS228T 初始值 800.0 印证了这一点；页面上取 AS228T 的值', point: 'zone{1-4}.humSet' },
  { name: '控制湿度偏差', symbol: 'RV', preset: '0.0', settable: '可设置', logic: '⚠ 与 AS228T 初始值 50（=5.0%）对不上，页面取 AS228T 的值，已登记歧义', point: 'zone{1-4}.humDev' },
  { name: '控制范围区域内最高湿度', symbol: 'SR', preset: '/', settable: '', logic: '实测值，取本区域各探头的最高湿度', point: 'zone{1-4}.humMax' },
  { name: '最高频率', symbol: 'HHZ', preset: '50HZ', settable: '可设置', logic: '上调的上限', point: 'zone{1-4}.freqMax' },
  { name: '最低频率', symbol: 'LHZ', preset: '25HZ', settable: '可设置', logic: '下调的下限', point: 'zone{1-4}.freqMin' },
  { name: '频率器运行反馈', symbol: 'RUN', preset: '', settable: '', logic: '对应 DI 区的工频/变频运行反馈', point: 'cab{1-8}.runMains / runVfd' },
  { name: '频率器自动反馈', symbol: 'Auto', preset: '', settable: '', logic: '对应 DI 区的 PLC 控制模式反馈', point: 'cab{1-8}.mode' },
  { name: '手动给定频率', symbol: 'SDHZ', preset: '', settable: '', logic: '手动模式下直接给定的频率', point: 'zone{1-4}.freqManual' },
  { name: '频率输出', symbol: 'HZOUT', preset: '', settable: '', logic: '对应电气量里的输出频率', point: 'cab{1-8}.freq' },
];

/* ================================================================== *
 * 四、歧义 / 缺失清单
 * ================================================================== */

export const AMBIGUOUS = [
  {
    point: '全部布尔量（0x00001~0x00040）',
    issue: '表里只写「数据类型 BOOL、读写 R」，没写用 0x01 读线圈还是 0x02 读离散输入',
    assumed: '暂定 0x01 读线圈。AS228T 表把这些点标成 DI（X0.0~X2.7），若现场回 0x81 非法功能码，改 config.modbus.boolFc=2',
    risk: '低（两个功能码读的都是同一段地址，改配置即可）',
  },
  {
    point: '全部寄存器（4x00211~4x00328）',
    issue: '表里地址是 1-based 编号还是 PDU 地址，没有明说',
    assumed: '暂定 1-based（4x00211 → 地址 210）。依据是 AS228T 表 D210→4x00211、D300→4x00301 稳定差 1',
    risk: '低（若整体错位一格，所有读数会"看着正常但全错"；改 config.modbus.addrBase=0 即可）',
  },
  {
    point: '输出转速 4x00215/225/…285',
    issue: '「数值说明」列为空，只有单位 prm（应为 rpm）',
    assumed: '暂定系数 1（原始值即转速）',
    risk: '中（若实际是 ×0.1，转速会大 10 倍）',
  },
  {
    point: '累计运转度数 / 千度数 / 万度数 4x00216~218 等',
    issue: '「数值说明」列为空，且单寄存器 INT16 最大 32767，若系数不是 1 则量程很小',
    assumed: '暂定系数 1，量程 0~32767',
    risk: '中（累计电量类通常 ×0.1 或 ×1，需要现场读一次实物表核对）',
  },
  {
    point: '区域最高湿度 / 控制湿度 4x00292、4x00303 等',
    issue: '表注「789代表是78.9%」→ 系数 0.1；但「控制逻辑」表里设定湿度 PR 的初始值写作 0.8（像是比例）',
    assumed: '按寄存器表 0.1 实现（80.0% 写作 800）。AS228T 表控制湿度设置 D302 初始值写 800.0，与 0.1 系数完全自洽',
    risk: '低（三处互相印证）',
  },
  {
    point: '湿度偏差设置 4x00304（「控制逻辑」页 RV 与 AS228T 初始值打架）',
    issue: '「控制逻辑」页写控制湿度偏差 RV=0.0（可设置），AS228T 表 D303 初始值却写 50.0（×0.1 = 5.0%）',
    assumed: '按 AS228T 的寄存器原值 50 实现（页面上标「出厂初始值 50（=5.0%）」）',
    risk: '中（若现场以 0% 为准，写入 5% 会让湿度调节迟钝一点；但这是设定值，不是安全项）',
  },
  {
    point: '输出功率 4x00214 等',
    issue: '单位列写 kw，说明列写「1234代表是12.34Kw」→ 系数 0.01，量程只有 0~327.67kW',
    assumed: '按 0.01 实现',
    risk: '低（说明列写得很明确，只是量程受限）',
  },
  {
    point: '频率加载/卸载周期 4x00299、4x00300（2026-10-21 版新增）',
    issue: '说明列「123代表是12.3秒」→ 系数 0.1；但 AS228T 表的初始值列只写一个「5」',
    assumed: '按 0.1 实现。初始值 5 理解为工程值 5 秒（对应寄存器 50），而不是寄存器值 5（=0.5 秒）',
    risk: '中（首次接真机时读一次这个值对着 PLC 编程软件核对）',
  },
  {
    point: '区域最高温湿 4x00291~4x00298',
    issue: '名字像"实测最高值"，但主表「读写功能」列写的是 R/W（可写）',
    assumed: '按表实现为 R/W（上一版被误做成只读，本版改正）',
    risk: '中（若它其实是只读的实测值，写会被 PLC 回异常码 0x90；若真是 R/W，写它可能会改 PLC 的判定阈值）',
  },
  {
    point: 'DO 输出区 0x00041~0x00060（2026-10-21 版补进）',
    issue: 'AS228T 表只给了地址映射（Y、M、Modbus 号），没有标读写属性、也没说用 0x01 还是 0x02 读',
    assumed: '按线圈 0x01 读（与 DI 段一致，两段地址连续可以一次读完）；rw 标 R/W，因为它们是输出点',
    risk: '中高（写 0x00049~0x00056 会让风机当场起停。已加 modbus.doWriteEnabled 独立开关，默认 0 = 只读）',
  },
];

export const TYPOS = [
  '第 45 行「Modbus 保持寄存器数据」中 Modbus 与「保持」之间有一个不可见字符（原文如此）',
  '布尔量编号在 0x00009 之后写 0x00010（十进制续号），不是 0x0000A',
  '单位列 prm 疑为 rpm 笔误；kw / KW.h 大小写与常规写法不一致',
  'AS228T 表第 25~32 行「DO」列填的是 D100~D107（通讯频率给定），不是 Y 地址；K、L 列为空',
  'AS228T 表初始值区（D298/D299 两行）的功能名称都写成「频率加载周期」，第二行应为「频率卸载周期」',
];
