// probe.mjs（UDP 双探头）客户端：12 字节命令帧与 38/14 字节回包解析。
import { createSocket } from 'node:dgram';

export function encodeProbeCommand({ action, request = 82, step = 75, firstKhz = 22525 }) {
  const payload = Buffer.alloc(12);
  payload.writeUInt16LE(0x302a, 0);
  payload[2] = action;
  payload.writeUInt16LE(request & 0xffff, 4);
  payload.writeUInt16LE(step & 0xffff, 6);
  payload.writeUInt32LE(firstKhz >>> 0, 8);
  return payload;
}

export function xorHeader(buf, length) {
  return buf.subarray(0, length).reduce((a, b) => a ^ b, 0);
}

export function parseProbeSample(buf) {
  if (buf.length < 38 || buf.readUInt16LE(0) !== 0xab31) throw new Error('探头采样回包魔数/长度不符');
  const points = [];
  for (let i = 0; i < 4; i += 1) {
    points.push({
      hz: buf.readUInt32LE(14) + i * buf.readUInt16LE(18),
      i: buf.readInt16LE(20 + i * 4),
      q: buf.readInt16LE(22 + i * 4),
    });
  }
  return {
    magic: buf.readUInt16LE(0), side: buf[2], connector: buf[3], boot: buf.readUInt16LE(4),
    sequence: buf.readUInt16LE(6), request: buf.readUInt16LE(8), local_ms: buf.readUInt32LE(10),
    first_khz: buf.readUInt32LE(14), step_khz: buf.readUInt16LE(18), points,
    xorOk: xorHeader(buf, 36) === buf.readUInt16LE(36),
  };
}

export function parseProbeMarker(buf) {
  if (buf.length < 14 || buf.readUInt16LE(0) !== 0xc473) throw new Error('试音标记回包魔数/长度不符');
  return { side: buf[2], connector: buf[3], boot: buf.readUInt16LE(4), request: buf.readUInt16LE(6),
    local_ms: buf.readUInt32LE(8), xorOk: xorHeader(buf, 12) === buf.readUInt16LE(12) };
}

export function askProbe(port, command, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      reject(new Error(`探头 ${port} UDP 超时`));
    }, timeoutMs);
    socket.on('message', (data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      resolve(data);
    });
    socket.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      reject(error);
    });
    socket.bind(0, '127.0.0.1', () => socket.send(encodeProbeCommand(command), Number(port), '127.0.0.1'));
  });
}
