/**
 * chuanban-dsh-writingset/file-butler - 文件管理积木（受限四动作）
 *
 * 提供 copy_file / move_file / trash_file / stat_file 四个纯路径参数工具：
 * 服务端直接执行复制/移动/入回收站/查元数据，长稿与二进制不经过模型上下文。
 * 安全边界：只接受路径参数、动作内部写死，不存在任意命令通道；路径经
 * ctx.fs.resolve 解析，与 read/write/edit 同等自由度（本地 backend 语义）。
 * trash_file 将文件移入系统回收站（~/.Trash，可恢复），绝不永久删除。
 */

import { existsSync } from 'node:fs';
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

export const name = 'file-butler';
export const inject = ['tools', 'fs'];

const IS_WIN = process.platform === 'win32';

function normalizeComparePath(p: string): string {
  const abs = resolve(p);
  return IS_WIN ? abs.toLowerCase() : abs;
}

function isSamePath(a: string, b: string): boolean {
  return normalizeComparePath(a) === normalizeComparePath(b);
}

function isSubPath(parentDir: string, candidate: string): boolean {
  const p = normalizeComparePath(parentDir);
  const c = normalizeComparePath(candidate);
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

function isRootOrDrivePath(p: string): boolean {
  const trimmed = p.trim();
  if (!trimmed) return true;
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) return true;
  if (/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]*$/.test(trimmed)) return true;
  const resolved = resolve(trimmed);
  const parsed = parse(resolved);
  return resolved === parsed.root || resolved === dirname(resolved);
}

