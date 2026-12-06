// 保守界与工序判定。所有幅值单位统一为 cdb（0.01 dBµV）。
// 设计原则：
//  - 对上限限值做合格判定时取读数的保守上界（叠加不确定度正端）；
//  - 旧机过载饱和只给出“实际值不低于量程显示码”的 at-least 界，不得判合格；
//  - 底噪必须与新样在频点、衰减档、接头、角度、底噪版次上对齐才参与资格证明；
//  - 不同装配键（房间|夹具|角度|接头|参考代次）的读数永不互相补点；
//  - 同一次委托同一装配键内的重复扫描，取最大有效峰值及其采用时间。

export const DISPOSITION = {
  RELEASABLE: 'releasable', // 可送终检放行
  PARTIAL: 'partial-use',   // 只能给部分工序使用（如窄带首检/压装续作）
  REDWELL: 'redwell',       // 必须重新下发驻留/复测
  REJECT: 'reject',         // 保守界确认超限
};

export function freqsOfRequest(request) {
  if (Array.isArray(request.frequency_khz) && request.frequency_khz.length) {
    return [...request.frequency_khz].map(Number).sort((a, b) => a - b);
  }
  const { first_khz: first, step_khz: step, points } = request;
  return Array.from({ length: points }, (_, i) => first + i * step);
}

export function assemblyKey(a) {
  return [a.room ?? '-', a.fixture ?? '-', a.angle ?? '-', a.connector ?? '-',
          a.reference ?? '-', a.referenceGeneration ?? '-', a.basisRevision ?? '-'].join('|');
}

// 把若干 [lo,hi]（cdb，相对读数的误差界）合并为保守区间。
export function uncertaintyInterval(m, ranges = []) {
  let lo = 0;
  let hi = 0;
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) continue;
    lo += Number(range[0]);
    hi += Number(range[1]);
  }
  return { low_cdb: Math.round(m + lo), high_cdb: Math.round(m + hi), width_cdb: hi - lo };
}

function aligned(reading, bg) {
  if (!bg) return { matched: false, reasons: ['no-background'] };
  const reasons = [];
  if (bg.attenuation !== undefined && reading.attenuation !== undefined &&
      Number(bg.attenuation) !== Number(reading.attenuation)) reasons.push('attenuation');
  if (bg.connector && reading.connector && bg.connector !== reading.connector) reasons.push('connector');
  if (bg.angle !== undefined && reading.angle !== undefined &&
      Number(bg.angle) !== Number(reading.angle)) reasons.push('angle');
  if (bg.revision && reading.basisRevision && bg.revision !== reading.basisRevision) reasons.push('basis-revision');
  return { matched: reasons.length === 0, reasons };
}

