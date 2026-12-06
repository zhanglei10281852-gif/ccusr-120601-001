// 联调测试公用：启动仓库自带的设备/服务进程，读取首行端口；分配可复用固定端口。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));

export function nodeArgs(script, ...args) {
  return [process.execPath, [join(ROOT, script), ...args]];
}

// 启动一个首行打印端口的子进程，返回端口与句柄。
export async function startPortProcess(t, script, args = [], { env } = {}) {
  const child = spawn(process.execPath, [join(ROOT, script), ...args], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  if (t) t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const [chunk] = await once(child.stdout, 'data');
  const port = Number(chunk.toString().trim().split(/\s+/)[0]);
  if (!Number.isInteger(port) || port <= 0) {
    child.kill('SIGKILL');
    throw new Error(`${script} 未打印端口：${chunk?.toString()} stderr=${stderr}`);
  }
  return { port, child, stderr: () => stderr };
}

// 像 baseline 那样的通用 start（test 上下文）。
export async function startService(t, args) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'], cwd: ROOT });
  t.after(() => { try { child.kill(); } catch {} });
  const [chunk] = await once(child.stdout, 'data');
  return Number(chunk.toString().trim());
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

export async function tempDir(prefix = 'emc-ws-') {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeDir(dir) {
  await rm(dir, { recursive: true, force: true });
}

export function httpJson(url, options = {}) {
  return fetch(url, options);
}

export async function postJson(url, body, options = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
    body: JSON.stringify(body),
  });
  let json = null;
  const text = await res.text();
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json, res };
}

export async function getJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

// 直接对 TCP JSON 行设备发一条命令（与 baseline command 相同语义）。
export { jsonLine } from './device-client.mjs';
