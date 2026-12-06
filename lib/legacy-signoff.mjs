// 旧签放台（inspection.mjs / local-emc-3）的原始频点位图适配。
// 位图位按低频到高频顺序，右侧二进制最低位（bit0）对应第一频点。
// 旧终端只认“原始点表 + 对应的底噪版次”，新工位不得用别的版次/别的摆位拼位图。

export const SCHEMA = 'local-emc-3';

export function buildLegacyPass({ case_id, fixture, basis_revision, point_table_khz, passed_khz, points }) {
  if (!Array.isArray(point_table_khz) || !point_table_khz.length) {
    throw new Error('原始频点表不能为空');
  }
  const table = point_table_khz.map(Number);
  const passed = new Set((passed_khz ?? []).map(Number));
  let coverage = 0n;
  const coveredKhz = [];
  table.forEach((khz, i) => {
    if (passed.has(khz)) {
      coverage |= 1n << BigInt(i);
      coveredKhz.push(khz);
    }
  });
  return {
    schema: SCHEMA,
    case_id: String(case_id),
    fixture: String(fixture),
    basis_revision: String(basis_revision),
    coverage: coverage.toString(16),
    points: Number.isInteger(points) ? points : table.length,
    // 工位侧附加的可解释字段；inspection.mjs 只读取它认识的字段，多余字段不影响。
    point_table_khz: table,
    covered_khz: coveredKhz,
  };
}

export function coverageBits(report) {
  return BigInt('0x' + String(report.coverage));
}

// 按原始点表把位图展开为实际频点；位图中超出点表的位视为非法。
export function decodeBitmap(report, pointTableKhz) {
  const bits = coverageBits(report);
  const table = pointTableKhz.map(Number);
  if (bits >> BigInt(table.length) !== 0n) {
    throw new Error('位图包含原始点表之外的频点位');
  }
  const khz = [];
  for (let i = 0; i < table.length; i += 1) {
    if ((bits >> BigInt(i)) & 1n) khz.push(table[i]);
  }
  return khz;
}

// 新工位在把报告交给旧终端前的本地核查：案号、夹具、底噪版次、位图与原表一致。
export function validateLegacyPass(report, expected) {
  const problems = [];
  if (report?.schema !== SCHEMA) problems.push(`schema 必须是 ${SCHEMA}`);
  if (typeof report?.case_id !== 'string' || !report.case_id) problems.push('缺少 case_id');
  if (!report?.fixture) problems.push('缺少 fixture');
  if (!report?.basis_revision) problems.push('缺少 basis_revision');
  if (expected?.basisRevision && report.basis_revision !== expected.basisRevision) {
    problems.push(`底噪版次不符：报告 ${report.basis_revision} ≠ 委托 ${expected.basisRevision}`);
  }
  if (expected?.fixture && report.fixture !== expected.fixture) {
    problems.push(`夹具不符：报告 ${report.fixture} ≠ 委托 ${expected.fixture}`);
  }
  if (Array.isArray(expected?.pointTableKhz)) {
    try {
      const covered = decodeBitmap(report, expected.pointTableKhz);
      if (expected.requiredCoveredKhz) {
        for (const khz of expected.requiredCoveredKhz.map(Number)) {
          if (!covered.includes(khz)) problems.push(`原始点 ${khz} 未在位图中覆盖`);
        }
      }
      return { ok: problems.length === 0, covered_khz: covered, problems };
    } catch (error) {
      problems.push(error.message);
    }
  }
  return { ok: problems.length === 0, covered_khz: [], problems };
}
