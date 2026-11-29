/**
 * What makes a fast machine behave like an old laptop, beyond fewer
 * cores: a memory ceiling with swap behind it, and a slow disk.
 *
 * The app runs in its own control group (cgroup v2, or v1's memory and
 * blkio hierarchies), with a memory limit and reads from the disk that
 * holds the app throttled to a hard disk's speed. Swap comes from a
 * temporary swap file when the machine has none. All of it needs root;
 * whatever cannot be set is reported as such, and the run goes on
 * without it. Everything is undone by cleanup().
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const write = (file, value) => writeFileSync(file, String(value));

/** The whole disk (major:minor) a path lives on, for the I/O throttle. */
export function diskOf(path) {
  const dev = statSync(path).dev;
  const major = (dev >> 8) & 0xfff;
  const minor = (dev & 0xff) | ((dev >> 12) & 0xfff00);
  let sys = realpathSync(`/sys/dev/block/${major}:${minor}`);
  if (existsSync(join(sys, "partition"))) sys = join(sys, "..");
  return readFileSync(join(sys, "dev"), "utf8").trim();
}

/** Where this process's cgroup is, for v2 and for each v1 controller. */
function cgroups() {
  const lines = readFileSync("/proc/self/cgroup", "utf8").trim().split("\n");
  const v2 = lines.find((l) => l.startsWith("0::"));
  const v1 = Object.fromEntries(lines.filter((l) => !l.startsWith("0::")).flatMap((l) => {
    const [, controllers, path] = l.split(":");
    return controllers.split(",").map((c) => [c, path]);
  }));
  const unified = existsSync("/sys/fs/cgroup/cgroup.controllers");
  return { unified, v2: v2?.slice(3) ?? null, v1 };
}

/**
 * @param {object} o
 * @param {number | null} o.memoryMB  the app's memory ceiling (page cache included)
 * @param {number | null} o.swapMB    swap to make available when the machine has none
 * @param {number | null} o.readMBps  reads from the app's disk, MB/s
 * @param {number | null} o.readIops  reads from the app's disk, operations/s
 * @param {string} o.root             a folder for the swap file
 * @param {string} o.disk             a path on the disk to throttle
 */
export function applyLimits({ memoryMB = null, swapMB = null, readMBps = null, readIops = null, root, disk }) {
  const notes = [];
  const procs = []; // cgroup.procs files the app's first process joins
  const undo = [];
  const name = `sochen-bench-${process.pid}`;
  if (process.getuid?.() !== 0) return { procs, notes: ["not root: no memory, swap or I/O limits"], applied: {}, cleanup() {} };
  const applied = {};
  const cg = cgroups();
  const make = (dir) => {
    mkdirSync(dir, { recursive: true });
    undo.push(() => {
      try {
        rmdirSync(dir);
      } catch {
        // still has a process in it for a moment; the kernel frees it when empty
      }
    });
    procs.push(join(dir, "cgroup.procs"));
    return dir;
  };
  try {
    if (cg.unified && cg.v2 !== null) {
      const dir = make(join("/sys/fs/cgroup", cg.v2, name));
      if (memoryMB) {
        write(join(dir, "memory.max"), memoryMB * 1024 * 1024);
        applied.memoryMB = memoryMB;
      }
      if (readMBps || readIops) {
        const parts = [readMBps ? `rbps=${readMBps * 1024 * 1024}` : "", readIops ? `riops=${readIops}` : ""].filter(Boolean);
        write(join(dir, "io.max"), `${diskOf(disk)} ${parts.join(" ")}`);
        Object.assign(applied, { readMBps, readIops });
      }
    } else {
      if (memoryMB && cg.v1.memory !== undefined) {
        const dir = make(join("/sys/fs/cgroup/memory", cg.v1.memory, name));
        write(join(dir, "memory.limit_in_bytes"), memoryMB * 1024 * 1024);
        applied.memoryMB = memoryMB;
      }
      if ((readMBps || readIops) && cg.v1.blkio !== undefined) {
        const dir = make(join("/sys/fs/cgroup/blkio", cg.v1.blkio, name));
        const dev = diskOf(disk);
        if (readMBps) write(join(dir, "blkio.throttle.read_bps_device"), `${dev} ${readMBps * 1024 * 1024}`);
        if (readIops) write(join(dir, "blkio.throttle.read_iops_device"), `${dev} ${readIops}`);
        Object.assign(applied, { readMBps, readIops });
      }
    }
  } catch (err) {
    notes.push(`limits: ${err.message}`);
  }
  if (swapMB) {
    const total = Number(/SwapTotal:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0);
    if (total > 0) applied.swapMB = Math.round(total / 1024);
    else {
      const file = join(root, "bench.swap");
      try {
        mkdirSync(root, { recursive: true });
        execFileSync("fallocate", ["-l", `${swapMB}M`, file]);
        execFileSync("chmod", ["600", file]);
        execFileSync("mkswap", [file], { stdio: "ignore" });
        execFileSync("swapon", [file]);
        applied.swapMB = swapMB;
        undo.push(() => {
          try {
            execFileSync("swapoff", [file]);
          } catch {
            // already off
          }
          rmSync(file, { force: true });
        });
      } catch (err) {
        notes.push(`swap: ${err.message.split("\n")[0]}`);
        rmSync(file, { force: true });
      }
    }
  }
  return {
    procs,
    notes,
    applied,
    cleanup() {
      for (const fn of undo.reverse()) fn();
    },
  };
}
