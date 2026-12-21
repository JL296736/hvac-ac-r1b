/* VFD accumulated-energy counter reader and persistent per-motor baselines. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const COUNT = 8;

export class VfdEnergyCounters {
  constructor({ modbus, cfg, log, dir }) {
    this.modbus = modbus;
    this.cfg = cfg;
    this.log = log;
    this.file = path.join(dir, 'energy-counter.json');
    try { mkdirSync(dir, { recursive: true }); } catch (e) { /* no writable data directory */ }
    this.state = this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (raw && raw.devices && typeof raw.devices === 'object') {
        return { version: 1, devices: raw.devices, factorSignature: String(raw.factorSignature || '') };
      }
    } catch (e) { /* first run or unreadable baseline */ }
    return { version: 1, devices: {}, factorSignature: '' };
  }

  _save() {
    const tmp = this.file + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      renameSync(tmp, this.file);
      return true;
    } catch (e) {
      if (this.log && this.log.error) this.log.error('变频器累计电量基准保存失败：' + e.message);
      return false;
    }
  }

  _read(dev) {
    if (!this.modbus || !this.modbus.values) return null;
    const factors = this.cfg.energy.counter || {};
    const parts = [
      ['energyKwh', Number(factors.energyKwhFactor)],
      ['energyMwh', Number(factors.energyMwhFactor)],
      ['energyGwh', Number(factors.energyGwhFactor)],
    ];
    let total = 0;
    for (const [field, factor] of parts) {
      const rec = this.modbus.values.get(`cab${dev}.${field}`);
      if (!rec || rec.ok !== true || !Number.isFinite(rec.value) || rec.value < 0 || !Number.isFinite(factor) || factor <= 0) return null;
      total += rec.value * factor;
    }
    return total;
  }

  establishBaseline(nowMs) {
    this.state.devices = {};
    const factors = this.cfg.energy.counter || {};
    this.state.factorSignature = [factors.energyKwhFactor, factors.energyMwhFactor, factors.energyGwhFactor].join('|');
    for (let dev = 1; dev <= COUNT; dev++) {
      const total = this._read(dev);
      if (total != null) this.state.devices[String(dev)] = { total, at: nowMs };
    }
    this._save();
  }

  read(nowMs) {
    const partial = this.cfg.energy.partialMode === true;
    const counterCfg = this.cfg.energy.counter || {};
    const maxPowerKw = Number(counterCfg.maxPowerKw) || 300;
    const factorSignature = [counterCfg.energyKwhFactor, counterCfg.energyMwhFactor, counterCfg.energyGwhFactor].join('|');
    if (this.state.factorSignature !== factorSignature) {
      this.state.devices = {};
      this.state.factorSignature = factorSignature;
    }
    const pending = [];
    let trusted = 0;
    let deltaKwh = 0;
    let resets = 0;
    let jumps = 0;

    for (let dev = 1; dev <= COUNT; dev++) {
      const current = this._read(dev);
      if (current == null) continue;
      trusted++;
      const key = String(dev);
      const previous = this.state.devices[key];
      if (!previous || !Number.isFinite(Number(previous.total)) || !Number.isFinite(Number(previous.at))) {
        pending.push([key, { total: current, at: nowMs }]);
        continue;
      }

      const hours = (nowMs - Number(previous.at)) / 3600000;
      const delta = current - Number(previous.total);
      if (delta < 0) {
        resets++;
        pending.push([key, { total: current, at: nowMs }]);
      } else if (hours > 0 && delta / hours > maxPowerKw) {
        jumps++;
        pending.push([key, { total: current, at: nowMs }]);
      } else {
        if (hours > 0) deltaKwh += delta;
        pending.push([key, { total: current, at: nowMs }]);
      }
    }

    if (partial || trusted === COUNT) {
      for (const [key, value] of pending) this.state.devices[key] = value;
    } else {
      /* Keep all ordinary baselines together until all eight counters are readable.
         Reset/jump baselines still move forward so a bad counter cannot create a later spike. */
      for (const [key, value] of pending) {
        const old = this.state.devices[key];
        const resetOrJump = !old || value.total < Number(old.total) || (nowMs > Number(old.at) && (value.total - Number(old.total)) / ((nowMs - Number(old.at)) / 3600000) > maxPowerKw);
        if (resetOrJump) this.state.devices[key] = value;
      }
    }

    const saved = pending.length ? this._save() : true;
    const usable = partial ? trusted > 0 : trusted === COUNT;
    return {
      kwh: usable ? deltaKwh : 0,
      trusted,
      resets,
      jumps,
      ready: usable && pending.length === COUNT,
      saved,
    };
  }
}
