// 周转柜分片落盘证据的本地装配与完整性判定。
// 两个柜各自只能用自己实际收到的字节工作；禁止把两个版次的分片拼成一份“已接过”的包。
import { createHash, verify, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, basename } from 'node:path';

export const sha256 = buf => createHash('sha256').update(buf).digest('hex');

// spool.mjs 的记录行：{station,contentID,offset,total,chunkID,bytes(base64)}
export function indexFragments(rows) {
  const byOffset = new Map();
  const problems = [];
  for (const row of rows) {
    let chunk;
    try { chunk = Buffer.from(row.bytes, 'base64'); } catch { problems.push(`offset=${row.offset} base64 损坏`); continue; }
    if (sha256(chunk) !== row.chunkID) problems.push(`offset=${row.offset} 分片摘要不符`);
    if (row.offset + chunk.length > row.total) problems.push(`offset=${row.offset} 分片越过 total`);
    const key = Number(row.offset);
    if (byOffset.has(key)) {
      const old = byOffset.get(key);
      if (old.chunkID !== row.chunkID) problems.push(`offset=${key} 存在不同版次的旧片，不能互相覆盖`);
    }
    byOffset.set(key, { offset: key, total: Number(row.total), chunkID: row.chunkID, bytes: chunk });
  }
  return { byOffset, problems };
}

// 装配某 contentID 的全部片段；返回缺段区间与是否完整（摘要必须等于 contentID）。
export function assembleContent(rows, contentID) {
  const mine = rows.filter(r => r.contentID === contentID);
  const { byOffset, problems } = indexFragments(mine);
  const total = mine.length ? Number(mine[0].total) : 0;
  const stations = [...new Set(mine.map(r => r.station))];
  if (!total) return { contentID, complete: false, bytes: null, missing: [[0, 0]], problems: ['该柜没有此对象的任何分片'], stations };

  const pieces = [...byOffset.values()].sort((a, b) => a.offset - b.offset);
  const ranges = [];
  for (const p of pieces) ranges.push([p.offset, p.offset + p.bytes.length]);
  // 合并已覆盖区间
  const merged = [];
  for (const [s, e] of ranges) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  const missing = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) missing.push([cursor, s]);
    cursor = Math.max(cursor, e);
  }
  if (cursor < total) missing.push([cursor, total]);

  let bytes = null;
  let digestOk = false;
  if (missing.length === 0 && merged.length === 1 && merged[0][0] === 0 && merged[0][1] === total) {
    bytes = Buffer.concat(pieces.map(p => p.bytes));
    digestOk = sha256(bytes) === contentID;
    if (bytes.length !== total) problems.push('装配长度与 total 不符');
  }
  return {
    contentID, complete: missing.length === 0 && digestOk && problems.length === 0,
    bytes, sha256: bytes ? sha256(bytes) : null, total,
    covered_ranges: merged, missing_ranges: missing, problems, stations,
    fragment_count: pieces.length,
  };
}

// 跨柜合并的硬性拒绝：只允许同一 contentID（同一字节对象/版次）的分片。
export function assertNoEditionSplice(assemblies) {
  const ids = new Set(assemblies.map(a => a.contentID));
  if (ids.size > 1) {
    throw new Error('两个柜持有不同版次/不同 contentID 的分片，不能拼成一份签检包');
  }
  return true;
}

// 验签并解析 checkout-proof 风格的外壳文件（不依赖子进程，供工位服务复用）。
export function verifySignedFile(file, publicKeyFile) {
  const full = JSON.parse(readFileSync(file, 'utf8'));
  const messageBytes = Buffer.from(full.message, 'base64');
  const signature = Buffer.from(full.signature, 'base64');
  const key = createPublicKey(readFileSync(publicKeyFile));
  const signatureOk = verify(null, messageBytes, key, signature);
  const statement = JSON.parse(messageBytes.toString('utf8'));
  return { signatureOk, statement, messageBytes };
}

// 核查授权 statement 列出的原件是否在指定目录中真实到齐（字节数+sha256+纯文件名）。
export function verifyOriginals(statement, baseDir) {
  const results = [];
  const problems = [];
  for (const asset of statement.originals ?? []) {
    const name = asset.name;
    if (basename(name) !== name || name.includes('/') || name.includes('\\')) {
      problems.push(`原件名必须是箱内独立来件的纯文件名：${name}`);
      continue;
    }
    let bytes;
    try { bytes = readFileSync(join(baseDir, name)); } catch { problems.push(`缺原件 ${name}`); results.push({ name, present: false }); continue; }
    const digest = sha256(bytes);
    const ok = bytes.length === asset.bytes && digest === asset.sha256;
    if (!ok) problems.push(`原件 ${name} 字节/摘要不符（收到 ${bytes.length}/${digest.slice(0, 12)}…）`);
    results.push({ name, present: true, bytes: bytes.length, sha256: digest, ok });
  }
  return { ok: problems.length === 0, results, problems };
}

export function originalPath(baseDir, name) { return join(baseDir, name); }
