// 两间屏蔽室共用一台真正可转移的参考源 REF-T21 的排班与承诺兑现核算。
// 时间轴为本班开线共同秒（chamber-surveys.json / reference.json），不是设备短轴。

export function buildPlan(surveys, reference) {
  const src = surveys.shared_source;
  const window = src.available; // [100,240] 自检证有效段
  const bays = {};
  for (const board of ['A', 'B']) {
    const phase = surveys.phases[board];
    const lease = reference.preceding_leases[board];
    bays[board] = {
      board: phase.work,
      room: board === 'A' ? 'east' : 'west',
      fixture: phase.fixture,
      base_bands: phase.base_bands,
      base_reference: phase.base_reference,
      base_slot: phase.base_slot,
      base_duration_s: phase.base_duration_s,
      first_due: phase.first_due,
      alteration_earliest: phase.first_actual_alteration_unless_redirected_at,
      held_through: lease.original_fixture_held_through,
      transfer_s: src.to_bay_min_s[board],
      settle_s: src.settle_s[board],
      capture_s: phase.full_capture_duration_after_reference_s,
      qualified_min_s: src.qualified_scan_min_s[board],
      // 单室接入整带校准的关键路径：转移 + 就位稳定 + 整带采集
      solo_cost_s: src.to_bay_min_s[board] + src.settle_s[board] + phase.full_capture_duration_after_reference_s,
      full_bands: phase.full_bands,
      requested: surveys.requested_points_khz[board],
      native: reference.conditional_site_native[`grant-to-${board}`] ?? null,
    };
  }
  const swap = src.swap_without_first_setup_s;
  const horizon = window[1] - window[0];

  const sequence = (order) => {
    let t = window[0];
    const legs = [];
    for (const board of order) {
      const b = bays[board];
      const start = t;
      const end = t + b.solo_cost_s;
      legs.push({ board, start, end, cost_s: b.solo_cost_s,
                  intervals: { transfer: [start, start + b.transfer_s],
                               settle: [start + b.transfer_s, start + b.transfer_s + b.settle_s],
                               capture: [start + b.transfer_s + b.settle_s, end] } });
      t = end;
      if (board !== order[order.length - 1]) t += swap;
    }
    const makespan = t - window[0];
    return { order, legs, swap_s: swap, makespan_s: makespan, finish_at: window[0] + makespan,
             feasible_within_cert: t <= window[1] };
  };

  const ab = sequence(['A', 'B']);
  const ba = sequence(['B', 'A']);

  // 现场分派（conditional_site_native）自带一套机械时窗；它与资源关键路径是
  // 同一前序的不同分派时间轴，这里核查该份反馈自身的机械一致性，而不是把关键路径
  // 硬套进现场窗。实时联调中的准入以设备回读 + 当次事件为准。
  const nativeChecks = (board) => {
    const n = bays[board].native;
    if (!n) return [];
    const scan = n.scan_native_range;
    const within = (iv, range) => iv[0] >= range[0] && iv[1] <= range[1];
    const overlap = (a, b) => Math.max(a[0], b[0]) <= Math.min(a[1], b[1]);
    return [
      { name: 'native-scan-inside-door-interlock', ok: within(scan, n.door_interlock_s),
        scan: scan, window: n.door_interlock_s },
      { name: 'native-scan-inside-turntable-held', ok: within(scan, n.turntable_held_s),
        scan: scan, window: n.turntable_held_s, actual_angle: n.turntable_actual_angle },
      { name: 'native-scan-overlaps-reference-range', ok: overlap(scan, n.actual_reference_range),
        scan: scan, reference: n.actual_reference_range },
      { name: 'native-scan-before-fixture-alteration', ok: scan[1] <= bays[board].alteration_earliest,
        scan_end: scan[1], deadline: bays[board].alteration_earliest },
      { name: 'native-scan-before-source-cert-end', ok: scan[1] <= window[1], scan_end: scan[1], cert_end: window[1] },
      { name: 'locker-window-after-scan', ok: n.locker_available_s[0] >= scan[1],
        scan_end: scan[1], locker: n.locker_available_s },
    ];
  };

  const path = (id, choice, operatorNote) => {
    const full = choice === 'both' ? ['A', 'B'] : choice === 'none' ? [] : [choice];
    const seqResult = choice === 'both' ? ab : sequence(full);
    const gate = {};
    for (const board of full) {
      gate[board] = nativeChecks(board);
    }
    const minimum = ['A', 'B'].map(board => ({
      board,
      commitment: board === 'A' ? '窄带 narrow-22 首检合格即继续压装 press-62' : '老化前 aging-entry 台内核验并锁 aging-row-11 工位',
      bay: board === 'A' ? 'press-62 独立基础台' : 'aging-row-11 独立老化工位',
      slot: bays[board].base_slot,
      due: bays[board].first_due,
      independent_of_shared_source: true,
    }));
    const remaining = [];
    for (const board of ['A', 'B']) {
      if (!full.includes(board)) {
        remaining.push({
          board,
          reason: board === 'A'
            ? 'A 仅完成窄带首检；是否停厂取决于 wide-27 宽带签放，下一班用参考源补齐后再开直发'
            : 'B 复用旧参考只完成老化前台内核验，不能为外库开直发单；按预约送老化，wide-31 下一班补齐',
          route: board === 'A' ? 'press-continue-then-wide-next-shift' : 'aging-fulfill-then-wide-next-shift',
        });
      }
    }
    const completeRecords = full.length;
    return {
      id,
      choice,
      operator_note: operatorNote ?? null,
      sequence: seqResult,
      gate_checks: gate,
      minimum_commitments: minimum,
      remaining_commitments: remaining,
      complete_factory_records_possible: completeRecords,
      loading_shift_needs_at_least_one_record: surveys.qualification.minimum_completed_full === 1,
      satisfies_loading: completeRecords >= 1,
      feasible: seqResult.feasible_within_cert && completeRecords >= 1,
      infeasible_reason: !seqResult.feasible_within_cert
        ? `两台整带关键路径合计 ${seqResult.makespan_s}s（含换源 ${swap}s），超出参考源自检证窗口 ${horizon}s`
        : completeRecords < 1 ? '本班没有任何完整出厂记录，装车班承诺不兑现' : null,
    };
  };

  return {
    source: { equipment: src.equipment, window_s: window, horizon_s: horizon, cannot_pause: src.cannot_pause },
    bays,
    sequences: { 'A-then-B': ab, 'B-then-A': ba },
    both_feasible: ab.feasible_within_cert && ba.feasible_within_cert,
    paths: [
      path('A-full', 'A', '操作员决定：参考源先接东室 A，先取得 A 的完整出厂记录'),
      path('B-full', 'B', '操作员决定：参考源先接西室 B，先取得 B 的完整出厂记录'),
      path('both-full', 'both'),
      path('base-only', 'none'),
    ],
    rule: '基础窄带/老化首检在独立台完成，不占共享源；全带必须在压装连接/通电老化前的原夹持状态测量',
  };
}

export function decidePath(plan, pathId, { operator = 'operator', at_ms = null } = {}) {
  const selected = plan.paths.find(p => p.id === pathId);
  if (!selected) throw new Error(`未知路径 ${pathId}`);
  // 操作员可以采纳任一路径；工位的职责是证明剩余承诺能兑现，而不是替操作员选择。
  const ledger = {
    decided_by: operator,
    decided_at_ms: at_ms,
    path: selected.id,
    adopted: true,
    fulfilled_today: selected.minimum_commitments.map(m => `${m.board}: ${m.commitment}`),
    complete_records: selected.complete_factory_records_possible,
    remaining_next_shift: selected.remaining_commitments,
    loading_satisfied: selected.satisfies_loading,
    source_schedule: selected.sequence,
  };
  return { decision: ledger, path: selected };
}
