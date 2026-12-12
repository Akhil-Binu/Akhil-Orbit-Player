/**
 * Universal Client-Side Codec Engine (VLC-Grade Codec Parity)
 *
 * Powers 100% private, in-browser decoding, remuxing, audio-bridging, and transcoding
 * for virtually every container and codec supported by VLC Media Player:
 *  - Containers: MKV, MP4, MOV, AVI, FLV, WMV/ASF, MPEG-TS/M2TS, MPEG-PS/VOB, WebM, OGG, 3GP, RMVB, MXF
 *  - Video Codecs: H.264/AVC, H.265/HEVC, VP8, VP9, AV1, MPEG-4 (DivX/Xvid), MPEG-1/2, WMV1/2/3, VC-1, ProRes, Theora, FLV1, VP6, MJPEG
 *  - Audio Codecs: AAC, AC-3 (Dolby Digital), E-AC-3 (Dolby Digital Plus), DTS/DTS-HD, TrueHD, MP3, MP2, Opus, Vorbis, FLAC, ALAC, WMA, PCM, AMR, APE, WavPack
 *  - Subtitles: Embedded SRT, ASS, SSA, WebVTT, mov_text (TX3G) extraction
 *
 * Uses WORKERFS zero-copy file mounting so multi-GB local files can be read directly
 * from disk without exceeding browser RAM limits.
 */

import { FFmpeg, FFFSType } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import { convertSubtitleToVtt, decodeSubtitleBuffer } from './mediaMetadata';

export interface CodecJobProgress {
  stage: 'loading-core' | 'mounting' | 'processing' | 'finalizing';
  progress: number; // 0 to 100
  message: string;
  detail?: string;
}

export type RemuxTranscodeMode = 'remux-copy' | 'remux-audio-aac' | 'full-transcode';

const CORE_CDN_SOURCES = [
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm',
  'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm',
];

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;
let cachedCoreUrlsPromise: Promise<{ coreURL: string; wasmURL: string }> | null = null;
let isBusy = false;
let jobCounter = 0;

/**
 * Fetches and caches the FFmpeg WASM core & JS blobs once per browser session
 * so both one-shot jobs and real-time StreamingAudioBridge workers start cleanly.
 */
async function getFFmpegCoreBlobUrls(
  onProgress?: (p: CodecJobProgress) => void
): Promise<{ coreURL: string; wasmURL: string }> {
  if (cachedCoreUrlsPromise) {
    return cachedCoreUrlsPromise;
  }

  cachedCoreUrlsPromise = (async () => {
    let lastError: unknown = null;
    for (const baseUrl of CORE_CDN_SOURCES) {
      try {
        onProgress?.({
          stage: 'loading-core',
          progress: 25,
          message: 'Loading Universal Codec Core...',
          detail: 'Preparing E-AC-3 / AC-3 / DTS / TrueHD / H.265 / DivX decoders in WebAssembly',
        });

        const [coreURL, wasmURL] = await Promise.all([
          toBlobURL(`${baseUrl}/ffmpeg-core.js`, 'text/javascript'),
          toBlobURL(`${baseUrl}/ffmpeg-core.wasm`, 'application/wasm'),
        ]);
        return { coreURL, wasmURL };
      } catch (err) {
        lastError = err;
        console.warn(`[CodecEngine] Failed loading FFmpeg core from ${baseUrl}:`, err);
      }
    }
    cachedCoreUrlsPromise = null;
    throw new Error(
      `Could not load Universal Codec Engine (FFmpeg WASM). Check internet connection for initial core cache. (${String(lastError)})`
    );
  })();

  return cachedCoreUrlsPromise;
}

