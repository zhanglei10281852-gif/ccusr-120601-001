// 旧接收机 raw-sweep.bin 解析：连续 20 字节定长帧。
// 布局：sync u16=0xa267 | session u16 | seq u16(回卷) | local_ms u32 |
//       bin_kHz u32 | cdb i16(0.01dBµV) | atten u8(dB) | flags u8 | checksum u16
// 校验为前 18 字节之和模 65536。
export const FRAME_BYTES = 20;
export const MAGIC = 0xa267;
export const FLAG_BACKGROUND = 0x01;
export const FLAG_OVERLOAD = 0x02;
export const FLAG_SEGMENT_FIRST = 0x04;

export function parseSweep(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const frames = [];
  const errors = [];
  if (data.length % FRAME_BYTES !== 0) {
    errors.push(`长度 ${data.length} 不是 ${FRAME_BYTES} 的整数倍`);
  }
  for (let offset = 0; offset + FRAME_BYTES <= data.length; offset += FRAME_BYTES) {
    const f = data.subarray(offset, offset + FRAME_BYTES);
    const sync = f.readUInt16LE(0);
    const checksum = f.readUInt16LE(18);
    const sum = f.subarray(0, 18).reduce((a, b) => a + b, 0) % 65536;
    const checksumOk = sum === checksum;
    if (sync !== MAGIC) errors.push(`offset=${offset} sync=0x${sync.toString(16)} 非 0xa267`);
    if (!checksumOk) errors.push(`offset=${offset} 校验和不符 calc=${sum} recv=${checksum}`);
    const flags = f[17];
    frames.push({
      index: frames.length,
      offset,
      sync,
      session: f.readUInt16LE(2),
      seq: f.readUInt16LE(4),
      local_ms: f.readUInt32LE(6),
      khz: f.readUInt32LE(10),
      cdb: f.readInt16LE(14),
      attenuation: f[16],
      flags,
      background: (flags & FLAG_BACKGROUND) !== 0,
      overload: (flags & FLAG_OVERLOAD) !== 0,
      segmentFirst: (flags & FLAG_SEGMENT_FIRST) !== 0,
      checksumOk,
    });
  }
  return { frames, errors, valid: errors.length === 0 };
}

// 序号按 u16 回卷；返回按时间顺序展开的单调序号（仅用于审计，不改原 seq）。
export function unwrapSeq(frames) {
  let base = 0;
  let prev = frames[0]?.seq ?? 0;
  return frames.map((frame, i) => {
    if (i === 0) return { ...frame, seq_monotonic: frame.seq };
    let seq = frame.seq;
    if (seq < prev - 1000) base += 65536; // 65535 -> 0 回卷
    const monotonic = base + seq;
    prev = seq;
    return { ...frame, seq_monotonic: monotonic };
  });
}

// 从帧中取出某 session 的底噪帧（位0），按频点索引。
export function backgroundByKhz(frames, session) {
  const out = new Map();
  for (const f of frames) {
    if (f.background && (session === undefined || f.session === session)) {
      out.set(f.khz, { cdb: f.cdb, attenuation: f.attenuation, session: f.session, local_ms: f.local_ms });
    }
  }
  return out;
}
