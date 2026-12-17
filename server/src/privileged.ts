// Host-side handlers.
// 1) verifyRefBlob: reference images for video generation are stored by the
//    action as registered blobs (ctx.blobs.put) — persistent assets, never
//    temp files. The old writeRefFrame path wrote transcoded JPEGs into a
//    writableWorkDir that, in production, fell through to /tmp; the
//    background generation agent runs in a different filesystem view and
//    media.generate_video could not open those /tmp paths ("No such file
//    or directory", 2026-12-16 《她的一天》第 1 段实证). Now the action
//    puts the verified JPEG into this Space's blob store and this handler
//    confirms the object file really landed on disk (non-empty, decodable
//    mjpeg, sane dimensions) before the task is spawned; the spawned agent
//    then locates the same object by its asset reference, copies it into
//    its own workspace, verifies existence from its side, and only then
//    passes it to media.generate_video.
// 1b) normalizeImage: same decode-verify-re-encode for reference images
//    consumed as base64 by the vision model (generateImage refImages,
//    batchGenerate upstreamImages, reverseImagePrompt).
// 1c) readBlobImageJpeg: read a stored asset's ORIGINAL bytes straight from
//    this Space's blob store (object filename = sha256(blobKey)) and run the
//    same decode-verify-re-encode. Reference images for video/image
//    generation prefer this path so the client's canvas export (which an
//    outdated cached page can corrupt, e.g. 1x1 exports) is only a fallback.
// 2) mergeVideos: really concatenate several video clips into one mp4 file
//    with ffmpeg (normalize size/fps/audio, then concat filter + re-encode).
// 3) searchWebImages: public web image search for the Agent's 找素材 flow —
//    runs the bundled image-search CLI, downloads the chosen candidates
//    (browser-like preflight headers), validates image magic, re-encodes to
//    a bounded JPEG with ffmpeg, and returns the bytes so the action can
//    store them in this Space's blobs (never a hotlinked external URL).
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const privilegedContracts = definePrivilegedContracts({
  verifyRefBlob: {
    // 参考图资产落盘校验：action 已把转码校验过的 JPEG 经 ctx.blobs.put
    // 注册进本 Space 资产存储；这里按 blobKey 定位对象文件，确认它真实
    // 落盘（非 0 字节）、是可解码的 mjpeg 且尺寸正常，才允许发起生成。
    // 返回对象哈希与服务端视角路径，生成端 Agent 按资产引用在自己的
    // 文件系统视角里定位同一文件并复核存在，绝不传跨进程不可见的
    // /tmp 临时路径（2026-12-16 实证失败）。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({
      path: z.string(),
      objectHash: z.string(),
      bytes: z.number(),
      width: z.number(),
      height: z.number(),
    }),
    capabilities: ["fs.read", "process.exec"],
    timeoutMs: 60000,
  },
  normalizeImage: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      dataBase64: z.string().min(1).max(12_000_000),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  readBlobImageJpeg: {
    // 服务端按 blobKey 直接读本 Space 资产存储里的原图字节并转码校验，
    // 参考图不再依赖客户端 canvas 导出（旧版/缓存页面导出的字节不可控，
    // 是「源图无法解码」反复出现的结构性来源）。blob 对象文件名为
    // sha256(blobKey)，位于 <spaceDir>/blobs/objects/<前2位>/<哈希>。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  extractBlobVideoFrame: {
    // Agent @视频 引用需要关键帧作参考图：按 blobKey 直读本 Space 资产存储
    // 里的视频原文件，ffmpeg 抽一帧并转码为已校验的基线 JPEG 返回。
    // 与 readBlobImageJpeg 同一条「服务端原图」通道，不经客户端导出。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  extractBlobVideoPoster: {
    // 视频节点缩略图（海报帧）：按 blobKey 直读本 Space 资产存储里的视频原
    // 文件，ffmpeg 抽中段一帧并转码为已校验的基线 JPEG（长边 ≤640）返回，
    // 由 action 存为海报 blob。节点常态只渲染这张静态图，不再依赖浏览器
    // 对 <video preload="metadata"> 的首帧绘制（该行为在 WebView/多视频
    // 并发时经常只剩黑底，是「视频不见了」的直接原因）。纯本地抽帧，
    // 不消耗任何生成额度。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number() }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  extractBlobVideoLastFrame: {
    // 连贯模式末帧接力：按 blobKey 直读本 Space 资产存储里的分段视频，
    // ffmpeg 抽真实末帧（结尾前约 0.08 秒，避免末帧黑场/截断）转码为校验
    // 过的基线 JPEG 返回，action 存入持久资产并建可见节点，下一段发起前
    // 再经 prepareSpawnRefs/verifyRefBlob 校验落盘后作首帧/强参考传入。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
    }),
    response: z.object({ dataBase64: z.string(), width: z.number(), height: z.number(), atSec: z.number() }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 60000,
  },
  mergeVideos: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      clips: z
        .array(z.object({ dataBase64: z.string().min(1).max(45_000_000) }))
        .min(2)
        .max(12),
    }),
    response: z.object({
      dataBase64: z.string(),
      durationSec: z.number(),
      clipDurations: z.array(z.number()),
    }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 280000,
  },
  mergeBlobVideos: {
    // 服务端按 blobKey 直读本 Space 资产存储里的视频原文件并拼接：
    // 长视频任务链在 completeVideoNode 回调里自动合成时没有客户端参与，
    // 不能要求客户端再把每段字节传一遍。blob 对象文件名为 sha256(blobKey)，
    // 位于 <spaceDir>/blobs/objects/<前2位>/<哈希>，与 readBlobImageJpeg 同源。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKeys: z.array(z.string().min(1).max(300)).min(2).max(12),
      // 连贯模式合成：剪掉第 2 段起每段开头冻结头帧（约 0.1 秒）再硬切，
      // 整片一次转码（不走流复制快速通道），并逐接缝做帧差检查回报。
      continuous: z.boolean().default(false),
    }),
    response: z.object({
      dataBase64: z.string(),
      durationSec: z.number(),
      clipDurations: z.array(z.number()),
      seamReport: z.string().optional(),
    }),
    capabilities: ["fs.read", "fs.write", "process.exec"],
    timeoutMs: 280000,
  },
  readBlobChunk: {
    // 媒体播放/下载的备用通道：按 blobKey 直读本 Space 资产存储里的原
    // 文件，按 [offset, offset+length) 分块回字节。blob 直连地址
    // （./blobs/<…>）在用户生产 WebView 里对 <video> 播放不可靠（直连
    // 报错、fetch 兜底也卡住，实报两轮），而 action 通道是页面与服务端
    // 之间唯一实证可靠的传输：客户端经 getMediaChunk 逐块取回字节、
    // 本地拼成 Blob object URL 播放/下载，不再依赖网关对视频的
    // Range/Content-Type/跨源处理。分块读法。
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      blobKey: z.string().min(1).max(300),
      offset: z.number().int().min(0),
      length: z.number().int().min(1).max(8_000_000),
    }),
    response: z.object({ dataBase64: z.string(), totalBytes: z.number() }),
    capabilities: ["fs.read"],
    timeoutMs: 60000,
  },
  searchWebImages: {
    request: z.object({
      spaceDir: z.string().min(1).max(600),
      query: z.string().trim().min(1).max(200),
      count: z.number().int().min(1).max(8),
    }),
    response: z.object({
      items: z.array(
        z.object({
          title: z.string(),
          description: z.string(),
          sourceUrl: z.string(),
          imageUrl: z.string(),
          dataBase64: z.string(),
          contentType: z.string(),
        }),
      ),
      error: z.string().optional(),
    }),
    capabilities: ["fs.write", "process.exec"],
    timeoutMs: 240000,
  },
});

