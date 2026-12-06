// 低频耦合校验台（根目录 coupler.mjs）的帧编解码与正交注入反解。
// 协议帧：请求 12 字节 0x4a76 | mode u8 | source u8 | txn u16 | frequency u32 | mV u16
// 回帧 22 字节 0x764a | mode | route | boot u16 | txn u16 | freq u32 |
//        ch0 i16@12 | ch1 i16@14 | injected_mV u16@16 | crc32@18（前18字节）
import { connect } from 'node:net';
import { crc32 } from 'node:zlib';

export const REQUEST_MAGIC = 0x4a76;
export const RESPONSE_MAGIC = 0x764a;

// 与 coupler.mjs 内置线路矩阵一致：route 4 = 稳定隔离罩右台；route 9 = 新罩左台。
export const ROUTE_MATRIX = {
  4: [[1, 0.22], [0.28, 0.95]],
  9: [[0.83, 0.66], [0.66, 0.64]],
};

export function encodeCommand({ mode, source, txn = 144, frequencyKhz, millivolts }) {
  const buf = Buffer.alloc(12);
  buf.writeUInt16LE(REQUEST_MAGIC, 0);
  buf[2] = mode;
  buf[3] = source;
  buf.writeUInt16LE(txn & 0xffff, 4);
  buf.writeUInt32LE(frequencyKhz >>> 0, 6);
  buf.writeUInt16LE(millivolts & 0xffff, 10);
  return buf;
}

export function decodeResponse(buf) {
  if (buf.length < 22 || buf.readUInt16LE(0) !== RESPONSE_MAGIC) throw new Error('耦合回帧魔数/长度不符');
  const crcOk = crc32(buf.subarray(0, 18)) >>> 0 === buf.readUInt32LE(18);
  return {
    mode: buf[2], route: buf[3], boot: buf.readUInt16LE(4), txn: buf.readUInt16LE(6),
    frequency_khz: buf.readUInt32LE(8),
    channels_mv: [buf.readInt16LE(12), buf.readInt16LE(14)],
    injected_mv: buf.readUInt16LE(16), crcOk,
  };
}

export function askCoupler(port, command, { timeout = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), '127.0.0.1');
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; socket.destroy(); reject(new Error('coupler 超时')); } }, timeout);
    socket.on('connect', () => socket.end(encodeCommand(command)));
    socket.on('data', d => chunks.push(d));
    socket.on('end', () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      try { resolve(decodeResponse(Buffer.concat(chunks))); } catch (e) { reject(e); }
    });
    socket.on('error', e => { clearTimeout(timer); if (!settled) { settled = true; reject(e); } });
  });
}

// 由单次正交注入实测列系数：mode1 source s 注入 v mV，回传两通道 y = W[:,s-1]*v（含取整/误差）。
export function columnFromInjection(response, injectedMv) {
  return response.channels_mv.map(ch => ch / injectedMv);
}

function invert2(matrix, y) {
  const [[a, b], [c, d]] = matrix;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-9) throw new Error('耦合矩阵不可逆，反解不唯一');
  return [[d / det, -b / det], [-c / det, a / det]];
}

// 工件回读 y = W x + 通道误差。对 y 各通道 ±errorMv 的四个角点枚举反解，
// 得到每个独立源电压的保守区间，并按物理边界 [0, sourceBound] 截断。
export function invertWorkpiece({ matrix, channelsMv, errorMv = 5, sourceBounds = [0, 220], limitMv = 135 }) {
  const W = matrix;
  const Winv = invert2(W, channelsMv);
  const ys = [];
  for (const y0 of [channelsMv[0] - errorMv, channelsMv[0] + errorMv]) {
    for (const y1 of [channelsMv[1] - errorMv, channelsMv[1] + errorMv]) {
      ys.push([
        Winv[0][0] * y0 + Winv[0][1] * y1,
        Winv[1][0] * y0 + Winv[1][1] * y1,
      ]);
    }
  }
  const nominal = [
    Winv[0][0] * channelsMv[0] + Winv[0][1] * channelsMv[1],
    Winv[1][0] * channelsMv[0] + Winv[1][1] * channelsMv[1],
  ];
  const clamp = v => Math.max(sourceBounds[0], Math.min(sourceBounds[1], v));
  const sources = nominal.map((value, i) => {
    const corners = ys.map(p => p[i]).map(clamp);
    const lo = Math.min(...corners);
    const hi = Math.max(...corners);
    return {
      index: i + 1,
      nominal_mv: Math.round(value * 100) / 100,
      interval_mv: [Math.round(lo * 100) / 100, Math.round(hi * 100) / 100],
      provable_qualified: hi <= limitMv,
      provable_exceed: lo > limitMv,
    };
  });
  const verdict = sources.every(s => s.provable_qualified) ? 'proven-qualified'
    : sources.some(s => s.provable_exceed) ? 'exceeds-limit' : 'unproven-pending';
  return { sources, limit_mv: limitMv, verdict, note: verdict === 'proven-qualified'
    ? '两个独立源的保守上界均不超过限值，该频点可转已知合格点位'
    : '反解区间跨限值或不唯一，工件电压不能被证实，保留待测，只转确证合格的独立点位' };
}

// 结合 reference-coupling.json 的两点读回给出本案结论。
export function assessCouplingCase(couplingFixture) {
  return couplingFixture.point_readbacks.map((rb) => {
    const matrix = ROUTE_MATRIX[rb.route] ?? rb.matrix;
    const result = invertWorkpiece({
      matrix,
      channelsMv: rb.measured_channels_mV,
      errorMv: couplingFixture.each_cal_and_workpiece_reading_uncertainty_mV,
      sourceBounds: rb.possible_per_source_mV,
      limitMv: couplingFixture.new_limit_each_independent_source_mV,
    });
    return { site: rb.site, frequency_khz: rb.frequency_khz, route: rb.route, boot: rb.boot,
             fixture: rb.fixture, at_ms: rb.at, ...result };
  });
}
