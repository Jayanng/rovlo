// Persistent file storage for the proof client. Records and root keys live
// in one JSON file written atomically (write temp file, then rename).
// Root keys are stored as hex in the same file, file mode 600. A real app
// encrypts this state behind the user's unlock password, as BrowserStorage
// does; the proof keeps the same record shapes without the password layer.
import { readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, openSync, closeSync, lstatSync, fstatSync, fsyncSync, rmSync, constants } from "node:fs";
import { dirname } from "node:path";

function canonical(value) {
  if (typeof value === "bigint") return JSON.stringify(`0x${value.toString(16)}`);
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(",")}}`;
}

function encode(value) {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { $bigint: v.toString() } : v));
}
function decode(text) {
  return JSON.parse(text, (_, v) =>
    v && typeof v === "object" && "$bigint" in v ? BigInt(v.$bigint) : v,
  );
}

export class FileStorage {
  constructor(file) {
    this.file = file;
    this.listeners = new Set();
    this.lockVersion = 0;
    this.locked = false;
    this.mutexDepth = 0;
    this.locks = new Map();
    mkdirSync(dirname(file), { recursive: true });
    // The storage directory and any existing storage file must
    // be plain filesystem entries; a symlink at either place is
    // fatal and never followed.
    const dirStat = lstatSync(dirname(file));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("unsafe storage directory");
    this.dirDev = dirStat.dev;
    this.dirIno = dirStat.ino;
    let fileStat = null;
    try {
      fileStat = lstatSync(file);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (fileStat === null) {
      this.save({ records: {}, roots: {} });
    } else if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error("unsafe storage file");
    }
  }
  assertDirectory() {
    const dirStat = lstatSync(dirname(this.file));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("unsafe storage directory");
    if (dirStat.dev !== this.dirDev || dirStat.ino !== this.dirIno) {
      throw new Error("storage directory was replaced");
    }
  }
  load() {
    this.assertDirectory();
    const st = lstatSync(this.file);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error("unsafe storage file");
    const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile() || fdStat.dev !== st.dev || fdStat.ino !== st.ino) {
        throw new Error("storage file was replaced before read");
      }
      return decode(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
  }
  save(state) {
    // Symlink-safe and inode-bound: exclusive temp creation,
    // write through the descriptor, then prove the temp
    // pathname still names the exact file just written (same
    // device and inode) immediately before the rename, and
    // prove the renamed target is that same inode afterwards.
    // A swapped entry carries a different inode and fails
    // closed; reads also use O_NOFOLLOW, so a substituted
    // symlink is never followed. An existing temp file is
    // fatal, never followed.
    const tmp = `${this.file}.tmp`;
    let fd;
    try {
      this.assertDirectory();
      fd = openSync(tmp, "wx", 0o600);
      writeFileSync(fd, encode(state));
      fsyncSync(fd);
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) throw new Error("unsafe storage temp file");
      const pathStat = lstatSync(tmp);
      if (pathStat.isSymbolicLink() || !pathStat.isFile() || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
        throw new Error("storage temp file was replaced before rename");
      }
      this.assertDirectory();
      renameSync(tmp, this.file);
      this.assertDirectory();
      const targetStat = lstatSync(this.file);
      if (targetStat.isSymbolicLink() || !targetStat.isFile() || targetStat.dev !== fdStat.dev || targetStat.ino !== fdStat.ino) {
        throw new Error("storage target is not the file that was written");
      }
      closeSync(fd);
      fd = undefined;
      chmodSync(this.file, 0o600);
    } catch (e) {
      try { if (fd !== undefined) closeSync(fd); } catch {}
      try { rmSync(tmp, { force: true }); } catch {}
      throw e;
    }
  }
  async get(key) {
    const state = this.load();
    return state.records[key] ?? null;
  }
  async list(prefix) {
    const state = this.load();
    return Object.entries(state.records)
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => ({ key, value }));
  }
  async commit(changes, roots = []) {
    const state = this.load();
    if (new Set(changes.map((c) => c.key)).size !== changes.length) {
      throw new Error("duplicate record in transaction");
    }
    for (const change of changes) {
      if ("expected" in change) {
        const current = state.records[change.key] ?? null;
        if (canonical(current) !== canonical(change.expected)) {
          throw new Error(`record changed: ${change.key}`);
        }
      }
    }
    for (const root of roots) {
      if (root.key.length !== 32) throw new Error("invalid root key");
      if (state.roots[root.tenantId]) throw new Error("root key already exists");
    }
    for (const change of changes) {
      if (change.value === undefined) delete state.records[change.key];
      else state.records[change.key] = change.value;
    }
    for (const root of roots) {
      state.roots[root.tenantId] = Buffer.from(root.key).toString("hex");
    }
    this.save(state);
  }
  async getRootKey(tenantId) {
    if (this.locked) throw new Error("storage is locked");
    const state = this.load();
    const hex = state.roots[tenantId];
    if (!hex) throw new Error("root key not found");
    return new Uint8Array(Buffer.from(hex, "hex"));
  }
  async withLock(name, action) {
    if (this.locked) throw new Error("storage is locked");
    const versionAtEntry = this.lockVersion;
    const previous = this.locks.get(name) ?? Promise.resolve();
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const queued = previous.then(() => held, () => held);
    this.locks.set(name, queued);
    await previous.then(() => undefined, () => undefined);
    try {
      if (this.locked || this.lockVersion !== versionAtEntry) {
        throw new Error("storage is locked");
      }
      this.mutexDepth += 1;
      try {
        return await action();
      } finally {
        this.mutexDepth -= 1;
      }
    } finally {
      release();
      if (this.locks.get(name) === queued) this.locks.delete(name);
    }
  }
  onLock(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  // Real lock state, mirroring the SDK storage contract:
  // lock() withholds root keys and notifies listeners,
  // isLocked() reports the actual state, and mutex activity
  // is tracked separately in mutexDepth.
  lock() {
    this.locked = true;
    this.lockVersion += 1;
    for (const listener of this.listeners) listener(null);
  }
  unlock() {
    this.locked = false;
  }
  isLocked() {
    return this.locked;
  }
}