type ProbeInfo = { width: number; height: number; duration: number; hasAudio: boolean; vcodec: string; acodec: string };

async function probe(path: string): Promise<ProbeInfo> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v", "error",
      "-show_entries", "stream=codec_type,codec_name,width,height",
      "-show_entries", "format=duration",
      "-of", "json",
      path,
    ],
    { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
  );
  const parsed = JSON.parse(stdout) as {
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[];
    format?: { duration?: string };
  };
  const video = parsed.streams?.find((s) => s.codec_type === "video");
  if (!video?.width || !video?.height) throw new Error("片段里没有可用的视频轨");
  const audio = parsed.streams?.find((s) => s.codec_type === "audio");
  return {
    width: video.width,
    height: video.height,
    duration: Number(parsed.format?.duration ?? 0) || 0,
    hasAudio: Boolean(audio),
    vcodec: video.codec_name ?? "",
    acodec: audio?.codec_name ?? "",
  };
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

// 按 blobKey 定位资产对象文件：主位置 <spaceDir>/blobs/objects/<前2位>/<sha256>。
// 找不到时回退扫描各数据区——构建/沙箱环境里 blob 写入根与 spaceDir 可能
// 不一致（实测：沙箱新生成的图片/视频只落在 data-workspaces 数据区，按主
// 位置直读会误报「找不到原图」并卡住长视频任务链与自动合成）。spaceDir
// 本身若指向 .space-build/.space-build-cvm 构建目录，再回退到其父目录
// （Space 根）与父目录下的数据区。0 字节文件视为尚未同步完成，不返回，
// 让上层退避重试而不是拿空文件去转码判死。
async function findBlobObjectPath(spaceDir: string, blobKey: string): Promise<string | null> {
  const hash = createHash("sha256").update(blobKey).digest("hex");
  const rel = join("blobs", "objects", hash.slice(0, 2), hash);
  const roots = [spaceDir];
  const base = basename(spaceDir);
  if (base === ".space-build" || base === ".space-build-cvm") roots.push(dirname(spaceDir));
  const usable = async (path: string): Promise<boolean> => {
    try {
      const st = await stat(path);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  };
  for (const root of roots) {
    const primary = join(root, rel);
    if (await usable(primary)) return primary;
  }
  for (const root of roots) {
    for (const buildDir of [".space-build", ".space-build-cvm"]) {
      try {
        const wsRoot = join(root, buildDir, "data-workspaces");
        const entries = await readdir(wsRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const candidate = join(wsRoot, entry.name, rel);
          if (await usable(candidate)) return candidate;
        }
      } catch { /* 没有该数据区目录 */ }
    }
  }
  return null;
}


// 可写工作目录（2026-12-16 根因修复）：privileged 进程里 spaceDir 可能是
// 只读挂载（实证 EROFS: mkdir '<spaceDir>/material-tmp'），旧代码把所有
// 临时目录都建在 spaceDir 下，于是参考图原图明明在资产存储里、画布上也
// 能显示，读取转码却在建临时目录这一步全军覆没，被误报成「参考图全部
// 无法从服务端读取」并把长视频标 blocked。候选顺序：spaceDir 下（历史
// 位置，生产可写时不变）→ 各数据区 data-workspaces/* 下（沙箱/构建
// 环境的可写数据根）→ 系统临时目录。逐个尝试 mkdir，第一个成功即用。
async function writableWorkDir(spaceDir: string, kind: string, leaf: string): Promise<string> {
  const candidates: string[] = [join(spaceDir, kind, leaf)];
  const roots = [spaceDir];
  const base = basename(spaceDir);
  if (base === ".space-build" || base === ".space-build-cvm") roots.push(dirname(spaceDir));
  for (const root of roots) {
    for (const buildDir of [".space-build", ".space-build-cvm"]) {
      try {
        const wsRoot = join(root, buildDir, "data-workspaces");
        const entries = await readdir(wsRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) candidates.push(join(wsRoot, entry.name, kind, leaf));
        }
      } catch { /* 没有该数据区 */ }
    }
  }
  const spaceHash = createHash("sha256").update(spaceDir).digest("hex").slice(0, 12);
  candidates.push(join(tmpdir(), `muse-canvas-${spaceHash}`, kind, leaf));
  let lastError: unknown = null;
  for (const dir of candidates) {
    try {
      await mkdir(dir, { recursive: true });
      return dir;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("服务端临时目录不可写");
}

// Decode any image bytes (JPEG/PNG/WebP/GIF/BMP/AVIF…) and re-encode them
// as a baseline JPEG, longest side ≤ 1280, then probe the result: it must
// really be an mjpeg stream with sane dimensions (≥64px — a 1x1 canvas
// export or a truncated file is rejected here, not by the generator).
// Throws an Error with a user-readable Chinese message on any failure.
async function transcodeImageToJpeg(rawPath: string, outPath: string): Promise<{ width: number; height: number }> {
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-v", "error",
        "-i", rawPath,
        "-vf", "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease",
        "-frames:v", "1",
        "-q:v", "4",
        outPath,
      ],
      { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
    );
  } catch {
    throw new Error("图片数据无法解码（文件损坏或格式不受支持）");
  }
  let info: { width: number; height: number; codec: string };
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height", "-of", "json", outPath],
      { maxBuffer: 1024 * 1024, timeout: 15000 },
    );
    const parsed = JSON.parse(stdout) as { streams?: { codec_name?: string; width?: number; height?: number }[] };
    const s = parsed.streams?.[0];
    info = { width: s?.width ?? 0, height: s?.height ?? 0, codec: s?.codec_name ?? "" };
  } catch {
    throw new Error("图片转码结果校验失败");
  }
  if (info.codec !== "mjpeg" || info.width < 64 || info.height < 64) {
    throw new Error(`图片尺寸异常（${info.width}×${info.height}），无法用作参考图`);
  }
  return { width: info.width, height: info.height };
}

