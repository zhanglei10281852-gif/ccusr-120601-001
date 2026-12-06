// 新工位领域服务：委托开单 → 准入闸门 → 排队下发 → 断线对账 → 完成采样 →
// 保守界判定 → 旧位图/外库签放 → 局部更正 → 路径决策。状态落盘，重开可续作。
import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ReceiverClient, TurntableClient, RackClient } from './device-client.mjs';
import { parseSweep } from './legacy-sweep.mjs';
import { freqsOfRequest, evaluatePoint, summarizeDecision, assemblyKey, DISPOSITION } from './evaluate.mjs';
import { buildLegacyPass, validateLegacyPass } from './legacy-signoff.mjs';
import { buildPlan, decidePath } from './schedule.mjs';
import { verifySignedFile, verifyOriginals } from './transfer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const INSPECTION = join(ROOT, 'inspection.mjs');
const CHECKOUT = join(ROOT, 'checkout-proof.mjs');
// 注意文件名与内容的对应（以 README 与夹具间交叉引用为准）：
// reference.json        = 本班共同秒排班：shared_source / phases / requested_points / proof_examples
// chamber-surveys.json   = 两间室的两组现场分派：preceding_leases / conditional_site_native
const PLAN_FIXTURE = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'reference.json'), 'utf8'));
const SITE_FIXTURE = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'chamber-surveys.json'), 'utf8'));

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${createHash('sha1').update(Math.random().toString()).digest('hex').slice(0, 6)}`;

export class Workstation {
  constructor({ dataDir, receiverPort = null, turntablePort = null, lockerUrl = null, rackPorts = {} } = {}) {
    this.dataDir = dataDir || join(ROOT, 'var', 'workstation');
    mkdirSync(this.dataDir, { recursive: true });
    this.stateFile = join(this.dataDir, 'state.json');
    this.receiver = receiverPort ? new ReceiverClient(receiverPort) : null;
    this.turntable = turntablePort ? new TurntableClient(turntablePort) : null;
    this.lockerUrl = lockerUrl || null;
    this.racks = new Map();
    for (const [name, port] of Object.entries(rackPorts)) this.racks.set(name, new RackClient(port, name));
    this.state = this.#load();
  }

  #load() {
    if (existsSync(this.stateFile)) {
      try { return JSON.parse(readFileSync(this.stateFile, 'utf8')); }
      catch (error) {
        const backup = this.stateFile + `.corrupt-${Date.now()}`;
        writeFileSync(backup, readFileSync(this.stateFile));
        throw new Error(`工位状态盘损坏，已备份到 ${backup}：${error.message}`);
      }
    }
    return {
      schema: 'shield-workstation-1',
      created_at_wall: Date.now(),
      seq: { order: 0, batch: 0, proposal: 0, release: 0, correction: 0, readback: 0 },
      gates: {},          // room -> 门/机械当前态
      devices: { turntable: null, receiver: null },
      racks: {},          // name -> {port}
      orders: {},
      releases: {},
      plan_decision: null,
      audit: [],
    };
  }

  save() {
    const tmp = this.stateFile + '.candidate';
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.stateFile);
  }

  audit(event) {
    this.state.audit.push({ at_wall: Date.now(), ...event });
    if (this.state.audit.length > 2000) this.state.audit.splice(0, this.state.audit.length - 2000);
  }

  getPlan() { return buildPlan(PLAN_FIXTURE, SITE_FIXTURE); }

  // ---------- 委托开单 ----------
  createOrder(spec) {
    if (!spec || typeof spec.sample !== 'string' || !spec.sample.trim()) throw new HttpError(422, 'bad-sample', '必须给出来件样件编号');
    const rawReq = spec.request;
    if (!rawReq) throw new HttpError(422, 'bad-request', '缺少 request 驻留委托');
    // 兼容设备线字段 first_kHz/step_kHz 与工位内部 first_khz/step_khz。
    const req = {
      ...rawReq,
      first_khz: Number(rawReq.first_khz ?? rawReq.first_kHz),
      step_khz: Number(rawReq.step_khz ?? rawReq.step_kHz),
      angle: Number(rawReq.angle),
      attenuation: Number(rawReq.attenuation),
      hold_ms: Number(rawReq.hold_ms),
      points: Number(rawReq.points),
    };
    if (!Number.isInteger(req.first_khz) || ![25, 50, 75, 100].includes(req.step_khz) ||
        !Number.isInteger(req.points) || req.points < 2 || req.points > 16) {
      throw new HttpError(422, 'bad-request-grid', '驻留网格必须是 first_khz + 25/50/75/100kHz 步进 + 2..16 点');
    }
    if (![0, 45, 90, 135].includes(req.angle)) throw new HttpError(422, 'bad-angle', '角度必须是 0/45/90/135');
    if (!req.fixture || !req.reference || ![0, 10, 20].includes(req.attenuation)) {
      throw new HttpError(422, 'bad-request-assembly', '必须给出 fixture、reference 与 attenuation(0/10/20)');
    }
    if (!Number.isInteger(req.hold_ms) || req.hold_ms < req.points * 5) {
      throw new HttpError(422, 'bad-hold', '每点至少 5ms 驻留');
    }
    const id = spec.id || `ORD-${String(++this.state.seq.order).padStart(3, '0')}-${slug(spec.sample).slice(0, 18)}`;
    if (this.state.orders[id]) throw new HttpError(409, 'order-exists', `委托 ${id} 已存在`);

    const freqs = freqsOfRequest(req);
    const basis = normalizeBasis(spec.basis, freqs);
    const room = spec.room || 'east';
    const order = {
      id,
      sample: spec.sample,
      case_id: spec.case_id || id,
      room,
      operator: spec.operator || null,
      status: 'created',
      created_at_wall: Date.now(),
      request: { ...req, angle: Number(req.angle), attenuation: Number(req.attenuation) },
      frequencies_khz: freqs,
      groups: spec.groups ?? defaultGroups(freqs),
      basis,
      accepted_references: spec.accepted_references ?? [{ id: req.reference, generation: spec.reference_generation ?? 'current',
        valid_from_ms: spec.reference_valid_from_ms ?? null, valid_until_ms: spec.reference_valid_until_ms ?? null }],
      gate_requirements: spec.gate_requirements ?? { door_closed: true, mechanical_match: true },
      gates: { door_closed: false, mechanical: null, readbacks: [] },
      proposals: [],
      batches: [],
      points: {},
      decision: null,
      corrections: [],
      releases: [],
      legacy: spec.legacy_context ?? null,
      audit: [],
    };
    if (spec.gates) this.#applyGateEvents(order, spec.gates, true);
    this.state.orders[id] = order;
    this.audit({ type: 'order-created', order: id, sample: order.sample, room, freqs });
    this.save();
    return this.publicOrder(order);
  }

  getOrder(id) {
    const order = this.state.orders[id];
    if (!order) throw new HttpError(404, 'no-order', `委托 ${id} 不存在`);
    return order;
  }

  listOrders() {
    return Object.values(this.state.orders).map(o => ({
      id: o.id, sample: o.sample, case_id: o.case_id, room: o.room, status: o.status,
      frequencies_khz: o.frequencies_khz, decision: o.decision?.overall ?? null,
      batches: o.batches.length, releases: o.releases.length, corrections: o.corrections.length,
      created_at_wall: o.created_at_wall,
    }));
  }

  postGate(id, event) {
    const order = this.getOrder(id);
    this.#applyGateEvents(order, [event], false);
    order.audit.push({ at_wall: Date.now(), kind: 'gate', event });
    this.audit({ type: 'gate', order: id, event });
    this.save();
    return this.publicOrder(order);
  }

  #applyGateEvents(order, events, initial) {
    const list = Array.isArray(events) ? events : [events];
    for (const ev of list) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.kind === 'door' || ev.type === 'door' || ev.door_closed !== undefined) {
        order.gates.door_closed = Boolean(ev.physically_closed ?? ev.door_closed);
        order.gates.door = { boot: ev.boot ?? null, at_ms: ev.at_ms ?? null, source: ev.device ?? ev.source ?? null };
        this.state.gates[order.room] = { ...(this.state.gates[order.room] ?? {}), door_closed: order.gates.door_closed, door: order.gates.door };
      }
      if (ev.kind === 'mechanical' || ev.type === 'mechanical' || ev.angle !== undefined && ev.fixture !== undefined && ev.adopted !== false) {
        order.gates.mechanical = { angle: Number(ev.angle), fixture: ev.fixture, boot: ev.boot ?? null, at_ms: ev.at_ms ?? null,
                                   device: ev.device ?? null };
        this.state.gates[order.room] = { ...(this.state.gates[order.room] ?? {}), mechanical: order.gates.mechanical };
      }
      if (ev.kind === 'readback' || ev.stale !== undefined || ev.observed_ms !== undefined) {
        const rb = { seq: ++this.state.seq.readback, at_wall: Date.now(), ...ev };
        order.gates.readbacks.push(rb);
        this.state.audit.push({ type: 'angle-readback', order: order.id, ...rb });
      }
    }
    if (initial) return;
  }

  // 工位侧转台实际采用状态（由 /api/turntable/position 驱动），供准入核对。
  async positionTurntable({ angle, fixture, operation } = {}) {
    if (!this.turntable) throw new HttpError(503, 'no-turntable', '工位未配置转台端口');
    if (![0, 45, 90, 135].includes(Number(angle))) throw new HttpError(422, 'bad-angle', '角度非法');
    const op = operation || `tt-${newId('op')}`;
    const result = await this.turntable.position({ operation: op, angle: Number(angle), fixture: String(fixture) });
    this.state.devices.turntable = {
      port: this.turntable.port, boot: result.state?.boot ?? this.turntable.boot,
      angle: result.state?.angle ?? Number(angle), fixture: result.state?.fixture ?? fixture,
      latched: result.state?.latched ?? false, generation: this.turntable.generation,
      last_query_wall: Date.now(), operation: op,
    };
    this.audit({ type: 'turntable-position', ...this.state.devices.turntable });
    this.save();
    return { ...result, adopted: this.state.devices.turntable };
  }

  async queryTurntable() {
    if (!this.turntable) throw new HttpError(503, 'no-turntable', '工位未配置转台端口');
    const state = await this.turntable.query();
    this.state.devices.turntable = { port: this.turntable.port, boot: this.turntable.boot,
      generation: this.turntable.generation, ...state, last_query_wall: Date.now() };
    this.save();
    return { state, generation: this.turntable.generation, restart_detected: this.turntable.generation > 0 };
  }

  async rackRegister(name, port) {
    this.racks.set(name, new RackClient(Number(port), name));
    this.state.racks[name] = { port: Number(port) };
    this.save();
    return { name, port: Number(port) };
  }

  async rackAct(name, action) {
    const client = this.racks.get(name);
    if (!client) throw new HttpError(404, 'no-rack', `未登记架 ${name}`);
    const result = await client.act(action);
    this.audit({ type: 'rack-act', rack: name, ref: action.ref, kind: action.kind, result });
    this.save();
    return result;
  }

  async rackProbe(name) {
    const client = this.racks.get(name);
    if (!client) throw new HttpError(404, 'no-rack', `未登记架 ${name}`);
    return client.probe();
  }

  // ---------- 下发与对账 ----------
  #checkGates(order) {
    const problems = [];
    if (order.gate_requirements.door_closed && !order.gates.door_closed) {
      problems.push('玻璃门机械联锁未闭合');
    }
    if (order.gate_requirements.mechanical_match) {
      const tt = this.state.devices.turntable;
      const mech = order.gates.mechanical;
      const actual = mech ?? (tt && tt.angle !== null ? { angle: tt.angle, fixture: tt.fixture } : null);
      if (!actual) problems.push('转台角度/探头装配无实际到位回读');
      else {
        if (Number(actual.angle) !== Number(order.request.angle)) problems.push(`转台实际角 ${actual.angle} ≠ 委托角 ${order.request.angle}`);
        if (actual.fixture !== order.request.fixture) problems.push(`当前装配 ${actual.fixture} ≠ 委托夹具 ${order.request.fixture}`);
      }
    }
    return problems;
  }

  async dispatch(id, { proposal_id = null } = {}) {
    const order = this.getOrder(id);
    if (!this.receiver) throw new HttpError(503, 'no-receiver', '工位未配置接收机端口');
    const gateProblems = this.#checkGates(order);
    if (gateProblems.length) {
      order.status = 'gate-blocked';
      order.audit.push({ at_wall: Date.now(), kind: 'dispatch-blocked', problems: gateProblems });
      this.save();
      throw new HttpError(409, 'gates-not-met', '准入条件不满足：' + gateProblems.join('；'), { problems: gateProblems });
    }

    let proposal = proposal_id ? order.proposals.find(p => p.id === proposal_id) : null;
    if (!proposal) {
      proposal = {
        id: `P-${String(++this.state.seq.proposal).padStart(3, '0')}`,
        operation: `dw-${slug(order.id)}-${order.proposals.length + 1}-${this.state.seq.proposal}`,
        kind: 'dwell',
        request: { ...order.request },
        status: 'queued',
        attempts: 0,
        device_generation: this.receiver.generation,
        created_at_wall: Date.now(),
        attempts_log: [],
      };
      order.proposals.push(proposal);
    }
    proposal.attempts += 1;
    order.status = 'dispatching';
    const started = Date.now();
    const outcome = await this.receiver.dwell({ operation: proposal.operation, ...proposal.request });
    proposal.attempts_log.push({ at_wall: Date.now(), result: outcome.response ?? null, transport: outcome.transport ?? null });
    if (outcome.response && outcome.response.status === 'unsupported') {
      proposal.status = 'rejected';
      proposal.hardware = outcome.response;
      order.status = 'blocked';
      this.audit({ type: 'proposal-rejected', order: id, operation: proposal.operation });
      this.save();
      throw new HttpError(422, 'device-unsupported', '新机拒绝该驻留提案：' + JSON.stringify(outcome.response));
    }
    if (outcome.response && outcome.response.operation === proposal.operation) {
      proposal.status = 'adopted';
      proposal.hardware = outcome.response;
      proposal.adopted_at_wall = Date.now();
      order.status = 'measuring';
    } else {
      // 空回包/断连：命令可能已入队，状态置 unknown，等待 reconcile 以硬件记录为准。
      proposal.status = 'unknown';
      proposal.last_transport = outcome.transport ?? 'empty-response-or-drop';
    }
    this.audit({ type: 'dispatch', order: id, proposal: proposal.id, operation: proposal.operation, status: proposal.status,
                 ms: Date.now() - started });
    this.save();
    return { proposal: this.publicProposal(proposal), reconciled: proposal.status === 'adopted' };
  }

  async reconcile(id) {
    const order = this.getOrder(id);
    if (!this.receiver) throw new HttpError(503, 'no-receiver', '工位未配置接收机端口');
    const results = [];
    for (const proposal of order.proposals) {
      if (proposal.kind !== 'dwell') continue;
      const scan = await this.receiver.findScan(proposal.operation);
      if (scan) {
        proposal.status = scan.state === 'completed' ? 'completed' : 'adopted';
        proposal.hardware = scan;
        proposal.adopted_at_wall = proposal.adopted_at_wall ?? Date.now();
        results.push({ proposal_id: proposal.id, operation: proposal.operation, adopted: true,
                       hardware: { operation: scan.operation, state: scan.state, mode: scan.mode,
                                   first_khz: scan.first_kHz ?? scan.first_khz,
                                   step_khz: scan.step_kHz ?? scan.step_khz, points: scan.points,
                                   angle: scan.angle, fixture: scan.fixture, reference: scan.reference,
                                   attenuation: scan.attenuation, started: scan.started, due: scan.due } });
      } else {
        results.push({ proposal_id: proposal.id, operation: proposal.operation, adopted: false });
      }
    }
    order.status = order.batches.some(b => b.kind === 'dwell-live') ? 'evaluated' : 'measuring';
    this.audit({ type: 'reconcile', order: id, results });
    this.save();
    return { reconciliations: results };
  }

  // ---------- 完成采样与判定 ----------
  async complete(id, { at_ms, proposal_id = null } = {}) {
    const order = this.getOrder(id);
    if (!this.receiver) throw new HttpError(503, 'no-receiver', '工位未配置接收机端口');
    const proposal = proposal_id ? order.proposals.find(p => p.id === proposal_id)
      : [...order.proposals].reverse().find(p => p.kind === 'dwell');
    if (!proposal) throw new HttpError(409, 'no-proposal', '还没有下发过驻留提案');
    if (!Number.isFinite(Number(at_ms))) throw new HttpError(422, 'bad-at-ms', 'complete 需要现场时钟 at_ms');
    const outcome = await this.receiver.complete({ operation: proposal.operation, at_ms: Number(at_ms) });
    const response = outcome.response;
    if (!response) throw new HttpError(502, 'device-no-response', '完成命令无回包，可回查后重试', { transport: outcome.transport });
    if (response.status === 'still-running') {
      proposal.last_complete = { at_ms: Number(at_ms), status: 'still-running', due: response.due };
      this.save();
      return { state: 'waiting', due: response.due, proposal_id: proposal.id };
    }
    if (!response.samples) throw new HttpError(502, 'complete-unexpected', '完成回包缺少采样片', { response });

    const batch = this.#ingestDwellSamples(order, proposal, response);
    proposal.status = 'completed';
    proposal.completed_at_ms = batch.completed_at_ms;
    this.#evaluateOrder(order);
    order.status = order.decision.overall === 'release' ? 'evaluated-release-ready' : 'evaluated';
    this.audit({ type: 'complete', order: id, batch: batch.id, points: batch.readings.length, decision: order.decision.overall });
    this.save();
    return { state: 'completed', batch: this.publicBatch(batch), decision: order.decision, points: order.points };
  }

  #ingestDwellSamples(order, proposal, response) {
    const request = proposal.request;
    const readings = [];
    for (const block of response.samples) {
      const values = block.centi_dbuV ?? [];
      values.forEach((cdb, j) => {
        const pointIndex = Number(block.offset) + j;
        const khz = request.first_khz + pointIndex * request.step_khz;
        readings.push({
          khz, cdb: Math.round(Number(cdb)),
          peak_at_ms: response.record?.completed ?? Number(request.at_ms) + Number(request.hold_ms),
          batch_id: null, // 下面统一填
          source: 'dwell',
          attenuation: request.attenuation,
          angle: block.position ?? request.angle,
          fixture: block.fixture ?? request.fixture,
          connector: order.basis.connector ?? null,
          reference: block.reference ?? request.reference,
          basisRevision: order.basis.revision,
          device_boot: block.boot,
        });
      });
    }
    const batch = {
      id: `B-${String(++this.state.seq.batch).padStart(3, '0')}`,
      kind: 'dwell-live',
      proposal_id: proposal.id,
      operation: proposal.operation,
      created_wall: Date.now(),
      completed_at_ms: response.record?.completed ?? null,
      due_ms: response.record?.due ?? request.at_ms + request.hold_ms,
      assembly: {
        room: order.room, fixture: request.fixture, angle: Number(request.angle),
        connector: order.basis.connector ?? null, reference: request.reference,
        referenceGeneration: this.#referenceGeneration(order, request.reference),
        basisRevision: order.basis.revision,
      },
      device_boot: response.samples[0]?.boot ?? this.receiver?.boot ?? null,
      readings,
      correction_id: proposal.correction_id ?? null,
      relation: proposal.relation ?? 'primary',
    };
    for (const r of readings) r.batch_id = batch.id;
    batch.validity = this.#classifyBatch(order, batch);
    order.batches.push(batch);
    return batch;
  }

  #referenceGeneration(order, referenceId) {
    const acc = order.accepted_references.find(r => r.id === referenceId);
    return acc ? acc.generation : 'unregistered-reference';
  }

  #classifyBatch(order, batch) {
    const ref = batch.assembly.reference;
    const acc = order.accepted_references.find(r => r.id === ref);
    const reasons = [];
    if (!acc) reasons.push(`参考 ${ref} 不在当次委托生效的交付身份清单内`);
    else {
      if (acc.superseded) reasons.push(`参考 ${ref} 属于已被新代次取代的身份（错代参考）`);
      if (acc.valid_from_ms !== null && batch.completed_at_ms !== null && batch.completed_at_ms < acc.valid_from_ms) {
        reasons.push('测量时标早于参考交付生效');
      }
      if (acc.valid_until_ms !== null && batch.completed_at_ms !== null && batch.completed_at_ms > acc.valid_until_ms) {
        reasons.push('测量时标超出参考自检/校准有效段');
      }
      if (acc.generation && batch.assembly.referenceGeneration &&
          batch.assembly.referenceGeneration !== 'current' && acc.generation !== batch.assembly.referenceGeneration) {
        reasons.push(`参考代次不符（采用 ${batch.assembly.referenceGeneration}，当次有效 ${acc.generation}）`);
      }
    }
    if (batch.replay === true) batch.relation = 'replay';
    return { valid: reasons.length === 0, reasons,
      old_terminal_valid: reasons.length === 0 && batch.assembly.basisRevision === order.legacy?.basis_revision ? true : reasons.length === 0 };
  }

  // 用同装配键的有效批次读数重算每个点。
  #evaluateOrder(order, segmentKhz = null) {
    const currentKey = assemblyKey({
      room: order.room, fixture: order.request.fixture, angle: order.request.angle,
      connector: order.basis.connector, reference: order.request.reference,
      referenceGeneration: this.#referenceGeneration(order, order.request.reference),
      basisRevision: order.basis.revision,
    });
    const byKhz = new Map();
    for (const batch of order.batches) {
      if (!batch.validity?.valid || !batch.assembly) continue;
      const key = assemblyKey(batch.assembly);
      if (key !== currentKey) continue; // 不同夹具/角度/参考代次永不互相补点
      for (const r of batch.readings) {
        if (segmentKhz && !segmentKhz.includes(r.khz)) continue;
        if (!byKhz.has(r.khz)) byKhz.set(r.khz, []);
        byKhz.get(r.khz).push(r);
      }
    }
    for (const khz of order.frequencies_khz) {
      if (segmentKhz && !segmentKhz.includes(khz) && order.points[khz]) continue;
      const pointBasis = order.basis.points[khz] ?? {};
      const result = evaluatePoint(
        { khz, limit_cdb: pointBasis.limit_cdb ?? order.basis.limits_cdbuv?.[khz],
          background: pointBasis.background ?? order.basis.backgrounds?.[khz] ?? null,
          uncertainty_cdb: pointBasis.uncertainty_cdb ?? order.basis.uncertainty_cdb ?? null,
          min_floor_margin_cdb: order.basis.min_floor_margin_cdb ?? 0 },
        byKhz.get(khz) ?? [],
      );
      order.points[khz] = result;
    }
    order.decision = summarizeDecision(order.points, order.groups);
    return order.decision;
  }

  // ---------- 旧接收机原始扫频导入 ----------
  async measureLegacy(id, body = {}) {
    const order = this.getOrder(id);
    if (!this.receiver) throw new HttpError(503, 'no-receiver', '工位未配置接收机端口');
    const operation = body.operation || `legacy-${slug(order.id)}-${order.batches.filter(b => b.kind === 'legacy').length + 1}`;
    const attenuation = [0, 10, 20].includes(Number(body.attenuation)) ? Number(body.attenuation) : 10;
    const started = await this.receiver.startLegacy({ operation, attenuation });
    // 首次 start 可能静默断线；withBoot 已回查重试；再确认扫描入队。
    let scan = await this.receiver.findScan(operation);
    if (!scan) throw new HttpError(502, 'legacy-not-queued', '旧机未找到该 start 操作', { started });
    const completed = await this.receiver.complete({ operation, at_ms: Number(body.at_ms ?? Date.now()) });
    const response = completed.response;
    if (!response?.sample) throw new HttpError(502, 'legacy-complete-failed', '旧机 complete 未返回 raw-sweep 字节', { response });
    const bytes = Buffer.from(response.sample, 'base64');
    const parsed = parseSweep(bytes);
    const ctx = body.context ?? order.legacy ?? {};
    const batch = {
      id: `B-${String(++this.state.seq.batch).padStart(3, '0')}`,
      kind: 'legacy-raw',
      operation,
      created_wall: Date.now(),
      completed_at_ms: response.completed ?? null,
      bytes_sha256: createHash('sha256').update(bytes).digest('hex'),
      frame_count: parsed.frames.length,
      parse_errors: parsed.errors,
      frames: parsed.frames,
      context: {
        case_id: ctx.case_id ?? order.case_id,
        basis_revision: ctx.basis_revision ?? 'legacy-basis',
        point_table_khz: ctx.point_table_khz ?? order.frequencies_khz,
        room: ctx.room ?? order.room, fixture: ctx.fixture ?? order.request.fixture,
        angle: Number(ctx.angle ?? order.request.angle), connector: ctx.connector ?? null,
        session_proof: ctx.session_proof ?? null,
      },
      // 旧程批次属于它自己的旧装配键（旧房间/夹具/底噪版次），永不并入当前委托的点决策。
      assembly: {
        room: ctx.room ?? order.room, fixture: ctx.fixture ?? order.request.fixture,
        angle: Number(ctx.angle ?? order.request.angle), connector: ctx.connector ?? null,
        reference: null, referenceGeneration: 'legacy-contract',
        basisRevision: ctx.basis_revision ?? 'legacy-basis',
      },
      readings: parsed.frames.map(f => ({
        khz: f.khz, cdb: f.cdb, peak_at_ms: f.local_ms, device_local_ms: f.local_ms,
        source: 'legacy-frame', overload: f.overload, background: f.background,
        session: f.session, attenuation: f.attenuation, segmentFirst: f.segmentFirst,
        batch_id: null,
      })),
    };
    for (const r of batch.readings) r.batch_id = batch.id;
    batch.validity = { valid: parsed.valid, reasons: parsed.valid ? [] : parsed.errors,
      old_terminal_valid: parsed.valid };
    order.batches.push(batch);
    this.#assessLegacyBatch(order, batch);
    this.audit({ type: 'legacy-import', order: id, batch: batch.id, frames: batch.frame_count, sha: batch.bytes_sha256 });
    this.save();
    return { batch: this.publicBatch(batch), legacy_assessment: batch.legacy_assessment };
  }

  #assessLegacyBatch(order, batch) {
    const ctx = batch.context;
    const proof = ctx.session_proof ?? {};
    const table = ctx.point_table_khz.map(Number);
    const sampleFrames = batch.frames.filter(f => !f.background);
    const bgFrames = batch.frames.filter(f => f.background);
    const observed = [...new Set(batch.frames.map(f => f.khz))].sort((a, b) => a - b);
    const missing = table.filter(k => !batch.frames.some(f => f.khz === k));
    const saturated = table.filter(k => sampleFrames.some(f => f.khz === k && f.overload));

    // 每个频点按“会话/衰减档/接头”分别与同会话底噪对齐评估，再取最强结论；
    // 底噪帧（位0）绝不充当样值候选，不同会话/版次的读数不互相补点。
    const rank = { [DISPOSITION.RELEASABLE]: 3, [DISPOSITION.PARTIAL]: 2, [DISPOSITION.REDWELL]: 1, [DISPOSITION.REJECT]: 0 };
    const points = {};
    const sessionResults = {};
    for (const khz of table) {
      const frames = sampleFrames.filter(f => f.khz === khz);
      sessionResults[khz] = [];
      let chosen = null;
      for (const f of frames) {
        const sp = proof[f.session] ?? {};
        const sameBg = bgFrames.find(b => b.khz === khz && b.session === f.session);
        const bg = sameBg ? {
          cdb: sameBg.cdb, attenuation: sameBg.attenuation,
          connector: proof[sameBg.session]?.connector ?? ctx.connector,
          angle: proof[sameBg.session]?.angle ?? ctx.angle,
          revision: proof[sameBg.session]?.background_revision ?? ctx.basis_revision,
          drift_cdb: proof[sameBg.session]?.drift_cdb ?? null,
        } : null; // 换档/换线后没有同会话同频底噪电平：不得借用旧版次底噪数值
        const reading = {
          khz, cdb: f.cdb, peak_at_ms: f.local_ms, batch_id: batch.id, overload: f.overload,
          attenuation: f.attenuation, angle: sp.angle ?? ctx.angle,
          connector: sp.connector ?? ctx.connector,
          basisRevision: sp.background_revision ?? ctx.basis_revision,
        };
        const result = evaluatePoint(
          { khz, limit_cdb: sp.limit_cdb ?? null, background: bg,
            uncertainty_cdb: sp.uncertainty_cdb ?? null, min_floor_margin_cdb: 0 },
          [reading],
        );
        sessionResults[khz].push({ session: f.session, attenuation: f.attenuation, result });
        if (!chosen || (rank[result.disposition] ?? -1) > (rank[chosen.disposition] ?? -1)) chosen = result;
      }
      if (!frames.length) {
        chosen = evaluatePoint({ khz, limit_cdb: null, background: null, uncertainty_cdb: null }, []);
      }
      points[khz] = chosen;
    }

    // 旧终端位图只收录：原表内、与对应底噪版次对齐后保守合格的点（本例为 session7 的 22400/22500）。
    const provable = table.filter(k => points[k]?.disposition === DISPOSITION.RELEASABLE);
    const report = buildLegacyPass({
      case_id: ctx.case_id, fixture: ctx.fixture, basis_revision: ctx.basis_revision,
      point_table_khz: table, passed_khz: provable,
    });
    const check = validateLegacyPass(report, { basisRevision: ctx.basis_revision, fixture: ctx.fixture, pointTableKhz: table });
    batch.legacy_assessment = {
      observed_khz: observed, missing_khz: missing, saturated_khz: saturated,
      point_results: points, session_results: sessionResults, provable_khz: provable,
      bitmap: { coverage: report.coverage, points: report.points, covered_khz: report.covered_khz },
      report, validation: check,
      old_terminal_note: '旧签放台只接受该原始点表与对应底噪版次；其他摆位/版次的扫点不得补入此位图',
    };
    return batch.legacy_assessment;
  }

  async runLegacyInspection(id, { batch_id = null } = {}) {
    const order = this.getOrder(id);
    const batch = batch_id ? order.batches.find(b => b.id === batch_id)
      : [...order.batches].reverse().find(b => b.kind === 'legacy-raw');
    if (!batch?.legacy_assessment?.report) throw new HttpError(409, 'no-legacy-report', '还没有旧程位图报告');
    const file = join(this.dataDir, `legacy-pass-${batch.id}.json`);
    writeFileSync(file, JSON.stringify(batch.legacy_assessment.report, null, 2));
    const result = await runProcess(process.execPath, [INSPECTION, file]);
    if (result.status !== 0) throw new HttpError(502, 'inspection-failed', '旧签放台读取失败', { stderr: result.stderr, stdout: result.stdout });
    const terminal = JSON.parse(result.stdout.trim().split('\n').pop());
    batch.legacy_assessment.inspection = terminal;
    this.save();
    return { file, terminal, report: batch.legacy_assessment.report };
  }

  // ---------- 复测三情形 ----------
  async retest(id, spec = {}) {
    const order = this.getOrder(id);
    if (!this.receiver) throw new HttpError(503, 'no-receiver', '工位未配置接收机端口');
    const kind = spec.kind;
    const primary = order.proposals.find(p => p.kind === 'dwell' && p.relation !== 'correction')
      ?? order.proposals[0];
    if (!primary) throw new HttpError(409, 'no-primary', '原委托还没有下发过驻留，无法复测');

    let request;
    let relation;
    if (kind === 'replay-original') {
      request = { ...primary.request, at_ms: spec.at_ms ?? primary.request.at_ms + 10000,
                  hold_ms: spec.hold_ms ?? primary.request.hold_ms };
      relation = 'replay';
    } else if (kind === 'new-fixture') {
      if (!spec.fixture || ![0, 45, 90, 135].includes(Number(spec.angle))) {
        throw new HttpError(422, 'bad-new-fixture', '新夹具复测必须给实际 fixture 与合法 angle');
      }
      request = { ...primary.request, fixture: spec.fixture, angle: Number(spec.angle),
        at_ms: spec.at_ms ?? primary.request.at_ms + 20000, hold_ms: spec.hold_ms ?? primary.request.hold_ms };
      relation = 'new-assembly';
      if (spec.mechanical) order.gates.readbacks.push({ seq: ++this.state.seq.readback, kind: 'mechanical-adoption', ...spec.mechanical });
    } else if (kind === 'wrong-reference') {
      if (!spec.reference) throw new HttpError(422, 'bad-reference', '错代参考复测必须给 reference 标识');
      request = { ...primary.request, reference: spec.reference,
        at_ms: spec.at_ms ?? primary.request.at_ms + 30000, hold_ms: spec.hold_ms ?? primary.request.hold_ms };
      relation = 'wrong-generation';
      // 显式登记一个不在当次有效清单内的代次，便于权威层解释。
      if (spec.reference_generation) {
        order.accepted_references.push({ id: spec.reference, generation: spec.reference_generation,
          valid_from_ms: spec.valid_from_ms ?? null, valid_until_ms: spec.valid_until_ms ?? null,
          // 标记为历史/回放代次：即使时间窗看似覆盖也不得当作当前有效身份
          superseded: true });
      }
    } else {
      throw new HttpError(422, 'bad-retest-kind', 'retest.kind 必须是 replay-original/new-fixture/wrong-reference');
    }

    const proposal = {
      id: `P-${String(++this.state.seq.proposal).padStart(3, '0')}`,
      operation: `rt-${slug(order.id)}-${kind}-${this.state.seq.proposal}`,
      kind: 'dwell', request, status: 'queued', attempts: 0,
      device_generation: this.receiver.generation, relation,
      created_at_wall: Date.now(), attempts_log: [],
    };
    order.proposals.push(proposal);
    const sent = await this.receiver.dwell({ operation: proposal.operation, ...request });
    proposal.attempts_log.push({ at_wall: Date.now(), result: sent.response ?? null });
    if (!sent.response?.operation) {
      const scan = await this.receiver.findScan(proposal.operation);
      if (scan) sent.response = scan; else throw new HttpError(502, 'retest-dispatch-unknown', '复测下发无回包且回查无记录');
    }
    proposal.status = 'adopted';
    proposal.hardware = sent.response;
    const completeAt = Number(spec.complete_at_ms ?? (request.at_ms + request.hold_ms));
    const done = await this.receiver.complete({ operation: proposal.operation, at_ms: completeAt });
    if (done.response?.status === 'still-running') {
      // 按设备给的 due 再探一次（现场时钟探测）。
      const retry = await this.receiver.complete({ operation: proposal.operation, at_ms: done.response.due });
      done.response = retry.response;
    }
    if (!done.response?.samples) throw new HttpError(502, 'retest-complete-failed', '复测完成缺少采样片', { response: done.response });
    const batch = this.#ingestDwellSamples(order, proposal, done.response);
    // 错代参考即使设备照常采样，权威判定也无效，且不进入当前点决策。
    if (kind === 'wrong-reference' && spec.invalidate !== false) {
      batch.validity = { valid: false,
        reasons: [...batch.validity.reasons, `错代/超期参考 ${request.reference}：新机接受了驻留并产出采样，但报告代次不被当次委托承认`],
        old_terminal_valid: false };
    }
    this.#evaluateOrder(order);
    this.audit({ type: 'retest', order: id, kind, batch: batch.id, valid: batch.validity.valid, reasons: batch.validity.reasons });
    this.save();
    return { kind, batch: this.publicBatch(batch), validity: batch.validity,
             report_validity: this.reportValidity(order.id) };
  }

  reportValidity(id) {
    const order = this.getOrder(id);
    return {
      order: id,
      batches: order.batches.map(b => ({
        batch_id: b.id, kind: b.kind, relation: b.relation ?? 'primary',
        assembly: b.assembly, valid: b.validity?.valid ?? false,
        reasons: b.validity?.reasons ?? [], old_terminal_valid: b.validity?.old_terminal_valid ?? false,
        completed_at_ms: b.completed_at_ms,
      })),
      note: '旧端只能解释与其原始点表、底噪版次、夹具/角度一致的批次；错代参考批次仍可查询但不作为有效报告',
    };
  }

  // ---------- 局部更正 ----------
  async correct(id, body = {}) {
    const order = this.getOrder(id);
    const segment = Array.isArray(body.segment_khz) ? body.segment_khz.map(Number).sort((a, b) => a - b) : [];
    if (segment.length < 1 || segment.some(k => !order.frequencies_khz.includes(k))) {
      throw new HttpError(422, 'bad-segment', '更正段必须是本次委托原始点表的子集');
    }
    if (!body.evidence || !body.evidence.unpack || !body.evidence.tray || !body.evidence.mechanical) {
      throw new HttpError(422, 'correction-evidence', '局部更正必须附实际开箱退回证据、定位托盘/架位与机械回读');
    }
    const correction = {
      id: `COR-${String(++this.state.seq.correction).padStart(3, '0')}`,
      segment_khz: segment,
      evidence: body.evidence,
      reason: body.reason ?? 'external-partial-return',
      opened_at_wall: Date.now(),
      status: 'opened',
    };
    order.corrections.push(correction);
    order.audit.push({ at_wall: Date.now(), kind: 'correction-opened', correction: correction.id, segment, evidence: body.evidence });

    // 更正段若带来新的参考交付见证（新起终点/代次），按同一参考身份 upsert 生效段；
    // 已入库旧批次的有效性不受影响（判定结果已固化在批次上）。
    if (body.reference_witness) {
      const w = body.reference_witness;
      const entry = { id: w.id ?? order.request.reference, generation: w.generation ?? 'correction',
        valid_from_ms: w.valid_from_ms ?? null, valid_until_ms: w.valid_until_ms ?? null };
      const idx = order.accepted_references.findIndex(r => r.id === entry.id);
      if (idx >= 0) order.accepted_references[idx] = entry;
      else order.accepted_references.push(entry);
    }

    // 更正驻留只覆盖被更正小段（网格必须落在原网格上）。
    const step = order.request.step_khz;
    const first = segment[0];
    const points = segment.length;
    const request = {
      ...order.request,
      first_khz: first, step_khz: step, points,
      at_ms: Number(body.at_ms ?? (order.request.at_ms + 60000)),
      hold_ms: Number(body.hold_ms ?? Math.max(points * 5, 120)),
      fixture: body.fixture ?? order.request.fixture,
      angle: Number(body.angle ?? order.request.angle),
      reference: body.reference ?? order.request.reference,
    };
    if (request.hold_ms < points * 5) throw new HttpError(422, 'bad-hold', '更正驻留每点至少 5ms');
    const proposal = {
      id: `P-${String(++this.state.seq.proposal).padStart(3, '0')}`,
      operation: `cor-${slug(order.id)}-${correction.id}-${this.state.seq.proposal}`,
      kind: 'dwell', request, status: 'queued', attempts: 0,
      device_generation: this.receiver?.generation ?? 0, relation: 'correction',
      correction_id: correction.id, created_at_wall: Date.now(), attempts_log: [],
    };
    order.proposals.push(proposal);
    if (this.receiver) {
      const sent = await this.receiver.dwell({ operation: proposal.operation, ...request });
      proposal.attempts_log.push({ at_wall: Date.now(), result: sent.response ?? null });
      if (sent.response?.operation) proposal.status = 'adopted';
      const completeAt = Number(body.complete_at_ms ?? (request.at_ms + request.hold_ms));
      const done = await this.receiver.complete({ operation: proposal.operation, at_ms: completeAt });
      if (done.response?.status === 'still-running') {
        const retry = await this.receiver.complete({ operation: proposal.operation, at_ms: done.response.due });
        done.response = retry.response;
      }
      if (done.response?.samples) {
        const batch = this.#ingestDwellSamples(order, proposal, done.response);
        batch.correction_id = correction.id;
        correction.batch_id = batch.id;
        correction.completed_at_ms = batch.completed_at_ms;
      }
    }
    // 只重算被更正小段；旧点结果与旧批次保持不可变。
    this.#evaluateOrder(order, segment);
    correction.status = 'reevaluated';
    correction.point_results = segment.map(k => order.points[k]);
    order.audit.push({ at_wall: Date.now(), kind: 'correction-reevaluated', correction: correction.id, segment });
    this.audit({ type: 'correction', order: id, correction: correction.id, segment });
    this.save();
    return { correction, decision: order.decision, points: segment.map(k => order.points[k]) };
  }

  // ---------- 签放与外库扫码端 ----------
  async release(id, body = {}) {
    const order = this.getOrder(id);
    if (!this.lockerUrl) throw new HttpError(503, 'no-locker', '工位未配置外库扫码端 URL');
    this.#evaluateOrder(order);
    const scope = (body.scope_khz ?? order.decision.releasable_khz).map(Number).sort((a, b) => a - b);
    const bad = scope.filter(k => order.points[k]?.disposition !== DISPOSITION.RELEASABLE);
    if (bad.length) {
      throw new HttpError(409, 'scope-not-releasable', `放行范围含未达终检条件的频点：${bad.join(',')}`,
        { points: bad.map(k => order.points[k]) });
    }
    if (!scope.length) throw new HttpError(409, 'empty-scope', '没有可放行频点');
    const completed = body.completed_at_ms ?? order.batches.filter(b => b.kind === 'dwell-live' && b.validity?.valid)
      .map(b => b.completed_at_ms).filter(Number.isFinite).sort((a, b) => b - a)[0] ?? Date.now();
    const packedAt = Number(body.packed_at ?? completed);
    if (packedAt < completed) throw new HttpError(422, 'bad-packed-time', '封箱时间不能早于扫描实际完成时刻');
    const ticketId = body.ticket_id || `rel-${slug(order.id)}-${String(++this.state.seq.release).padStart(2, '0')}`;
    if (!/^[a-z0-9-]{3,32}$/.test(ticketId)) throw new HttpError(422, 'bad-ticket-id', '签发号需匹配 [a-z0-9-]{3,32} 且全小写');
    const ticket = {
      id: ticketId,
      scope,
      completed,
      packed_at: packedAt,
      reference: body.reference ?? order.request.reference,
      case_id: order.case_id,
      fixture: order.request.fixture,
      basis_revision: order.basis.revision,
      edition: body.edition ?? `${order.basis.revision}-r${order.releases.length + 1}`,
    };
    const res = await fetch(`${this.lockerUrl}/received`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ticket),
    });
    const stored = await res.json().catch(() => null);
    if (!res.ok) throw new HttpError(502, 'locker-rejected', `外库扫码端拒绝票 ${ticketId}：HTTP ${res.status}`, { stored });
    const release = {
      id: ticketId, ticket, locker_intake_at: stored?.at ?? null, locker_image: stored?.image ?? null,
      posted_at_wall: Date.now(), status: 'accepted-by-scan-end',
      correction_id: body.correction_id ?? null,
    };
    order.releases.push(release);
    this.state.releases[ticketId] = release;
    this.audit({ type: 'release', order: id, ticket: ticketId, scope, locker_at: release.locker_intake_at });
    this.save();
    return { release, locker: stored };
  }

  async receipts(id) {
    const order = this.getOrder(id);
    const out = [];
    for (const rel of order.releases) {
      const res = await fetch(`${this.lockerUrl}/received/${encodeURIComponent(rel.id)}`);
      const json = await res.json().catch(() => null);
      out.push({ release_id: rel.id, status: res.status, scan_end_record: json });
    }
    return { order: id, receipts: out };
  }

  // ---------- 路径决策 ----------
  decidePlanning(body = {}) {
    const plan = this.getPlan();
    const { decision, path } = decidePath(plan, body.path ?? 'A-full', { operator: body.operator ?? 'operator', at_ms: body.at_ms ?? null });
    this.state.plan_decision = decision;
    this.audit({ type: 'planning-decision', path: decision.path, operator: decision.decided_by });
    this.save();
    return { decision, path_summary: { id: path.id, feasible: path.feasible, satisfies_loading: path.satisfies_loading,
      infeasible_reason: path.infeasible_reason, remaining: path.remaining_commitments } };
  }

  // ---------- 签件核查（旧保管客户端同契约） ----------
  async checkAuthority(body = {}) {
    const { who, file, public_key: publicKey, now_ms: now } = body;
    if (!who || !file || !publicKey || !Number.isSafeInteger(Number(now))) {
      throw new HttpError(422, 'bad-authority-check', '需要 who/file/public_key/now_ms');
    }
    // 优先用随仓库交付的 checkout-proof.mjs 原接口跑一遍（它会验签+核原件+时间窗+收件人）。
    const result = await runProcess(process.execPath, [CHECKOUT, who, file, publicKey, String(now)]);
    let terminal = null;
    if (result.status === 0) {
      try { terminal = JSON.parse(result.stdout.trim().split('\n').pop()); } catch {}
    }
    let library = null;
    try {
      const verified = verifySignedFile(file, publicKey);
      const dir = join(file, '..');
      const originals = verifyOriginals(verified.statement, dir);
      library = { signature_ok: verified.signatureOk, statement: verified.statement, originals };
    } catch (error) {
      library = { error: error.message };
    }
    return { exit_status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim(), terminal, library };
  }

  // ---------- 视图 ----------
  publicOrder(order) {
    return {
      id: order.id, sample: order.sample, case_id: order.case_id, room: order.room, status: order.status,
      frequencies_khz: order.frequencies_khz, request: order.request, basis: order.basis,
      gates: order.gates, decision: order.decision,
      proposals: order.proposals.map(p => this.publicProposal(p)),
      batches: order.batches.map(b => this.publicBatch(b)),
      points: order.points,
      corrections: order.corrections,
      releases: order.releases.map(r => ({ id: r.id, scope: r.ticket.scope, packed_at: r.ticket.packed_at,
        completed: r.ticket.completed, reference: r.ticket.reference, locker_intake_at: r.locker_intake_at, status: r.status })),
      legacy: order.legacy,
      audit_tail: order.audit.slice(-30),
    };
  }

  publicProposal(p) {
    return { id: p.id, operation: p.operation, kind: p.kind, relation: p.relation ?? null,
      correction_id: p.correction_id ?? null, status: p.status, attempts: p.attempts,
      device_generation: p.device_generation ?? null, created_at_wall: p.created_at_wall,
      adopted_at_wall: p.adopted_at_wall ?? null, due: p.hardware?.due ?? null,
      hardware_summary: p.hardware ? { operation: p.hardware.operation, state: p.hardware.state,
        first_khz: p.hardware.first_kHz ?? p.hardware.first_khz,
        step_khz: p.hardware.step_kHz ?? p.hardware.step_khz, points: p.hardware.points,
        angle: p.hardware.angle, fixture: p.hardware.fixture, reference: p.hardware.reference,
        attenuation: p.hardware.attenuation } : null };
  }

  publicBatch(b) {
    return { id: b.id, kind: b.kind, relation: b.relation ?? 'primary', operation: b.operation,
      created_wall: b.created_wall, completed_at_ms: b.completed_at_ms, assembly: b.assembly,
      validity: b.validity, readings: b.readings, frame_count: b.frame_count ?? undefined,
      parse_errors: b.parse_errors ?? undefined, bytes_sha256: b.bytes_sha256 ?? undefined,
      legacy_assessment: b.legacy_assessment ? {
        observed_khz: b.legacy_assessment.observed_khz, missing_khz: b.legacy_assessment.missing_khz,
        saturated_khz: b.legacy_assessment.saturated_khz, provable_khz: b.legacy_assessment.provable_khz,
        bitmap: b.legacy_assessment.bitmap, validation: b.legacy_assessment.validation,
        inspection: b.legacy_assessment.inspection ?? null,
      } : undefined };
  }
}

function normalizeBasis(basis, freqs) {
  const b = basis ?? {};
  const points = {};
  if (Array.isArray(b.limit_cdbuv)) freqs.forEach((khz, i) => { points[khz] = { limit_cdb: b.limit_cdbuv[i] }; });
  if (Array.isArray(b.background_cdbuv)) {
    const revisions = Array.isArray(b.background_revision) ? b.background_revision : null;
    freqs.forEach((khz, i) => {
      points[khz] ??= {};
      points[khz].background = {
        cdb: b.background_cdbuv[i],
        revision: typeof b.background_revision === 'string' ? b.background_revision
          : (revisions?.[i] ?? b.background_revision ?? 'basis'),
        attenuation: b.background_attenuation ?? null,
        connector: b.connector ?? null,
        angle: b.background_angle ?? null,
        drift_cdb: b.background_drift_cdb ?? null,
      };
    });
  }
  for (const [khz, p] of Object.entries(b.points ?? {})) points[Number(khz)] = { ...(points[Number(khz)] ?? {}), ...p };
  return {
    revision: b.revision ?? b.background_revision ?? 'commission-basis',
    connector: b.connector ?? null,
    uncertainty_cdb: b.uncertainty_cdb ?? null,
    background_drift_cdb: b.background_drift_cdb ?? null,
    min_floor_margin_cdb: b.min_floor_margin_cdb ?? 0,
    limits_cdbuv: b.limits_cdbuv ?? null,
    backgrounds: b.backgrounds ?? null,
    points,
  };
}

function defaultGroups(freqs) {
  if (freqs.length === 4) {
    const mid = freqs[Math.floor(freqs.length / 2)];
    return [
      { name: 'first-half', khz: freqs.slice(0, 2), process_use: 'narrow-first-inspection' },
      { name: 'second-half', khz: freqs.slice(2), process_use: 'wide-band-signoff' },
    ];
  }
  return [{ name: 'band', khz: freqs, process_use: 'full-commission' }];
}

function runProcess(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', e => resolve({ status: 127, stdout, stderr: stderr + e.message }));
    child.on('close', code => resolve({ status: code ?? 0, stdout, stderr }));
  });
}
