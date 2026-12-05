/**
 * The app's processes and what they cost: /proc on Linux (procs-linux.mjs),
 * PowerShell and CIM on Windows (procs-windows.mjs). Both give the same
 * functions; what memory() reports differs by OS and is named by `MEMORY`,
 * because Windows has no PSS and its closest figure must never be called one.
 */
const impl = process.platform === "win32" ? await import("./procs-windows.mjs") : await import("./procs-linux.mjs");

export const { MEMORY, memory, cpuTicks, cpuPercent, appProcesses } = impl;