// 把若干本地视频文件归一化画幅/fps/音轨后 concat 转码成单个 mp4。
// mergeVideos（客户端传字节）与 mergeBlobVideos（服务端直读资产）共用。
const CONTINUOUS_HEAD_TRIM_SEC = 0.1;

async function mergeVideoFiles(
  clipPaths: string[],
  workDir: string,
  // 给定时把成片复制到该路径并返回空 dataBase64（大文件不走 base64 回传，
  // 避免 daemon 响应截断）；不给时维持原行为（读字节回传）。
  keepFilePath?: string,
  // 连贯模式：剪冻结头帧+硬切+整片一次转码，跳过流复制快速通道。
  continuous = false,
): Promise<{ dataBase64: string; durationSec: number; clipDurations: number[]; bytes: number }> {
  const infos: ProbeInfo[] = [];
  for (const path of clipPaths) infos.push(await probe(path));

  // 快速通道：各段编码/画幅/音轨一致时用 concat 解复用 + 流复制拼接
  // （无重编码，秒级完成）。长视频各段出自同一生成管线、参数通常一致；
  // 全量重编码 6 段会超过 action 的墙钟预算，流复制是这类同质片段的正解。
  // 产物时长与各段之和对不上（±2 秒外）则放弃快速通道、走下面的重编码。
  const head = infos[0];
  const uniform = head && infos.every(
    (i) => i.vcodec === head.vcodec && i.width === head.width && i.height === head.height
      && i.hasAudio === head.hasAudio && (!i.hasAudio || i.acodec === head.acodec),
  );
  if (uniform && !continuous) {
    try {
      const listPath = join(workDir, "concat-list.txt");
      const listBody = clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
      await writeFile(listPath, listBody);
      const outPath = join(workDir, "merged-copy.mp4");
      await execFileAsync(
        "ffmpeg",
        ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-movflags", "+faststart", outPath],
        { maxBuffer: 16 * 1024 * 1024, timeout: 60000 },
      );
      const outInfo = await probe(outPath);
      const expect = infos.reduce((s, i) => s + i.duration, 0);
      if (Math.abs(outInfo.duration - expect) <= 2) {
        const meta = {
          durationSec: Math.round(outInfo.duration * 10) / 10,
          clipDurations: infos.map((info) => Math.round(info.duration * 10) / 10),
        };
        if (keepFilePath) {
          await copyFile(outPath, keepFilePath);
          const st = await stat(keepFilePath);
          return { dataBase64: "", bytes: st.size, ...meta };
        }
        const bytes = await readFile(outPath);
        return { dataBase64: bytes.toString("base64"), bytes: bytes.length, ...meta };
      }
    } catch { /* 流复制失败 → 回退重编码拼接 */ }
  }

  // 目标画幅取第一段（等比缩放 + 黑边补齐），上限 1920 宽，避免超大转码。
  const first = infos[0];
  if (!first) throw new Error("没有可合成的片段");
  const scaleDown = Math.min(1, 1920 / first.width, 1920 / first.height);
  const targetW = even(first.width * scaleDown);
  const targetH = even(first.height * scaleDown);

  const ffmpegArgs: string[] = ["-y", "-v", "error"];
  for (const path of clipPaths) ffmpegArgs.push("-i", path);
  // 无音轨的片段补一条等长静音轨，保证 concat 的音视频段数对齐。
  const silentInputIndex = new Map<number, number>();
  infos.forEach((info, i) => {
    if (!info.hasAudio) {
      silentInputIndex.set(i, clipPaths.length + silentInputIndex.size);
      ffmpegArgs.push(
        "-f", "lavfi",
        "-t", String(Math.max(0.1, info.duration)),
        "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
      );
    }
  });

  const filters: string[] = [];
  const concatInputs: string[] = [];
  infos.forEach((info, i) => {
    // 连贯模式第 2 段起剪掉开头冻结头帧再硬切：生成端以末帧起步时开头
    // 常有数帧静止画面，不剪会在接缝处顿一下；音轨同步剪同样时长对齐。
    const trimHead = continuous && i > 0;
    const vTrim = trimHead ? `trim=start=${CONTINUOUS_HEAD_TRIM_SEC},setpts=PTS-STARTPTS,` : "";
    const aTrim = trimHead ? `atrim=start=${CONTINUOUS_HEAD_TRIM_SEC},asetpts=PTS-STARTPTS,` : "";
    filters.push(
      `[${i}:v]${vTrim}scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,` +
        `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`,
    );
    const audioSrc = info.hasAudio ? i : silentInputIndex.get(i);
    filters.push(
      `[${audioSrc}:a]${aTrim}aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`,
    );
    concatInputs.push(`[v${i}][a${i}]`);
  });
  filters.push(
    `${concatInputs.join("")}concat=n=${infos.length}:v=1:a=1[vout][aout]`,
  );

  const outPath = join(workDir, "merged.mp4");
  ffmpegArgs.push(
    "-filter_complex", filters.join(";"),
    "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
    "-c:a", "aac", "-b:a", "128k",
    "-movflags", "+faststart",
    outPath,
  );
  await execFileAsync("ffmpeg", ffmpegArgs, { maxBuffer: 16 * 1024 * 1024, timeout: 240000 });

  const outInfo = await probe(outPath);
  const meta = {
    durationSec: Math.round(outInfo.duration * 10) / 10,
    clipDurations: infos.map((info) => Math.round(info.duration * 10) / 10),
  };
  if (keepFilePath) {
    await copyFile(outPath, keepFilePath);
    const st = await stat(keepFilePath);
    return { dataBase64: "", bytes: st.size, ...meta };
  }
  const bytes = await readFile(outPath);
  return { dataBase64: bytes.toString("base64"), bytes: bytes.length, ...meta };
}

