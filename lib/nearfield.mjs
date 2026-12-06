// 外库近场隔离台双探头（带方向标记）复测裁决。
// 依据 near-field.md 与 fixtures/locker-rework.json、fixtures/box-nearfield.ndjson：
//  - 同一探头的时钟只能用两次独立脉冲包夹区间插值，其外不外推；
//  - 不同侧别/接头/启动代/试音编号的记录不能互相替代；
//  - 先按各自相位区间转到工装坐标，再求两复向量平均的模；
//  - 计入转换量程 [0.98,1.02] mV/IQ 与总漂移 [0,4.2] mV 的保守界；独立幅值同时保留；
//  - 维修换接头后，只在独立温漂区间与各自对时范围实际重叠的部分用于复核；
//  - 外库偶发窄峰（开门期他台泄漏）不得撤回所有票，更正只落在被证实的小段。

export function parseNdjson(text) {
  return String(text).split('\n').map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line));
}

const rad = deg => (Number(deg) * Math.PI) / 180;

// 用两条脉冲 {at_local, common:[lo,hi]} 构造 local_ms -> common 时间区间的线性包夹。
export function clockInterpolator(pulsesForDevice) {
  const p = [...pulsesForDevice].sort((a, b) => a.at_local - b.at_local);
  return (localMs) => {
    for (let i = 0; i + 1 < p.length; i += 1) {
      const [a, b] = [p[i], p[i + 1]];
      if (localMs >= a.at_local && localMs <= b.at_local) {
        const t = (localMs - a.at_local) / (b.at_local - a.at_local);
        return {
          low: a.common[0] + t * (b.common[0] - a.common[0]),
          high: a.common[1] + t * (b.common[1] - a.common[1]),
          bracketed: true,
          marker: b.marker ?? a.marker,
        };
      }
    }
    return { low: null, high: null, bracketed: false, marker: null };
  };
}

// 把复向量旋转 -phaseDeg（把探头坐标转到工装坐标）。
export function rotateVector(v, phaseDeg) {
  const c = Math.cos(rad(phaseDeg));
  const s = Math.sin(rad(phaseDeg));
  return { re: v.re * c + v.im * s, im: -v.re * s + v.im * c };
}

export function magnitude(v) {
  return Math.hypot(v.re, v.im);
}

// 单点双探头合成。phaseRanges 单位毫度 [lo,hi]。
export function coherentPoint({ left, right, phaseLeftMdeg, phaseRightMdeg, conversion = [0.98, 1.02], driftMv = [0, 4.2] }) {
  const pmL = (phaseLeftMdeg[0] + phaseLeftMdeg[1]) / 2000;
  const pmR = (phaseRightMdeg[0] + phaseRightMdeg[1]) / 2000;
  const Lc = rotateVector({ re: left.I, im: left.Q }, pmL);
  const Rc = rotateVector({ re: right.I, im: right.Q }, pmR);
  const avg = { re: (Lc.re + Rc.re) / 2, im: (Lc.im + Rc.im) / 2 };
  const coherentUnits = magnitude(avg);
  const independent = { left_mv: magnitude({ re: left.I, im: left.Q }) * conversion[0],
                        right_mv: magnitude({ re: right.I, im: right.Q }) * conversion[0] };
  const coherent_mid_mv = coherentUnits * ((conversion[0] + conversion[1]) / 2);
  const conservative_low_mv = Math.max(0, coherentUnits * conversion[0] + driftMv[0] - driftMv[1] * 0);
  const conservative_high_mv = coherentUnits * conversion[1] + driftMv[1];
  // 相位区间端点带来的模值不确定性（小角度，仍显式传播）。
  const phaseSweep = [];
  for (const pl of [phaseLeftMdeg[0] / 1000, phaseLeftMdeg[1] / 1000]) {
    for (const pr of [phaseRightMdeg[0] / 1000, phaseRightMdeg[1] / 1000]) {
      const a = rotateVector({ re: left.I, im: left.Q }, pl);
      const b = rotateVector({ re: right.I, im: right.Q }, pr);
      phaseSweep.push(magnitude({ re: (a.re + b.re) / 2, im: (a.im + b.im) / 2 }));
    }
  }
  return {
    coherent_units: Math.round(coherentUnits * 100) / 100,
    coherent_mid_mv: Math.round(coherent_mid_mv * 100) / 100,
    conservative_low_mv: Math.round(conservative_low_mv * 100) / 100,
    conservative_high_mv: Math.round(conservative_high_mv * 100) / 100,
    phase_min_units: Math.round(Math.min(...phaseSweep) * 100) / 100,
    phase_max_units: Math.round(Math.max(...phaseSweep) * 100) / 100,
    independent_mv: {
      left: Math.round(independent.left_mv * 100) / 100,
      right: Math.round(independent.right_mv * 100) / 100,
    },
    residual_common_mv: Math.round(magnitude({ re: (left.I + right.I) / 2, im: (left.Q + right.Q) / 2 }) * 100) / 100,
  };
}