function parsePathArg(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

async function resolveSessionOptions(ctx: any, exec?: any): Promise<{ cwd?: string; signal?: AbortSignal } | undefined> {
  if (!exec || typeof exec !== 'object') return undefined;
  let cwd: string | undefined;
  let wd: any;
  try {
    wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory;
  } catch {
    wd = undefined;
  }
  if (exec.agent) {
    if (wd && typeof wd.ensure === 'function') {
      cwd = await wd.ensure(exec.agent, exec.signal);
    } else if (wd && exec.agent.session && typeof wd.get === 'function') {
      cwd = wd.get(exec.agent.session);
    } else if (typeof exec.agent.session?.header?.cwd === 'string') {
      cwd = exec.agent.session.header.cwd;
    }
  }
  const opts: { cwd?: string; signal?: AbortSignal } = {};
  if (cwd !== undefined) opts.cwd = cwd;
  if (exec.signal !== undefined) opts.signal = exec.signal;
  return Object.keys(opts).length > 0 ? opts : undefined;
}

/** 经 fs 服务解析为 { display, real }：display 供用户阅读，real 供本地动作（0.3.0+ 透传会话工作目录）。 */
async function toRealPath(ctx: any, rawPath: unknown, label: string, exec?: any): Promise<{ display: string; real: string }> {
  const raw = parsePathArg(rawPath, label);
  const opts = await resolveSessionOptions(ctx, exec);
  const target = opts ? await ctx.fs.resolve(raw, opts) : await ctx.fs.resolve(raw);
  return { display: target.displayPath, real: ctx.fs.processPath(target) };
}

/**
 * 若源是文件而目标是已存在的目录（如 move_file("a.md", "archive")），自动将文件名拼入该目录；
 * 同时拦截源目同路径、以及将父目录复制/移入自身子目录的危险操作（Windows 大小写无关比较）。
 */
async function resolveFileOrDirDestination(
  src: { display: string; real: string },
  dst: { display: string; real: string },
): Promise<{ display: string; real: string }> {
  const srcInfo = await stat(src.real);
  let finalDst = dst;
  try {
    const dstInfo = await stat(dst.real);
    if (!srcInfo.isDirectory() && dstInfo.isDirectory()) {
      const fileName = basename(src.real);
      finalDst = {
        display: join(dst.display, fileName),
        real: join(dst.real, fileName),
      };
    }
  } catch {
    // 目标尚不存在，保持原路径
  }
  if (isSamePath(src.real, finalDst.real)) {
    throw new Error(`Source and destination must not be the same path: "${src.display}"`);
  }
  if (srcInfo.isDirectory() && isSubPath(src.real, finalDst.real)) {
    throw new Error(`Cannot copy or move directory "${src.display}" into its own subdirectory "${finalDst.display}"`);
  }
  return finalDst;
}

/** 回收站目标路径：~/.Trash/<原名>.<毫秒时间戳>[-序号]（Windows 为 %USERPROFILE%\.Trash，零 Shell 可恢复），防同秒/同毫秒同名覆盖。 */
function trashDestination(realPath: string): string {
  const base = basename(realPath);
  if (!base || base === '.' || base === '..' || isRootOrDrivePath(realPath)) {
    throw new Error(`Refusing to trash root or invalid directory path: "${realPath}"`);
  }
  const trashDir = join(homedir(), '.Trash');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
  let candidate = join(trashDir, `${base}.${stamp}`);
  let seq = 2;
  while (existsSync(candidate)) {
    candidate = join(trashDir, `${base}.${stamp}-${seq}`);
    seq += 1;
  }
  return candidate;
}

function isCrossVolumeError(error: any, srcReal: string, dstReal: string): boolean {
  if (error?.code === 'EXDEV') return true;
  if (IS_WIN && error?.code === 'EPERM') {
    return parse(resolve(srcReal)).root.toLowerCase() !== parse(resolve(dstReal)).root.toLowerCase();
  }
  return false;
}

/** 跨卷 rename 失败时的回退：先复制再删源（删源仅发生在副本完整落盘之后）。 */
async function moveAcrossDevices(srcReal: string, dstReal: string): Promise<void> {
  if (isSamePath(srcReal, dstReal)) {
    throw new Error(`Refusing cross-device move onto same path: "${srcReal}"`);
  }
  await cp(srcReal, dstReal, { recursive: true, force: true });
  await rm(srcReal, { recursive: true, force: true });
}

export function apply(ctx: any): void {
  ctx.tools.register({
    name: 'copy_file',
    description: 'Copy a file or a whole directory tree to a new path. Runs server-side, so large or binary files bypass the conversation context entirely. Missing parent directories of the destination are created automatically.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Source path to copy (file or directory).' },
        destination: { type: 'string', description: 'Destination path.' },
        overwrite: { type: 'boolean', description: 'Whether an existing destination may be overwritten. Defaults to false to prevent accidental data loss.' },
      },
      required: ['file_path', 'destination'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          source: { type: 'string' },
          destination: { type: 'string' },
          bytes: { type: 'integer' },
          is_directory: { type: 'boolean' },
        },
        required: ['source', 'destination', 'bytes', 'is_directory'],
      },
      render: (_args, v) => [{ type: 'text', text: `Copied ${v.source} \u2192 ${v.destination} (${v.bytes} bytes${v.is_directory ? ', directory tree' : ''})` }],
    },
    async execute(args: { file_path: string; destination: string; overwrite?: boolean }, exec?: any) {
      const overwrite = args.overwrite === true;
      const src = await toRealPath(ctx, args.file_path, 'file_path', exec);
      const rawDst = await toRealPath(ctx, args.destination, 'destination', exec);
      const dst = await resolveFileOrDirDestination(src, rawDst);
      await mkdir(dirname(dst.real), { recursive: true });
      await cp(src.real, dst.real, { recursive: true, force: overwrite, errorOnExist: !overwrite });
      const info = await stat(dst.real);
      return { source: src.display, destination: dst.display, bytes: info.size, is_directory: info.isDirectory() };
    },
  });

  ctx.tools.register({
    name: 'move_file',
    description: 'Move or rename a file or directory to a new path (server-side). Missing parent directories of the destination are created automatically.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Source path to move (file or directory).' },
        destination: { type: 'string', description: 'Destination path.' },
        overwrite: { type: 'boolean', description: 'Whether an existing destination file may be overwritten. Defaults to false to prevent accidental data loss.' },
      },
      required: ['file_path', 'destination'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          source: { type: 'string' },
          destination: { type: 'string' },
          moved: { type: 'boolean' },
        },
        required: ['source', 'destination', 'moved'],
      },
      render: (_args, v) => [{ type: 'text', text: `Moved ${v.source} \u2192 ${v.destination}` }],
    },
    async execute(args: { file_path: string; destination: string; overwrite?: boolean }, exec?: any) {
      const overwrite = args.overwrite === true;
      const src = await toRealPath(ctx, args.file_path, 'file_path', exec);
      const rawDst = await toRealPath(ctx, args.destination, 'destination', exec);
      const dst = await resolveFileOrDirDestination(src, rawDst);
      if (!overwrite && existsSync(dst.real)) {
        throw new Error(`EEXIST: destination already exists: "${dst.display}" (set overwrite: true or use trash_file first)`);
      }
      await mkdir(dirname(dst.real), { recursive: true });
      try {
        await rename(src.real, dst.real);
      } catch (error: any) {
        if (isCrossVolumeError(error, src.real, dst.real)) await moveAcrossDevices(src.real, dst.real);
        else throw error;
      }
      return { source: src.display, destination: dst.display, moved: true };
    },
  });

  ctx.tools.register({
    name: 'trash_file',
    description: 'Move a file or directory into the recoverable trash directory (~/.Trash on macOS/Linux, %USERPROFILE%\\.Trash on Windows), from which it can be restored. This never permanently deletes anything.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path of the file or directory to trash.' },
      },
      required: ['file_path'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          trashed: { type: 'string' },
          trash_path: { type: 'string' },
          restore_hint: { type: 'string' },
        },
        required: ['trashed', 'trash_path', 'restore_hint'],
      },
      render: (_args, v) => [{ type: 'text', text: `Moved to trash (recoverable): ${v.trashed} \u2192 ${v.trash_path}` }],
    },
    async execute(args: { file_path: string }, exec?: any) {
      const src = await toRealPath(ctx, args.file_path, 'file_path', exec);
      const trashPath = trashDestination(src.real);
      await mkdir(dirname(trashPath), { recursive: true });
      try {
        await rename(src.real, trashPath);
      } catch (error: any) {
        if (isCrossVolumeError(error, src.real, trashPath)) await moveAcrossDevices(src.real, trashPath);
        else throw error;
      }
      return {
        trashed: src.display,
        trash_path: trashPath,
        restore_hint: IS_WIN
          ? `Restore from ${dirname(trashPath)} or move it back with move_file.`
          : 'Open the system trash (~/.Trash) to restore, or move it back manually.',
      };
    },
  });

  ctx.tools.register({
    name: 'stat_file',
    description: 'Show metadata of a file or directory: size in bytes, creation and modification times, and type.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to inspect.' },
      },
      required: ['file_path'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string' },
          size_bytes: { type: 'integer' },
          created: { type: 'string' },
          modified: { type: 'string' },
          is_directory: { type: 'boolean' },
        },
        required: ['path', 'size_bytes', 'created', 'modified', 'is_directory'],
      },
      render: (_args, v) => [{ type: 'text', text: `${v.path} \u2014 ${v.size_bytes} bytes, created ${v.created}, modified ${v.modified}${v.is_directory ? ' [directory]' : ''}` }],
    },
    async execute(args: { file_path: string }, exec?: any) {
      const src = await toRealPath(ctx, args.file_path, 'file_path', exec);
      const info = await stat(src.real);
      return {
        path: src.display,
        size_bytes: info.size,
        created: info.birthtime.toISOString(),
        modified: info.mtime.toISOString(),
        is_directory: info.isDirectory(),
      };
    },
  });
}
