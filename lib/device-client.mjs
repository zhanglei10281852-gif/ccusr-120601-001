// 对 device.mjs（接收机/转台）与 rack.mjs 的 UTF-8 JSON 行客户端。
// 设备每条命令一个连接、回一包即结束；首次 start/position 会在入队/复位后静默关连接，
// 因此“空回包/断连”不等于“设备没执行”，必须回查 query 以硬件记录为准。
import { connect } from 'node:net';

export function jsonLine(port, action, { timeoutMs = 4000, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), host);
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy(new Error(`设备 ${port} 响应超时`));
    }, timeoutMs);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    socket.on('connect', () => socket.end(JSON.stringify(action) + '\n'));
    socket.on('data', d => chunks.push(d));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return finish(resolve, undefined); // 设备在处理后关闭连接（首次命令的断线模拟）
      try {
        finish(resolve, JSON.parse(raw.split('\n', 1)[0]));
      } catch (error) {
        finish(reject, new Error(`设备 ${port} 回包不是 JSON：${raw.slice(0, 120)}`));
      }
    });
    socket.on('error', error => finish(reject, error));
    socket.on('close', () => {
      // 有些平台对 destroy 触发 close 而非 end；若已有数据则已在 end 处理。
      if (!settled && chunks.length === 0) finish(resolve, undefined);
    });
  });
}

// 跟踪一台 JSON 行设备的启动代；进程重启会让 boot 回落到 1（或更小），据此识别换代。
export class BootTrackedDevice {
  constructor(port, role) {
    this.port = port;
    this.role = role;
    this.boot = null;
    this.generation = 0; // 工位侧观察到的进程代次（每次 boot 回退 +1）
    this.lastState = null;
  }

  async query() {
    const state = await jsonLine(this.port, { kind: 'query' });
    if (state && Number.isInteger(state.boot)) {
      if (this.boot !== null && state.boot < this.boot) this.generation += 1;
      this.boot = state.boot;
    }
    this.lastState = state;
    return state;
  }

  // 带当前 boot 发命令；遇到 old-or-invalid 或空回包后回查并用新 boot 重试一次。
  async withBoot(action, { retries = 2 } = {}) {
    if (this.boot === null) await this.query();
    let last;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const payload = { ...action, boot: this.boot };
      let response;
      try {
        response = await jsonLine(this.port, payload);
      } catch (error) {
        last = { transport_error: error.message };
        response = undefined;
      }
      if (response && response.status === 'old-or-invalid') {
        await this.query();
        continue;
      }
      if (response === undefined && attempt < retries) {
        // 可能是首次命令触发的静默断线；回查硬件真实状态后用新代 boot 重发。
        await this.query();
        continue;
      }
      return { response, boot_used: this.boot, generation: this.generation, transport: last };
    }
    return { response: undefined, boot_used: this.boot, generation: this.generation, transport: last };
  }
}

export class ReceiverClient extends BootTrackedDevice {
  constructor(port) { super(port, 'receiver'); }

  async startLegacy({ operation, attenuation }) {
    return this.withBoot({ kind: 'start', operation, attenuation });
  }

  async dwell(request) {
    // 设备 JSON 行契约的线字段是 first_kHz / step_kHz（README 明示）；
    // 工位内部统一用 first_khz / step_khz，在此边界翻译，两种拼写都兼容。
    const { operation, first_khz, step_khz, first_kHz, step_kHz, ...grid } = request;
    const wire = {
      ...grid,
      first_kHz: Number(first_khz ?? first_kHz),
      step_kHz: Number(step_khz ?? step_kHz),
    };
    // 驻留下发只发一次：空回包/断线由工位置 unknown 并经 reconcile 回查硬件，
    // 不在客户端内部静默重发（同 operation 的重发由工位 redeliver 显式驱动，设备按 operation 幂等）。
    return this.withBoot({ kind: 'dwell', operation, ...wire }, { retries: 0 });
  }

  async complete({ operation, at_ms }) {
    return this.withBoot({ kind: 'complete', operation, at_ms });
  }

  async findScan(operation) {
    const state = await this.query();
    return (state?.scans ?? []).find(s => s.operation === operation) ?? null;
  }
}

export class TurntableClient extends BootTrackedDevice {
  constructor(port) { super(port, 'turntable'); }

  // 完整处理“首次 position 触发复位/闸门关闭/原写入无效”的协议序列。
  async position({ operation, angle, fixture }) {
    const before = await this.query();
    const first = await this.withBoot({ kind: 'position', operation, angle, fixture });
    let result = first.response;
    // withBoot 已处理空回包/old-or-invalid 的一次重试；再做一次最终回查确认实物。
    const after = await this.query();
    if (result?.status === 'old-or-invalid' || result === undefined) {
      const second = await this.withBoot({ kind: 'position', operation, angle, fixture });
      result = second.response;
    }
    const finalState = await this.query();
    return { requested: { angle, fixture }, response: result, before, state: finalState, generation: this.generation };
  }
}

export class RackClient extends BootTrackedDevice {
  constructor(port, name) { super(port, 'rack'); this.name = name; }
  // rack.mjs 的状态查询动作是 kind=probe（不是 device.mjs 的 query）。
  async probe() {
    const state = await jsonLine(this.port, { kind: 'probe' });
    if (state && Number.isInteger(state.boot)) {
      if (this.boot !== null && state.boot < this.boot) this.generation += 1;
      this.boot = state.boot;
    }
    this.lastState = state;
    return state;
  }
  async act(action) {
    // rack.mjs 要求 op.boot 为它所持盘的 boot；wrong_boot 时 probe 回查后用新 boot 重试。
    if (this.boot === null) await this.probe();
    let r = await jsonLine(this.port, { ...action, boot: this.boot });
    if (r && r.wrong_boot !== undefined) {
      await this.probe();
      r = await jsonLine(this.port, { ...action, boot: this.boot });
    }
    return r;
  }
}
