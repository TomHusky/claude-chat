import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { SessionKey, SessionStore as SDKSessionStore, SpawnOptions } from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import { HerdrClaudeProcess, HerdrConnection, remoteLoginCommand } from "./herdr";

const FILES = String.raw`
import base64, json, os, re, shutil, sys

op, a = json.load(sys.stdin)
root = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.expanduser('~/.claude')
cwd = os.getcwd()
projects = list(dict.fromkeys(os.path.join(root, 'projects', re.sub('[^a-zA-Z0-9]', '-', p))
                             for p in (a.get('cwd') or cwd, os.path.realpath(cwd))))

def transcript(session):
    if not re.fullmatch('[a-zA-Z0-9-]+', session):
        raise ValueError('Invalid session ID')
    candidates = [os.path.join(p, session + '.jsonl') for p in projects]
    return next((p for p in candidates if os.path.isfile(p)), candidates[0])

def snapshot(p, limit):
    try:
        if not os.path.isfile(p):
            return {'skipped': True} if os.path.lexists(p) else {'text': None}
        with open(p, 'rb') as f:
            data = f.read(limit + 1)
        if len(data) > limit or b'\0' in data[:8192]:
            return {'skipped': True}
        return {'text': data.decode('utf-8')}
    except FileNotFoundError:
        return {'text': None}
    except (OSError, UnicodeError):
        return {'skipped': True}

if op == 'list':
    items = {}
    for folder in projects:
        if not os.path.isdir(folder):
            continue
        for f in os.scandir(folder):
            if not f.name.endswith('.jsonl') or not re.fullmatch('[a-zA-Z0-9-]+', f.name[:-6]):
                continue
            try:
                if not f.is_file():
                    continue
                stat = f.stat()
                items.setdefault(f.name[:-6], {'id': f.name[:-6], 'size': stat.st_size,
                                 'mtime': stat.st_mtime_ns // 1000000, 'inode': str(stat.st_ino)})
            except FileNotFoundError:
                pass
    result = {'cwd': cwd, 'items': list(items.values())}
elif op == 'transcript':
    with open(transcript(a['id']), 'rb') as f:
        f.seek(a['offset'])
        result = base64.b64encode(f.read(a['length'])).decode()
elif op == 'append':
    p = transcript(a['id'])
    if not a['create'] and not os.path.isfile(p):
        raise FileNotFoundError('Remote session transcript not found')
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'ab') as f:
        f.write(base64.b64decode(a['bytes']))
    result = True
elif op == 'delete':
    session = a['id']
    p = transcript(session)
    targets = [p, os.path.join(os.path.dirname(p), session)]
    for folder in ('file-history', 'session-env', 'tasks', 'sessions'):
        targets.extend(os.path.join(root, folder, session + suffix) for suffix in ('', '.json', '.jsonl'))
    for target in targets:
        try:
            if os.path.isdir(target) and not os.path.islink(target):
                shutil.rmtree(target)
            else:
                os.unlink(target)
        except FileNotFoundError:
            pass
    result = True
elif op == 'snapshot':
    result = {p: snapshot(p, a['limit']) for p in a['paths']}
elif op == 'resolve':
    result = {}
    for p in a['paths']:
        candidate = os.path.abspath(p)
        result[p] = candidate if os.path.isfile(candidate) else None
elif op == 'write':
    p, content = a['path'], a['content']
    if content is None:
        try:
            os.unlink(p)
            result = True
        except FileNotFoundError:
            result = False
    else:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'w', encoding='utf-8', newline='') as f:
            f.write(content)
        result = True
else:
    raise ValueError('Unknown workspace operation')
print(json.dumps(result, ensure_ascii=False))
`;

interface Transcript { id: string; size: number; mtime: number; inode: string }
export type RemoteSnapshot = { text: string | null } | { skipped: true };

export class RemoteWorkspace {
  readonly mirrorDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-chat-remote-"));
  readonly storageKey: string;
  private connection?: HerdrConnection;
  private syncing?: Promise<void>;
  private readonly copies = new Map<string, Transcript>();
  private disposed = false;
  cwd: string;

  constructor(readonly core: string, readonly machine: string, private readonly configuredCwd: string, readonly cli: string) {
    this.cwd = configuredCwd;
    this.storageKey = createHash("sha256").update(JSON.stringify([machine, configuredCwd])).digest("hex").slice(0, 20);
  }

  spawn(options: SpawnOptions, onStderr: (text: string) => void): HerdrClaudeProcess {
    return new HerdrClaudeProcess(this.connect(), this.machine, this.cwd, this.cli, options, onStderr);
  }

  async exec(argv: string[], input?: string): Promise<string> {
    const connection = this.connect();
    try {
      const result = await connection.request<{ code: number; stdout: string; stderr: string; truncated: boolean }>("machine.exec", {
        on: this.machine, cwd: this.cwd || null, argv: remoteLoginCommand(argv), timeout: 25,
        input: input === undefined ? undefined : Buffer.from(input).toString("base64"),
      });
      if (result.code !== 0 || result.truncated) {
        throw new Error(Buffer.from(result.stderr, "base64").toString().trim() || "Herdr 远端命令未完成");
      }
      return Buffer.from(result.stdout, "base64").toString("utf8");
    } catch (error) {
      if (connection.failed && this.connection === connection) this.connection = undefined;
      throw error;
    }
  }

