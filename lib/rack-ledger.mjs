// 定位架/带锁载架的工位侧接续裁决。
// 关键规则：“空位通知”只表示挡板打开；架可能仍承担旧箱底部。
// 必须同时有：独立光电扫到旧箱真正拿掉（beam clear 且标签相符）、
// 新夹具实际采用（朝向/架宽在模型区间并已锁定）、新箱方向与包宽满足当前夹持，才可接下一个箱。

export function evaluateNextBox({ probe, model, evidence = {} }) {
  const checks = [];
  const cargo = probe?.cargo ?? null;
  const opened = Boolean(probe?.opened);

  checks.push({ name: 'flap-open-not-vacancy', ok: true,
    detail: opened ? '挡板已打开，但打开本身不等于架空' : '挡板未开' });

  const oldBox = evidence.oldBox ?? model.initial_box ?? null;
  if (cargo !== null) {
    checks.push({ name: 'old-box-still-supported', ok: false,
      detail: `架的 cargo=${cargo}，仍承担旧箱底部，不能接新箱` });
  } else {
    checks.push({ name: 'old-box-removed-from-rack-state', ok: true, detail: 'probe 回读 cargo=null' });
  }

  const photo = evidence.photo ?? null;
  let photoOk = false;
  if (photo) {
    photoOk = photo.beam_contact === 'clear' &&
      (!photo.tag || !oldBox || photo.tag === oldBox || photo.decoded_tag === oldBox);
    checks.push({ name: 'independent-photo-electric-eye', ok: photoOk,
      detail: `光电 ${photo.decoded_tag ?? photo.tag ?? '?'} beam=${photo.beam_contact} at=${photo.at ?? '?'}` });
  } else {
    checks.push({ name: 'independent-photo-electric-eye', ok: false, detail: '缺少独立光电扫描凭据' });
  }

  const adapter = evidence.adapter ?? null;
  let adapterOk = false;
  if (adapter) {
    const axisOk = model.axes.includes(Number(adapter.orientation));
    const widthOk = Number.isInteger(adapter.width_mm) &&
      adapter.width_mm >= model.min_width_mm && adapter.width_mm <= model.max_width_mm;
    adapterOk = adapter.locked !== false && axisOk && widthOk;
    checks.push({ name: 'new-adapter-adopted', ok: adapterOk,
      detail: `orientation=${adapter.orientation} width=${adapter.width_mm}mm 模型区间[${model.min_width_mm},${model.max_width_mm}] axes=[${model.axes}]` });
  } else {
    checks.push({ name: 'new-adapter-adopted', ok: false, detail: '缺少新夹具实际采用回读' });
  }

  const request = evidence.request ?? null;
  let boxOk = false;
  if (request) {
    const width = Number(request.width_mm ?? request.side_mm_max ?? request.width);
    const orient = Number(request.orientation ?? request.native_direction_deg);
    const orientOk = orient === Number(probe?.orientation ?? adapter?.orientation);
    const widthOk = Number.isFinite(width) && width > 0 && width <= Number(probe?.width ?? adapter?.width_mm);
    boxOk = orientOk && widthOk;
    checks.push({ name: 'new-box-fits-current-clamp', ok: boxOk,
      detail: `新箱 ${request.box ?? '?'} 方向=${orient} 包宽=${width}；当前朝向=${probe?.orientation} 夹持宽=${probe?.width}` });
  } else {
    checks.push({ name: 'new-box-fits-current-clamp', ok: false, detail: '缺少新箱申请（本机方向+测量范围）' });
  }

  const canSeat = cargo === null && photoOk && adapterOk && boxOk;
  const carrierReleasedAt = cargo === null
    ? (probe.history?.filter(h => h.actually === 'lift').at(-1)?.fact_at ?? evidence.photo?.at ?? null)
    : null;
  return {
    can_seat_next_box: canSeat,
    carrier_released_at_ms: carrierReleasedAt,
    reasons: checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`),
    checks,
  };
}