async function loadFFmpegWithTimeout(
  ffmpeg: FFmpeg,
  coreURL: string,
  wasmURL: string,
  timeoutMs: number = 25000
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ffmpeg.load({ coreURL, wasmURL }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try {
            ffmpeg.terminate();
          } catch {
            // ignore
          }
          reject(new Error('Codec worker startup timed out. Please retry.'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Lazy-loads the FFmpeg WebAssembly core (single-threaded, works everywhere without COOP/COEP headers).
 */
export async function ensureFFmpegLoaded(
  onProgress?: (p: CodecJobProgress) => void
): Promise<FFmpeg> {
  if (ffmpegInstance && ffmpegInstance.loaded) {
    return ffmpegInstance;
  }

  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = (async () => {
    onProgress?.({
      stage: 'loading-core',
      progress: 5,
      message: 'Initializing Universal Codec Engine (FFmpeg WASM)...',
      detail: 'First-time load caches locally in your browser (~30 MB). Zero files leave your device.',
    });

    const { coreURL, wasmURL } = await getFFmpegCoreBlobUrls(onProgress);
    const ffmpeg = new FFmpeg();

    onProgress?.({
      stage: 'loading-core',
      progress: 75,
      message: 'Starting Codec Worker...',
    });

    await loadFFmpegWithTimeout(ffmpeg, coreURL, wasmURL, 25000);
    ffmpegInstance = ffmpeg;
    onProgress?.({
      stage: 'loading-core',
      progress: 100,
      message: 'Universal Codec Engine Ready',
    });
    return ffmpeg;
  })();

  try {
    return await loadPromise;
  } catch (err) {
    loadPromise = null;
    throw err;
  }
}

/**
 * Cancels any currently running codec job by terminating the FFmpeg worker cleanly.
 */
export function cancelActiveCodecJob(): void {
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // ignore
    }
    ffmpegInstance = null;
    loadPromise = null;
    isBusy = false;
  }
}

export function isCodecEngineBusy(): boolean {
  return isBusy;
}

/**
 * Mounts a local File into FFmpeg using WORKERFS (zero-copy, supports multi-GB files).
 * Falls back to MEMFS writeFile for smaller files if WORKERFS fails.
 */
async function mountInputFile(
  ffmpeg: FFmpeg,
  file: File,
  jobId: number
): Promise<{ inputPath: string; cleanup: () => Promise<void> }> {
  const mountDir = `/in_${jobId}`;
  try {
    await ffmpeg.createDir(mountDir);
    const mountedOk = await ffmpeg.mount(FFFSType.WORKERFS, { files: [file] }, mountDir);
    if (!mountedOk) {
      throw new Error('FFmpeg WORKERFS mount returned false');
    }
    return {
      inputPath: `${mountDir}/${file.name}`,
      cleanup: async () => {
        try {
          await ffmpeg.unmount(mountDir);
        } catch {
          // ignore
        }
        try {
          await ffmpeg.deleteDir(mountDir);
        } catch {
          // ignore
        }
      },
    };
  } catch (mountErr) {
    console.warn('[CodecEngine] WORKERFS mount unavailable, falling back to MEMFS:', mountErr);
    try {
      await ffmpeg.deleteDir(mountDir);
    } catch {
      // ignore
    }

    if (file.size > 750 * 1024 * 1024) {
      throw new Error(
        'File exceeds browser in-memory buffer limit (750 MB) without WORKERFS support.'
      );
    }

    const ext = file.name.split('.').pop()?.toLowerCase() || 'bin';
    const memPath = `/mem_input_${jobId}.${ext}`;
    const bytes = new Uint8Array(await file.arrayBuffer());
    await ffmpeg.writeFile(memPath, bytes);
    return {
      inputPath: memPath,
      cleanup: async () => {
        try {
          await ffmpeg.deleteFile(memPath);
        } catch {
          // ignore
        }
      },
    };
  }
}

/**
 * Converts a FileData result from ffmpeg.readFile into a Blob URL safely.
 */
function fileDataToBlobUrl(data: Uint8Array | string, mimeType: string): string {
  if (typeof data === 'string') {
    const blob = new Blob([data], { type: mimeType });
    return URL.createObjectURL(blob);
  }
  // Ensure an owned ArrayBuffer for strict TypeScript BlobPart compatibility
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const blob = new Blob([copy.buffer], { type: mimeType });
  return URL.createObjectURL(blob);
}

/**
 * Extracts and decodes ANY embedded audio track (AC-3, E-AC-3, DTS, TrueHD, WMA, Opus, FLAC, Vorbis, PCM, MP2, MP3, AAC)
 * from ANY container (MKV, MP4, AVI, TS, MOV, FLV, WMV, VOB) into a universally playable browser Audio Blob URL.
 *
 * Ideal for:
 *  1. Fixing silent MKV/MP4 playback (AC-3 / DTS / TrueHD audio) while keeping hardware video decoding!
 *  2. Switching between multiple embedded audio languages in MKV, AVI, TS, MOV, and MP4!
 */
export async function extractUniversalAudioTrack(
  file: File,
  audioStreamIndex: number,
  codecHint?: string,
  onProgress?: (p: CodecJobProgress) => void
): Promise<string> {
  if (isBusy) {
    cancelActiveCodecJob();
  }
  isBusy = true;
  const currentJobId = ++jobCounter;

  let cleanupInput: (() => Promise<void>) | null = null;
  const outputPath = `/audio_out_${currentJobId}.m4a`;
  let ffmpeg: FFmpeg | null = null;

  const progressHandler = ({ progress }: { progress: number; time: number }) => {
    const pct = Math.max(0, Math.min(99, Math.round((progress || 0) * 100)));
    onProgress?.({
      stage: 'processing',
      progress: pct,
      message: `Decoding audio stream #${audioStreamIndex + 1}${codecHint ? ` (${codecHint})` : ''}...`,
      detail: `${pct}% complete — converting to browser-compatible AAC Stereo`,
    });
  };

  try {
    ffmpeg = await ensureFFmpegLoaded(onProgress);
    onProgress?.({
      stage: 'mounting',
      progress: 0,
      message: `Mounting ${file.name}...`,
      detail: 'Direct local disk stream via WORKERFS',
    });

    const mounted = await mountInputFile(ffmpeg, file, currentJobId);
    cleanupInput = mounted.cleanup;

    ffmpeg.on('progress', progressHandler);

    const upperCodec = (codecHint || '').toUpperCase();
    const canStreamCopyAac = upperCodec === 'AAC';

    let exitCode = 1;
    if (canStreamCopyAac) {
      onProgress?.({
        stage: 'processing',
        progress: 10,
        message: `Fast-extracting AAC audio track #${audioStreamIndex + 1}...`,
        detail: 'Stream-copy mode (lossless)',
      });
      exitCode = await ffmpeg.exec([
        '-i', mounted.inputPath,
        '-map', `0:a:${audioStreamIndex}`,
        '-vn', '-sn',
        '-c:a', 'copy',
        '-movflags', '+faststart',
        outputPath,
      ]);
    }

    if (exitCode !== 0) {
      onProgress?.({
        stage: 'processing',
        progress: 5,
        message: `Decoding ${codecHint || 'audio'} track #${audioStreamIndex + 1} to AAC...`,
        detail: 'Universal Audio Codec Bridge (AC-3 / E-AC-3 / DTS / TrueHD / FLAC / Opus / WMA -> AAC)',
      });
      exitCode = await ffmpeg.exec([
        '-i', mounted.inputPath,
        '-map', `0:a:${audioStreamIndex}`,
        '-vn', '-sn',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ac', '2',
        '-ar', '48000',
        '-movflags', '+faststart',
        outputPath,
      ]);
    }

    if (exitCode !== 0) {
      throw new Error(`FFmpeg failed to extract audio track #${audioStreamIndex + 1} (exit code ${exitCode})`);
    }

    onProgress?.({
      stage: 'finalizing',
      progress: 99,
      message: 'Preparing synchronized audio stream...',
    });

    const data = await ffmpeg.readFile(outputPath);
    return fileDataToBlobUrl(data, 'audio/mp4');
  } finally {
    if (ffmpeg) {
      ffmpeg.off('progress', progressHandler);
      try {
        await ffmpeg.deleteFile(outputPath);
      } catch {
        // ignore
      }
    }
    if (cleanupInput) {
      await cleanupInput();
    }
    isBusy = false;
  }
}

/**
 * Extracts an embedded text-based subtitle stream (SRT, ASS, SSA, mov_text, WebVTT)
 * from MKV/MP4/TS containers directly into a normalized WebVTT Blob URL + text payload.
 */
export async function extractUniversalSubtitleTrack(
  file: File,
  subtitleStreamIndex: number,
  onProgress?: (p: CodecJobProgress) => void
): Promise<{ url: string; vttText: string }> {
  if (isBusy) {
    cancelActiveCodecJob();
  }
  isBusy = true;
  const currentJobId = ++jobCounter;

  let cleanupInput: (() => Promise<void>) | null = null;
  const vttOutputPath = `/sub_out_${currentJobId}.vtt`;
  const srtOutputPath = `/sub_out_${currentJobId}.srt`;
  let ffmpeg: FFmpeg | null = null;

  const progressHandler = ({ progress }: { progress: number; time: number }) => {
    const pct = Math.max(5, Math.min(98, Math.round((progress || 0) * 100)));
    onProgress?.({
      stage: 'processing',
      progress: pct,
      message: `Extracting subtitle track #${subtitleStreamIndex + 1} (${pct}%)...`,
      detail: 'Demuxing embedded text stream locally',
    });
  };

  const decodeFileData = (data: Uint8Array | string): string => {
    if (typeof data === 'string') return data;
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return decodeSubtitleBuffer(copy.buffer);
  };

  try {
    ffmpeg = await ensureFFmpegLoaded(onProgress);
    onProgress?.({
      stage: 'mounting',
      progress: 5,
      message: `Mounting ${file.name} for subtitle extraction...`,
    });

    const mounted = await mountInputFile(ffmpeg, file, currentJobId);
    cleanupInput = mounted.cleanup;

    ffmpeg.on('progress', progressHandler);

    let normalizedVtt = '';

    // 1. Primary path: Direct WebVTT transcode (skipping video/audio decoding)
    const vttCode = await ffmpeg.exec([
      '-i', mounted.inputPath,
      '-map', `0:s:${subtitleStreamIndex}`,
      '-vn', '-an', '-dn',
      '-c:s', 'webvtt',
      '-f', 'webvtt',
      vttOutputPath,
    ]);

    if (vttCode === 0) {
      try {
        const data = await ffmpeg.readFile(vttOutputPath);
        const rawVtt = decodeFileData(data);
        if (rawVtt.includes('-->')) {
          normalizedVtt = convertSubtitleToVtt(rawVtt, 'embedded.vtt');
        }
      } catch {
        // fall through to SRT fallback
      }
    }

    // 2. Fallback path: Extract as SubRip (.srt) and convert cleanly in JS
    // (Handles mov_text / ASS / SSA edge cases where FFmpeg's webvtt muxer fails or outputs empty cues)
    if (!normalizedVtt) {
      const srtCode = await ffmpeg.exec([
        '-i', mounted.inputPath,
        '-map', `0:s:${subtitleStreamIndex}`,
        '-vn', '-an', '-dn',
        '-c:s', 'srt',
        '-f', 'srt',
        srtOutputPath,
      ]);

      if (srtCode !== 0) {
        throw new Error(`Unable to extract subtitle track #${subtitleStreamIndex + 1} (may be bitmap PGS/VobSub).`);
      }

      const data = await ffmpeg.readFile(srtOutputPath);
      const rawSrt = decodeFileData(data);
      normalizedVtt = convertSubtitleToVtt(rawSrt, 'embedded.srt');
    }

    if (!normalizedVtt.includes('-->')) {
      throw new Error(`Subtitle track #${subtitleStreamIndex + 1} contained no text cues.`);
    }

    onProgress?.({
      stage: 'finalizing',
      progress: 100,
      message: 'Subtitle track ready',
    });

    const blob = new Blob([normalizedVtt], { type: 'text/vtt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    return { url, vttText: normalizedVtt };
  } finally {
    if (ffmpeg) {
      ffmpeg.off('progress', progressHandler);
      try { await ffmpeg.deleteFile(vttOutputPath); } catch { /* ignore */ }
      try { await ffmpeg.deleteFile(srtOutputPath); } catch { /* ignore */ }
    }
    if (cleanupInput) {
      await cleanupInput();
    }
    isBusy = false;
  }
}

/**
 * Remuxes or transcodes ANY video format (AVI, WMV, DivX, Xvid, MPEG-2, VOB, MKV, FLV, MOV, TS, HEVC, ProRes, RMVB, etc.)
 * into a browser-native H.264/AAC MP4 Blob URL with smart speed-first fallback:
 *   1. remux-copy (50x–200x speed, zero quality loss)
 *   2. remux-audio-aac (video stream copy + AAC audio transcode)
 *   3. full-transcode (universal libx264 ultrafast + AAC)
 */
export async function remuxOrTranscodeVideo(
  file: File,
  preferredMode: RemuxTranscodeMode,
  onProgress?: (p: CodecJobProgress) => void
): Promise<{ url: string; appliedMode: RemuxTranscodeMode }> {
  // 32-bit browser WebAssembly MEMFS cannot hold multi-GB output MP4 files without OOM-crashing the tab.
  const MAX_FULL_REMUX_BYTES = 500 * 1024 * 1024;
  if (file.size > MAX_FULL_REMUX_BYTES) {
    const sizeGb = (file.size / (1024 * 1024 * 1024)).toFixed(2);
    throw new Error(
      `File is ${sizeGb} GB — full-file MP4 remuxing exceeds browser WebAssembly memory (500 MB limit). Use the Real-Time Streaming Audio Bridge instead.`
    );
  }

  if (isBusy) {
    cancelActiveCodecJob();
  }
  isBusy = true;
  const currentJobId = ++jobCounter;

  let cleanupInput: (() => Promise<void>) | null = null;
  const outputPath = `/video_out_${currentJobId}.mp4`;
  let ffmpeg: FFmpeg | null = null;
  let activeModeLabel = 'Remuxing';

  const progressHandler = ({ progress }: { progress: number; time: number }) => {
    const pct = Math.max(0, Math.min(99, Math.round((progress || 0) * 100)));
    onProgress?.({
      stage: 'processing',
      progress: pct,
      message: `${activeModeLabel} (${pct}%)`,
      detail: '100% local in-browser conversion — zero files uploaded',
    });
  };

  try {
    ffmpeg = await ensureFFmpegLoaded(onProgress);
    onProgress?.({
      stage: 'mounting',
      progress: 0,
      message: `Mounting ${file.name}...`,
      detail: 'Streaming directly from local disk',
    });

    const mounted = await mountInputFile(ffmpeg, file, currentJobId);
    cleanupInput = mounted.cleanup;

    ffmpeg.on('progress', progressHandler);

    const runAttempt = async (mode: RemuxTranscodeMode): Promise<boolean> => {
      try {
        await ffmpeg!.deleteFile(outputPath);
      } catch {
        // ignore
      }

      let args: string[];
      if (mode === 'remux-copy') {
        activeModeLabel = 'Fast Stream-Copy Remuxing to MP4';
        args = [
          '-i', mounted.inputPath,
          '-map', '0:v:0',
          '-map', '0:a:0?',
          '-c', 'copy',
          '-movflags', '+faststart',
          outputPath,
        ];
      } else if (mode === 'remux-audio-aac') {
        activeModeLabel = 'Fast Video Copy + Audio Decode (AAC)';
        args = [
          '-i', mounted.inputPath,
          '-map', '0:v:0',
          '-map', '0:a:0?',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-ac', '2',
          '-ar', '48000',
          '-movflags', '+faststart',
          outputPath,
        ];
      } else {
        activeModeLabel = 'Universal Video & Audio Transcoding (H.264 + AAC)';
        args = [
          '-i', mounted.inputPath,
          '-map', '0:v:0',
          '-map', '0:a:0?',
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-crf', '23',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-ac', '2',
          '-ar', '48000',
          '-movflags', '+faststart',
          outputPath,
        ];
      }

      onProgress?.({
        stage: 'processing',
        progress: 2,
        message: `${activeModeLabel}...`,
        detail: mode === 'full-transcode'
          ? 'Decoding non-web video codec (WMV / DivX / Xvid / MPEG-2 / HEVC / ProRes)'
          : 'Preserving original video stream at maximum speed',
      });

      const code = await ffmpeg!.exec(args);
      return code === 0;
    };

    // Progressive fallback ladder: always try fastest lossless mode first!
    const ladder: RemuxTranscodeMode[] =
      preferredMode === 'remux-copy'
        ? ['remux-copy', 'remux-audio-aac', 'full-transcode']
        : preferredMode === 'remux-audio-aac'
          ? ['remux-audio-aac', 'full-transcode']
          : ['full-transcode'];

    let succeededMode: RemuxTranscodeMode | null = null;
    for (const mode of ladder) {
      const ok = await runAttempt(mode);
      if (ok) {
        succeededMode = mode;
        break;
      }
    }

    if (!succeededMode) {
      throw new Error('Universal Codec Engine could not decode this media file.');
    }

    onProgress?.({
      stage: 'finalizing',
      progress: 99,
      message: 'Finalizing playable stream...',
    });

    const data = await ffmpeg.readFile(outputPath);
    const url = fileDataToBlobUrl(data, 'video/mp4');
    return { url, appliedMode: succeededMode };
  } finally {
    if (ffmpeg) {
      ffmpeg.off('progress', progressHandler);
      try {
        await ffmpeg.deleteFile(outputPath);
      } catch {
        // ignore
      }
    }
    if (cleanupInput) {
      await cleanupInput();
    }
    isBusy = false;
  }
}

/**
 * Decodes ANY standalone audio file (.wma, .ac3, .eac3, .dts, .alac, .aiff, .ape, .wv, .amr, .mka, .caf, .mp2, .opus, .flac)
 * into a universally playable M4A (AAC) Blob URL when native HTML5 <audio> cannot decode it.
 */
export async function transcodeUniversalAudioFile(
  file: File,
  onProgress?: (p: CodecJobProgress) => void
): Promise<string> {
  if (isBusy) {
    cancelActiveCodecJob();
  }
  isBusy = true;
  const currentJobId = ++jobCounter;

  let cleanupInput: (() => Promise<void>) | null = null;
  const outputPath = `/standalone_audio_${currentJobId}.m4a`;
  let ffmpeg: FFmpeg | null = null;

  const progressHandler = ({ progress }: { progress: number; time: number }) => {
    const pct = Math.max(0, Math.min(99, Math.round((progress || 0) * 100)));
    onProgress?.({
      stage: 'processing',
      progress: pct,
      message: `Decoding ${file.name} (${pct}%)`,
      detail: 'Converting audio codec to universal AAC in-browser',
    });
  };

  try {
    ffmpeg = await ensureFFmpegLoaded(onProgress);
    const mounted = await mountInputFile(ffmpeg, file, currentJobId);
    cleanupInput = mounted.cleanup;

    ffmpeg.on('progress', progressHandler);

    const exitCode = await ffmpeg.exec([
      '-i', mounted.inputPath,
      '-vn',
      '-c:a', 'aac',
      '-b:a', '256k',
      '-ac', '2',
      '-ar', '48000',
      '-movflags', '+faststart',
      outputPath,
    ]);

    if (exitCode !== 0) {
      throw new Error(`Failed to decode audio file ${file.name}`);
    }

    const data = await ffmpeg.readFile(outputPath);
    return fileDataToBlobUrl(data, 'audio/mp4');
  } finally {
    if (ffmpeg) {
      ffmpeg.off('progress', progressHandler);
      try {
        await ffmpeg.deleteFile(outputPath);
      } catch {
        // ignore
      }
    }
    if (cleanupInput) {
      await cleanupInput();
    }
    isBusy = false;
  }
}

// =====================================================================
// Real-Time Chunked MSE Streaming Audio Bridge
// Instant playback (~1-2s start) for multi-hour E-AC-3 (DDP 5.1 / A/52 B),
// AC-3, DTS, DTS-HD, TrueHD, WMA, and multi-track MKV/MP4/AVI/TS movies!
// =====================================================================

export interface StreamingAudioStatus {
  state: 'initializing' | 'buffering' | 'ready' | 'error';
  message: string;
  bufferedAheadSec: number;
  currentChunkIndex: number;
}

export interface StreamingAudioBridgeOptions {
  file: File;
  audioStreamIndex: number;
  codecLabel?: string;
  initialTimeSec?: number;
  totalDurationSec?: number;
  onStatus?: (status: StreamingAudioStatus) => void;
  onChunkReady?: (chunkStartSec: number, chunkEndSec: number) => void;
}

const STREAM_CHUNK_SEC = 25;
const STREAM_PREFETCH_CHUNKS = 3; // Buffer 75s ahead of playhead
const WORKER_RECYCLE_AFTER_CHUNKS = 16; // Proactively recycle WASM worker every ~6.5 min of decoded audio to prevent Emscripten heap leaks
const CHUNK_EXEC_TIMEOUT_MS = 25000; // Abort & recycle worker if a single chunk ever stalls
const STREAM_MSE_MIME = 'audio/mp4; codecs="mp4a.40.2"';

const FFMPEG_BANNER_LINE_RE =
  /^(ffmpeg version|built with|configuration:|lib(avutil|avcodec|avformat|avdevice|avfilter|swscale|swresample|postproc)\s+\d)/i;

export function isStreamingAudioBridgeSupported(): boolean {
  return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(STREAM_MSE_MIME);
}

export class StreamingAudioBridge {
  private file: File;
  private audioStreamIndex: number;
  private codecLabel: string;
  private totalDurationSec: number;
  private onStatus?: (status: StreamingAudioStatus) => void;
  private onChunkReady?: (chunkStartSec: number, chunkEndSec: number) => void;

  private ffmpeg: FFmpeg | null = null;
  private coreURL: string | null = null;
  private wasmURL: string | null = null;
  private cleanupInput: (() => Promise<void>) | null = null;
  private inputPath: string | null = null;

  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private objectUrl: string | null = null;
  private sourceOpenPromise: Promise<void> | null = null;

  private decodedChunks = new Set<number>();
  private targetPlayheadSec = 0;
  private destroyed = false;
  private workerReady = false;
  private loopRunning = false;
  private wakeResolver: (() => void) | null = null;
  private recentLogs: string[] = [];
  private lastFailureReason = '';
  private consecutiveFailures = 0;
  private chunksDecodedByCurrentWorker = 0;

  constructor(options: StreamingAudioBridgeOptions) {
    this.file = options.file;
    this.audioStreamIndex = options.audioStreamIndex;
    this.codecLabel = options.codecLabel || 'E-AC-3 / Surround';
    this.targetPlayheadSec = Math.max(0, options.initialTimeSec || 0);
    this.totalDurationSec = options.totalDurationSec || 0;
    this.onStatus = options.onStatus;
    this.onChunkReady = options.onChunkReady;
  }

  /**
   * Creates the MediaSource Blob URL to attach directly to an HTML5 <audio> element,
   * and starts the dedicated background FFmpeg WASM streaming worker.
   */
  public start(): string {
    const ms = new MediaSource();
    this.mediaSource = ms;
    this.objectUrl = URL.createObjectURL(ms);

    this.sourceOpenPromise = new Promise<void>((resolve) => {
      ms.addEventListener(
        'sourceopen',
        () => {
          if (this.destroyed) {
            resolve();
            return;
          }
          try {
            if (this.totalDurationSec > 0 && Number.isFinite(this.totalDurationSec)) {
              try {
                ms.duration = this.totalDurationSec;
              } catch {
                // ignore if not allowed yet
              }
            }
            const sb = ms.addSourceBuffer(STREAM_MSE_MIME);
            sb.mode = 'segments';
            this.sourceBuffer = sb;
          } catch (err) {
            console.error('[StreamingAudioBridge] Failed to create SourceBuffer:', err);
          }
          resolve();
        },
        { once: true }
      );
    });

    // Spin up dedicated streaming worker in the background
    this.initWorkerAndLoop().catch((err) => {
      if (this.destroyed) return;
      console.error('[StreamingAudioBridge] Worker error:', err);
      this.onStatus?.({
        state: 'error',
        message: err?.message || `Failed to stream ${this.codecLabel} audio`,
        bufferedAheadSec: 0,
        currentChunkIndex: Math.floor(this.targetPlayheadSec / STREAM_CHUNK_SEC),
      });
    });

    return this.objectUrl;
  }

  public setDuration(durationSec: number): void {
    if (!Number.isFinite(durationSec) || durationSec <= 0) return;
    this.totalDurationSec = durationSec;
    if (this.mediaSource && this.mediaSource.readyState === 'open' && this.sourceBuffer && !this.sourceBuffer.updating) {
      try {
        this.mediaSource.duration = durationSec;
      } catch {
        // ignore
      }
    }
    this.wakeLoop();
  }

  /**
   * Notifies the bridge of current playback/seek position.
   * Immediately prioritizes decoding the chunk at `timeSec` if not yet buffered.
   */
  public notifyTime(timeSec: number): void {
    if (this.destroyed || !Number.isFinite(timeSec) || timeSec < 0) return;
    this.targetPlayheadSec = timeSec;
    this.wakeLoop();
  }

  public isTimeBuffered(timeSec: number): boolean {
    const idx = Math.floor(Math.max(0, timeSec) / STREAM_CHUNK_SEC);
    return this.decodedChunks.has(idx);
  }

  public destroy(): void {
    this.destroyed = true;
    this.wakeLoop();

    if (this.cleanupInput) {
      this.cleanupInput().catch(() => {});
      this.cleanupInput = null;
    }

    if (this.ffmpeg) {
      try {
        this.ffmpeg.terminate();
      } catch {
        // ignore
      }
      this.ffmpeg = null;
    }

    if (this.objectUrl) {
      try {
        URL.revokeObjectURL(this.objectUrl);
      } catch {
        // ignore
      }
      this.objectUrl = null;
    }

    this.mediaSource = null;
    this.sourceBuffer = null;
    this.decodedChunks.clear();
  }

  private wakeLoop(): void {
    if (this.wakeResolver) {
      const r = this.wakeResolver;
      this.wakeResolver = null;
      r();
    }
  }

  private waitForWake(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.wakeResolver === done) this.wakeResolver = null;
        resolve();
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.wakeResolver = done;
    });
  }

  private async spawnAndMountWorker(): Promise<void> {
    if (!this.coreURL || !this.wasmURL) {
      const urls = await getFFmpegCoreBlobUrls((p) => {
        if (this.destroyed) return;
        this.onStatus?.({
          state: 'initializing',
          message: p.message,
          bufferedAheadSec: 0,
          currentChunkIndex: Math.floor(this.targetPlayheadSec / STREAM_CHUNK_SEC),
        });
      });
      this.coreURL = urls.coreURL;
      this.wasmURL = urls.wasmURL;
    }

    if (this.destroyed) return;

    const workerFfmpeg = new FFmpeg();
    workerFfmpeg.on('log', ({ message }) => {
      if (message && !FFMPEG_BANNER_LINE_RE.test(message.trim())) {
        this.recentLogs.push(message.trim());
        if (this.recentLogs.length > 20) this.recentLogs.shift();
      }
    });

    await loadFFmpegWithTimeout(workerFfmpeg, this.coreURL, this.wasmURL, 25000);
    if (this.destroyed) {
      try {
        workerFfmpeg.terminate();
      } catch {
        // ignore
      }
      return;
    }

    const mountId = ++jobCounter;
    const mounted = await mountInputFile(workerFfmpeg, this.file, mountId);
    if (this.destroyed) {
      await mounted.cleanup();
      try {
        workerFfmpeg.terminate();
      } catch {
        // ignore
      }
      return;
    }

    this.ffmpeg = workerFfmpeg;
    this.inputPath = mounted.inputPath;
    this.cleanupInput = mounted.cleanup;
    this.chunksDecodedByCurrentWorker = 0;
    this.workerReady = true;
  }

  /**
   * Terminates the current Emscripten WASM worker (releasing 100% of leaked C heap)
   * and spins up a clean worker using the already-cached core/wasm Blob URLs (~200ms).
   */
  private async recycleWorker(reason: string): Promise<void> {
    this.workerReady = false;
    console.info(`[StreamingAudioBridge] Recycling FFmpeg WASM worker (${reason})`);

    if (this.cleanupInput) {
      // Skip async unmount if terminating worker immediately — terminate() drops WORKERFS instantly
      this.cleanupInput = null;
    }
    this.inputPath = null;

    if (this.ffmpeg) {
      try {
        this.ffmpeg.terminate();
      } catch {
        // ignore
      }
      this.ffmpeg = null;
    }

    if (this.destroyed) return;
    await this.spawnAndMountWorker();
  }

  private async initWorkerAndLoop(): Promise<void> {
    this.onStatus?.({
      state: 'initializing',
      message: `Starting ${this.codecLabel} real-time audio stream...`,
      bufferedAheadSec: 0,
      currentChunkIndex: Math.floor(this.targetPlayheadSec / STREAM_CHUNK_SEC),
    });

    await this.spawnAndMountWorker();
    if (this.destroyed) return;

    if (this.sourceOpenPromise) {
      await this.sourceOpenPromise;
    }
    if (this.destroyed) return;

    await this.runStreamingLoop();
  }

  private pickNextChunkToDecode(): number | null {
    const currentIdx = Math.floor(this.targetPlayheadSec / STREAM_CHUNK_SEC);
    const maxIdx =
      this.totalDurationSec > 0
        ? Math.max(0, Math.ceil(this.totalDurationSec / STREAM_CHUNK_SEC) - 1)
        : currentIdx + STREAM_PREFETCH_CHUNKS;

    // 1. Always prioritize the exact chunk at the current playhead first!
    if (currentIdx <= maxIdx && !this.decodedChunks.has(currentIdx)) {
      return currentIdx;
    }

    // 2. Prefetch upcoming chunks ahead of the playhead
    for (let offset = 1; offset <= STREAM_PREFETCH_CHUNKS; offset++) {
      const idx = currentIdx + offset;
      if (idx > maxIdx) break;
      if (!this.decodedChunks.has(idx)) {
        return idx;
      }
    }

    return null;
  }

  private computeBufferedAhead(): number {
    const currentIdx = Math.floor(this.targetPlayheadSec / STREAM_CHUNK_SEC);
    let contiguous = 0;
    for (let i = 0; i <= STREAM_PREFETCH_CHUNKS + 2; i++) {
      if (this.decodedChunks.has(currentIdx + i)) {
        contiguous++;
      } else {
        break;
      }
    }
    if (contiguous === 0) return 0;
    const endSec = (currentIdx + contiguous) * STREAM_CHUNK_SEC;
    return Math.max(0, Math.round(endSec - this.targetPlayheadSec));
  }

  private async runStreamingLoop(): Promise<void> {
    if (this.loopRunning) return;
    this.loopRunning = true;

    try {
      while (!this.destroyed && this.workerReady) {
        const nextChunkIdx = this.pickNextChunkToDecode();

        if (nextChunkIdx === null) {
          this.onStatus?.({
            state: 'ready',
            message: `${this.codecLabel} → AAC Live Stream Active`,
            bufferedAheadSec: this.computeBufferedAhead(),
            currentChunkIndex: Math.floor(this.targetPlayheadSec / STREAM_CHUNK_SEC),
          });
          await this.waitForWake(800);
          continue;
        }

        const isPlayheadChunk = nextChunkIdx === Math.floor(this.targetPlayheadSec / STREAM_CHUNK_SEC);
        if (isPlayheadChunk) {
          this.onStatus?.({
            state: 'buffering',
            message: `Decoding ${this.codecLabel} at ${Math.floor((nextChunkIdx * STREAM_CHUNK_SEC) / 60)}:${String(Math.floor((nextChunkIdx * STREAM_CHUNK_SEC) % 60)).padStart(2, '0')}...`,
            bufferedAheadSec: 0,
            currentChunkIndex: nextChunkIdx,
          });
        }

        // Proactively recycle the WASM worker before Emscripten heap leaks accumulate on long movies
        if (this.chunksDecodedByCurrentWorker >= WORKER_RECYCLE_AFTER_CHUNKS) {
          try {
            await this.recycleWorker(`periodic refresh after ${this.chunksDecodedByCurrentWorker} chunks`);
          } catch (recErr) {
            console.warn('[StreamingAudioBridge] Periodic recycle warning:', recErr);
          }
          if (this.destroyed) break;
        }

        const ok = await this.decodeAndAppendChunk(nextChunkIdx);
        if (this.destroyed) break;

        if (ok) {
          this.consecutiveFailures = 0;
          this.chunksDecodedByCurrentWorker++;
          this.decodedChunks.add(nextChunkIdx);
          const chunkStart = nextChunkIdx * STREAM_CHUNK_SEC;
          const chunkEnd =
            this.totalDurationSec > 0
              ? Math.min(this.totalDurationSec, chunkStart + STREAM_CHUNK_SEC)
              : chunkStart + STREAM_CHUNK_SEC;

          this.onStatus?.({
            state: 'ready',
            message: `${this.codecLabel} → AAC Live Stream Active`,
            bufferedAheadSec: this.computeBufferedAhead(),
            currentChunkIndex: nextChunkIdx,
          });
          this.onChunkReady?.(chunkStart, chunkEnd);
        } else {
          if (this.totalDurationSec > 0 && nextChunkIdx * STREAM_CHUNK_SEC >= this.totalDurationSec) {
            this.decodedChunks.add(nextChunkIdx);
          } else if (!this.mediaSource || this.mediaSource.readyState !== 'open') {
            this.onStatus?.({
              state: 'error',
              message: `Audio stream interrupted (${this.codecLabel}) — click Retry Audio to resume`,
              bufferedAheadSec: 0,
              currentChunkIndex: nextChunkIdx,
            });
            break;
          } else {
            this.consecutiveFailures++;
            if (this.consecutiveFailures >= 4) {
              const rawReason = this.lastFailureReason || this.recentLogs.slice(-2).join(' | ') || 'Worker recovery failed';
              const reason = rawReason.length > 120 ? `${rawReason.slice(0, 117)}...` : rawReason;
              console.error('[StreamingAudioBridge] Repeated decode failures:', reason, this.recentLogs);
              this.onStatus?.({
                state: 'error',
                message: `Audio decode error (${this.codecLabel}): ${reason}`,
                bufferedAheadSec: 0,
                currentChunkIndex: nextChunkIdx,
              });
              break;
            }
            // Automatically recycle the WASM worker on ANY decode failure so a crashed/OOM instance recovers immediately!
            try {
              await this.recycleWorker(`auto-recovery attempt #${this.consecutiveFailures}`);
            } catch (recErr) {
              console.warn('[StreamingAudioBridge] Worker recovery failed:', recErr);
            }
            await this.waitForWake(350);
          }
        }
      }
    } finally {
      this.loopRunning = false;
    }
  }

  private waitForSourceBufferIdle(sb: SourceBuffer): Promise<void> {
    if (!sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      sb.addEventListener('updateend', () => resolve(), { once: true });
    });
  }

  private async evictStaleBuffers(sb: SourceBuffer, aggressive: boolean = false): Promise<void> {
    if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return;
    try {
      const buffered = sb.buffered;
      if (buffered.length === 0) return;

      const keepBehindSec = aggressive ? 20 : 120;
      const keepAheadSec = aggressive ? 90 : 260;

      // 1. Evict audio behind current playhead
      const safeEvictEnd = this.targetPlayheadSec - keepBehindSec;
      if (safeEvictEnd > STREAM_CHUNK_SEC && buffered.start(0) < safeEvictEnd) {
        await this.waitForSourceBufferIdle(sb);
        if (this.destroyed || this.mediaSource.readyState !== 'open') return;
        sb.remove(0, safeEvictEnd);
        await this.waitForSourceBufferIdle(sb);

        const evictedMaxIdx = Math.floor(safeEvictEnd / STREAM_CHUNK_SEC);
        for (const idx of Array.from(this.decodedChunks)) {
          if (idx <= evictedMaxIdx) {
            this.decodedChunks.delete(idx);
          }
        }
      }

      // 2. Evict distant future audio (e.g. if user sought far ahead then jumped back)
      if (sb.buffered.length > 0) {
        const farFutureStart = this.targetPlayheadSec + keepAheadSec;
        const lastEnd = sb.buffered.end(sb.buffered.length - 1);
        if (lastEnd > farFutureStart + STREAM_CHUNK_SEC) {
          await this.waitForSourceBufferIdle(sb);
          if (this.destroyed || this.mediaSource.readyState !== 'open') return;
          sb.remove(farFutureStart, lastEnd + 1);
          await this.waitForSourceBufferIdle(sb);

          const evictedMinIdx = Math.floor(farFutureStart / STREAM_CHUNK_SEC);
          for (const idx of Array.from(this.decodedChunks)) {
            if (idx >= evictedMinIdx) {
              this.decodedChunks.delete(idx);
            }
          }
        }
      }
    } catch {
      // ignore non-critical eviction errors
    }
  }

  private async execChunkWithTimeout(args: string[]): Promise<number> {
    if (!this.ffmpeg) throw new Error('FFmpeg worker not initialized');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.ffmpeg.exec(args),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`FFmpeg chunk timed out after ${CHUNK_EXEC_TIMEOUT_MS / 1000}s`));
          }, CHUNK_EXEC_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async decodeAndAppendChunk(chunkIdx: number): Promise<boolean> {
    if (!this.ffmpeg || !this.inputPath || !this.sourceBuffer) {
      this.lastFailureReason = 'Audio bridge not initialized';
      return false;
    }
    if (!this.mediaSource || this.mediaSource.readyState !== 'open') {
      this.lastFailureReason = 'MediaSource closed';
      return false;
    }

    const chunkStart = chunkIdx * STREAM_CHUNK_SEC;
    if (this.totalDurationSec > 0 && chunkStart >= this.totalDurationSec) return false;

    const remaining = this.totalDurationSec > 0 ? this.totalDurationSec - chunkStart : STREAM_CHUNK_SEC;
    const chunkDur = Math.min(STREAM_CHUNK_SEC + 0.15, remaining);
    if (chunkDur <= 0.05) return false;

    const outPath = `/stream_chunk_${chunkIdx}.m4s`;

    try {
      const exitCode = await this.execChunkWithTimeout([
        '-hide_banner', '-nostats', '-loglevel', 'error',
        '-ss', chunkStart.toFixed(3),
        '-i', this.inputPath,
        '-t', chunkDur.toFixed(3),
        '-map', `0:a:${this.audioStreamIndex}`,
        '-vn', '-sn',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ac', '2',
        '-ar', '48000',
        '-avoid_negative_ts', 'make_zero',
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        outPath,
      ]);

      if (this.destroyed) return false;
      if (exitCode !== 0) {
        this.lastFailureReason = `ffmpeg exit ${exitCode}`;
        console.warn(`[StreamingAudioBridge] Chunk ${chunkIdx} exited with code ${exitCode}`);
        return false;
      }

      const rawData = await this.ffmpeg.readFile(outPath);
      try {
        await this.ffmpeg.deleteFile(outPath);
      } catch {
        // ignore
      }

      if (this.destroyed) return false;
      if (!this.sourceBuffer || !this.mediaSource || this.mediaSource.readyState !== 'open') {
        this.lastFailureReason = 'MediaSource closed';
        return false;
      }

      if (typeof rawData === 'string' || rawData.byteLength < 64) {
        this.lastFailureReason = 'empty audio chunk';
        return false;
      }

      const sb = this.sourceBuffer;
      await this.evictStaleBuffers(sb, false);
      await this.waitForSourceBufferIdle(sb);
      if (this.destroyed || this.mediaSource.readyState !== 'open') {
        this.lastFailureReason = 'MediaSource closed';
        return false;
      }

      // Ensure MediaSource duration is always up-to-date before appending so seeking never clamps
      if (
        this.totalDurationSec > 0 &&
        Number.isFinite(this.totalDurationSec) &&
        (!Number.isFinite(this.mediaSource.duration) || this.mediaSource.duration < this.totalDurationSec - 1)
      ) {
        try {
          this.mediaSource.duration = this.totalDurationSec;
        } catch {
          // ignore
        }
      }

      const bytes = new Uint8Array(rawData.byteLength);
      bytes.set(rawData);

      try {
        if (sb.mode !== 'segments') sb.mode = 'segments';
        sb.timestampOffset = chunkStart;
        sb.appendBuffer(bytes.buffer);
        await this.waitForSourceBufferIdle(sb);
        return true;
      } catch (appendErr: any) {
        if (appendErr?.name === 'QuotaExceededError') {
          await this.evictStaleBuffers(sb, true);
          await this.waitForSourceBufferIdle(sb);
          if (!this.destroyed && this.mediaSource.readyState === 'open') {
            sb.timestampOffset = chunkStart;
            sb.appendBuffer(bytes.buffer);
            await this.waitForSourceBufferIdle(sb);
            return true;
          }
        }
        this.lastFailureReason = `SourceBuffer ${appendErr?.name || 'append'} error`;
        console.warn('[StreamingAudioBridge] SourceBuffer append error:', appendErr);
        return false;
      }
    } catch (err: any) {
      if (!this.destroyed) {
        this.lastFailureReason = String(err?.message || err || 'decode exception');
        console.warn(`[StreamingAudioBridge] Failed decoding chunk ${chunkIdx}:`, err);
      }
      return false;
    }
  }
}
