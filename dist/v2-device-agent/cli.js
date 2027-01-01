#!/usr/bin/env node
import { join } from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { DeviceAgent } from "./agent.js";
import { discoverEnvironments, saveRegisteredEnvironment } from "./discovery.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { HostRuntimeManager } from "./runtime-manager.js";
import { getServiceStatus, installService, startService, stopService, uninstallService, } from "./service.js";
function defaultStateDir() {
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
        return join(process.env.LOCALAPPDATA, "NestV2", "device-agent");
    }
    return join(os.homedir(), ".local", "share", "nest-v2", "device-agent");
}
function flag(args, name) {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}
function hasFlag(args, name) {
    return args.includes(name);
}
function createManagedAgent(stateDir) {
    const runtimes = new HostRuntimeManager({ stateDir });
    const agent = new DeviceAgent({
        stateDir,
        onReloadHost: (input) => runtimes.reloadHost(input),
        onPauseHost: (input) => runtimes.pauseHost(input),
        onRevokeHost: (input) => runtimes.revokeHost(input),
        onUnpair: () => runtimes.stopAll(),
        isHostRunning: (key) => runtimes.isRunning(key),
    });
    return { agent, runtimes };
}
async function runResidentLoop(agent, runtimes, intervalMs) {
    process.stdout.write("NEST_DEVICE_AGENT_RUNNING\n");
    let stopped = false;
    const shutdown = () => {
        stopped = true;
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    try {
        while (!stopped) {
            try {
                const res = await agent.heartbeatOnce();
                if (res.revoked) {
                    process.stderr.write("NEST_DEVICE_REVOKED\n");
                    break;
                }
            }
            catch (err) {
                process.stderr.write(`HEARTBEAT_RETRY ${err.message}\n`);
            }
            if (!stopped) {
                await new Promise((r) => setTimeout(r, Math.max(1000, intervalMs)));
            }
        }
    }
    finally {
        await runtimes.stopAll().catch(() => { });
    }
}
async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    const stateDir = flag(rest, "--state-dir") ?? defaultStateDir();
    if (cmd === "discover") {
        const result = discoverEnvironments({ stateDir });
        process.stdout.write(JSON.stringify({
            deviceRef: result.deviceRef,
            displayName: result.displayName,
            platform: result.platform,
            agentVersion: result.agentVersion,
            environments: result.capabilities.environments,
            existingHostsMatchedCount: result.claimedHostDigests.length,
        }, null, 2) + "\n");
        return;
    }
    if (cmd === "register-codex") {
        let codexBin = flag(rest, "--codex-bin");
        if (!codexBin) {
            const locator = process.platform === "win32" ? "where" : "which";
            const run = spawnSync(locator, ["codex"], { encoding: "utf8", shell: false });
            const firstLine = (run.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
            if (firstLine)
                codexBin = firstLine;
        }
        if (!codexBin) {
            process.stderr.write("未在当前终端 PATH 找到 codex，请传入 --codex-bin <完整路径>。\n");
            process.exitCode = 1;
            return;
        }
        const homeDir = flag(rest, "--codex-home") ?? process.env.CODEX_HOME;
        const label = flag(rest, "--label");
        saveRegisteredEnvironment(stateDir, {
            platform: "CODEX",
            executablePath: codexBin,
            ...(homeDir ? { homeDir } : {}),
            ...(label ? { label } : {}),
        });
        process.stdout.write("NEST_CODEX_ENVIRONMENT_REGISTERED\n");
        return;
    }
    if (cmd === "pair") {
        const origin = flag(rest, "--origin");
        const code = flag(rest, "--code");
        const once = hasFlag(rest, "--once");
        const foreground = hasFlag(rest, "--foreground");
        const explicitInstallSvc = hasFlag(rest, "--install-service");
        const intervalMs = Number.parseInt(flag(rest, "--interval-ms") ?? "5000", 10);
        if (!origin || !code) {
            process.stderr.write("用法: nest-agent pair --origin <Nest地址> --code <配对码> [--foreground] [--once]\n");
            process.exitCode = 1;
            return;
        }
        const { agent, runtimes } = createManagedAgent(stateDir);
        process.stdout.write("正在向 Nest 提交设备信息并等待网页确认…\n");
        const paired = await agent.pair({ origin, code });
        process.stdout.write(`NEST_DEVICE_PAIRED deviceId=${paired.deviceId} worldRef=${paired.worldRef}\n`);
        if (once && !explicitInstallSvc) {
            return;
        }
        if (!foreground || explicitInstallSvc) {
            try {
                const res = await installService({ stateDir, startNow: true, restartIfRunning: true });
                process.stdout.write(`NEST_SERVICE_INSTALLED ${res.detail}\n`);
                if (res.running) {
                    process.stdout.write("现在可以放心关闭这个终端窗口，Nest 代理会在后台静默常驻并随系统开机自启。\n");
                    return;
                }
                if (explicitInstallSvc) {
                    process.exitCode = 1;
                    return;
                }
                process.stderr.write("提示：开机自启已配置，但后台进程未能自动确认启动，暂时留在当前终端前台运行。\n");
            }
            catch (err) {
                if (explicitInstallSvc) {
                    throw err;
                }
                process.stderr.write(`警告：自动配置开机自启失败（${err.message}），尝试直接切入后台运行…\n`);
                const started = await startService({ stateDir }).catch(() => ({
                    started: false,
                    alreadyRunning: false,
                    pids: [],
                    detail: "",
                }));
                if (started.started || started.alreadyRunning) {
                    process.stdout.write(`NEST_SERVICE_STARTED ${started.detail}\n`);
                    process.stdout.write("提示：当前已在后台运行，但开机自启未注册；如需开机自启可稍后执行 `nest-agent service install`。\n");
                    return;
                }
                process.stderr.write("提示：后台拉起失败，暂时留在当前终端前台运行（关闭终端后进程会退出）。\n");
            }
        }
        // Foreground fallback (or explicit --foreground debugging).
        process.stdout.write("提示：当前在前台运行，关闭终端后进程会退出。如需切回后台常驻并开启开机自启，请执行 `nest-agent service install`。\n");
        await runResidentLoop(agent, runtimes, intervalMs);
        return;
    }
    if (cmd === "service") {
        const sub = rest[0];
        const asJson = hasFlag(rest, "--json");
        if (sub === "install") {
            const res = await installService({ stateDir, startNow: !hasFlag(rest, "--no-start") });
            process.stdout.write(asJson ? JSON.stringify(res, null, 2) + "\n" : `${res.detail}\n`);
            if (!res.installed)
                process.exitCode = 1;
            return;
        }
        if (sub === "uninstall") {
            const res = uninstallService({ stateDir });
            process.stdout.write(asJson ? JSON.stringify(res, null, 2) + "\n" : `${res.detail}\n`);
            return;
        }
        if (sub === "start") {
            const res = await startService({ stateDir });
            process.stdout.write(asJson ? JSON.stringify(res, null, 2) + "\n" : `${res.detail}\n`);
            if (!res.started && !res.alreadyRunning)
                process.exitCode = 1;
            return;
        }
        if (sub === "stop") {
            const res = stopService({ stateDir });
            process.stdout.write(asJson
                ? JSON.stringify(res, null, 2) + "\n"
                : res.stoppedPids.length > 0
                    ? `已停止后台进程（PID: ${res.stoppedPids.join(", ")}）\n`
                    : "当前未检测到运行中的 nest-agent 进程。\n");
            return;
        }
        if (sub === "status") {
            const res = getServiceStatus({ stateDir });
            process.stdout.write(asJson ? JSON.stringify(res, null, 2) + "\n" : `${res.detail}\n`);
            if (!res.running)
                process.exitCode = 1;
            return;
        }
        process.stderr.write("用法: nest-agent service <install | uninstall | start | stop | status> [--json]\n");
        process.exitCode = 1;
        return;
    }
    if (cmd === "doctor") {
        const asJson = hasFlag(rest, "--json");
        const report = await runDoctor({ stateDir });
        process.stdout.write(asJson ? JSON.stringify(report, null, 2) + "\n" : formatDoctorReport(report));
        if (!report.ok)
            process.exitCode = 1;
        return;
    }
    if (cmd === "run" || cmd === "start") {
        const intervalMs = Number.parseInt(flag(rest, "--interval-ms") ?? "5000", 10);
        const { agent, runtimes } = createManagedAgent(stateDir);
        await runResidentLoop(agent, runtimes, intervalMs);
        return;
    }
    process.stderr.write("用法: nest-agent <discover | register-codex | pair --origin <URL> --code <CODE> [--foreground] [--once] | service <install|uninstall|start|stop|status> | doctor [--json] | run>\n");
    process.exitCode = 1;
}
void main();
//# sourceMappingURL=cli.js.map