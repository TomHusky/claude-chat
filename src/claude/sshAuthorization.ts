import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { formatSshTarget, parseSshTarget, sshRemoteCommand, sshTargetLabel, systemSshPath, type SshTarget } from "./ssh";

const run = promisify(execFile);
const probeOptions = ["-T", "-o", "ControlPath=none", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10"];

const targetArgs = (target: SshTarget) => [...target.options, target.destination];

async function authorizationHost(address: string): Promise<SshTarget | undefined> {
  const target = parseSshTarget(address);
  const { destination, options } = target;
  if (destination.includes("@") || options.includes("-l") || options.some(o => /^User=/i.test(o))) return target;

  // ssh -G includes the local fallback even when no User directive matched.
  // Ask once if the effective user is indistinguishable from that fallback.
  const ssh = systemSshPath();
  const readUser = async (extra: string[]) => {
    const { stdout } = await run(ssh, ["-G", ...extra, ...targetArgs(target)], { timeout: 10000 });
    return /^user[ \t]+(.+)$/im.exec(stdout)?.[1].trim();
  };
  const [user, defaultUser] = await Promise.all([
    readUser([]), readUser(["-F", "none"]).catch(() => undefined),
  ]);
  if (user && defaultUser && user !== defaultUser) return target;

  const username = await vscode.window.showInputBox({
    title: "SSH 一键授权 · 远端用户名",
    prompt: `请输入你用来登录 ${sshTargetLabel(target)} 的远端账号名`,
    ignoreFocusOut: true,
    validateInput: value => /^[\w.][\w.-]*$/.test(value.trim()) ? undefined : "请输入远端用户名，例如 alice",
  });
  return username ? { destination: `${username.trim()}@${destination}`, options } : undefined;
}

async function checkLogin(target: SshTarget): Promise<void> {
  try {
    const { stdout } = await run(systemSshPath(), [...probeOptions, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", ...targetArgs(target), "echo claude-chat-ssh-ok"], {
      timeout: 20000, env: { ...process.env, LC_ALL: "C" },
    });
    if (!stdout.trimEnd().endsWith("claude-chat-ssh-ok")) throw new Error("远端账号未能执行插件的 SSH 验证命令。");
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(stderr || (error as Error).message);
  }
}

async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function publicKeyForHost(target: SshTarget): Promise<string> {
  const ssh = systemSshPath();
  const keygen = path.join(path.dirname(ssh), process.platform === "win32" ? "ssh-keygen.exe" : "ssh-keygen");
  const { stdout } = await run(ssh, ["-G", ...targetArgs(target)]);
  const home = os.homedir();
  const files = stdout.split(/\r?\n/).filter(line => line.startsWith("identityfile ")).map(line => {
    const file = line.slice("identityfile ".length).replace(/^"(.*)"$/, "$1");
    return /^~[/\\]/.test(file) ? path.join(home, file.slice(2)) : file;
  }).filter(file => path.isAbsolute(file));

  const defaultKey = path.join(home, ".ssh", "id_ed25519");
  for (const file of files) {
    if (!(await exists(file))) continue;
    let publicLine: string;
    if (await exists(file + ".pub")) {
      publicLine = await fs.readFile(file + ".pub", "utf8");
    } else {
      // Read only the public part of an existing key. Never prompt in the extension host.
      try { publicLine = (await run(keygen, ["-y", "-P", "", "-f", file])).stdout; }
      catch { continue; }
    }
    const match = /^(ssh-[\w-]+|ecdsa-[\w-]+|sk-[\w@.-]+)\s+([A-Za-z0-9+/]+=*)(?:\s|$)/.exec(publicLine.trim());
    if (match && !match[1].includes("-cert-")) return `${match[1]} ${match[2]}`;
  }

  if (!files.includes(defaultKey) || await exists(defaultKey) || await exists(defaultKey + ".pub")) {
    throw new Error("当前 SSH 主机没有可用的公钥。请检查 SSH 配置的 IdentityFile 和对应的 .pub 文件。");
  }
  const folder = path.dirname(defaultKey);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const temporary = await fs.mkdtemp(path.join(folder, ".claude-chat-key-"));
  const generated = path.join(temporary, "id_ed25519");
  try {
    await run(keygen, ["-q", "-t", "ed25519", "-N", "", "-C", "ClaudeCopilot", "-f", generated]);
    // Publish without overwriting an identity created by another process.
    await fs.link(generated, defaultKey);
    await fs.link(generated + ".pub", defaultKey + ".pub");
    return (await fs.readFile(generated + ".pub", "utf8")).trim().split(/\s+/).slice(0, 2).join(" ");
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

const INSTALL_KEY = String.raw`
import fcntl, os, sys
key = sys.argv[1].encode('ascii')
blob = key.split()[1]
folder = os.path.expanduser('~/.ssh')
os.makedirs(folder, mode=0o700, exist_ok=True)
with os.fdopen(os.open(os.path.join(folder, 'authorized_keys'), os.O_RDWR | os.O_APPEND | os.O_CREAT, 0o600), 'a+b') as keys:
    fcntl.flock(keys, fcntl.LOCK_EX)
    keys.seek(0)
    contents = keys.read()
    for line in contents.splitlines():
        if not line.lstrip().startswith(b'#') and blob in line.split():
            break
    else:
        if contents and not contents.endswith(b'\n'):
            keys.write(b'\n')
        keys.write(key + b' ClaudeCopilot\n')
`;

async function installPublicKey(target: SshTarget, key: string): Promise<void> {
  const host = sshTargetLabel(target);
  const terminal = vscode.window.createTerminal({
    name: `SSH 授权 · ${host}`,
    shellPath: systemSshPath(),
    shellArgs: [...probeOptions, "-o", "StrictHostKeyChecking=ask", "-o", "BatchMode=no", ...targetArgs(target),
      sshRemoteCommand("", ["python3", "-c", INSTALL_KEY, key])],
    cwd: os.homedir(), isTransient: true,
    message: `正在授权 ${host}。按系统 SSH 提示登录，输入密码时终端不会显示字符。`,
  });
  const exitCode = await new Promise<number | undefined>(resolve => {
    const listener = vscode.window.onDidCloseTerminal(closed => {
      if (closed !== terminal) return;
      listener.dispose();
      resolve(closed.exitStatus?.code);
    });
    terminal.show();
  });
  if (exitCode !== 0) throw new Error(`SSH 授权未完成。请确认 ${host} 允许你登录，且远端可运行 python3。`);
}

export async function authorizeSsh(): Promise<void> {
  const config = vscode.workspace.getConfiguration("claudeChat");
  const configured = config.get("remoteClaudeSshHost", "").trim();
  const address = configured || (await vscode.window.showInputBox({
    title: "SSH 一键授权", prompt: "输入 user@host、user@host:端口、SSH 配置中的 Host 别名，或粘贴整条 ssh 命令", ignoreFocusOut: true,
  }))?.trim();
  if (!address) return;
  const target = await authorizationHost(address);
  if (!target) return;
  // Keep what the user typed unless the username had to be added.
  const setting = target.destination === parseSshTarget(address).destination ? address : formatSshTarget(target);
  const host = sshTargetLabel(target);
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `SSH 授权 · ${host}` }, async progress => {
    progress.report({ message: "检查免密登录…" });
    try {
      await checkLogin(target);
    } catch (error) {
      const message = (error as Error).message;
      if (/REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY/i.test(message) ||
          !/permission denied|host key verification failed|authentication failed/i.test(message)) throw error;
      const key = await publicKeyForHost(target);
      progress.report({ message: "请在终端按 SSH 提示确认主机指纹或登录远端账号。" });
      await installPublicKey(target, key);
      try { await checkLogin(target); }
      catch (failure) { throw new Error(`公钥已处理，免密登录验证失败。若私钥设有口令，请先将它加入 SSH Agent。\n${(failure as Error).message}`); }
    }
  });
  const targetChanged = setting !== configured;
  if (targetChanged) await config.update("remoteClaudeSshHost", setting, vscode.ConfigurationTarget.Global);
  if (targetChanged && config.get("remoteClaudeEnabled", false)) {
    const choice = await vscode.window.showInformationMessage(`已验证 ${host} 的 SSH 免密登录。重载窗口后使用新的 SSH 连接设置。`, "重新加载");
    if (choice) await vscode.commands.executeCommand("workbench.action.reloadWindow");
  } else if (config.get("remoteClaudeEnabled", false)) {
    void vscode.window.showInformationMessage(`已验证 ${host} 的 SSH 免密登录。`);
  } else {
    void vscode.window.showInformationMessage(`已验证 ${host} 的 SSH 免密登录。要使用远端 Claude，请在「连接设置」中打开远程开关。`);
  }
}