// 评估单个频点。
// point: { khz, limit_cdb, background?: {cdb,revision,attenuation,connector,angle,drift_cdb?},
//          uncertainty_cdb?:[lo,hi], min_floor_margin_cdb? }
// readings: 同装配键的候选读数 [{cdb, peak_at_ms, overload?, batch_id, attenuation, angle, connector, ...}]
export function evaluatePoint(point, readings, options = {}) {
  const khz = Number(point.khz);
  const limit = point.limit_cdb === undefined ? null : Number(point.limit_cdb);
  const candidates = (readings ?? []).filter(r => Number.isFinite(Number(r.cdb)));
  const base = {
    khz, limit_cdb: limit, readings_considered: candidates.length,
    adopted_batch_id: null, peak_at_ms: null, measured_cdb: null,
    bound: null, floor_margin_cdb: null, floor_margin_conservative_cdb: null,
    background_aligned: false, alignment_reasons: [], disposition: DISPOSITION.REDWELL,
    status: 'missing',
  };

  if (candidates.length === 0) {
    return { ...base, status: 'missing', disposition: DISPOSITION.REDWELL,
      reason: '该频点没有同装配键的有效读数，需要重新下发驻留' };
  }

  const exact = candidates.filter(r => !r.overload);
  const saturated = candidates.filter(r => r.overload);

  if (exact.length === 0) {
    // 全部候选都在旧机过载处饱和：只能陈述实际值不低于量程显示码。
    const top = saturated.reduce((a, b) => (Number(b.cdb) > Number(a.cdb) ? b : a));
    return { ...base, status: 'saturated', disposition: DISPOSITION.REDWELL,
      measured_cdb: Number(top.cdb), adopted_batch_id: top.batch_id ?? null, peak_at_ms: top.peak_at_ms ?? null,
      bound: { kind: 'at-least', cdb: Number(top.cdb), note: '过载饱和，实际值不低于该量程码' },
      reason: '旧接收机在过载处饱和，需换衰减档重新驻留' };
  }

  // 采用最大有效峰值（发射测量取峰值），记录其采用时间与批次。
  const adopted = exact.reduce((a, b) => (Number(b.cdb) > Number(a.cdb) ? b : a));
  const uRanges = [];
  if (Array.isArray(point.uncertainty_cdb)) uRanges.push(point.uncertainty_cdb);
  if (options.extraUncertainty) uRanges.push(...options.extraUncertainty);
  const interval = uncertaintyInterval(Number(adopted.cdb), uRanges);

  const bg = point.background ?? null;
  const alignment = aligned(adopted, bg);
  let floorMargin = null;
  let floorMarginConservative = null;
  if (bg && Number.isFinite(Number(bg.cdb))) {
    floorMargin = Number(adopted.cdb) - Number(bg.cdb);
    const driftHi = Array.isArray(bg.drift_cdb) ? Number(bg.drift_cdb[1] ?? 0) : 0;
    const uHi = uRanges.reduce((s, r) => s + Number(r[1] ?? 0), 0);
    floorMarginConservative = floorMargin - uHi - driftHi;
  }
  const minFloor = Number.isFinite(Number(point.min_floor_margin_cdb)) ? Number(point.min_floor_margin_cdb) : 0;
  const floorOk = bg ? floorMarginConservative >= minFloor : false;

  let status;
  let disposition;
  let reason;
  if (limit !== null && interval.high_cdb > limit && interval.low_cdb > limit) {
    status = 'fail'; disposition = DISPOSITION.REJECT;
    reason = '保守下界仍高于限值，工件该点不合格';
  } else if (limit !== null && interval.high_cdb > limit) {
    status = 'uncertain'; disposition = DISPOSITION.REDWELL;
    reason = '保守上界越过限值，不确定，需复测或加大衰减/校准';
  } else if (limit === null) {
    status = 'no-limit'; disposition = alignment.matched ? DISPOSITION.RELEASABLE : DISPOSITION.PARTIAL;
    reason = '未给限值，仅按底噪对齐情况判定';
  } else if (alignment.matched && floorOk) {
    status = 'pass'; disposition = DISPOSITION.RELEASABLE;
    reason = '保守上界低于限值且底噪/衰减/接头/角度/版次对齐';
  } else if (alignment.matched) {
    status = 'floor-margin-insufficient'; disposition = DISPOSITION.PARTIAL;
    reason = '幅值低于限值但底噪保守余量不足，只能部分工序使用';
  } else {
    status = 'background-misaligned'; disposition = DISPOSITION.PARTIAL;
    reason = `底噪资格未对齐（${alignment.reasons.join(',')}）；样值保守合格但不能支撑整带签放`;
  }

  return {
    ...base,
    status, disposition, reason,
    measured_cdb: Number(adopted.cdb),
    adopted_batch_id: adopted.batch_id ?? null,
    peak_at_ms: adopted.peak_at_ms ?? null,
    bound: { kind: 'interval', low_cdb: interval.low_cdb, high_cdb: interval.high_cdb },
    limit_cdb: limit,
    margin_cdb: limit === null ? null : limit - interval.high_cdb,
    floor_margin_cdb: floorMargin,
    floor_margin_conservative_cdb: floorMarginConservative,
    background_aligned: alignment.matched,
    alignment_reasons: alignment.reasons,
    saturation_seen: candidates.some(r => r.overload),
  };
}

// 汇总整单/某分组的判定。
export function summarizeDecision(pointResults, groups = []) {
  const list = Object.values(pointResults);
  const count = d => list.filter(p => p.disposition === d).length;
  const overall = list.every(p => p.disposition === DISPOSITION.RELEASABLE)
    ? 'release'
    : list.some(p => p.disposition === DISPOSITION.REJECT)
      ? 'reject'
      : list.some(p => p.disposition === DISPOSITION.REDWELL)
        ? 'redwell'
        : 'partial';
  const groupResults = groups.map(g => {
    const points = g.khz.map(k => pointResults[k]).filter(Boolean);
    return {
      name: g.name, khz: g.khz,
      releasable: points.filter(p => p.disposition === DISPOSITION.RELEASABLE).map(p => p.khz),
      partial: points.filter(p => p.disposition === DISPOSITION.PARTIAL).map(p => p.khz),
      redwell: points.filter(p => p.disposition === DISPOSITION.REDWELL).map(p => p.khz),
      reject: points.filter(p => p.disposition === DISPOSITION.REJECT).map(p => p.khz),
      decision: points.every(p => p.disposition === DISPOSITION.RELEASABLE) ? 'release'
        : points.some(p => p.disposition === DISPOSITION.REDWELL) ? 'redwell' : 'partial',
      process_use: g.process_use ?? null,
    };
  });
  return {
    overall,
    counts: {
      releasable: count(DISPOSITION.RELEASABLE), partial: count(DISPOSITION.PARTIAL),
      redwell: count(DISPOSITION.REDWELL), reject: count(DISPOSITION.REJECT),
    },
    groups: groupResults,
    releasable_khz: list.filter(p => p.disposition === DISPOSITION.RELEASABLE).map(p => p.khz).sort((a, b) => a - b),
    partial_khz: list.filter(p => p.disposition === DISPOSITION.PARTIAL).map(p => p.khz).sort((a, b) => a - b),
    redwell_khz: list.filter(p => p.disposition === DISPOSITION.REDWELL).map(p => p.khz).sort((a, b) => a - b),
    reject_khz: list.filter(p => p.disposition === DISPOSITION.REJECT).map(p => p.khz).sort((a, b) => a - b),
  };
}