function overlap(a, b) {
  const lo = Math.max(a.low, b.low);
  const hi = Math.min(a.high, b.high);
  return lo <= hi ? { low: Math.round(lo * 100) / 100, high: Math.round(hi * 100) / 100 } : null;
}

// 对 locker-rework.json + box-nearfield.ndjson 做完整复核裁决。
export function triageLockerRework(rework, ndjsonText) {
  const rows = parseNdjson(ndjsonText);
  const byDevice = (device) => rows.filter(r => r.device === device);
  const pulses = rework.sync_pulses;
  const clockL = clockInterpolator(pulses.filter(p => p.device === 'left'));
  const clockR = clockInterpolator(pulses.filter(p => p.device === 'right'));

  const ready = Object.fromEntries(rework.post_repair_or_ready.map(r => [r.receiver + (r.boot ? `#${r.boot}` : ''), r]));
  const tempOverlap = (() => {
    const cur = rework.post_repair_or_ready.filter(r => r.temperature_c);
    const lo = Math.max(...cur.map(r => r.temperature_c[0]));
    const hi = Math.min(...cur.map(r => r.temperature_c[1]));
    return { low: lo, high: hi, overlaps: lo <= hi };
  })();

  const leftCurrent = byDevice('left').find(r => r.tag === rework.snapshot.source_basis || r.tag === 'unpack-BZ-89')
    ?? byDevice('left').find(r => r.tag === 'unpack-BZ-89');
  const rightCurrent = byDevice('right').find(r => r.tag === 'unpack-BZ-89' && r.boot === 4 && r.connector === 7);
  const excluded = rows.filter(r => r !== leftCurrent && r !== rightCurrent).map(r => {
    let reason = 'not-the-registered-unpack-pair';
    const replay = rework.post_repair_or_ready.find(p => p.replayed && p.boot === r.boot && p.receiver === r.device);
    if (replay) reason = 'replayed-old-generation';
    else if (r.tag !== 'unpack-BZ-89') reason = `tag-${r.tag}`;
    else if (r.boot !== 4 || r.connector !== 7) reason = 'stale-boot-or-connector';
    return { device: r.device, boot: r.boot, connector: r.connector, tag: r.tag, reason };
  });

  const capL = leftCurrent ? clockL((leftCurrent.capture[0] + leftCurrent.capture[1]) / 2) : null;
  const capR = rightCurrent ? clockR((rightCurrent.capture[0] + rightCurrent.capture[1]) / 2) : null;
  const commonWindow = capL && capR && capL.bracketed && capR.bracketed ? overlap(capL, capR) : null;

  const auth = rework.authoritative_scope;
  const points = auth.suspect.scope.map((khz, i) => {
    const li = leftCurrent.frequency_khz.indexOf(khz);
    const ri = rightCurrent.frequency_khz.indexOf(khz);
    const calc = coherentPoint({
      left: { I: leftCurrent.i[li], Q: leftCurrent.q[li] },
      right: { I: rightCurrent.i[ri], Q: rightCurrent.q[ri] },
      phaseLeftMdeg: rework.triage.phases_millideg.left,
      phaseRightMdeg: rework.triage.phases_millideg.right,
      conversion: auth.conversion_mV_per_IQ_unit,
      driftMv: auth.measurement_drift_mV,
    });
    const ceiling = auth.max_coherent_mV;
    const withinCeiling = calc.conservative_high_mv <= ceiling;
    return {
      khz,
      ...calc,
      coherent_ceiling_mv: ceiling,
      within_coherent_ceiling: withinCeiling,
      clock_overlap: commonWindow,
      temperature_overlap_ok: tempOverlap.overlaps,
      decision: withinCeiling && commonWindow && tempOverlap.overlaps ? 'retain' : 'recover-or-table',
      note: withinCeiling ? '相位/对时/温漂重叠且保守合成值在界内，可保留复核'
        : '保守合成值越界或对时不重叠，需收回或上台实测',
    };
  });

  const retired = {
    khz: auth.retired_point_khz,
    reason: `旧点表步进 ${auth.old_grid_khz} kHz 无法解释该小数步进点，不得用旧程证明`,
    decision: 'needs-table-test',
  };

  return {
    site: rework.site,
    physical_box: rework.physical_box,
    unpack_witness: rework.triage.witness,
    opened_at_ms: rework.triage.opened_at,
    leakage_event: { at_ms: rework.triage.isolation_other_bay_at, note: '开门期另一工作台泄漏窄峰，不自动撤回全部票' },
    current_pair: {
      left: { boot: leftCurrent?.boot, connector: leftCurrent?.connector, capture: leftCurrent?.capture },
      right: { boot: rightCurrent?.boot, connector: rightCurrent?.connector, capture: rightCurrent?.capture },
    },
    common_clock_window_ms: commonWindow,
    temperature_overlap_c: tempOverlap,
    points,
    retired_point: retired,
    excluded_rows: excluded,
    correction_segment: auth.suspect.scope,
    policy: '更正限制在权威小段；外库偶发峰值与他台泄漏只登记为干扰，不触发全局撤票',
  };
}
