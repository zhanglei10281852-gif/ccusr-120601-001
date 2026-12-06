import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const [who, file, publicKeyFile, nowText] = process.argv.slice(2);
const now = Number(nowText);
assert.ok(Number.isSafeInteger(now));
const full = JSON.parse(readFileSync(file,'utf8'));
const bytes = Buffer.from(full.message,'base64');
assert.ok(verify(null,bytes,createPublicKey(readFileSync(publicKeyFile)),Buffer.from(full.signature,'base64')),
          '签件确认证据不一致');
const statement = JSON.parse(bytes);
assert.equal(statement.recipient,who,'当地箱位不符');
assert.ok(statement.start_ms <= now && now < statement.until_ms,'此站收到的当前授权已过期或未生效');
assert.ok(statement.granted_khz.length && !statement.granted_khz.some(khz => !Number.isInteger(khz)));
for (const asset of statement.originals) {
  assert.equal(basename(asset.name),asset.name,'证据必须是箱内独立来件');
  const original = readFileSync(join(dirname(file),asset.name));
  assert.equal(asset.bytes,original.length);
  assert.equal(asset.sha256,createHash('sha256').update(original).digest('hex'));
}
console.log(JSON.stringify({recipient:who,box:statement.box,granted_khz:statement.granted_khz,
                            edition:statement.edition,originals:statement.originals.map(item=>item.name)}));