// 逐接缝帧差检查（连贯模式合成时）：取上一段末帧与下一段剪头后首帧，
// 缩到 160×90 灰度逐像素求平均绝对差（0–255，越小接缝越顺）。只做
// 量化报告、不冒充视觉核对；抽帧失败该接缝如实标「未测」。
async function grayFrame(path: string, atSec: number): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync(
      "ffmpeg",
      ["-y", "-v", "error", "-ss", String(Math.max(0, atSec)), "-i", path,
        "-frames:v", "1", "-vf", "scale=160:90,format=gray", "-f", "rawvideo", "-"],
      { maxBuffer: 1024 * 1024, timeout: 30000, encoding: "buffer" },
    );
    const buf = stdout as unknown as Buffer;
    return buf.length >= 160 * 90 ? buf.subarray(0, 160 * 90) : null;
  } catch {
    return null;
  }
}

async function seamDiffReport(clipPaths: string[]): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i + 1 < clipPaths.length; i++) {
    const aPath = clipPaths[i] as string;
    const bPath = clipPaths[i + 1] as string;
    try {
      const aInfo = await probe(aPath);
      const [fa, fb] = await Promise.all([
        grayFrame(aPath, Math.max(0, (aInfo.duration || 1) - 0.08)),
        grayFrame(bPath, CONTINUOUS_HEAD_TRIM_SEC + 0.05),
      ]);
      if (!fa || !fb) {
        parts.push(`接缝${i + 1}（第${i + 1}→${i + 2}段）帧差未测（抽帧失败）`);
        continue;
      }
      let sum = 0;
      for (let px = 0; px < fa.length; px++) sum += Math.abs((fa[px] ?? 0) - (fb[px] ?? 0));
      const mean = Math.round((sum / fa.length) * 10) / 10;
      const label = mean <= 12 ? "顺" : mean <= 28 ? "有轻微跳变" : "跳变明显，建议重做后一段或改分镜模式";
      parts.push(`接缝${i + 1}（第${i + 1}→${i + 2}段）平均帧差 ${mean}/255（${label}）`);
    } catch {
      parts.push(`接缝${i + 1}（第${i + 1}→${i + 2}段）帧差未测`);
    }
  }
  return parts.join("；");
}

