// Zero-dependency, isolated in-memory WASI runner for Blood 0.0.21 wasm32-wasip1 modules.
// Supplies only deterministic stdio, argv (optional), empty environ, and proc_exit.
// No ambient filesystem, network, clock, or randomness is exposed.

const MAX_STDIN_BYTES = 512 * 1024;
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_NOMEM = 48;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

class ExitSignal {
  constructor(code) {
    this.code = code;
  }
}

/**
 * Run a compiled WebAssembly.Module built with Blood `--target wasm32-wasip1`.
 * Creates a fresh isolated WebAssembly.Instance per invocation.
 *
 * @param {WebAssembly.Module} module
 * @param {string | Uint8Array} input
 * @param {string[]} [argv]
 * @param {{ maxStdinBytes?: number, maxStdoutBytes?: number }} [limits]
 * @returns {{ exitCode: number, stdout: string, stderr: string, json: any }}
 */
export function runBloodWasm(module, input, argv = ["tool"], limits = {}) {
  const maxStdin = limits.maxStdinBytes ?? MAX_STDIN_BYTES;
  const maxStdout = limits.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  const stdinBytes = typeof input === "string" ? encoder.encode(input) : input;
  if (!(stdinBytes instanceof Uint8Array)) {
    throw new TypeError("input must be a string or Uint8Array");
  }
  if (stdinBytes.length > maxStdin) {
    throw new RangeError(`stdin exceeds limit (${stdinBytes.length} > ${maxStdin})`);
  }

  const encodedArgs = argv.map((arg) => {
    const raw = encoder.encode(String(arg));
    const nul = new Uint8Array(raw.length + 1);
    nul.set(raw);
    return nul;
  });
  const totalArgBytes = encodedArgs.reduce((sum, b) => sum + b.length, 0);

  let readOffset = 0;
  let stdoutChunks = [];
  let stdoutLen = 0;
  let stderrChunks = [];
  let stderrLen = 0;
  let exitCode = 0;
  let instance = null;

  function memView() {
    return new DataView(instance.exports.memory.buffer);
  }

  function memBytes() {
    return new Uint8Array(instance.exports.memory.buffer);
  }

  function fdRead(fd, iovsPtr, iovsLen, nreadPtr) {
    if (fd !== 0) return ERRNO_BADF;
    const view = memView();
    const mem = memBytes();
    let total = 0;
    for (let i = 0; i < iovsLen; i++) {
      const ptr = view.getUint32(iovsPtr + i * 8, true);
      const len = view.getUint32(iovsPtr + i * 8 + 4, true);
      if (readOffset >= stdinBytes.length) break;
      const chunk = stdinBytes.subarray(readOffset, readOffset + len);
      mem.set(chunk, ptr);
      readOffset += chunk.length;
      total += chunk.length;
      if (chunk.length < len) break;
    }
    view.setUint32(nreadPtr, total, true);
    return ERRNO_SUCCESS;
  }

  function fdWrite(fd, iovsPtr, iovsLen, nwrittenPtr) {
    if (fd !== 1 && fd !== 2) return ERRNO_BADF;
    const view = memView();
    const mem = memBytes();
    let total = 0;
    for (let i = 0; i < iovsLen; i++) {
      const ptr = view.getUint32(iovsPtr + i * 8, true);
      const len = view.getUint32(iovsPtr + i * 8 + 4, true);
      if (len === 0) continue;
      if (fd === 1) {
        if (stdoutLen + len > maxStdout) return ERRNO_NOMEM;
        stdoutChunks.push(mem.slice(ptr, ptr + len));
        stdoutLen += len;
      } else {
        const keep = Math.min(len, Math.max(0, MAX_STDERR_BYTES - stderrLen));
        if (keep > 0) {
          stderrChunks.push(mem.slice(ptr, ptr + keep));
          stderrLen += keep;
        }
      }
      total += len;
    }
    view.setUint32(nwrittenPtr, total, true);
    return ERRNO_SUCCESS;
  }

  function argsSizesGet(argcPtr, argvBufSizePtr) {
    const view = memView();
    view.setUint32(argcPtr, encodedArgs.length, true);
    view.setUint32(argvBufSizePtr, totalArgBytes, true);
    return ERRNO_SUCCESS;
  }

  function argsGet(argvPtr, argvBufPtr) {
    const view = memView();
    const mem = memBytes();
    let bufOffset = argvBufPtr;
    for (let i = 0; i < encodedArgs.length; i++) {
      view.setUint32(argvPtr + i * 4, bufOffset, true);
      mem.set(encodedArgs[i], bufOffset);
      bufOffset += encodedArgs[i].length;
    }
    return ERRNO_SUCCESS;
  }

  function environSizesGet(countPtr, bufSizePtr) {
    const view = memView();
    view.setUint32(countPtr, 0, true);
    view.setUint32(bufSizePtr, 0, true);
    return ERRNO_SUCCESS;
  }

  function environGet() {
    return ERRNO_SUCCESS;
  }

  function procExit(code) {
    exitCode = code >>> 0;
    throw new ExitSignal(exitCode);
  }

  function fdClose() {
    return ERRNO_SUCCESS;
  }

  function fdSeek() {
    return ERRNO_BADF;
  }

  function fdFdstatGet(fd, statPtr) {
    if (fd !== 0 && fd !== 1 && fd !== 2) return ERRNO_BADF;
    const view = memView();
    // filetype = 2 (character_device), flags = 0, rights = 0
    view.setUint8(statPtr, 2);
    view.setUint16(statPtr + 2, 0, true);
    view.setBigUint64(statPtr + 8, 0n, true);
    view.setBigUint64(statPtr + 16, 0n, true);
    return ERRNO_SUCCESS;
  }

  const imports = {
    wasi_snapshot_preview1: {
      fd_read: fdRead,
      fd_write: fdWrite,
      fd_close: fdClose,
      fd_seek: fdSeek,
      fd_fdstat_get: fdFdstatGet,
      args_sizes_get: argsSizesGet,
      args_get: argsGet,
      environ_sizes_get: environSizesGet,
      environ_get: environGet,
      proc_exit: procExit,
    },
  };

  instance = new WebAssembly.Instance(module, imports);
  try {
    instance.exports._start();
  } catch (err) {
    if (!(err instanceof ExitSignal)) throw err;
  }

  const stdoutBuf = new Uint8Array(stdoutLen);
  let pos = 0;
  for (const chunk of stdoutChunks) {
    stdoutBuf.set(chunk, pos);
    pos += chunk.length;
  }
  const stderrBuf = new Uint8Array(stderrLen);
  pos = 0;
  for (const chunk of stderrChunks) {
    stderrBuf.set(chunk, pos);
    pos += chunk.length;
  }

  const stdout = stdoutLen ? decoder.decode(stdoutBuf) : "";
  const stderr = stderrLen ? new TextDecoder("utf-8", { fatal: false }).decode(stderrBuf) : "";
  let json = null;
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = null;
    }
  }
  return { exitCode, stdout, stderr, json };
}

/**
 * Convenience wrapper for single-JSON-line Blood tools (e.g. blood-planner).
 */
export function runBloodJson(module, payload, argv = ["tool"], limits = {}) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload) + "\n";
  return runBloodWasm(module, input, argv, limits);
}
