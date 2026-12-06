import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pass = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.equal(pass.schema, 'local-emc-3');
assert.match(pass.coverage, /^[0-9a-f]+$/);
assert.ok(typeof pass.case_id === 'string' && pass.case_id && pass.fixture && pass.basis_revision);
assert.ok(Number.isInteger(pass.points) && pass.points > 0 && pass.points <= 128);
const bits = BigInt('0x' + pass.coverage);
assert.ok(bits >> BigInt(pass.points) === 0n);
console.log(JSON.stringify({ case_id: pass.case_id, covered: bits.toString(2).replaceAll('0', '').length,
                             fixture: pass.fixture, baseline: pass.basis_revision }));