  resolve(paths: string[]): Promise<Record<string, string | null>> {
    return this.call("resolve", { paths });
  }

  async snapshot(paths: string[], limit: number): Promise<Record<string, RemoteSnapshot>> {
    const results: Record<string, RemoteSnapshot> = {};
    for (let i = 0; i < paths.length; i += 2) {
      Object.assign(results, await this.call("snapshot", { paths: paths.slice(i, i + 2), limit }));
    }
    return results;
  }

  writeFile(file: string, content: string | null): Promise<boolean> {
    return this.call("write", { path: file, content });
  }

  async showTerminal(code: string): Promise<string> {
    const terminal = await this.connect().request<{ address: string }>("terminal.run", {
      on: this.machine, cwd: this.cwd, argv: ["/bin/sh", "-lc", code], no_parent: true,
    });
    return terminal.address;
  }

  async rename(id: string, title: string): Promise<void> {
    await this.append(id, [{ type: "custom-title", sessionId: id, customTitle: title }], false);
    // A refresh already in progress may have listed the file before the append.
    await this.syncing?.catch(() => undefined);
    await this.sync();
  }

  async delete(id: string): Promise<void> {
    await this.call("delete", { id });
    this.copies.delete(id);
    await fs.promises.rm(path.join(this.mirrorDir, `${id}.jsonl`), { force: true });
  }

  /** The SDK forks the parent chain with fresh UUIDs. Only its transcript adapter is remote. */
  readonly sdkStore: SDKSessionStore = {
    load: async (key: SessionKey) => {
      const reading = await fs.promises.readFile(path.join(this.mirrorDir, `${key.sessionId}.jsonl`), "utf8");
      return reading.split("\n").filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
    },
    append: (key, entries) => this.append(key.sessionId, entries, true),
  };

  sync(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = this.syncFiles().finally(() => { this.syncing = undefined; });
    return this.syncing;
  }

  dispose(): void {
    this.disposed = true;
    this.connection?.dispose();
    fs.rmSync(this.mirrorDir, { recursive: true, force: true });
  }

  private connect(): HerdrConnection {
    if (this.disposed) throw new Error("远端工作区已关闭");
    if (!this.connection || this.connection.failed) this.connection = new HerdrConnection(this.core);
    return this.connection;
  }

  private async call<T>(operation: string, params: object): Promise<T> {
    const output = await this.exec(["python3", "-c", FILES], JSON.stringify([operation, { ...params, cwd: this.configuredCwd }]));
    return JSON.parse(output) as T;
  }

  private async append(id: string, entries: unknown[], create: boolean): Promise<void> {
    let bytes = "";
    for (const entry of entries) bytes += JSON.stringify(entry) + "\n";
    const buffer = Buffer.from(bytes);
    for (let offset = 0; offset < buffer.length; offset += 3 << 20) {
      await this.call("append", { id, create, bytes: buffer.subarray(offset, offset + (3 << 20)).toString("base64") });
    }
  }

  private async syncFiles(): Promise<void> {
    const { cwd, items } = await this.call<{ cwd: string; items: Transcript[] }>("list", {});
    this.cwd = cwd;
    const seen = new Set(items.map((item) => item.id));
    for (const item of items) {
      if (this.disposed) return;
      const previous = this.copies.get(item.id);
      if (previous?.mtime === item.mtime && previous.size === item.size && previous.inode === item.inode) continue;
      const file = path.join(this.mirrorDir, `${item.id}.jsonl`);
      const tmp = file + ".partial";
      // CLI transcripts are append-only during a turn; a replaced inode or a
      // shrink starts from byte zero. The prior snapshot stays readable until done.
      let offset = previous?.inode === item.inode && previous.size < item.size ? previous.size : 0;
      if (offset) await fs.promises.copyFile(file, tmp);
      else await fs.promises.writeFile(tmp, "", { mode: 0o600 });
      while (offset < item.size) {
        const length = Math.min(3 << 20, item.size - offset);
        const bytes = Buffer.from(await this.call<string>("transcript", { id: item.id, offset, length }), "base64");
        if (bytes.length !== length) throw new Error("远端会话在读取时发生变化，请刷新重试");
        await fs.promises.appendFile(tmp, bytes);
        offset += length;
      }
      await fs.promises.utimes(tmp, new Date(item.mtime), new Date(item.mtime));
      await fs.promises.rename(tmp, file);
      this.copies.set(item.id, item);
    }
    for (const id of this.copies.keys()) {
      if (seen.has(id)) continue;
      await fs.promises.rm(path.join(this.mirrorDir, `${id}.jsonl`), { force: true });
      this.copies.delete(id);
    }
  }
}