export const privilegedHandlers = definePrivilegedHandlers(privilegedContracts, {
  async verifyRefBlob(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("参考图资产尚未落盘到服务端资产存储");
    const info = await stat(objectPath);
    if (!info.isFile() || info.size <= 0) throw new Error("参考图资产文件为空，尚未同步完成");
    let width = 0;
    let height = 0;
    let codec = "";
    try {
      const { stdout } = await execFileAsync(
        "ffprobe",
        ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height", "-of", "json", objectPath],
        { maxBuffer: 1024 * 1024, timeout: 15000 },
      );
      const parsed = JSON.parse(stdout) as { streams?: { codec_name?: string; width?: number; height?: number }[] };
      const s = parsed.streams?.[0];
      width = s?.width ?? 0;
      height = s?.height ?? 0;
      codec = s?.codec_name ?? "";
    } catch {
      throw new Error("参考图资产校验失败（无法解码）");
    }
    if (codec !== "mjpeg" || width < 64 || height < 64) {
      throw new Error(`参考图资产尺寸/格式异常（${codec || "未知格式"} ${width}×${height}），无法用作参考图`);
    }
    return {
      path: objectPath,
      objectHash: basename(objectPath),
      bytes: info.size,
      width,
      height,
    };
  },

  async readBlobImageJpeg(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("服务端资产存储里找不到这张原图");
    const workDir = await writableWorkDir(args.spaceDir, "material-tmp", `blob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const rawPath = join(workDir, "raw.bin");
      const outPath = join(workDir, "out.jpg");
      let raw: Buffer;
      try {
        raw = await readFile(objectPath);
      } catch {
        throw new Error("服务端资产存储里找不到这张原图");
      }
      await writeFile(rawPath, raw);
      const { width, height } = await transcodeImageToJpeg(rawPath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async extractBlobVideoFrame(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("服务端资产存储里找不到这段视频");
    const workDir = await writableWorkDir(args.spaceDir, "material-tmp", `vframe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const rawPath = join(workDir, "raw.bin");
      try {
        const raw = await readFile(objectPath);
        await writeFile(rawPath, raw);
      } catch {
        throw new Error("服务端资产存储里找不到这段视频");
      }
      const info = await probe(rawPath);
      const at = Math.max(0.1, Math.min(1, (info.duration || 1) / 2));
      const framePath = join(workDir, "frame.png");
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-v", "error", "-ss", String(at), "-i", rawPath, "-frames:v", "1", framePath],
          { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
        );
      } catch {
        throw new Error("视频关键帧抽取失败");
      }
      const outPath = join(workDir, "out.jpg");
      const { width, height } = await transcodeImageToJpeg(framePath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async extractBlobVideoPoster(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("服务端资产存储里找不到这段视频");
    const workDir = await writableWorkDir(args.spaceDir, "material-tmp", `poster-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const rawPath = join(workDir, "raw.bin");
      try {
        const raw = await readFile(objectPath);
        await writeFile(rawPath, raw);
      } catch {
        throw new Error("服务端资产存储里找不到这段视频");
      }
      const info = await probe(rawPath);
      const at = Math.max(0.1, Math.min(1, (info.duration || 1) / 2));
      const framePath = join(workDir, "frame.png");
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-v", "error", "-ss", String(at), "-i", rawPath, "-frames:v", "1",
            "-vf", "scale='min(640,iw)':-2", framePath],
          { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
        );
      } catch {
        throw new Error("视频海报帧抽取失败");
      }
      const outPath = join(workDir, "out.jpg");
      const { width, height } = await transcodeImageToJpeg(framePath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async extractBlobVideoLastFrame(args) {
    const objectPath = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!objectPath) throw new Error("服务端资产存储里找不到这段视频");
    const workDir = await writableWorkDir(args.spaceDir, "material-tmp", `tailframe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const rawPath = join(workDir, "raw.bin");
      try {
        const raw = await readFile(objectPath);
        await writeFile(rawPath, raw);
      } catch {
        throw new Error("服务端资产存储里找不到这段视频");
      }
      const info = await probe(rawPath);
      const at = Math.max(0.05, (info.duration || 1) - 0.08);
      const framePath = join(workDir, "frame.png");
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-v", "error", "-ss", String(at), "-i", rawPath, "-frames:v", "1", framePath],
          { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
        );
      } catch {
        throw new Error("视频末帧抽取失败");
      }
      const outPath = join(workDir, "out.jpg");
      const { width, height } = await transcodeImageToJpeg(framePath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height, atSec: Math.round(at * 100) / 100 };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async normalizeImage(args) {
    const workDir = await writableWorkDir(args.spaceDir, "material-tmp", `norm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const rawPath = join(workDir, "raw.bin");
      const outPath = join(workDir, "out.jpg");
      await writeFile(rawPath, Buffer.from(args.dataBase64, "base64"));
      const { width, height } = await transcodeImageToJpeg(rawPath, outPath);
      const bytes = await readFile(outPath);
      return { dataBase64: bytes.toString("base64"), width, height };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async mergeVideos(args) {
    const workDir = await writableWorkDir(args.spaceDir, "merge-tmp", `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const clipPaths: string[] = [];
      for (const [i, clip] of args.clips.entries()) {
        const path = join(workDir, `clip-${i}.bin`);
        await writeFile(path, Buffer.from(clip.dataBase64, "base64"));
        clipPaths.push(path);
      }
      return await mergeVideoFiles(clipPaths, workDir);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async mergeBlobVideos(args) {
    // 单次调用内合并并回传字节：跨 privileged 调用的临时文件不可见
    // （begin/chunk/end 三件套实证 ENOENT），成片绝不留待下一次调用
    // 取回。整段 base64 回传有 daemon 截断上限（42MB 成片实测
    // truncated），成片超限时在本调用内按目标体积压码率重编码再回传。
    const MAX_RETURN_BYTES = 15_000_000;
    const workDir = await writableWorkDir(args.spaceDir, "merge-tmp", `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      const clipPaths: string[] = [];
      for (const blobKey of args.blobKeys) {
        const path = await findBlobObjectPath(args.spaceDir, blobKey);
        if (!path) throw new Error("服务端资产存储里找不到某段视频原文件，无法合成");
        clipPaths.push(path);
      }
      const mergedPath = join(workDir, "merged-final.mp4");
      const merged = await mergeVideoFiles(clipPaths, workDir, mergedPath, args.continuous);
      const seamReport = args.continuous ? await seamDiffReport(clipPaths) : undefined;
      if (merged.bytes <= MAX_RETURN_BYTES) {
        const bytes = await readFile(mergedPath);
        return {
          dataBase64: bytes.toString("base64"),
          durationSec: merged.durationSec,
          clipDurations: merged.clipDurations,
          seamReport,
        };
      }
      const duration = Math.max(1, merged.durationSec);
      const videoKbps = Math.max(400, Math.floor((MAX_RETURN_BYTES * 8) / duration / 1000) - 128);
      const cappedPath = join(workDir, "merged-capped.mp4");
      await execFileAsync(
        "ffmpeg",
        [
          "-y", "-v", "error", "-i", mergedPath,
          "-c:v", "libx264", "-preset", "veryfast",
          "-b:v", `${videoKbps}k`, "-maxrate", `${videoKbps}k`, "-bufsize", `${videoKbps * 2}k`,
          "-c:a", "aac", "-b:a", "96k",
          "-movflags", "+faststart",
          cappedPath,
        ],
        { maxBuffer: 16 * 1024 * 1024, timeout: 240000 },
      );
      const bytes = await readFile(cappedPath);
      return {
        dataBase64: bytes.toString("base64"),
        durationSec: merged.durationSec,
        clipDurations: merged.clipDurations,
        seamReport,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async readBlobChunk(args) {
    const path = await findBlobObjectPath(args.spaceDir, args.blobKey);
    if (!path) throw new Error("服务端资产存储里找不到这个媒体文件");
    const info = await stat(path);
    const fh = await open(path, "r");
    try {
      const want = Math.max(0, Math.min(args.length, info.size - args.offset));
      const buf = Buffer.alloc(want);
      const { bytesRead } = want > 0 ? await fh.read(buf, 0, want, args.offset) : { bytesRead: 0 };
      return { dataBase64: buf.subarray(0, bytesRead).toString("base64"), totalBytes: info.size };
    } finally {
      await fh.close();
    }
  },

  async searchWebImages(args) {
    type SearchResult = {
      media_url?: string;
      thumbnail_cdn_url?: string;
      page_url?: string;
      description?: string;
    };
    let results: SearchResult[] = [];
    try {
      const { stdout } = await execFileAsync(
        "/opt/hatch/bin/image-search",
        [args.query, "--max-results", String(Math.min(16, args.count + 8)), "--language", "zh"],
        { maxBuffer: 16 * 1024 * 1024, timeout: 60000 },
      );
      const parsed = JSON.parse(stdout) as { results?: SearchResult[] };
      results = Array.isArray(parsed.results) ? parsed.results : [];
    } catch (e) {
      return { items: [], error: `网络搜图失败：${e instanceof Error ? e.message.slice(0, 200) : "未知错误"}` };
    }
    // 优先简单 HTTPS media_url（无 query/fragment），其余保持原序；按 URL 去重。
    const seen = new Set<string>();
    const candidates = results
      .map((r, i) => ({ r, i, url: r.media_url ?? r.thumbnail_cdn_url ?? "" }))
      .filter(({ url }) => {
        if (!url.startsWith("https://") || seen.has(url)) return false;
        seen.add(url);
        return true;
      })
      .sort((a, b) => {
        const simple = (u: string) => (/^https:\/\/[^?#]+$/.test(u) ? 0 : 1);
        return simple(a.url) - simple(b.url) || a.i - b.i;
      });

    const workDir = await writableWorkDir(args.spaceDir, "material-tmp", `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    const items: {
      title: string;
      description: string;
      sourceUrl: string;
      imageUrl: string;
      dataBase64: string;
      contentType: string;
    }[] = [];
    const isImageMagic = (b: Buffer): boolean => {
      if (b.length < 12) return false;
      if (b[0] === 0xff && b[1] === 0xd8) return true; // JPEG
      if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true; // PNG
      if (b.subarray(0, 4).toString("ascii") === "GIF8") return true;
      if (b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return true;
      if (b.subarray(4, 8).toString("ascii") === "ftyp") return true; // AVIF/HEIC，转码后落 JPEG
      if (b[0] === 0x42 && b[1] === 0x4d) return true; // BMP
      return false;
    };
    const fetchOne = async (
      r: SearchResult,
      url: string,
      slot: number,
    ): Promise<(typeof items)[number] | null> => {
      const rawPath = join(workDir, `raw-${slot}.bin`);
      const jpgPath = join(workDir, `img-${slot}.jpg`);
      try {
        // 浏览器式预检（跨站 Referer）：部分图片站拒绝 HEAD 但 GET 正常，
        // 预检失败不直接淘汰，以同样带 Referer 的真实下载结果为准。
        await execFileAsync(
          "curl",
          [
            "-fsSLI", "-A", "Mozilla/5.0",
            "-H", "Accept: image/png,image/jpeg,image/gif,image/webp,image/*;q=0.5",
            "-H", "Referer: https://example.com/",
            "--connect-timeout", "5", "--max-time", "8",
            url,
          ],
          { maxBuffer: 1024 * 1024, timeout: 12000 },
        ).catch(() => undefined);
        await execFileAsync(
          "curl",
          [
            "-fsSL", "-A", "Mozilla/5.0",
            "-H", "Accept: image/png,image/jpeg,image/gif,image/webp,image/*;q=0.5",
            "-H", "Referer: https://example.com/",
            "--connect-timeout", "5", "--max-time", "20",
            "--max-filesize", String(16 * 1024 * 1024),
            "-o", rawPath, url,
          ],
          { maxBuffer: 1024 * 1024, timeout: 25000 },
        );
        const info = await stat(rawPath);
        if (info.size < 2048 || info.size > 16 * 1024 * 1024) return null;
        const head = (await readFile(rawPath)).subarray(0, 16);
        if (!isImageMagic(head)) return null;
        // 统一转存为有界 JPEG（长边 ≤1600），避免超大原图与 AVIF 等格式问题。
        await execFileAsync(
          "ffmpeg",
          ["-y", "-v", "error", "-i", rawPath, "-vf", "scale='min(1600,iw)':-2", "-frames:v", "1", "-q:v", "3", jpgPath],
          { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
        );
        let bytes = await readFile(jpgPath);
        if (bytes.length > 6 * 1024 * 1024) {
          await execFileAsync(
            "ffmpeg",
            ["-y", "-v", "error", "-i", rawPath, "-vf", "scale='min(1100,iw)':-2", "-frames:v", "1", "-q:v", "5", jpgPath],
            { maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
          );
          bytes = await readFile(jpgPath);
        }
        if (bytes.length < 2048 || bytes.length > 8 * 1024 * 1024) return null;
        let host = "";
        try { host = new URL(r.page_url ?? url).hostname; } catch { host = ""; }
        return {
          title: `${args.query} 素材${host ? `（${host}）` : ""}`.slice(0, 120),
          description: (r.description ?? "").slice(0, 500),
          sourceUrl: (r.page_url ?? url).slice(0, 1000),
          imageUrl: url.slice(0, 1000),
          dataBase64: bytes.toString("base64"),
          contentType: "image/jpeg",
        };
      } catch {
        return null;
      }
    };
    try {
      // 并行下载前若干候选（单请求有 30 秒墙钟预算，逐张串行会超时），
      // 按候选原序取成功的前 count 张并编号。
      const pool = candidates.slice(0, Math.min(candidates.length, args.count + 6));
      const settled = await Promise.all(pool.map(({ r, url }, slot) => fetchOne(r, url, slot)));
      for (const item of settled) {
        if (!item || items.length >= args.count) continue;
        item.title = item.title.replace("素材", `素材 ${items.length + 1}`);
        items.push(item);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (items.length === 0) {
      return { items, error: "网络搜图没有找到可下载的图片（候选均无法通过下载校验）" };
    }
    return { items };
  },
});
