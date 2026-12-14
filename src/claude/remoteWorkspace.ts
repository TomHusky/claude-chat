import * as fs from "node:fs";
import * as path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, gunzipSync } from "node:zlib";
import type { SessionKey, SessionStore as SDKSessionStore, SpawnOptions } from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import { sshArgs, startSshClaude, systemSshPath } from "./ssh";
import type { SessionSyncProgress, SubagentOutput } from "../shared";
import { SUBAGENT_TAIL_BYTES, subagentTranscriptOutput } from "./subagents";

const FILES = String.raw`
import base64, gzip, heapq, json, os, re, shutil, stat, sys

op, a = json.loads(sys.stdin.buffer.readline())
root = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.expanduser('~/.claude')
cwd = os.getcwd()
projects = list(dict.fromkeys(os.path.join(root, 'projects', re.sub('[^a-zA-Z0-9]', '-', p))
                             for p in (a.get('cwd') or cwd, os.path.realpath(cwd))))

def transcript(session):
    if not re.fullmatch('[a-zA-Z0-9-]+', session):
        raise ValueError('Invalid session ID')
    candidates = [os.path.join(p, session + '.jsonl') for p in projects]
    return next((p for p in candidates if os.path.isfile(p)), candidates[0])

def check_transcript(f, a):
    stat = os.fstat(f.fileno())
    if (str(stat.st_ino) != a['inode'] or stat.st_size < a['size'] or
            (stat.st_size == a['size'] and stat.st_mtime_ns // 1000000 != a['mtime'])):
        raise ValueError('远端会话在读取时发生变化，请刷新重试')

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
    def record(sid, path):
        try:
            info = os.stat(path)
        except FileNotFoundError:
            return
        if stat.S_ISREG(info.st_mode):
            items[sid] = {'id': sid, 'size': info.st_size, 'mtime': info.st_mtime_ns // 1000000,
                          'inode': str(info.st_ino)}

    if a.get('id'):
        record(a['id'], transcript(a['id']))
    else:
        for folder in projects:
            if not os.path.isdir(folder):
                continue
            with os.scandir(folder) as files:
                for f in files:
                    sid = f.name[:-6]
                    if f.name.endswith('.jsonl') and sid not in items and re.fullmatch('[a-zA-Z0-9-]+', sid):
                        record(sid, f.path)
    recent = heapq.nsmallest(a['limit'], items.values(), key=lambda item: (-item['mtime'], item['id']))
    result = {'cwd': cwd, 'items': recent, 'missing': [sid for sid in a['cachedIds'] if sid not in items]}
elif op in ('transcript', 'stream-transcript'):
    with open(transcript(a['id']), 'rb') as f:
        check_transcript(f, a)
        f.seek(a['offset'])
        remaining = a['length']
        block_size = a.get('blockSize', remaining)
        while remaining:
            amount = min(block_size, remaining)
            data = f.read(amount)
            if len(data) != amount:
                raise ValueError('远端会话在读取时发生变化，请刷新重试')
            sys.stdout.buffer.write(gzip.compress(data, compresslevel=1))
            remaining -= amount
            if remaining:
                sys.stdout.buffer.flush()
                if sys.stdin.buffer.readline() != b'next\n':
                    sys.exit(1)
        check_transcript(f, a)
    sys.exit(0)
elif op == 'subagent-tail':
    agent = a['agentId']
    if not re.fullmatch('[a-zA-Z0-9-]{1,80}', agent):
        raise ValueError('Invalid subagent ID')
    folder = os.path.splitext(transcript(a['id']))[0]
    p = os.path.join(folder, 'subagents', 'agent-' + agent + '.jsonl')
    try:
        with open(p, 'rb') as f:
            start = max(0, os.fstat(f.fileno()).st_size - a['limit'])
            f.seek(start)
            data = f.read(a['limit'])
            result = (data.split(b'\n', 1)[-1] if start else data).decode('utf-8', errors='replace')
    except FileNotFoundError:
        result = ''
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
interface CachedTranscript extends Transcript { localInode: number }
export type RemoteSnapshot = { text: string | null } | { skipped: true };
const RECENT_SESSION_LIMIT = 20;
const TRANSCRIPT_CHUNK_BYTES = 3 << 20;
const TRANSCRIPT_READ_CONCURRENCY = 3;

export class RemoteWorkspace {
  readonly mirrorDir: string;
  readonly storageKey: string;
  readonly sshPath = systemSshPath();
  private readonly commands = new Set<ChildProcess>();
  private syncing?: Promise<void>;
  private cacheUpdates: Promise<void> = Promise.resolve();
  private progress: SessionSyncProgress = { phase: "idle" };
  private onSyncProgress?: (progress: SessionSyncProgress) => void;
  private disposed = false;
  cwd: string;

  constructor(
    readonly host: string,
    private readonly configuredCwd: string,
    readonly cli: string,
    cacheRoot: string,
  ) {
    this.cwd = configuredCwd;
    this.storageKey = createHash("sha256").update(JSON.stringify(["ssh", host, configuredCwd])).digest("hex").slice(0, 20);
    this.mirrorDir = path.join(cacheRoot, "remote", this.storageKey, "transcripts");
    fs.mkdirSync(this.mirrorDir, { recursive: true, mode: 0o700 });
  }

  spawn(options: SpawnOptions, onStderr: (text: string) => void) {
    if (this.disposed) throw new Error("远端工作区已关闭");
    // The SDK prepends the script path when it uses a Node executable.
    const args = options.command === this.cli ? options.args : options.args.slice(1);
    return startSshClaude(this.sshPath, this.host, this.cwd, this.claudeArgs(args), options.signal, onStderr);
  }

  async execClaude(args: string[], input: string): Promise<string> {
    return (await this.execBytes(this.claudeArgs(args), input)).toString("utf8");
  }

  private claudeArgs(args: string[]): string[] {
    if (/\.(?:js|mjs|tsx|ts|jsx)$/.test(this.cli)) return ["node", this.cli, ...args];
    return [this.cli, ...args];
  }

  private async execBytes(argv: string[], input: string): Promise<Buffer> {
    const args = this.commandArgs(argv);
    return new Promise((resolve, reject) => {
      const child = execFile(this.sshPath, args, {
        encoding: "buffer", windowsHide: true, timeout: 25_000, maxBuffer: 32 << 20,
      }, (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.toString("utf8").trim().slice(-2000);
          reject(new Error(detail || (error.killed ? "SSH 远端命令超时或已停止" : `SSH 远端命令未完成（${error.code ?? "未知错误"}）`)));
        } else {
          resolve(stdout);
        }
      });
      this.trackCommand(child);
      child.stdin?.end(input);
    });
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

  async readSubagentOutput(id: string, agentId: string): Promise<SubagentOutput> {
    const tail = await this.call<string>("subagent-tail", { id, agentId, limit: SUBAGENT_TAIL_BYTES });
    const records = tail.split("\n").flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    return subagentTranscriptOutput(records);
  }

  writeFile(file: string, content: string | null): Promise<boolean> {
    return this.call("write", { path: file, content });
  }

  terminalArgs(code: string): string[] {
    return this.commandArgs(["/bin/sh", "-lc", code], true);
  }

  async rename(id: string, title: string): Promise<void> {
    await this.append(id, [{ type: "custom-title", sessionId: id, customTitle: title }], false);
    await this.syncSession(id);
  }

  async delete(id: string): Promise<void> {
    await this.call("delete", { id });
    // A download started before the remote deletion may still be committing its local copy.
    await this.queueCacheUpdate(() => this.removeCachedTranscript(id));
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

  sync(onProgress?: (progress: SessionSyncProgress) => void): Promise<void> {
    if (onProgress) this.onSyncProgress = onProgress;
    if (this.syncing) {
      onProgress?.(this.progress);
      return this.syncing;
    }
    this.setSyncProgress({ phase: "listing" });
    this.syncing = this.queueCacheUpdate(() => this.syncFiles()).then(
      () => this.setSyncProgress({ phase: "idle" }),
      (error) => {
        this.setSyncProgress({ phase: "error" });
        throw error;
      },
    ).finally(() => {
      this.syncing = undefined;
      this.onSyncProgress = undefined;
    });
    return this.syncing;
  }

  syncSession(id: string): Promise<void> {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return Promise.reject(new Error("无效的会话 ID"));
    return this.queueCacheUpdate(() => this.syncFiles(id));
  }

  // List refreshes, individual transcript reads and deletions share the same mirror.
  private queueCacheUpdate(update: () => Promise<void>): Promise<void> {
    const pending = this.cacheUpdates.then(update);
    this.cacheUpdates = pending.catch(() => undefined);
    return pending;
  }

  private setSyncProgress(progress: SessionSyncProgress): void {
    this.progress = progress;
    if (!this.disposed) this.onSyncProgress?.(progress);
  }

  dispose(): void {
    this.disposed = true;
    for (const child of this.commands) child.kill();
  }

  private commandArgs(argv: string[], terminal = false): string[] {
    if (this.disposed) throw new Error("远端工作区已关闭");
    return sshArgs(this.host, this.cwd, argv, terminal);
  }

  private trackCommand(child: ChildProcess): void {
    this.commands.add(child);
    child.once("close", () => this.commands.delete(child));
    child.stdin?.on("error", () => { /* The process exit reports the command failure. */ });
  }

  private async call<T>(operation: string, params: object): Promise<T> {
    const output = await this.execFiles(operation, params);
    return JSON.parse(output.toString("utf8")) as T;
  }

  private execFiles(operation: string, params: object): Promise<Buffer> {
    return this.execBytes(["python3", "-c", FILES], this.fileRequest(operation, params));
  }

  private fileRequest(operation: string, params: object): string {
    return JSON.stringify([operation, { ...params, cwd: this.configuredCwd }]);
  }

  private async readTranscriptChunk(item: Transcript, offset: number, length: number): Promise<Buffer> {
    const compressed = await this.execFiles("transcript", { ...item, offset, length });
    const bytes = gunzipSync(compressed, { maxOutputLength: length });
    if (bytes.length !== length) throw new Error("远端会话在读取时发生变化，请刷新重试");
    return bytes;
  }

  private async streamTranscript(item: Transcript, offset: number, target: string, reportBytes: (bytes: number) => void): Promise<void> {
    const length = item.size - offset;
    const abort = new AbortController();
    const process = spawn(this.sshPath, this.commandArgs(["python3", "-c", FILES]), {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal: abort.signal,
    });
    this.trackCommand(process);
    let stderr = "";
    process.stderr.setEncoding("utf8").on("data", (text: string) => { stderr = (stderr + text).slice(-2000); });
    const exit = new Promise<void>((resolve, reject) => {
      process.once("error", reject);
      process.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `SSH 会话传输进程退出（${code}）`));
      });
    });
    const idleTimer = setTimeout(() => abort.abort(), 30_000);
    let received = 0;
    let reported = 0;
    let nextBlock = TRANSCRIPT_CHUNK_BYTES;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > length) {
          callback(new Error("远端会话输出超过预期长度"));
          return;
        }
        idleTimer.refresh();
        if (received - reported >= (512 << 10)) {
          reportBytes(received - reported);
          reported = received;
        }
        if (received === length) process.stdin.end();
        else if (received >= nextBlock) {
          // Bound the data in flight while disk writes catch up.
          process.stdin.write("next\n");
          nextBlock += TRANSCRIPT_CHUNK_BYTES;
        }
        callback(null, chunk);
      },
    });
    const writing = pipeline(process.stdout, createGunzip(), meter, fs.createWriteStream(target, { flags: "a" }), { signal: abort.signal });
    const transfer = Promise.all([writing, exit]);
    try {
      process.stdin.write(this.fileRequest("stream-transcript", {
        ...item, offset, length, blockSize: TRANSCRIPT_CHUNK_BYTES,
      }) + "\n");
      await transfer;
      if (received !== length) throw new Error("远端会话在读取时发生变化，请刷新重试");
      reportBytes(received - reported);
    } finally {
      clearTimeout(idleTimer);
      abort.abort();
      // Close the writer before the caller can truncate the staging file and retry.
      await writing.catch(() => undefined);
    }
  }

  private async append(id: string, entries: unknown[], create: boolean): Promise<void> {
    let bytes = "";
    for (const entry of entries) bytes += JSON.stringify(entry) + "\n";
    const buffer = Buffer.from(bytes);
    for (let offset = 0; offset < buffer.length; offset += 3 << 20) {
      await this.call("append", { id, create, bytes: buffer.subarray(offset, offset + (3 << 20)).toString("base64") });
    }
  }

  private async readCachedTranscript(id: string): Promise<CachedTranscript | undefined> {
    const file = path.join(this.mirrorDir, `${id}.jsonl`);
    try {
      const [metadata, stat] = await Promise.all([
        fs.promises.readFile(file + ".meta", "utf8"),
        fs.promises.stat(file),
      ]);
      const cached = JSON.parse(metadata) as CachedTranscript;
      // A crash or a concurrent refresh can leave metadata from a different snapshot.
      if (cached.id === id && cached.localInode === stat.ino && cached.size === stat.size &&
          cached.mtime === Math.round(stat.mtimeMs) && typeof cached.inode === "string") return cached;
    } catch {
      // Refresh files with missing or invalid cache metadata in full.
    }
  }

  private async removeCachedTranscript(id: string): Promise<void> {
    const file = path.join(this.mirrorDir, `${id}.jsonl`);
    await Promise.all([
      fs.promises.rm(file, { force: true }),
      fs.promises.rm(file + ".meta", { force: true }),
    ]);
  }

  private async syncFiles(sessionId?: string): Promise<void> {
    const cachedIds = new Set<string>();
    if (sessionId) {
      cachedIds.add(sessionId);
    } else {
      for (const name of await fs.promises.readdir(this.mirrorDir)) {
        const match = /^([a-zA-Z0-9-]+)\.jsonl(?:\.meta)?$/.exec(name);
        if (match) cachedIds.add(match[1]);
      }
    }
    const { cwd, items, missing } = await this.call<{ cwd: string; items: Transcript[]; missing: string[] }>(
      "list", { id: sessionId, limit: RECENT_SESSION_LIMIT, cachedIds: [...cachedIds] },
    );
    this.cwd = cwd;
    const downloads: { item: Transcript; start: number; localInode?: number }[] = [];
    for (const item of items) {
      const previous = await this.readCachedTranscript(item.id);
      if (previous?.mtime === item.mtime && previous.size === item.size && previous.inode === item.inode) continue;
      // CLI transcripts grow by appending during a turn. Replaced or shrunk transcripts are read in full.
      const start = previous?.inode === item.inode && previous.size < item.size ? previous.size : 0;
      downloads.push({ item, start, localInode: previous?.localInode });
    }
    const totalBytes = downloads.reduce((sum, { item, start }) => sum + item.size - start, 0);
    let receivedBytes = 0;
    const reportBytes = (bytes: number) => {
      receivedBytes += bytes;
      if (!sessionId) this.setSyncProgress({ phase: "downloading", receivedBytes, totalBytes });
    };
    if (totalBytes > 0) reportBytes(0);
    for (const { item, start, localInode } of downloads) {
      if (this.disposed) return;
      const file = path.join(this.mirrorDir, `${item.id}.jsonl`);
      const tmp = `${file}.${randomUUID()}.partial`;
      const tmpMetadata = tmp + ".meta";
      try {
        if (start) {
          await fs.promises.copyFile(file, tmp, fs.constants.COPYFILE_FICLONE);
          const source = await fs.promises.stat(file);
          if (source.ino !== localInode || source.size !== start) throw new Error("本机会话缓存已更新，请重试同步");
        } else {
          await fs.promises.writeFile(tmp, "", { mode: 0o600 });
        }
        let offset = start;
        if (item.size - start > TRANSCRIPT_CHUNK_BYTES * TRANSCRIPT_READ_CONCURRENCY) {
          const receivedBefore = receivedBytes;
          try {
            await this.streamTranscript(item, start, tmp, reportBytes);
            offset = item.size;
          } catch {
            if (this.disposed) return;
            await fs.promises.truncate(tmp, start);
            reportBytes(receivedBefore - receivedBytes);
          }
        }
        while (offset < item.size) {
          const reads: Promise<Buffer>[] = [];
          while (offset < item.size && reads.length < TRANSCRIPT_READ_CONCURRENCY) {
            const length = Math.min(TRANSCRIPT_CHUNK_BYTES, item.size - offset);
            reads.push(this.readTranscriptChunk(item, offset, length));
            offset += length;
          }
          // Finish outstanding reads before a retry and write the parts in file order.
          const chunks = await Promise.allSettled(reads);
          if (this.disposed) return;
          for (const chunk of chunks) {
            if (chunk.status === "rejected") throw chunk.reason;
            await fs.promises.appendFile(tmp, chunk.value);
            reportBytes(chunk.value.length);
          }
        }
        await fs.promises.utimes(tmp, new Date(item.mtime), new Date(item.mtime));
        const { ino } = await fs.promises.stat(tmp);
        const metadata: CachedTranscript = { ...item, localInode: ino };
        await fs.promises.writeFile(tmpMetadata, JSON.stringify(metadata), { mode: 0o600 });
        await fs.promises.rename(tmp, file);
        await fs.promises.rename(tmpMetadata, file + ".meta");
      } finally {
        await Promise.all([
          fs.promises.rm(tmp, { force: true }),
          fs.promises.rm(tmpMetadata, { force: true }),
        ]);
      }
    }
    // Keep older cached sessions available until the remote file is actually gone.
    for (const id of missing) {
      if (cachedIds.has(id)) await this.removeCachedTranscript(id);
    }
  }
}
