import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
export const WINDOWS_TASK_NAME = "HideNestDeviceAgent";
export const WINDOWS_RUN_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const MACOS_LAUNCH_AGENT_LABEL = "com.hidenest.nest-agent";
export const LINUX_SYSTEMD_SERVICE = "nest-agent.service";
export function resolveCliScriptPath() {
    return resolve(dirname(fileURLToPath(import.meta.url)), "cli.js");
}
export function resolveServicePaths(options) {
    const stateDir = resolve(options.stateDir);
    const homeDir = options.homeDir ?? os.homedir();
    return {
        stateDir,
        nodePath: options.nodePath ?? process.execPath,
        cliScript: options.cliScript ?? resolveCliScriptPath(),
        logOutPath: join(stateDir, "agent-live.out.log"),
        logErrPath: join(stateDir, "agent-live.err.log"),
        winCmdPath: join(stateDir, "start-agent.cmd"),
        winVbsPath: join(stateDir, "start-agent-silent.vbs"),
        macPlistPath: join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`),
        linuxUnitPath: join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_SERVICE),
    };
}
function xmlEscape(value) {
    return value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&apos;");
}
export function buildWindowsStartCmd(paths) {
    const args = `"${paths.nodePath}" "${paths.cliScript}" run --state-dir "${paths.stateDir}"`;
    return [
        "@echo off",
        "setlocal",
        ":loop",
        `${args} >> "${paths.logOutPath}" 2>> "${paths.logErrPath}"`,
        "if not errorlevel 1 exit /b 0",
        "ping -n 6 127.0.0.1 >nul",
        "goto loop",
        "",
    ].join("\r\n");
}
export function buildWindowsSilentVbs(winCmdPath) {
    const escaped = winCmdPath.replaceAll('"', '""');
    return `Set shell = CreateObject("WScript.Shell")\r\nshell.Run """${escaped}""", 0, False\r\n`;
}
export function buildWindowsRunCommand(winVbsPath) {
    return `wscript.exe //B //NoLogo "${winVbsPath}"`;
}
export function buildMacLaunchAgentPlist(paths, label = MACOS_LAUNCH_AGENT_LABEL) {
    const programArgs = [
        paths.nodePath,
        paths.cliScript,
        "run",
        "--state-dir",
        paths.stateDir,
    ]
        .map((arg) => `    <string>${xmlEscape(arg)}</string>`)
        .join("\n");
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        "  <key>Label</key>",
        `  <string>${xmlEscape(label)}</string>`,
        "  <key>ProgramArguments</key>",
        "  <array>",
        programArgs,
        "  </array>",
        "  <key>WorkingDirectory</key>",
        `  <string>${xmlEscape(paths.stateDir)}</string>`,
        "  <key>RunAtLoad</key>",
        "  <true/>",
        "  <key>KeepAlive</key>",
        "  <true/>",
        "  <key>StandardOutPath</key>",
        `  <string>${xmlEscape(paths.logOutPath)}</string>`,
        "  <key>StandardErrorPath</key>",
        `  <string>${xmlEscape(paths.logErrPath)}</string>`,
        "</dict>",
        "</plist>",
        "",
    ].join("\n");
}
export function buildLinuxSystemdUnit(paths) {
    const quote = (s) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    return [
        "[Unit]",
        "Description=HideNest V2 Device Agent",
        "After=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        `WorkingDirectory=${paths.stateDir}`,
        `ExecStart=${quote(paths.nodePath)} ${quote(paths.cliScript)} run --state-dir ${quote(paths.stateDir)}`,
        "Restart=always",
        "RestartSec=5",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ].join("\n");
}
export function findRunningAgentPids(platform = process.platform, excludePid = process.pid) {
    if (platform === "win32") {
        const ps = [
            "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\"",
            "| Where-Object { $_.CommandLine -like '*v2-device-agent*' -and ($_.CommandLine -match '\\s(run|start|pair)(\\s|$)') }",
            "| Select-Object -ExpandProperty ProcessId",
        ].join(" ");
        const res = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 8000,
        });
        if (res.status !== 0)
            return [];
        return (res.stdout ?? "")
            .split(/\r?\n/)
            .map((line) => Number.parseInt(line.trim(), 10))
            .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== excludePid);
    }
    const res = spawnSync("ps", ["-ax", "-o", "pid=,command="], {
        encoding: "utf8",
        timeout: 5000,
    });
    if (res.status !== 0)
        return [];
    const pids = [];
    for (const line of (res.stdout ?? "").split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m)
            continue;
        const pid = Number.parseInt(m[1], 10);
        const cmd = m[2];
        if (pid > 0 &&
            pid !== excludePid &&
            cmd.includes("v2-device-agent") &&
            /\s(run|start|pair)(\s|$)/.test(cmd)) {
            pids.push(pid);
        }
    }
    return pids;
}
function queryWindowsRunKey() {
    const res = spawnSync("reg.exe", ["query", WINDOWS_RUN_REG_KEY, "/v", WINDOWS_TASK_NAME], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 6000,
    });
    return res.status === 0;
}
function queryWindowsScheduledTask() {
    const res = spawnSync("schtasks.exe", ["/Query", "/TN", WINDOWS_TASK_NAME], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 6000,
    });
    return res.status === 0;
}
function findWindowsWrapperPids(winCmdPath, excludePid = process.pid) {
    const needle = winCmdPath.replaceAll("'", "''");
    const ps = [
        "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\"",
        `| Where-Object { $_.CommandLine -like '*${needle}*' -or $_.CommandLine -like '*start-agent.cmd*' }`,
        "| Select-Object -ExpandProperty ProcessId",
    ].join(" ");
    const res = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
    });
    if (res.status !== 0)
        return [];
    return (res.stdout ?? "")
        .split(/\r?\n/)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== excludePid);
}
export function getServiceStatus(options) {
    const platform = options.platform ?? process.platform;
    const paths = resolveServicePaths({ stateDir: options.stateDir, homeDir: options.homeDir });
    const pids = findRunningAgentPids(platform);
    const running = pids.length > 0;
    if (platform === "win32") {
        const hasRunKey = queryWindowsRunKey();
        const hasTask = hasRunKey ? false : queryWindowsScheduledTask();
        const installed = (hasRunKey || hasTask) && existsSync(paths.winVbsPath);
        const autostartTarget = hasRunKey
            ? `Windows 登录自启（${WINDOWS_RUN_REG_KEY}\\${WINDOWS_TASK_NAME}）`
            : `Windows 计划任务 ${WINDOWS_TASK_NAME}`;
        return {
            platform,
            installed,
            running,
            pids,
            autostartTarget,
            logOutPath: paths.logOutPath,
            logErrPath: paths.logErrPath,
            detail: installed
                ? running
                    ? `已注册开机自启且正在后台运行（PID: ${pids.join(", ")}）`
                    : "已注册开机自启，但当前未运行"
                : running
                    ? `正在运行（PID: ${pids.join(", ")}），但尚未注册开机自启`
                    : "未注册开机自启且当前未运行",
        };
    }
    if (platform === "darwin") {
        const installed = existsSync(paths.macPlistPath);
        return {
            platform,
            installed,
            running,
            pids,
            autostartTarget: paths.macPlistPath,
            logOutPath: paths.logOutPath,
            logErrPath: paths.logErrPath,
            detail: installed
                ? running
                    ? `已安装 LaunchAgent 且正在后台运行（PID: ${pids.join(", ")}）`
                    : "已安装 LaunchAgent，但当前未运行"
                : running
                    ? `正在运行（PID: ${pids.join(", ")}），但尚未安装 LaunchAgent 开机自启`
                    : "未安装 LaunchAgent 且当前未运行",
        };
    }
    const installed = existsSync(paths.linuxUnitPath);
    return {
        platform,
        installed,
        running,
        pids,
        autostartTarget: paths.linuxUnitPath,
        logOutPath: paths.logOutPath,
        logErrPath: paths.logErrPath,
        detail: installed
            ? running
                ? `已安装 systemd user 服务且正在后台运行（PID: ${pids.join(", ")}）`
                : "已安装 systemd user 服务，但当前未运行"
            : running
                ? `正在运行（PID: ${pids.join(", ")}），但尚未安装开机自启`
                : "未安装开机自启且当前未运行",
    };
}
export function stopService(options) {
    const platform = options.platform ?? process.platform;
    const paths = resolveServicePaths({ stateDir: options.stateDir });
    const pids = findRunningAgentPids(platform);
    if (platform === "win32") {
        // Stop wrapper cmd.exe supervisors first so they do not respawn node.exe during shutdown.
        const wrapperPids = findWindowsWrapperPids(paths.winCmdPath);
        const allPids = [...new Set([...wrapperPids, ...pids])];
        if (allPids.length === 0)
            return { stoppedPids: [] };
        const idList = allPids.join(",");
        spawnSync("powershell.exe", ["-NoProfile", "-Command", `Stop-Process -Id ${idList} -Force -ErrorAction SilentlyContinue`], { encoding: "utf8", windowsHide: true, timeout: 8000 });
        return { stoppedPids: pids };
    }
    if (pids.length === 0)
        return { stoppedPids: [] };
    for (const pid of pids) {
        try {
            process.kill(pid, "SIGTERM");
        }
        catch {
            // already exited
        }
    }
    return { stoppedPids: pids };
}
export async function startService(options) {
    const platform = options.platform ?? process.platform;
    const paths = resolveServicePaths(options);
    mkdirSync(paths.stateDir, { recursive: true });
    const existing = findRunningAgentPids(platform);
    if (existing.length > 0) {
        return {
            started: false,
            alreadyRunning: true,
            pids: existing,
            detail: `已在后台运行（PID: ${existing.join(", ")}）`,
        };
    }
    if (platform === "win32") {
        writeFileSync(paths.winCmdPath, buildWindowsStartCmd(paths), "utf8");
        writeFileSync(paths.winVbsPath, buildWindowsSilentVbs(paths.winCmdPath), "utf8");
        // Launch detached via Win32_Process.Create so the daemon survives parent terminal exit without a console window.
        const ps = [
            `$startup = New-CimInstance -ClassName Win32_ProcessStartup -Namespace root/cimv2 -Property @{ ShowWindow = [uint16]0 } -ClientOnly;`,
            `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{`,
            `  CommandLine = 'cmd.exe /c "${paths.winCmdPath.replaceAll("'", "''")}"';`,
            `  CurrentDirectory = '${paths.stateDir.replaceAll("'", "''")}';`,
            `  ProcessStartupInformation = $startup`,
            `};`,
            `exit $res.ReturnValue`,
        ].join(" ");
        const res = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 10000,
        });
        if (res.status !== 0) {
            return {
                started: false,
                alreadyRunning: false,
                pids: [],
                detail: `Windows 后台启动失败（exit=${res.status ?? "unknown"}）`,
            };
        }
    }
    else if (platform === "darwin" && existsSync(paths.macPlistPath)) {
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        const boot = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, paths.macPlistPath], {
            encoding: "utf8",
            timeout: 8000,
        });
        if (boot.status !== 0) {
            spawnSync("launchctl", ["kickstart", "-k", `gui/${uid}/${MACOS_LAUNCH_AGENT_LABEL}`], {
                encoding: "utf8",
                timeout: 8000,
            });
        }
    }
    else if (platform === "linux" && existsSync(paths.linuxUnitPath)) {
        spawnSync("systemctl", ["--user", "start", LINUX_SYSTEMD_SERVICE], {
            encoding: "utf8",
            timeout: 8000,
        });
    }
    else {
        const child = spawn(paths.nodePath, [paths.cliScript, "run", "--state-dir", paths.stateDir], {
            cwd: paths.stateDir,
            detached: true,
            stdio: "ignore",
        });
        child.unref();
    }
    for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const pids = findRunningAgentPids(platform);
        if (pids.length > 0) {
            return {
                started: true,
                alreadyRunning: false,
                pids,
                detail: `已切入后台常驻运行（PID: ${pids.join(", ")}）`,
            };
        }
    }
    return {
        started: false,
        alreadyRunning: false,
        pids: [],
        detail: `已发出启动指令，但 5 秒内未检测到常驻进程，请查看日志：${paths.logErrPath}`,
    };
}
export async function installService(options) {
    const platform = options.platform ?? process.platform;
    const paths = resolveServicePaths(options);
    mkdirSync(paths.stateDir, { recursive: true });
    if (options.restartIfRunning && options.startNow !== false) {
        stopService({ stateDir: paths.stateDir, platform });
    }
    if (platform === "win32") {
        writeFileSync(paths.winCmdPath, buildWindowsStartCmd(paths), "utf8");
        writeFileSync(paths.winVbsPath, buildWindowsSilentVbs(paths.winCmdPath), "utf8");
        const runCmd = buildWindowsRunCommand(paths.winVbsPath);
        // Prefer HKCU\...\Run first: requires zero admin privileges on corporate/standard Windows accounts.
        const regAdd = spawnSync("reg.exe", ["add", WINDOWS_RUN_REG_KEY, "/v", WINDOWS_TASK_NAME, "/t", "REG_SZ", "/d", runCmd, "/f"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
        let autostartTarget = `Windows 登录自启（${WINDOWS_RUN_REG_KEY}\\${WINDOWS_TASK_NAME}）`;
        if (regAdd.status !== 0) {
            const taskReg = spawnSync("schtasks.exe", ["/Create", "/F", "/TN", WINDOWS_TASK_NAME, "/SC", "ONLOGON", "/TR", runCmd], { encoding: "utf8", windowsHide: true, timeout: 10000 });
            if (taskReg.status !== 0) {
                const err = (regAdd.stderr || regAdd.stdout || taskReg.stderr || taskReg.stdout || "").trim();
                throw new Error(`注册 Windows 开机自启失败：${err || `exit=${taskReg.status}`}`);
            }
            autostartTarget = `Windows 计划任务 ${WINDOWS_TASK_NAME}`;
        }
        else if (queryWindowsScheduledTask()) {
            // Remove legacy duplicate scheduled task if one existed previously.
            spawnSync("schtasks.exe", ["/Delete", "/F", "/TN", WINDOWS_TASK_NAME], {
                encoding: "utf8",
                windowsHide: true,
                timeout: 6000,
            });
        }
        const startRes = options.startNow === false
            ? { started: false, alreadyRunning: false, pids: findRunningAgentPids(platform), detail: "已注册开机自启" }
            : await startService(options);
        return {
            installed: true,
            running: startRes.pids.length > 0,
            pids: startRes.pids,
            autostartTarget,
            detail: `已注册开机自启（${autostartTarget}）；${startRes.detail}`,
        };
    }
    if (platform === "darwin") {
        mkdirSync(dirname(paths.macPlistPath), { recursive: true });
        writeFileSync(paths.macPlistPath, buildMacLaunchAgentPlist(paths), "utf8");
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        spawnSync("launchctl", ["bootout", `gui/${uid}`, paths.macPlistPath], {
            encoding: "utf8",
            timeout: 5000,
        });
        const startRes = options.startNow === false
            ? { started: false, alreadyRunning: false, pids: findRunningAgentPids(platform), detail: "已写入 LaunchAgent" }
            : await startService(options);
        return {
            installed: true,
            running: startRes.pids.length > 0,
            pids: startRes.pids,
            autostartTarget: paths.macPlistPath,
            detail: `已安装 macOS LaunchAgent（${paths.macPlistPath}）；${startRes.detail}`,
        };
    }
    mkdirSync(dirname(paths.linuxUnitPath), { recursive: true });
    writeFileSync(paths.linuxUnitPath, buildLinuxSystemdUnit(paths), "utf8");
    spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8", timeout: 5000 });
    spawnSync("systemctl", ["--user", "enable", LINUX_SYSTEMD_SERVICE], { encoding: "utf8", timeout: 5000 });
    const startRes = options.startNow === false
        ? { started: false, alreadyRunning: false, pids: findRunningAgentPids(platform), detail: "已写入 systemd user unit" }
        : await startService(options);
    return {
        installed: true,
        running: startRes.pids.length > 0,
        pids: startRes.pids,
        autostartTarget: paths.linuxUnitPath,
        detail: `已安装 systemd user 服务（${paths.linuxUnitPath}）；${startRes.detail}`,
    };
}
export function uninstallService(options) {
    const platform = options.platform ?? process.platform;
    const paths = resolveServicePaths(options);
    const { stoppedPids } = stopService({ stateDir: paths.stateDir, platform });
    if (platform === "win32") {
        const delReg = spawnSync("reg.exe", ["delete", WINDOWS_RUN_REG_KEY, "/v", WINDOWS_TASK_NAME, "/f"], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 8000,
        });
        const delTask = spawnSync("schtasks.exe", ["/Delete", "/F", "/TN", WINDOWS_TASK_NAME], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 8000,
        });
        rmSync(paths.winVbsPath, { force: true });
        rmSync(paths.winCmdPath, { force: true });
        return {
            stoppedPids,
            removedAutostart: delReg.status === 0 || delTask.status === 0,
            detail: `已卸载 Windows 开机自启（${WINDOWS_TASK_NAME}），停止进程数=${stoppedPids.length}`,
        };
    }
    if (platform === "darwin") {
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        spawnSync("launchctl", ["bootout", `gui/${uid}`, paths.macPlistPath], {
            encoding: "utf8",
            timeout: 5000,
        });
        const existed = existsSync(paths.macPlistPath);
        rmSync(paths.macPlistPath, { force: true });
        return {
            stoppedPids,
            removedAutostart: existed,
            detail: `已卸载 macOS LaunchAgent，停止进程数=${stoppedPids.length}`,
        };
    }
    spawnSync("systemctl", ["--user", "disable", "--now", LINUX_SYSTEMD_SERVICE], {
        encoding: "utf8",
        timeout: 5000,
    });
    const existed = existsSync(paths.linuxUnitPath);
    rmSync(paths.linuxUnitPath, { force: true });
    return {
        stoppedPids,
        removedAutostart: existed,
        detail: `已卸载 systemd user 服务，停止进程数=${stoppedPids.length}`,
    };
}
//# sourceMappingURL=service.js.map