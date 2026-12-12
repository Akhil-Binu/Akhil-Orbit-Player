/**
 * Universal media metadata parser, codec capability prober, and audio/subtitle utilities
 * Inspects MP4/MOV, MKV/WebM, AVI, MPEG-TS, FLV, WMV/ASF, MPEG-PS/VOB, and OGG containers
 * directly in the browser for VLC-grade codec visibility and playback routing.
 */

export interface DetectedAudioTrack {
  id: string;
  trackId: number;
  label: string;
  language?: string;
  languageCode?: string;
  codec?: string;
  codecRaw?: string;
  channels?: number;
  sampleRate?: number;
  browserSupported?: boolean;
  isEmbedded: true;
}

export interface DetectedVideoTrack {
  trackId: number;
  codec: string;
  codecRaw?: string;
  width?: number;
  height?: number;
  browserSupported: boolean;
}

export interface DetectedSubtitleTrack {
  id: string;
  trackId: number;
  streamIndex: number; // 0-based subtitle stream index for FFmpeg (-map 0:s:<idx>)
  label: string;
  language?: string;
  languageCode?: string;
  codec: string;
  textBased: boolean;
  isDefault?: boolean;
  isForced?: boolean;
}

export type PlaybackEngineType =
  | 'native'
  | 'hls'
  | 'dash'
  | 'mpegts'
  | 'ffmpeg-audio-bridge'
  | 'ffmpeg-remux'
  | 'ffmpeg-transcode';

export interface MediaContainerInfo {
  container: string;
  extension: string;
  fileSize: number;
  videoTracks: DetectedVideoTrack[];
  audioTracks: DetectedAudioTrack[];
  subtitleTracks: DetectedSubtitleTrack[];
  containerSupported: boolean;
  recommendedEngine: PlaybackEngineType;
  reason: string;
}

const LANGUAGE_MAP: Record<string, string> = {
  eng: 'English', en: 'English',
  spa: 'Spanish', es: 'Spanish',
  fra: 'French', fr: 'French', fre: 'French',
  deu: 'German', de: 'German', ger: 'German',
  ita: 'Italian', it: 'Italian',
  por: 'Portuguese', pt: 'Portuguese',
  rus: 'Russian', ru: 'Russian',
  hin: 'Hindi', hi: 'Hindi',
  jpn: 'Japanese', ja: 'Japanese',
  kor: 'Korean', ko: 'Korean',
  zho: 'Chinese', zh: 'Chinese', chi: 'Chinese',
  ara: 'Arabic', ar: 'Arabic',
  ben: 'Bengali', bn: 'Bengali',
  pan: 'Punjabi', pa: 'Punjabi',
  tam: 'Tamil', ta: 'Tamil',
  tel: 'Telugu', te: 'Telugu',
  mal: 'Malayalam', ml: 'Malayalam',
  kan: 'Kannada', kn: 'Kannada',
  mar: 'Marathi', mr: 'Marathi',
  guj: 'Gujarati', gu: 'Gujarati',
  ori: 'Odia', or: 'Odia',
  urd: 'Urdu', ur: 'Urdu',
  nep: 'Nepali', ne: 'Nepali',
  sin: 'Sinhala', si: 'Sinhala',
  fas: 'Persian', per: 'Persian', fa: 'Persian',
  heb: 'Hebrew', he: 'Hebrew',
  msa: 'Malay', may: 'Malay', ms: 'Malay',
  fil: 'Filipino', tgl: 'Tagalog', tl: 'Tagalog',
  tur: 'Turkish', tr: 'Turkish',
  vie: 'Vietnamese', vi: 'Vietnamese',
  nld: 'Dutch', nl: 'Dutch', dut: 'Dutch',
  pol: 'Polish', pl: 'Polish',
  ukr: 'Ukrainian', uk: 'Ukrainian',
  swe: 'Swedish', sv: 'Swedish',
  ind: 'Indonesian', id: 'Indonesian',
  tha: 'Thai', th: 'Thai',
  ell: 'Greek', el: 'Greek',
  ces: 'Czech', cs: 'Czech',
  dan: 'Danish', da: 'Danish',
  fin: 'Finnish', fi: 'Finnish',
  hun: 'Hungarian', hu: 'Hungarian',
  nor: 'Norwegian', no: 'Norwegian',
  ron: 'Romanian', ro: 'Romanian',
  und: 'Undetermined'
};

export function resolveLanguageName(code: string): string {
  const clean = code.trim().toLowerCase().replace(/_/g, '-');
  if (!clean) return 'Undetermined';
  if (LANGUAGE_MAP[clean]) return LANGUAGE_MAP[clean];
  // Check primary subtag for BCP-47 tags like en-US, pt-BR, zh-CN, es-419
  const base = clean.split('-')[0];
  if (base && LANGUAGE_MAP[base]) {
    const region = clean.slice(base.length + 1).toUpperCase();
    return region ? `${LANGUAGE_MAP[base]} (${region})` : LANGUAGE_MAP[base];
  }
  return clean.length <= 3 && clean !== 'und' ? clean.toUpperCase() : clean;
}

// ==========================================
// 1. MP4 / MOV Container Parser
// ==========================================

interface Mp4Box {
  type: string;
  start: number;
  end: number;
  size: number;
}

function scanMp4Boxes(view: DataView, start: number, end: number): Mp4Box[] {
  let pos = start;
  const boxes: Mp4Box[] = [];
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    let type = '';
    for (let i = 0; i < 4; i++) {
      type += String.fromCharCode(view.getUint8(pos + 4 + i));
    }
    let headerSize = 8;
    if (size === 1 && pos + 16 <= end) {
      size = Number(view.getBigUint64(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < 8 || pos + size > end) break;
    boxes.push({ type, start: pos + headerSize, end: pos + size, size });
    pos += size;
  }
  return boxes;
}

function decodeMp4LanguageCode(code: number): string {
  const c1 = String.fromCharCode(((code >> 10) & 0x1f) + 0x60);
  const c2 = String.fromCharCode(((code >> 5) & 0x1f) + 0x60);
  const c3 = String.fromCharCode((code & 0x1f) + 0x60);
  return (c1 + c2 + c3).toLowerCase();
}

const mp4MoovCache = new WeakMap<File, Promise<ArrayBuffer | null>>();
const mkvTracksCache = new WeakMap<File, Promise<ArrayBuffer | null>>();

/**
 * Robustly finds and reads the MP4/MOV 'moov' atom from anywhere in the file.
 * Handles both fast-start (moov at start) and non-fast-start (moov at tail or after mdat).
 * Results are WeakMap-cached per File so metadata inspection, audio extraction, and subtitle
 * extraction never re-read the moov atom from disk.
 */
async function findAndReadMp4Moov(file: File): Promise<ArrayBuffer | null> {
  const cached = mp4MoovCache.get(file);
  if (cached) return cached;

  const task = (async () => {
    const fileSize = file.size;

    // 1. Box walk from the beginning of the file
    let offset = 0;
    let steps = 0;
    while (offset + 8 <= fileSize && steps < 512) {
      steps++;
      const headerBuf = await file.slice(offset, Math.min(fileSize, offset + 16)).arrayBuffer();
      if (headerBuf.byteLength < 8) break;
      const view = new DataView(headerBuf);
      let size = view.getUint32(0);
      let type = '';
      for (let i = 0; i < 4; i++) {
        type += String.fromCharCode(view.getUint8(4 + i));
      }

      if (size === 1) {
        if (headerBuf.byteLength < 16) break;
        size = Number(view.getBigUint64(8));
      } else if (size === 0) {
        size = fileSize - offset;
      }

      if (size < 8) break;

      if (type === 'moov') {
        const moovSliceSize = Math.min(size, 64 * 1024 * 1024); // Cap at 64MB for safety
        return await file.slice(offset, offset + moovSliceSize).arrayBuffer();
      }

      if (offset + size > fileSize) break;
      offset += size;
    }

    // 2. Fallback: Search for 'moov' signature in the first 32MB and trailing 32MB
    const ranges = [
      { start: 0, end: Math.min(fileSize, 32 * 1024 * 1024) },
      { start: Math.max(0, fileSize - 32 * 1024 * 1024), end: fileSize }
    ];

    for (const range of ranges) {
      if (range.end - range.start < 8) continue;
      const chunkBuf = await file.slice(range.start, range.end).arrayBuffer();
      const chunkBytes = new Uint8Array(chunkBuf);
      for (let i = 0; i <= chunkBytes.length - 8; i++) {
        // 'm', 'o', 'o', 'v'
        if (
          chunkBytes[i + 4] === 0x6d &&
          chunkBytes[i + 5] === 0x6f &&
          chunkBytes[i + 6] === 0x6f &&
          chunkBytes[i + 7] === 0x76
        ) {
          const view = new DataView(chunkBuf, i, 8);
          const boxSize = view.getUint32(0);
          if (boxSize >= 8 && boxSize <= 64 * 1024 * 1024) {
            const globalBoxStart = range.start + i;
            return await file.slice(globalBoxStart, Math.min(fileSize, globalBoxStart + boxSize)).arrayBuffer();
          }
        }
      }
    }

    return null;
  })();

  mp4MoovCache.set(file, task);
  return task;
}

function isMp4aMp3InStsd(view: DataView, stsdStart: number, stsdEnd: number): boolean {
  for (let i = stsdStart + 16; i <= stsdEnd - 12; i++) {
    if (
      view.getUint8(i) === 0x65 &&
      view.getUint8(i + 1) === 0x73 &&
      view.getUint8(i + 2) === 0x64 &&
      view.getUint8(i + 3) === 0x73
    ) {
      // esds FullBox payload starts at i + 8; search for DecoderConfigDescriptor tag 0x04
      const limit = Math.min(stsdEnd, i + 96);
      for (let p = i + 8; p < limit - 3; p++) {
        if (view.getUint8(p) === 0x04) {
          let q = p + 1;
          while (q < limit - 1 && (view.getUint8(q) & 0x80) !== 0) q++;
          q++; // skip final size byte
          if (q < limit) {
            const oti = view.getUint8(q);
            if (oti === 0x6b || oti === 0x69) return true;
          }
        }
      }
      break;
    }
  }
  return false;
}

function parseMp4AudioTracksFromBuffer(buffer: ArrayBuffer): DetectedAudioTrack[] {
  const view = new DataView(buffer);
  const rootBoxes = scanMp4Boxes(view, 0, buffer.byteLength);
  const moov = rootBoxes.find(b => b.type === 'moov') || (rootBoxes.length > 0 ? null : null);
  const searchStart = moov ? moov.start : 8;
  const searchEnd = moov ? moov.end : buffer.byteLength;

  const trakBoxes = scanMp4Boxes(view, searchStart, searchEnd).filter(b => b.type === 'trak');
  const tracks: DetectedAudioTrack[] = [];

  for (let idx = 0; idx < trakBoxes.length; idx++) {
    const trak = trakBoxes[idx];
    const trakChildren = scanMp4Boxes(view, trak.start, trak.end);
    const mdia = trakChildren.find(b => b.type === 'mdia');
    if (!mdia) continue;

    const mdiaChildren = scanMp4Boxes(view, mdia.start, mdia.end);
    const hdlr = mdiaChildren.find(b => b.type === 'hdlr');
    if (!hdlr) continue;

    let handlerType = '';
    for (let i = 0; i < 4; i++) {
      handlerType += String.fromCharCode(view.getUint8(hdlr.start + 8 + i));
    }
    if (handlerType !== 'soun') continue; // Only audio tracks

    // Track ID from tkhd
    let trackId = idx + 1;
    const tkhd = trakChildren.find(b => b.type === 'tkhd');
    if (tkhd) {
      const ver = view.getUint8(tkhd.start);
      trackId = ver === 0 ? view.getUint32(tkhd.start + 12) : view.getUint32(tkhd.start + 20);
    }

    // Language from mdhd
    let langCode = 'und';
    const mdhd = mdiaChildren.find(b => b.type === 'mdhd');
    if (mdhd) {
      const ver = view.getUint8(mdhd.start);
      const langPos = ver === 0 ? mdhd.start + 20 : mdhd.start + 28;
      if (langPos + 2 <= mdhd.end) {
        langCode = decodeMp4LanguageCode(view.getUint16(langPos));
      }
    }

    // Codec, channels, sample rate from stsd
    let codec = 'AAC';
    let channels = 2;
    let sampleRate = 44100;
    const minf = mdiaChildren.find(b => b.type === 'minf');
    if (minf) {
      const minfChildren = scanMp4Boxes(view, minf.start, minf.end);
      const stbl = minfChildren.find(b => b.type === 'stbl');
      if (stbl) {
        const stblChildren = scanMp4Boxes(view, stbl.start, stbl.end);
        const stsd = stblChildren.find(b => b.type === 'stsd');
        if (stsd && stsd.start + 16 <= stsd.end) {
          let rawCodec = '';
          for (let i = 0; i < 4; i++) {
            rawCodec += String.fromCharCode(view.getUint8(stsd.start + 12 + i));
          }
          if (rawCodec === 'mp4a') codec = isMp4aMp3InStsd(view, stsd.start, stsd.end) ? 'MP3' : 'AAC';
          else if (rawCodec === 'ac-3') codec = 'AC-3';
          else if (rawCodec === 'ec-3') codec = 'E-AC-3';
          else if (rawCodec === 'ac-4') codec = 'AC-4';
          else if (rawCodec === 'Opus') codec = 'Opus';
          else if (rawCodec === 'alac') codec = 'ALAC';
          else if (rawCodec === 'fLaC') codec = 'FLAC';
          else if (rawCodec === 'samr') codec = 'AMR';
          else if (rawCodec === '.mp3' || rawCodec.toLowerCase() === 'mp3 ') codec = 'MP3';
          else if (['twos', 'sowt', 'lpcm', 'ipcm', 'fpcm', 'fl32', 'fl64', 'in24', 'in32'].includes(rawCodec.toLowerCase())) codec = 'PCM';
          else if (rawCodec.startsWith('dts')) codec = 'DTS';
          else codec = rawCodec.trim().toUpperCase() || 'Audio';

          if (stsd.start + 36 <= stsd.end) {
            channels = view.getUint16(stsd.start + 24) || 2;
            sampleRate = (view.getUint32(stsd.start + 32) >> 16) || 44100;
          }
        }
      }
    }

    // Optional Track Name from udta -> name
    let trackTitle = '';
    const udta = trakChildren.find(b => b.type === 'udta');
    if (udta) {
      const udtaChildren = scanMp4Boxes(view, udta.start, udta.end);
      const nameBox = udtaChildren.find(b => b.type === 'name' || b.type === 'titl');
      if (nameBox) {
        for (let i = nameBox.start; i < nameBox.end; i++) {
          const ch = view.getUint8(i);
          if (ch >= 32 && ch <= 126) trackTitle += String.fromCharCode(ch);
        }
      }
    }

    const langName = resolveLanguageName(langCode);
    const channelDesc = channels === 1 ? 'Mono' : channels === 2 ? 'Stereo' : channels === 6 ? '5.1' : `${channels}ch`;
    const label = trackTitle
      ? `Track ${trackId}: ${trackTitle} (${langName}) [${codec}]`
      : (langCode !== 'und'
          ? `Track ${trackId}: ${langName} (${codec} ${channelDesc})`
          : `Track ${trackId}: Audio Track ${trackId} (${codec} ${channelDesc})`);

    tracks.push({
      id: `embedded_${trackId}`,
      trackId,
      label,
      language: langName,
      languageCode: langCode !== 'und' ? langCode : undefined,
      codec,
      channels,
      sampleRate,
      isEmbedded: true
    });
  }

  return tracks;
}

// ==========================================
// 2. Matroska (MKV) / WebM EBML Parser
// ==========================================

function readEbmlVint(bytes: Uint8Array, start: number): { length: number; value: number } | null {
  if (start >= bytes.length) return null;
  const first = bytes[start];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 8 || start + len > bytes.length) return null;
  let val = first & (mask - 1);
  for (let i = 1; i < len; i++) {
    val = (val * 256) + bytes[start + i];
  }
  return { length: len, value: val };
}

function readEbmlElementId(bytes: Uint8Array, start: number): { length: number; id: number } | null {
  if (start >= bytes.length) return null;
  const first = bytes[start];
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 4 || start + len > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) {
    id = (id * 256) + bytes[start + i];
  }
  return { length: len, id: id >>> 0 };
}

async function scanBytesForMatroskaTracks(
  file: File,
  bytes: Uint8Array,
  baseOffset: number
): Promise<ArrayBuffer | null> {
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (bytes[i] === 0x16 && bytes[i + 1] === 0x54 && bytes[i + 2] === 0xae && bytes[i + 3] === 0x6b) {
      if (i >= 3 && bytes[i - 3] === 0x53 && bytes[i - 2] === 0xab) continue;
      if (i >= 2 && bytes[i - 2] === 0x53 && bytes[i - 1] === 0xab) continue;

      const sz = readEbmlVint(bytes, i + 4);
      if (!sz) continue;
      const pStart = i + 4 + sz.length;
      if (pStart >= bytes.length) continue;

      let hasTrackEntry = false;
      for (let j = pStart; j < Math.min(bytes.length, pStart + 64); j++) {
        if (bytes[j] === 0xae) { hasTrackEntry = true; break; }
      }

      if (hasTrackEntry) {
        return await sliceExactMatroskaTracks(file, baseOffset + i);
      }
    }
  }
  return null;
}

async function sliceExactMatroskaTracks(file: File, globalTracksOffset: number): Promise<ArrayBuffer> {
  const fileSize = file.size;
  const hdrBuf = await file.slice(globalTracksOffset, Math.min(fileSize, globalTracksOffset + 16)).arrayBuffer();
  const hdrBytes = new Uint8Array(hdrBuf);
  if (hdrBytes.length >= 5) {
    const sz = readEbmlVint(hdrBytes, 4);
    if (sz && sz.value > 0 && sz.value < 2 * 1024 * 1024) {
      const exactLen = 4 + sz.length + sz.value;
      return await file.slice(globalTracksOffset, Math.min(fileSize, globalTracksOffset + exactLen)).arrayBuffer();
    }
  }
  return await file.slice(globalTracksOffset, Math.min(fileSize, globalTracksOffset + 512 * 1024)).arrayBuffer();
}

async function findAndReadMatroskaTracks(file: File): Promise<ArrayBuffer | null> {
  const cached = mkvTracksCache.get(file);
  if (cached) return cached;

  const task = (async () => {
    const fileSize = file.size;

    // 1. Fast path: inspect first 256 KB for SeekHead, direct Tracks element, or top-level EBML walk
    try {
      const headSlice = await file.slice(0, Math.min(fileSize, 256 * 1024)).arrayBuffer();
      const headBytes = new Uint8Array(headSlice);

      // Find Segment ID: 0x18538067
      let segIdx = -1;
      for (let i = 0; i <= Math.min(headBytes.length - 4, 1024); i++) {
        if (headBytes[i] === 0x18 && headBytes[i + 1] === 0x53 && headBytes[i + 2] === 0x80 && headBytes[i + 3] === 0x67) {
          segIdx = i;
          break;
        }
      }

      if (segIdx !== -1) {
        const segSz = readEbmlVint(headBytes, segIdx + 4);
        if (segSz) {
          const segmentDataStart = segIdx + 4 + segSz.length;

          // Walk top-level Segment children (SeekHead / Info / Tracks / Void / Attachments) without scanning MBs!
          let walkPos = segmentDataStart;
          let walkSteps = 0;
          while (walkPos + 8 < fileSize && walkSteps < 48) {
            walkSteps++;
            let elBytes: Uint8Array;
            let localOff = 0;
            if (walkPos + 16 <= headBytes.length) {
              elBytes = headBytes;
              localOff = walkPos;
            } else {
              const stepBuf = await file.slice(walkPos, Math.min(fileSize, walkPos + 16)).arrayBuffer();
              elBytes = new Uint8Array(stepBuf);
              localOff = 0;
            }

            const el = readEbmlElementId(elBytes, localOff);
            if (!el) break;
            const sz = readEbmlVint(elBytes, localOff + el.length);
            if (!sz) break;
            const elemHeaderLen = el.length + sz.length;
            const elemTotalLen = elemHeaderLen + sz.value;

            if (el.id === 0x1654AE6B) { // Tracks!
              const endOffset = Math.min(fileSize, walkPos + Math.min(elemTotalLen, 2 * 1024 * 1024));
              if (endOffset <= headBytes.length) {
                return headSlice.slice(walkPos, endOffset);
              }
              return await file.slice(walkPos, endOffset).arrayBuffer();
            }

            if (el.id === 0x1F43B675) { // Cluster reached -> Tracks wasn't before Clusters
              break;
            }

            if (el.id === 0x114D9B74 && walkPos + elemTotalLen <= headBytes.length) { // SeekHead in headSlice
              let p = walkPos + elemHeaderLen;
              const shEnd = walkPos + elemTotalLen;
              while (p < shEnd && p < headBytes.length) {
                const subEl = readEbmlElementId(headBytes, p);
                if (!subEl) { p++; continue; }
                const subSz = readEbmlVint(headBytes, p + subEl.length);
                if (!subSz) { p++; continue; }
                const nextP = p + subEl.length + subSz.length + subSz.value;

                if (subEl.id === 0x4DBB) {
                  let sp = p + subEl.length + subSz.length;
                  let seekId = 0;
                  let seekPos = -1;
                  while (sp < nextP && sp < headBytes.length) {
                    const cel = readEbmlElementId(headBytes, sp);
                    if (!cel) { sp++; continue; }
                    const csz = readEbmlVint(headBytes, sp + cel.length);
                    if (!csz) { sp++; continue; }
                    const vStart = sp + cel.length + csz.length;
                    if (cel.id === 0x53AB) {
                      let sid = 0;
                      for (let k = 0; k < csz.value; k++) sid = (sid * 256) + headBytes[vStart + k];
                      seekId = sid >>> 0;
                    } else if (cel.id === 0x53AC) {
                      let spos = 0;
                      for (let k = 0; k < csz.value; k++) spos = (spos * 256) + headBytes[vStart + k];
                      seekPos = spos;
                    }
                    sp = vStart + csz.value;
                  }
                  if (seekId === 0x1654AE6B && seekPos >= 0) {
                    const globalTracksOffset = segmentDataStart + seekPos;
                    return await sliceExactMatroskaTracks(file, globalTracksOffset);
                  }
                }
                p = nextP;
              }
            }

            if (sz.value === 0 || elemTotalLen <= 0) break;
            walkPos += elemTotalLen;
          }
        }
      }
    } catch (err) {
      console.warn('[MediaMetadata] Fast EBML header walk failed, falling back to scanner:', err);
    }

    // 2. Tail fast-check: muxers that defer metadata usually place Tracks at the end of the file;
    // inspect trailing 4 MB BEFORE scanning up to 48 MB of Cluster data!
    if (fileSize > 4 * 1024 * 1024) {
      const quickTailStart = Math.max(0, fileSize - 4 * 1024 * 1024);
      const quickTailBuf = await file.slice(quickTailStart, fileSize).arrayBuffer();
      const foundTail = await scanBytesForMatroskaTracks(file, new Uint8Array(quickTailBuf), quickTailStart);
      if (foundTail) return foundTail;
    }

    // 3. Fallback Scanner: searches forward up to 48 MB (filtering out SeekID false positives)
    const maxSearch = Math.min(fileSize, 48 * 1024 * 1024);
    const chunkSize = 6 * 1024 * 1024;
    let offset = 0;

    while (offset < maxSearch) {
      const end = Math.min(maxSearch, offset + chunkSize + 64);
      const chunk = await file.slice(offset, end).arrayBuffer();
      const found = await scanBytesForMatroskaTracks(file, new Uint8Array(chunk), offset);
      if (found) return found;
      offset += chunkSize;
    }

    // 4. Extended trailing 16MB sweep (excluding last 4MB already scanned)
    if (fileSize > 32 * 1024 * 1024) {
      const tailStart = Math.max(0, fileSize - 16 * 1024 * 1024);
      const tailEnd = Math.max(tailStart, fileSize - 4 * 1024 * 1024 + 64);
      if (tailEnd > tailStart) {
        const tailChunk = await file.slice(tailStart, tailEnd).arrayBuffer();
        const found = await scanBytesForMatroskaTracks(file, new Uint8Array(tailChunk), tailStart);
        if (found) return found;
      }
    }

    return null;
  })();

  mkvTracksCache.set(file, task);
  return task;
}

function parseMatroskaAudioTracksFromBuffer(buffer: ArrayBuffer): DetectedAudioTrack[] {
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  const tracks: DetectedAudioTrack[] = [];

  while (offset <= bytes.length - 4) {
    if (bytes[offset] === 0x16 && bytes[offset + 1] === 0x54 && bytes[offset + 2] === 0xae && bytes[offset + 3] === 0x6b) {
      if (offset >= 3 && bytes[offset - 3] === 0x53 && bytes[offset - 2] === 0xab) {
        offset++;
        continue;
      }

      const sizeVint = readEbmlVint(bytes, offset + 4);
      if (!sizeVint) break;
      const tracksEnd = offset + 4 + sizeVint.length + sizeVint.value;
      let pos = offset + 4 + sizeVint.length;

      while (pos < tracksEnd && pos < bytes.length) {
        const trackEntryEl = readEbmlElementId(bytes, pos);
        if (!trackEntryEl) { pos++; continue; }
        const entrySize = readEbmlVint(bytes, pos + trackEntryEl.length);
        if (!entrySize) { pos++; continue; }
        const entryEnd = pos + trackEntryEl.length + entrySize.length + entrySize.value;

        if (trackEntryEl.id === 0xAE) {
          let p = pos + trackEntryEl.length + entrySize.length;
          let trackNumber = tracks.length + 1;
          let trackType = 0;
          let trackName = '';
          let language = 'und';
          let codecId = 'Audio';
          let channels = 2;
          let sampleRate = 48000;

          while (p < entryEnd && p < bytes.length) {
            const childEl = readEbmlElementId(bytes, p);
            if (!childEl) { p++; continue; }
            const childSize = readEbmlVint(bytes, p + childEl.length);
            if (!childSize) { p++; continue; }
            const valStart = p + childEl.length + childSize.length;

            if (childEl.id === 0xD7 && childSize.value > 0) {
              let tn = 0;
              for (let k = 0; k < childSize.value; k++) {
                tn = (tn * 256) + bytes[valStart + k];
              }
              if (tn > 0) trackNumber = tn;
            } else if (childEl.id === 0x83 && childSize.value > 0) {
              trackType = bytes[valStart];
            } else if (childEl.id === 0x536E) {
              trackName = new TextDecoder().decode(bytes.slice(valStart, valStart + childSize.value)).replace(/\0+$/g, '').trim();
            } else if (childEl.id === 0x22B59C || childEl.id === 0x22B59D) {
              const langStr = new TextDecoder().decode(bytes.slice(valStart, valStart + childSize.value)).replace(/\0+$/g, '').trim();
              if (langStr) language = langStr;
            } else if (childEl.id === 0x86) {
              codecId = new TextDecoder().decode(bytes.slice(valStart, valStart + childSize.value)).replace(/\0+$/g, '').trim();
            } else if (childEl.id === 0xE1) {
              // Audio sub-elements
              let ap = valStart;
              const aEnd = valStart + childSize.value;
              while (ap < aEnd && ap < bytes.length) {
                const aEl = readEbmlElementId(bytes, ap);
                if (!aEl) { ap++; continue; }
                const aSize = readEbmlVint(bytes, ap + aEl.length);
                if (!aSize) { ap++; continue; }
                const aValStart = ap + aEl.length + aSize.length;
                if (aEl.id === 0x9F && aSize.value > 0) {
                  channels = bytes[aValStart];
                } else if (aEl.id === 0xB5 && aSize.value >= 4) {
                  const view = new DataView(bytes.buffer, bytes.byteOffset + aValStart, aSize.value);
                  sampleRate = aSize.value === 4 ? Math.round(view.getFloat32(0)) : Math.round(view.getFloat64(0));
                }
                ap = aValStart + aSize.value;
              }
            }

            p = valStart + childSize.value;
          }

          // Collect Audio tracks (TrackType === 2)
          if (trackType === 2) {
            let readableCodec = codecId.replace(/^A_/, '');
            const upperCid = codecId.toUpperCase();
            if (upperCid.includes('AAC')) readableCodec = 'AAC';
            else if (upperCid.includes('EAC3') || upperCid.includes('E-AC3') || upperCid.includes('EC-3') || upperCid.includes('A/52 B')) readableCodec = 'E-AC-3';
            else if (upperCid.includes('AC3') || upperCid.includes('A/52')) readableCodec = 'AC-3';
            else if (upperCid.includes('OPUS')) readableCodec = 'Opus';
            else if (upperCid.includes('VORBIS')) readableCodec = 'Vorbis';
            else if (upperCid.includes('FLAC')) readableCodec = 'FLAC';
            else if (upperCid.includes('MPEG/L3')) readableCodec = 'MP3';
            else if (upperCid.includes('MPEG/L2')) readableCodec = 'MP2';
            else if (upperCid.includes('DTS')) readableCodec = 'DTS';
            else if (upperCid.includes('TRUEHD') || upperCid.includes('MLP')) readableCodec = 'TrueHD';
            else if (upperCid.includes('PCM')) readableCodec = 'PCM';
            else if (upperCid.includes('ALAC')) readableCodec = 'ALAC';
            else if (upperCid.includes('MS/ACM') || upperCid.includes('WMA')) readableCodec = 'WMA';

            const langName = resolveLanguageName(language);
            const channelDesc = channels === 1 ? 'Mono' : channels === 2 ? 'Stereo' : channels === 6 ? '5.1' : channels === 8 ? '7.1' : `${channels}ch`;
            // Include both language/codec details and release/track description (like VLC)
            const codecSuffix = `(${readableCodec} ${channelDesc})`;
            let label: string;
            if (trackName) {
              const lowerName = trackName.toLowerCase();
              const hasLang = language !== 'und' && lowerName.includes(langName.toLowerCase());
              const hasCodec = lowerName.includes(readableCodec.toLowerCase()) || lowerName.includes('ddp') || lowerName.includes('eac3') || lowerName.includes('ac3');
              if (hasLang && hasCodec) {
                label = trackName;
              } else if (language !== 'und' && !hasLang) {
                label = `${langName} — ${trackName} ${codecSuffix}`;
              } else {
                label = `${trackName} ${codecSuffix}`;
              }
            } else {
              label = language !== 'und'
                ? `Track ${trackNumber}: ${langName} ${codecSuffix}`
                : `Track ${trackNumber}: Audio Track ${trackNumber} ${codecSuffix}`;
            }

            tracks.push({
              id: `embedded_${trackNumber}`,
              trackId: trackNumber,
              label,
              language: langName,
              languageCode: language !== 'und' ? language : undefined,
              codec: readableCodec,
              codecRaw: codecId,
              channels,
              sampleRate,
              isEmbedded: true
            });
          }

          pos = entryEnd;
        } else {
          pos = pos + trackEntryEl.length + entrySize.length + entrySize.value;
        }
      }
      break;
    }
    offset++;
  }

  return tracks;
}

// ==========================================
// 3. AVI Container Parser
// ==========================================

const aviHeaderCache = new WeakMap<File, Promise<ArrayBuffer>>();

function getAviHeaderSlice(file: File): Promise<ArrayBuffer> {
  const cached = aviHeaderCache.get(file);
  if (cached) return cached;
  const task = file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer();
  aviHeaderCache.set(file, task);
  return task;
}

async function parseAviAudioTracks(file: File): Promise<DetectedAudioTrack[]> {
  try {
    const slice = await getAviHeaderSlice(file);
    const view = new DataView(slice);
    if (slice.byteLength < 12) return [];

    let riff = '';
    for (let i = 0; i < 4; i++) riff += String.fromCharCode(view.getUint8(i));
    let avi = '';
    for (let i = 0; i < 4; i++) avi += String.fromCharCode(view.getUint8(8 + i));
    if (riff !== 'RIFF' || avi !== 'AVI ') return [];

    const tracks: DetectedAudioTrack[] = [];
    let pos = 12;

    while (pos + 8 <= slice.byteLength) {
      let fourcc = '';
      for (let i = 0; i < 4; i++) fourcc += String.fromCharCode(view.getUint8(pos + i));
      const size = view.getUint32(pos + 4, true); // Little endian
      if (fourcc === 'LIST') {
        let listType = '';
        for (let i = 0; i < 4; i++) listType += String.fromCharCode(view.getUint8(pos + 8 + i));
        if (listType === 'hdrl') {
          // Scan streams inside hdrl
          let sPos = pos + 12;
          const sEnd = pos + 8 + size;
          let streamIdx = 0;
          while (sPos + 12 <= sEnd && sPos + 12 <= slice.byteLength) {
            let sFourcc = '';
            for (let i = 0; i < 4; i++) sFourcc += String.fromCharCode(view.getUint8(sPos + i));
            const sSize = view.getUint32(sPos + 4, true);
            let sType = '';
            for (let i = 0; i < 4; i++) sType += String.fromCharCode(view.getUint8(sPos + 8 + i));

            if (sFourcc === 'LIST' && sType === 'strl') {
              streamIdx++;
              // Search strh inside strl
              let strhPos = sPos + 12;
              const strhEnd = sPos + 8 + sSize;
              let isAudio = false;
              let codec = 'Audio';
              let channels = 2;

              while (strhPos + 8 <= strhEnd && strhPos + 8 <= slice.byteLength) {
                let hFourcc = '';
                for (let i = 0; i < 4; i++) hFourcc += String.fromCharCode(view.getUint8(strhPos + i));
                const hSize = view.getUint32(strhPos + 4, true);

                if (hFourcc === 'strh' && strhPos + 16 <= slice.byteLength) {
                  let fType = '';
                  for (let i = 0; i < 4; i++) fType += String.fromCharCode(view.getUint8(strhPos + 8 + i));
                  if (fType === 'auds') isAudio = true;
                } else if (hFourcc === 'strf' && isAudio && strhPos + 16 <= slice.byteLength) {
                  const tag = view.getUint16(strhPos + 8, true);
                  channels = view.getUint16(strhPos + 10, true) || 2;
                  if (tag === 0x0055) codec = 'MP3';
                  else if (tag === 0x0050) codec = 'MP2';
                  else if (tag === 0x00ff) codec = 'AAC';
                  else if (tag === 0x2000) codec = 'AC-3';
                  else if (tag === 0x2001) codec = 'DTS';
                  else if ([0x0160, 0x0161, 0x0162, 0x0163].includes(tag)) codec = 'WMA';
                  else if (tag === 0x0001 || tag === 0x0003 || tag === 0xfffe) codec = 'PCM';
                }
                strhPos += 8 + hSize + (hSize % 2); // Word aligned
              }

              if (isAudio) {
                const label = `Track ${streamIdx}: Audio Track ${streamIdx} (${codec} ${channels === 1 ? 'Mono' : 'Stereo'})`;
                tracks.push({
                  id: `embedded_${streamIdx}`,
                  trackId: streamIdx,
                  label,
                  codec,
                  channels,
                  isEmbedded: true
                });
              }
            }
            sPos += 8 + sSize + (sSize % 2);
          }
          break;
        }
      }
      pos += 8 + size + (size % 2);
    }
    return tracks;
  } catch (err) {
    console.warn('Error parsing AVI container audio tracks:', err);
    return [];
  }
}

// ==========================================
// 4. MPEG-TS Container Parser
// ==========================================

async function parseMpegTsAudioTracks(file: File): Promise<DetectedAudioTrack[]> {
  try {
    const slice = await file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer();
    const bytes = new Uint8Array(slice);
    if (bytes.length < 376) return [];

    // Verify 0x47 sync byte
    let packetSize = 188;
    if (bytes[0] === 0x47 && bytes[188] === 0x47 && bytes[376] === 0x47) {
      packetSize = 188;
    } else if (bytes[4] === 0x47 && bytes[196] === 0x47) {
      packetSize = 192;
    } else {
      return [];
    }

    const pmtPids = new Set<number>();
    const audioPids = new Map<number, { streamType: number; codec: string }>();

    // Pass 1: find PMT PID from PAT (PID 0)
    for (let i = 0; i + packetSize <= bytes.length; i += packetSize) {
      const pStart = packetSize === 192 ? i + 4 : i;
      if (bytes[pStart] !== 0x47) continue;

      const pid = ((bytes[pStart + 1] & 0x1f) << 8) | bytes[pStart + 2];
      const payloadStart = (bytes[pStart + 1] & 0x40) !== 0;

      if (pid === 0 && payloadStart) {
        // PAT
        const afc = (bytes[pStart + 3] >> 4) & 0x3;
        let pOffset = pStart + 4;
        if (afc === 2) continue;
        if (afc === 3) pOffset += 1 + bytes[pOffset];
        pOffset += 1 + bytes[pOffset]; // pointer field

        if (pOffset + 12 <= bytes.length && bytes[pOffset] === 0x00) {
          const sectionLen = ((bytes[pOffset + 1] & 0x0f) << 8) | bytes[pOffset + 2];
          let sPos = pOffset + 8;
          const sEnd = pOffset + 3 + sectionLen - 4;
          while (sPos + 4 <= sEnd && sPos + 4 <= bytes.length) {
            const progNum = (bytes[sPos] << 8) | bytes[sPos + 1];
            const pmtPid = ((bytes[sPos + 2] & 0x1f) << 8) | bytes[sPos + 3];
            if (progNum !== 0) pmtPids.add(pmtPid);
            sPos += 4;
          }
        }
      }
    }

    // Pass 2: parse PMT to find audio elementary streams
    for (let i = 0; i + packetSize <= bytes.length; i += packetSize) {
      const pStart = packetSize === 192 ? i + 4 : i;
      if (bytes[pStart] !== 0x47) continue;

      const pid = ((bytes[pStart + 1] & 0x1f) << 8) | bytes[pStart + 2];
      if (pmtPids.has(pid)) {
        const afc = (bytes[pStart + 3] >> 4) & 0x3;
        let pOffset = pStart + 4;
        if (afc === 2) continue;
        if (afc === 3) pOffset += 1 + bytes[pOffset];
        pOffset += 1 + bytes[pOffset]; // pointer field

        if (pOffset + 16 <= bytes.length && bytes[pOffset] === 0x02) {
          const sectionLen = ((bytes[pOffset + 1] & 0x0f) << 8) | bytes[pOffset + 2];
          const progInfoLen = ((bytes[pOffset + 10] & 0x0f) << 8) | bytes[pOffset + 11];
          let esPos = pOffset + 12 + progInfoLen;
          const esEnd = pOffset + 3 + sectionLen - 4;

          while (esPos + 5 <= esEnd && esPos + 5 <= bytes.length) {
            const streamType = bytes[esPos];
            const elemPid = ((bytes[esPos + 1] & 0x1f) << 8) | bytes[esPos + 2];
            const esInfoLen = ((bytes[esPos + 3] & 0x0f) << 8) | bytes[esPos + 4];

            let codec = '';
            if (streamType === 0x03 || streamType === 0x04) codec = 'MP3';
            else if (streamType === 0x0f || streamType === 0x11) codec = 'AAC';
            else if (streamType === 0x80) codec = 'PCM';
            else if (streamType === 0x81) codec = 'AC-3';
            else if (streamType === 0x83) codec = 'TrueHD';
            else if (streamType === 0x87) codec = 'E-AC-3';
            else if (streamType === 0x82 || streamType === 0x85 || streamType === 0x86) codec = 'DTS';
            else if (streamType === 0x06 && esInfoLen > 0) {
              // DVB PES private data descriptors for AC-3 (0x6A), E-AC-3 (0x7A), DTS (0x7B/0x7D)
              let dPos = esPos + 5;
              const dEnd = Math.min(esPos + 5 + esInfoLen, esEnd, bytes.length);
              while (dPos + 2 <= dEnd) {
                const dTag = bytes[dPos];
                const dLen = bytes[dPos + 1];
                if (dTag === 0x6a) { codec = 'AC-3'; break; }
                if (dTag === 0x7a) { codec = 'E-AC-3'; break; }
                if (dTag === 0x7b || dTag === 0x7d) { codec = 'DTS'; break; }
                dPos += 2 + dLen;
              }
            }

            if (codec && !audioPids.has(elemPid)) {
              audioPids.set(elemPid, { streamType, codec });
            }
            esPos += 5 + esInfoLen;
          }
        }
      }
    }

    const tracks: DetectedAudioTrack[] = [];
    let idx = 1;
    audioPids.forEach((info, elemPid) => {
      tracks.push({
        id: `embedded_${idx}`,
        trackId: idx,
        label: `Track ${idx}: Audio Stream ${idx} (PID 0x${elemPid.toString(16).toUpperCase()} [${info.codec}])`,
        codec: info.codec,
        isEmbedded: true
      });
      idx++;
    });

    return tracks;
  } catch (err) {
    console.warn('Error parsing MPEG-TS container audio tracks:', err);
    return [];
  }
}

// ==========================================
// 5. Main Exported Detection Function
// ==========================================

/**
 * Inspects a video file's container headers to detect all embedded audio tracks.
 * Supports MP4, MOV, M4V, MKV, WebM, AVI, and MPEG-TS.
 */
export async function detectEmbeddedAudioTracks(file: File): Promise<DetectedAudioTrack[]> {
  const ext = file.name.split('.').pop()?.toLowerCase() || '';

  try {
    // 1. MP4 / MOV / M4V / 3GP
    if (['mp4', 'm4v', 'mov', '3gp'].includes(ext)) {
      const moovBuf = await findAndReadMp4Moov(file);
      if (moovBuf) {
        const tracks = parseMp4AudioTracksFromBuffer(moovBuf);
        if (tracks.length > 0) return tracks;
      }
    }

    // 2. Matroska (MKV) / WebM
    if (['mkv', 'webm'].includes(ext)) {
      const tracksBuf = await findAndReadMatroskaTracks(file);
      if (tracksBuf) {
        const tracks = parseMatroskaAudioTracksFromBuffer(tracksBuf);
        if (tracks.length > 0) return tracks;
      }
    }

    // 3. AVI
    if (ext === 'avi') {
      const aviTracks = await parseAviAudioTracks(file);
      if (aviTracks.length > 0) return aviTracks;
    }

    // 4. MPEG-TS / M2TS
    if (['ts', 'm2ts', 'mts'].includes(ext)) {
      const tsTracks = await parseMpegTsAudioTracks(file);
      if (tsTracks.length > 0) return tsTracks;
    }

    // 5. Universal Signature Detection if extension was ambiguous
    const headSlice = await file.slice(0, Math.min(file.size, 64 * 1024)).arrayBuffer();
    if (isEbmlSignature(headSlice)) {
      const tracksBuf = await findAndReadMatroskaTracks(file);
      if (tracksBuf) {
        const tracks = parseMatroskaAudioTracksFromBuffer(tracksBuf);
        if (tracks.length > 0) return tracks;
      }
    }

    if (isMp4Signature(headSlice)) {
      const moovBuf = await findAndReadMp4Moov(file);
      if (moovBuf) {
        const tracks = parseMp4AudioTracksFromBuffer(moovBuf);
        if (tracks.length > 0) return tracks;
      }
    }

    if (isAviSignature(headSlice)) {
      const aviTracks = await parseAviAudioTracks(file);
      if (aviTracks.length > 0) return aviTracks;
    }

    if (isMpegTsSignature(headSlice)) {
      const tsTracks = await parseMpegTsAudioTracks(file);
      if (tsTracks.length > 0) return tsTracks;
    }
  } catch (err) {
    console.warn('[MediaMetadata] Failed to inspect embedded container audio tracks:', err);
  }

  return [];
}

function isMp4Signature(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 12) return false;
  const view = new Uint8Array(buffer, 4, 4);
  const type = String.fromCharCode(...view);
  return type === 'ftyp' || type === 'moov' || type === 'mdat' || type === 'wide' || type === 'free' || type === 'skip';
}

function isEbmlSignature(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const view = new Uint8Array(buffer, 0, 4);
  return view[0] === 0x1A && view[1] === 0x45 && view[2] === 0xDF && view[3] === 0xA3;
}

function isAviSignature(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 12) return false;
  const view = new Uint8Array(buffer);
  const riff = String.fromCharCode(view[0], view[1], view[2], view[3]);
  const avi = String.fromCharCode(view[8], view[9], view[10], view[11]);
  return riff === 'RIFF' && avi === 'AVI ';
}

function isMpegTsSignature(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 376) return false;
  const view = new Uint8Array(buffer);
  return (view[0] === 0x47 && view[188] === 0x47) || (view[4] === 0x47 && view[196] === 0x47);
}

// ==========================================
// 6. MP4 AAC Audio Track Extractor
// ==========================================

function makeMp4Box(type: string, payloads: Uint8Array[]): Uint8Array {
  let totalSize = 8;
  for (const p of payloads) totalSize += p.byteLength;
  const out = new Uint8Array(totalSize);
  const v = new DataView(out.buffer);
  v.setUint32(0, totalSize);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let offset = 8;
  for (const p of payloads) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/**
 * Extracts an embedded AAC audio track from an MP4/MOV file container into a 100% seekable
 * ISO-BMFF `audio/mp4` (M4A) Blob URL using zero-copy Blob slices and a rebuilt `moov` seek table.
 * Preserves exact `stts` sample durations, `edts` edit-list A/V sync, and `stco`/`co64` chunk offsets
 * so backward/forward seeking (`-10s` / `+10s` / scrubbing) is instant and sample-accurate.
 */
export async function extractMp4AudioTrack(file: File, trackId: number): Promise<string | null> {
  try {
    const moovSlice = await findAndReadMp4Moov(file);
    if (!moovSlice) return null;

    const moovRawBytes = new Uint8Array(moovSlice);
    const view = new DataView(moovSlice);
    const rootBoxes = scanMp4Boxes(view, 0, moovSlice.byteLength);
    const moov = rootBoxes.find(b => b.type === 'moov');
    const mStart = moov ? moov.start : 8;
    const mEnd = moov ? moov.end : moovSlice.byteLength;

    const moovChildren = scanMp4Boxes(view, mStart, mEnd);
    const mvhd = moovChildren.find(b => b.type === 'mvhd');
    const trakBoxes = moovChildren.filter(b => b.type === 'trak');
    let targetTrak: Mp4Box | null = null;
    let fallbackTrak: Mp4Box | null = null;

    for (const trak of trakBoxes) {
      const trakChildren = scanMp4Boxes(view, trak.start, trak.end);
      const mdia = trakChildren.find(b => b.type === 'mdia');
      if (!mdia) continue;
      const mdiaChildren = scanMp4Boxes(view, mdia.start, mdia.end);
      const hdlr = mdiaChildren.find(b => b.type === 'hdlr');
      if (!hdlr) continue;
      let hType = '';
      for (let i = 0; i < 4; i++) hType += String.fromCharCode(view.getUint8(hdlr.start + 8 + i));
      if (hType !== 'soun') continue;

      const tkhd = trakChildren.find(b => b.type === 'tkhd');
      if (tkhd) {
        const ver = view.getUint8(tkhd.start);
        const tid = ver === 0 ? view.getUint32(tkhd.start + 12) : view.getUint32(tkhd.start + 20);
        if (tid === trackId) {
          targetTrak = trak;
          break;
        }
      }
      if (!fallbackTrak) fallbackTrak = trak;
    }

    const trakToExtract = targetTrak || fallbackTrak;
    if (!trakToExtract) return null;

    const trakChildren = scanMp4Boxes(view, trakToExtract.start, trakToExtract.end);
    const tkhd = trakChildren.find(b => b.type === 'tkhd');
    const edts = trakChildren.find(b => b.type === 'edts');
    const mdia = trakChildren.find(b => b.type === 'mdia');
    if (!tkhd || !mdia) return null;
    const mdiaChildren = scanMp4Boxes(view, mdia.start, mdia.end);
    const mdhd = mdiaChildren.find(b => b.type === 'mdhd');
    const hdlr = mdiaChildren.find(b => b.type === 'hdlr');
    const minf = mdiaChildren.find(b => b.type === 'minf');
    if (!mdhd || !hdlr || !minf) return null;
    const minfChildren = scanMp4Boxes(view, minf.start, minf.end);
    const smhd = minfChildren.find(b => b.type === 'smhd');
    const dinf = minfChildren.find(b => b.type === 'dinf');
    const stbl = minfChildren.find(b => b.type === 'stbl');
    if (!dinf || !stbl) return null;
    const stblChildren = scanMp4Boxes(view, stbl.start, stbl.end);

    const stsd = stblChildren.find(b => b.type === 'stsd');
    const stts = stblChildren.find(b => b.type === 'stts');
    const ctts = stblChildren.find(b => b.type === 'ctts');
    const stsz = stblChildren.find(b => b.type === 'stsz');
    const stco = stblChildren.find(b => b.type === 'stco' || b.type === 'co64');
    const stsc = stblChildren.find(b => b.type === 'stsc');
    const extraSampleGroupBoxes = stblChildren.filter(b => b.type === 'sgpd' || b.type === 'sbgp');

    if (!stsd || !stts || !stsz || !stco || !stsc) return null;

    let stsdFourcc = '';
    if (stsd.start + 16 <= stsd.end) {
      for (let i = 0; i < 4; i++) {
        stsdFourcc += String.fromCharCode(view.getUint8(stsd.start + 12 + i));
      }
    }
    const isAac = stsdFourcc === 'mp4a' && !isMp4aMp3InStsd(view, stsd.start, stsd.end);

    if (!isAac) return null;

    // Read stsz (sample sizes)
    const stszSampleSize = view.getUint32(stsz.start + 4);
    const sampleCount = view.getUint32(stsz.start + 8);
    if (sampleCount === 0) return null;
    const sampleSizes: number[] = new Array(sampleCount);
    if (stszSampleSize !== 0) {
      sampleSizes.fill(stszSampleSize);
    } else {
      let sPos = stsz.start + 12;
      for (let i = 0; i < sampleCount; i++) {
        if (sPos + 4 > stsz.end) return null;
        sampleSizes[i] = view.getUint32(sPos);
        sPos += 4;
      }
    }

    // Read stco/co64 (chunk offsets)
    const isCo64 = stco.type === 'co64';
    const chunkCount = view.getUint32(stco.start + 4);
    if (chunkCount === 0) return null;
    const chunkOffsets: number[] = new Array(chunkCount);
    let cPos = stco.start + 8;
    for (let i = 0; i < chunkCount; i++) {
      if (cPos + (isCo64 ? 8 : 4) > stco.end) return null;
      chunkOffsets[i] = isCo64
        ? Number(view.getBigUint64(cPos))
        : view.getUint32(cPos);
      cPos += isCo64 ? 8 : 4;
    }

    // Read stsc (sample to chunk)
    const stscCount = view.getUint32(stsc.start + 4);
    if (stscCount === 0) return null;
    interface StscEntry { firstChunk: number; samplesPerChunk: number }
    const stscEntries: StscEntry[] = new Array(stscCount);
    let scPos = stsc.start + 8;
    for (let i = 0; i < stscCount; i++) {
      if (scPos + 12 > stsc.end) return null;
      stscEntries[i] = {
        firstChunk: view.getUint32(scPos),
        samplesPerChunk: view.getUint32(scPos + 4)
      };
      scPos += 12;
    }

    // Calculate samples and byte length per chunk + collect zero-copy Blob slices
    const chunkByteLens: number[] = new Array(chunkCount);
    const audioChunkBlobs: BlobPart[] = [];
    let stscIdx = 0;
    let sampleIdx = 0;
    let totalAudioBytes = 0;

    for (let c = 0; c < chunkCount; c++) {
      const chunkOneBased = c + 1;
      while (stscIdx + 1 < stscCount && chunkOneBased >= stscEntries[stscIdx + 1].firstChunk) {
        stscIdx++;
      }
      const countInChunk = stscEntries[stscIdx].samplesPerChunk;
      let chunkByteLen = 0;
      for (let s = 0; s < countInChunk && sampleIdx < sampleCount; s++) {
        chunkByteLen += sampleSizes[sampleIdx];
        sampleIdx++;
      }
      chunkByteLens[c] = chunkByteLen;
      if (chunkByteLen > 0) {
        const cOffset = chunkOffsets[c];
        if (cOffset < 0 || cOffset + chunkByteLen > file.size) {
          return null;
        }
        audioChunkBlobs.push(file.slice(cOffset, cOffset + chunkByteLen));
        totalAudioBytes += chunkByteLen;
      }
    }

    if (totalAudioBytes === 0 || !mvhd) return null;

    // Build ftyp box (28 bytes: M4A / isom / iso2 / mp41)
    const ftypPayload = new Uint8Array(20);
    const ftypView = new DataView(ftypPayload.buffer);
    ['M', '4', 'A', ' '].forEach((ch, idx) => { ftypPayload[idx] = ch.charCodeAt(0); });
    ftypView.setUint32(4, 512);
    ['i', 's', 'o', 'm', 'i', 's', 'o', '2', 'm', 'p', '4', '1'].forEach((ch, idx) => {
      ftypPayload[8 + idx] = ch.charCodeAt(0);
    });
    const ftypBox = makeMp4Box('ftyp', [ftypPayload]);

    const sliceRawBox = (box: Mp4Box): Uint8Array =>
      moovRawBytes.subarray(box.end - box.size, box.end);

    const mvhdRaw = sliceRawBox(mvhd);
    // Ensure extracted audio track is marked enabled + in_movie (0x000003), clears alternate_group,
    // and enforces full volume (0x0100 = 1.0) so muted secondary alternate tracks always play!
    const tkhdCopy = new Uint8Array(tkhd.size);
    tkhdCopy.set(sliceRawBox(tkhd));
    const tkhdHdrLen = tkhd.start - (tkhd.end - tkhd.size);
    if (tkhdHdrLen + 4 <= tkhdCopy.byteLength) {
      tkhdCopy[tkhdHdrLen + 3] |= 0x03;
      const tkhdVer = tkhdCopy[tkhdHdrLen];
      const altGrpOffset = tkhdHdrLen + (tkhdVer === 0 ? 34 : 46);
      const volOffset = tkhdHdrLen + (tkhdVer === 0 ? 36 : 48);
      if (altGrpOffset + 2 <= tkhdCopy.byteLength) {
        tkhdCopy[altGrpOffset] = 0;
        tkhdCopy[altGrpOffset + 1] = 0;
      }
      if (volOffset + 2 <= tkhdCopy.byteLength) {
        tkhdCopy[volOffset] = 0x01;
        tkhdCopy[volOffset + 1] = 0x00;
      }
    }

    const edtsRaw = edts ? sliceRawBox(edts) : null;
    const mdhdRaw = sliceRawBox(mdhd);
    const hdlrRaw = sliceRawBox(hdlr);
    const smhdRaw = smhd
      ? sliceRawBox(smhd)
      : makeMp4Box('smhd', [new Uint8Array(8)]);
    const dinfRaw = sliceRawBox(dinf);

    const stblFixedBoxes: Uint8Array[] = [
      sliceRawBox(stsd),
      sliceRawBox(stts),
      ...(ctts ? [sliceRawBox(ctts)] : []),
      sliceRawBox(stsc),
      sliceRawBox(stsz),
      ...extraSampleGroupBoxes.map(sliceRawBox)
    ];

    const useCo64Out = totalAudioBytes + moovSlice.byteLength + 4096 > 0xffffffff;
    const stcoBoxSize = 16 + chunkCount * (useCo64Out ? 8 : 4);
    const stblFixedBytes = stblFixedBoxes.reduce((acc, b) => acc + b.byteLength, 0);
    const stblSize = 8 + stblFixedBytes + stcoBoxSize;
    const minfSize = 8 + smhdRaw.byteLength + dinfRaw.byteLength + stblSize;
    const mdiaSize = 8 + mdhdRaw.byteLength + hdlrRaw.byteLength + minfSize;
    const trakSize = 8 + tkhdCopy.byteLength + (edtsRaw ? edtsRaw.byteLength : 0) + mdiaSize;
    const expectedMoovSize = 8 + mvhdRaw.byteLength + trakSize;

    const useExtendedMdat = 8 + totalAudioBytes > 0xffffffff;
    const mdatHeaderSize = useExtendedMdat ? 16 : 8;
    const mdatPayloadStart = ftypBox.byteLength + expectedMoovSize + mdatHeaderSize;

    // Build updated stco / co64 chunk offset table pointing directly into our contiguous mdat
    const stcoPayload = new Uint8Array(8 + chunkCount * (useCo64Out ? 8 : 4));
    const stcoOutView = new DataView(stcoPayload.buffer);
    stcoOutView.setUint32(0, 0); // version 0, flags 0
    stcoOutView.setUint32(4, chunkCount);
    let runningAudioOffset = 0;
    let outPos = 8;
    for (let c = 0; c < chunkCount; c++) {
      const newOffset = mdatPayloadStart + runningAudioOffset;
      if (useCo64Out) {
        stcoOutView.setBigUint64(outPos, BigInt(newOffset));
        outPos += 8;
      } else {
        stcoOutView.setUint32(outPos, newOffset);
        outPos += 4;
      }
      runningAudioOffset += chunkByteLens[c];
    }
    const newStcoBox = makeMp4Box(useCo64Out ? 'co64' : 'stco', [stcoPayload]);

    const stblBox = makeMp4Box('stbl', [...stblFixedBoxes, newStcoBox]);
    const minfBox = makeMp4Box('minf', [smhdRaw, dinfRaw, stblBox]);
    const mdiaBox = makeMp4Box('mdia', [mdhdRaw, hdlrRaw, minfBox]);
    const trakBox = makeMp4Box('trak', edtsRaw ? [tkhdCopy, edtsRaw, mdiaBox] : [tkhdCopy, mdiaBox]);
    const moovBox = makeMp4Box('moov', [mvhdRaw, trakBox]);

    if (moovBox.byteLength !== expectedMoovSize) {
      console.warn('[MediaMetadata] MP4 audio moov size mismatch:', moovBox.byteLength, expectedMoovSize);
      return null;
    }

    const mdatHeader = new Uint8Array(mdatHeaderSize);
    const mdatView = new DataView(mdatHeader.buffer);
    if (useExtendedMdat) {
      mdatView.setUint32(0, 1);
      ['m', 'd', 'a', 't'].forEach((ch, idx) => { mdatHeader[4 + idx] = ch.charCodeAt(0); });
      mdatView.setBigUint64(8, BigInt(16 + totalAudioBytes));
    } else {
      mdatView.setUint32(0, 8 + totalAudioBytes);
      ['m', 'd', 'a', 't'].forEach((ch, idx) => { mdatHeader[4 + idx] = ch.charCodeAt(0); });
    }

    const m4aBlob = new Blob([ftypBox as BlobPart, moovBox as BlobPart, mdatHeader as BlobPart, ...audioChunkBlobs], {
      type: 'audio/mp4'
    });
    return URL.createObjectURL(m4aBlob);
  } catch (err) {
    console.warn('[MediaMetadata] Failed to extract AAC audio track from MP4:', err);
    return null;
  }
}

export interface ParsedSubtitleCue {
  startTime: number;
  endTime: number;
  text: string;
}

/**
 * Decodes raw subtitle bytes with BOM & fallback encoding detection
 * (UTF-8, UTF-16LE, UTF-16BE, Windows-1252 / Latin-1).
 */
export function decodeSubtitleBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) return '';

  // 1. Explicit BOM checks
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    } catch {
      // fall through
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    } catch {
      // fall through
    }
  }

  // 2. BOM-less UTF-16 heuristic (many alternating NUL bytes in first 256 bytes)
  const sampleLen = Math.min(bytes.length, 256);
  if (sampleLen >= 16) {
    let evenNulls = 0;
    let oddNulls = 0;
    for (let i = 0; i < sampleLen; i++) {
      if (bytes[i] === 0) {
        if (i % 2 === 0) evenNulls++;
        else oddNulls++;
      }
    }
    const pairs = sampleLen / 2;
    if (oddNulls > pairs * 0.35 && evenNulls < pairs * 0.1) {
      try {
        return new TextDecoder('utf-16le').decode(bytes).replace(/^\uFEFF/, '');
      } catch {
        // fall through
      }
    }
    if (evenNulls > pairs * 0.35 && oddNulls < pairs * 0.1) {
      try {
        return new TextDecoder('utf-16be').decode(bytes).replace(/^\uFEFF/, '');
      } catch {
        // fall through
      }
    }
  }

  // 3. Strict UTF-8 first, then Windows-1252 fallback (very common for downloaded .srt files)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    try {
      return new TextDecoder('windows-1252').decode(bytes).replace(/^\uFEFF/, '');
    } catch {
      return new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
    }
  }
}

export async function decodeSubtitleFile(file: File | Blob): Promise<string> {
  const buf = await file.arrayBuffer();
  return decodeSubtitleBuffer(buf);
}

export function formatVttTimestamp(totalSec: number): string {
  const clamped = Math.max(0, Number.isFinite(totalSec) ? totalSec : 0);
  const totalMs = Math.round(clamped * 1000);
  const ms = totalMs % 1000;
  const totalWholeSec = Math.floor(totalMs / 1000);
  const ss = totalWholeSec % 60;
  const mm = Math.floor(totalWholeSec / 60) % 60;
  const hh = Math.floor(totalWholeSec / 3600);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function parseFlexibleSubtitleTime(raw: string): number | null {
  const clean = raw.trim();
  // HH:MM:SS.mmm or HH:MM:SS,mmm or H:M:S.m
  const hms = clean.match(/^(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[.,:](\d{1,3}))?$/);
  if (hms) {
    const h = parseInt(hms[1], 10);
    const m = parseInt(hms[2], 10);
    const s = parseInt(hms[3], 10);
    const msStr = hms[4] ? hms[4].padEnd(3, '0').slice(0, 3) : '000';
    return h * 3600 + m * 60 + s + parseInt(msStr, 10) / 1000;
  }
  // MM:SS.mmm or MM:SS,mmm
  const msOnly = clean.match(/^(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (msOnly) {
    const m = parseInt(msOnly[1], 10);
    const s = parseInt(msOnly[2], 10);
    const msStr = msOnly[3] ? msOnly[3].padEnd(3, '0').slice(0, 3) : '000';
    return m * 60 + s + parseInt(msStr, 10) / 1000;
  }
  return null;
}

function sanitizeSubtitleCueText(raw: string): string {
  return raw
    .replace(/\0/g, '')
    // Convert ASS italic/bold inline tags before stripping other override tags
    .replace(/\{\\i1\}/gi, '<i>')
    .replace(/\{\\i0\}/gi, '</i>')
    .replace(/\{\\b1\}/gi, '<b>')
    .replace(/\{\\b0\}/gi, '</b>')
    .replace(/\{\\u1\}/gi, '<u>')
    .replace(/\{\\u0\}/gi, '</u>')
    // Strip remaining ASS/SSA override blocks like {\an8}, {\pos(...)}, {\fad(...)}
    .replace(/\{\\[^}]*\}/g, '')
    // Strip <font ...> and </font> wrappers (keep inner text)
    .replace(/<\/?font\b[^>]*>/gi, '')
    .trim();
}

function emitSortedVtt(cues: Array<{ start: number; end: number; text: string }>): string {
  const valid = cues
    .filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.text.trim().length > 0)
    .map(c => ({
      start: Math.max(0, c.start),
      end: Math.max(c.start + 0.05, c.end),
      text: c.text.trim()
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) return 'WEBVTT\n\n';
  return `WEBVTT\n\n${valid
    .map(c => `${formatVttTimestamp(c.start)} --> ${formatVttTimestamp(c.end)}\n${c.text}`)
    .join('\n\n')}\n`;
}

/**
 * Convert SubRip (.srt) subtitle text to strict, spec-compliant WebVTT (.vtt).
 * Handles missing blank lines, trailing X1/Y1 positioning coords, 1-2 digit ms,
 * single-digit hours, missing spaces around -->, ASS tags, and BOM/CRLF.
 */
export function srtToVtt(srtText: string): string {
  const lines = srtText.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n|\r/g, '\n').split('\n');
  const timingRe = /^(\d{1,3}:\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?|\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,3}:\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?|\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)/;

  const cues: Array<{ start: number; end: number; text: string }> = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    const match = trimmed.match(timingRe);
    if (!match) {
      i++;
      continue;
    }

    const start = parseFlexibleSubtitleTime(match[1]);
    const end = parseFlexibleSubtitleTime(match[2]);
    i++;

    const textLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (!curTrim) {
        i++;
        break;
      }
      // Handle malformed SRTs missing a blank line before the next cue
      if (timingRe.test(curTrim)) {
        break;
      }
      if (/^\d+$/.test(curTrim) && i + 1 < lines.length && timingRe.test(lines[i + 1].trim())) {
        break;
      }
      textLines.push(cur.replace(/\s+$/, ''));
      i++;
    }

    if (start !== null && end !== null && textLines.length > 0) {
      const clean = sanitizeSubtitleCueText(textLines.join('\n'));
      if (clean) {
        cues.push({ start, end, text: clean });
      }
    }
  }

  return emitSortedVtt(cues);
}

/**
 * Convert SubStation Alpha (.ass / .ssa) subtitle text to standard WebVTT (.vtt).
 * Skips vector drawing commands ({\p1}), preserves basic styling, and sorts chronologically.
 */
export function assToVtt(assText: string): string {
  const lines = assText.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n|\r/g, '\n').split('\n');
  const cues: Array<{ start: number; end: number; text: string }> = [];
  let formatFields: string[] = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];

  const parseAssTime = (t: string): number | null => {
    const match = t.trim().match(/^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/);
    if (!match) return null;
    const hh = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    const ss = parseInt(match[3], 10);
    const fracStr = match[4].length === 2 ? `${match[4]}0` : match[4].padEnd(3, '0').slice(0, 3);
    return hh * 3600 + mm * 60 + ss + parseInt(fracStr, 10) / 1000;
  };

  let inEvents = false;
  let sawSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toLowerCase() === '[events]') {
      inEvents = true;
      sawSection = true;
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      inEvents = false;
      sawSection = true;
      continue;
    }
    if (sawSection && !inEvents) continue;

    if (line.toLowerCase().startsWith('format:')) {
      formatFields = line.slice(7).split(',').map(f => f.trim().toLowerCase());
      continue;
    }

    if (line.toLowerCase().startsWith('dialogue:')) {
      const payload = line.slice(9).trim();
      const startIdx = formatFields.indexOf('start');
      const endIdx = formatFields.indexOf('end');
      const textIdx = formatFields.indexOf('text');
      const fieldCount = textIdx >= 0 ? textIdx : formatFields.length - 1;

      const parts: string[] = [];
      let remainder = payload;
      for (let i = 0; i < fieldCount; i++) {
        const commaPos = remainder.indexOf(',');
        if (commaPos === -1) break;
        parts.push(remainder.slice(0, commaPos));
        remainder = remainder.slice(commaPos + 1);
      }
      parts.push(remainder);

      const startRaw = parts[startIdx >= 0 ? startIdx : 1] || '';
      const endRaw = parts[endIdx >= 0 ? endIdx : 2] || '';
      const textRaw = parts[textIdx >= 0 ? textIdx : parts.length - 1] || '';

      // Skip ASS vector drawing commands like {\p1}m 0 0 l 100 0...
      if (/\{[^}]*\\p[1-9]\d*[^}]*\}/i.test(textRaw)) continue;

      const cleanText = sanitizeSubtitleCueText(
        textRaw
          .replace(/\\N|\\n/g, '\n')
          .replace(/\\h/g, ' ')
      );

      const start = parseAssTime(startRaw);
      const end = parseAssTime(endRaw);
      if (start !== null && end !== null && cleanText) {
        cues.push({ start, end, text: cleanText });
      }
    }
  }

  return emitSortedVtt(cues);
}

/**
 * Convert YouTube .sbv subtitle text to WebVTT
 */
export function sbvToVtt(sbvText: string): string {
  const lines = sbvText.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n|\r/g, '\n').split('\n');
  const timingRe = /^(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})\s*,\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})\s*$/;
  const cues: Array<{ start: number; end: number; text: string }> = [];

  let i = 0;
  while (i < lines.length) {
    const match = lines[i].trim().match(timingRe);
    if (!match) {
      i++;
      continue;
    }
    const start = parseFlexibleSubtitleTime(match[1]);
    const end = parseFlexibleSubtitleTime(match[2]);
    i++;

    const textLines: string[] = [];
    while (i < lines.length && lines[i].trim() && !timingRe.test(lines[i].trim())) {
      textLines.push(lines[i].replace(/\s+$/, ''));
      i++;
    }
    if (start !== null && end !== null && textLines.length > 0) {
      const clean = sanitizeSubtitleCueText(textLines.join('\n'));
      if (clean) cues.push({ start, end, text: clean });
    }
  }

  return emitSortedVtt(cues);
}

/**
 * Convert MicroDVD ({start}{end}Text) and SubViewer (.sub) subtitle text to WebVTT
 */
export function subToVtt(subText: string, defaultFps: number = 25): string {
  const normalized = subText.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n|\r/g, '\n');
  const lines = normalized.split('\n');

  // Check MicroDVD format: {startFrame}{endFrame}Text|Line2
  const microDvdRe = /^\{(\d+)\}\{(\d+)\}(.+)$/;
  if (lines.some(l => microDvdRe.test(l.trim()))) {
    let fps = defaultFps;
    const cues: Array<{ start: number; end: number; text: string }> = [];

    for (const rawLine of lines) {
      const match = rawLine.trim().match(microDvdRe);
      if (!match) continue;
      const startFrame = parseInt(match[1], 10);
      const endFrame = parseInt(match[2], 10);
      const rawText = match[3].trim();

      // MicroDVD FPS declaration line e.g. {1}{1}23.976
      if ((startFrame === 1 && endFrame === 1) || (startFrame === 0 && endFrame === 0)) {
        const parsedFps = parseFloat(rawText);
        if (Number.isFinite(parsedFps) && parsedFps >= 10 && parsedFps <= 120) {
          fps = parsedFps;
          continue;
        }
      }

      const styledLines = rawText.split('|').map(seg => {
        const hasItalic = /\{y:i\}/i.test(seg);
        const hasBold = /\{y:b\}/i.test(seg);
        const hasUnderline = /\{y:u\}/i.test(seg);
        let textSeg = seg.replace(/\{[^}]*\}/g, '').trim();
        if (!textSeg) return '';
        if (hasUnderline) textSeg = `<u>${textSeg}</u>`;
        if (hasItalic) textSeg = `<i>${textSeg}</i>`;
        if (hasBold) textSeg = `<b>${textSeg}</b>`;
        return textSeg;
      }).filter(Boolean);
      const clean = sanitizeSubtitleCueText(styledLines.join('\n'));
      if (clean) {
        cues.push({ start: startFrame / fps, end: Math.max((startFrame + 1) / fps, endFrame / fps), text: clean });
      }
    }
    return emitSortedVtt(cues);
  }

  // SubViewer format: HH:MM:SS.cc,HH:MM:SS.cc \n Text[br]Line2
  const subViewerRe = /^(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})\s*,\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})\s*$/;
  if (lines.some(l => subViewerRe.test(l.trim()))) {
    const cues: Array<{ start: number; end: number; text: string }> = [];
    let i = 0;
    while (i < lines.length) {
      const match = lines[i].trim().match(subViewerRe);
      if (!match) {
        i++;
        continue;
      }
      const start = parseFlexibleSubtitleTime(match[1]);
      const end = parseFlexibleSubtitleTime(match[2]);
      i++;
      const textLines: string[] = [];
      while (i < lines.length && lines[i].trim() && !subViewerRe.test(lines[i].trim())) {
        textLines.push(lines[i].trim().replace(/\[br\]/gi, '\n'));
        i++;
      }
      if (start !== null && end !== null && textLines.length > 0) {
        const clean = sanitizeSubtitleCueText(textLines.join('\n'));
        if (clean) cues.push({ start, end, text: clean });
      }
    }
    return emitSortedVtt(cues);
  }

  return srtToVtt(subText);
}

/**
 * Convert .lrc lyric timestamp file to WebVTT (supports multiple timestamps per line)
 */
export function lrcToVtt(lrcText: string): string {
  const lines = lrcText.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n|\r/g, '\n').split('\n');
  const entries: Array<{ time: number; text: string }> = [];
  const tagRe = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  for (const line of lines) {
    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    tagRe.lastIndex = 0;
    while ((match = tagRe.exec(line)) !== null) {
      const min = parseInt(match[1], 10);
      const sec = parseInt(match[2], 10);
      const frac = match[3] ? parseInt(match[3].padEnd(3, '0').slice(0, 3), 10) : 0;
      timestamps.push(min * 60 + sec + frac / 1000);
    }
    if (timestamps.length === 0) continue;
    const text = line.replace(tagRe, '').trim();
    if (!text) continue;
    for (const t of timestamps) {
      entries.push({ time: t, text });
    }
  }

  entries.sort((a, b) => a.time - b.time);

  const cues = entries.map((e, idx) => {
    const nextTime = idx + 1 < entries.length ? entries[idx + 1].time : e.time + 4;
    return { start: e.time, end: Math.max(e.time + 0.5, nextTime), text: e.text };
  });
  return emitSortedVtt(cues);
}

/**
 * Normalizes a WebVTT document (strips BOM/CRLF, repairs commas/spacing in cue timings,
 * or falls back to SRT conversion if a .vtt file is missing its WEBVTT header).
 */
export function normalizeVtt(vttText: string): string {
  const cleaned = vttText.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n|\r/g, '\n');
  const trimmedStart = cleaned.trimStart();
  if (!/^WEBVTT(?:\s|$)/i.test(trimmedStart)) {
    return srtToVtt(cleaned);
  }
  // Repair occasional comma decimals or missing spaces around --> in VTT timing lines
  const lines = trimmedStart.split('\n');
  const repaired = lines.map((line) => {
    if (!line.includes('-->')) return line;
    const m = line.match(
      /^\s*(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)(.*)$/
    );
    if (!m) return line;
    const start = parseFlexibleSubtitleTime(m[1]);
    const end = parseFlexibleSubtitleTime(m[2]);
    if (start === null || end === null) return line;
    const settings = m[3] ? m[3].trim() : '';
    return settings
      ? `${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)} ${settings}`
      : `${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`;
  });
  return repaired.join('\n');
}

/**
 * Unified subtitle converter supporting .vtt, .srt, .ass, .ssa, .sbv, .sub, .lrc
 */
export function convertSubtitleToVtt(rawText: string, fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  const stripped = rawText.replace(/^\uFEFF/, '').replace(/\0/g, '');
  const trimmedStart = stripped.trimStart();

  if (ext === 'ass' || ext === 'ssa' || /\[Script Info\]/i.test(trimmedStart) || (/\[Events\]/i.test(stripped) && /^Dialogue:/im.test(stripped))) {
    return assToVtt(stripped);
  }
  if (/^WEBVTT(?:\s|$)/i.test(trimmedStart)) {
    return normalizeVtt(stripped);
  }
  if (ext === 'vtt') return normalizeVtt(stripped);
  if (ext === 'sbv') return sbvToVtt(stripped);
  if (ext === 'lrc') return lrcToVtt(stripped);
  if (ext === 'sub') return subToVtt(stripped);
  if (/^\{\d+\}\{\d+\}/m.test(trimmedStart)) return subToVtt(stripped);
  if (/^\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*,\s*\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*$/m.test(trimmedStart)) {
    return sbvToVtt(stripped);
  }
  return srtToVtt(stripped);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function cleanVttCueDisplayText(raw: string): string {
  // Keep <i>, <b>, <u> tags; strip WebVTT timestamps (<00:01:02.000>), voice (<v Name>), class (<c.x>), ruby, etc.
  const stripped = raw
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?\.\d{3}>/g, '')
    .replace(/<\/?(?!i\b|b\b|u\b)[a-z][^>]*>/gi, '')
    .replace(/\{\\[^}]*\}/g, '');
  return decodeHtmlEntities(stripped).trim();
}

/**
 * Deterministic WebVTT cue parser for instant, browser-independent subtitle rendering & transcript display.
 * Properly skips NOTE / STYLE / REGION blocks and preserves numeric dialogue lines.
 */
export function parseVttToCues(vttText: string): ParsedSubtitleCue[] {
  const normalized = vttText.replace(/^\uFEFF/, '').replace(/\0/g, '').replace(/\r\n|\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: ParsedSubtitleCue[] = [];
  const timingRe = /^(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/;

  for (const rawBlock of blocks) {
    const lines = rawBlock.split('\n').map(l => l.replace(/\s+$/, ''));
    const firstNonEmptyIdx = lines.findIndex(l => l.trim().length > 0);
    if (firstNonEmptyIdx === -1) continue;

    const firstLine = lines[firstNonEmptyIdx].trim();
    if (/^(WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/i.test(firstLine)) {
      continue;
    }

    // Timing line is either the first line of the block, or the second line after a cue identifier
    let timingIdx = -1;
    for (let j = firstNonEmptyIdx; j < Math.min(lines.length, firstNonEmptyIdx + 2); j++) {
      if (timingRe.test(lines[j].trim())) {
        timingIdx = j;
        break;
      }
    }
    if (timingIdx === -1) continue;

    const match = lines[timingIdx].trim().match(timingRe);
    if (!match) continue;

    const startTime = parseFlexibleSubtitleTime(match[1]);
    const endTime = parseFlexibleSubtitleTime(match[2]);
    if (startTime === null || endTime === null) continue;

    const textRaw = lines.slice(timingIdx + 1).join('\n');
    const cleanText = cleanVttCueDisplayText(textRaw);
    if (!cleanText) continue;

    cues.push({
      startTime,
      endTime: Math.max(startTime + 0.05, endTime),
      text: cleanText
    });
  }

  cues.sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
  return cues;
}

/**
 * Fast offline pure-JS extractor for embedded MP4/MOV text subtitles (tx3g / mov_text / wvtt).
 * Runs in milliseconds with zero FFmpeg WASM download; returns null if unsupported so callers fall back to FFmpeg.
 */
export async function extractMp4SubtitleTrack(file: File, trackId: number): Promise<string | null> {
  try {
    const moovSlice = await findAndReadMp4Moov(file);
    if (!moovSlice) return null;

    const view = new DataView(moovSlice);
    const rootBoxes = scanMp4Boxes(view, 0, moovSlice.byteLength);
    const moov = rootBoxes.find(b => b.type === 'moov');
    const mStart = moov ? moov.start : 8;
    const mEnd = moov ? moov.end : moovSlice.byteLength;
    const moovChildren = scanMp4Boxes(view, mStart, mEnd);
    const trakBoxes = moovChildren.filter(b => b.type === 'trak');

    // Movie timescale from mvhd (needed for edts -> elst edit-list timing offsets)
    let movieTimescale = 1000;
    const mvhd = moovChildren.find(b => b.type === 'mvhd');
    if (mvhd && mvhd.start + 16 <= mvhd.end) {
      const mvhdVer = view.getUint8(mvhd.start);
      const ts = mvhdVer === 0 ? view.getUint32(mvhd.start + 12) : view.getUint32(mvhd.start + 20);
      if (ts > 0) movieTimescale = ts;
    }

    let targetTrak: Mp4Box | null = null;
    for (const trak of trakBoxes) {
      const trakChildren = scanMp4Boxes(view, trak.start, trak.end);
      const mdia = trakChildren.find(b => b.type === 'mdia');
      if (!mdia) continue;
      const mdiaChildren = scanMp4Boxes(view, mdia.start, mdia.end);
      const hdlr = mdiaChildren.find(b => b.type === 'hdlr');
      if (!hdlr) continue;
      let hType = '';
      for (let i = 0; i < 4; i++) hType += String.fromCharCode(view.getUint8(hdlr.start + 8 + i));
      if (hType !== 'sbtl' && hType !== 'text' && hType !== 'subt') continue;

      const tkhd = trakChildren.find(b => b.type === 'tkhd');
      if (tkhd) {
        const ver = view.getUint8(tkhd.start);
        const tid = ver === 0 ? view.getUint32(tkhd.start + 12) : view.getUint32(tkhd.start + 20);
        if (tid === trackId) {
          targetTrak = trak;
          break;
        }
      }
    }

    if (!targetTrak) return null;

    const trakChildren = scanMp4Boxes(view, targetTrak.start, targetTrak.end);
    const mdia = trakChildren.find(b => b.type === 'mdia');
    if (!mdia) return null;
    const mdiaChildren = scanMp4Boxes(view, mdia.start, mdia.end);

    const mdhd = mdiaChildren.find(b => b.type === 'mdhd');
    if (!mdhd) return null;
    const mdhdVer = view.getUint8(mdhd.start);
    const timescale = mdhdVer === 0 ? view.getUint32(mdhd.start + 12) : view.getUint32(mdhd.start + 20);
    if (!timescale || timescale <= 0) return null;

    // Parse optional edts -> elst edit list offset (very common when FFmpeg muxes mov_text with leading silence!)
    let editListOffsetSec = 0;
    const edts = trakChildren.find(b => b.type === 'edts');
    if (edts) {
      const elst = scanMp4Boxes(view, edts.start, edts.end).find(b => b.type === 'elst');
      if (elst && elst.start + 8 <= elst.end) {
        const elstVer = view.getUint8(elst.start);
        const entryCount = view.getUint32(elst.start + 4);
        let ePos = elst.start + 8;
        for (let e = 0; e < entryCount; e++) {
          if (elstVer === 0) {
            if (ePos + 12 > elst.end) break;
            const segDur = view.getUint32(ePos);
            const mediaTime = view.getInt32(ePos + 4);
            ePos += 12;
            if (mediaTime === -1) {
              editListOffsetSec += segDur / movieTimescale;
            } else {
              editListOffsetSec -= mediaTime / timescale;
              break;
            }
          } else {
            if (ePos + 20 > elst.end) break;
            const segDur = Number(view.getBigUint64(ePos));
            const mediaTime = Number(view.getBigInt64(ePos + 8));
            ePos += 20;
            if (mediaTime === -1) {
              editListOffsetSec += segDur / movieTimescale;
            } else {
              editListOffsetSec -= mediaTime / timescale;
              break;
            }
          }
        }
      }
    }

    const minf = mdiaChildren.find(b => b.type === 'minf');
    if (!minf) return null;
    const stbl = scanMp4Boxes(view, minf.start, minf.end).find(b => b.type === 'stbl');
    if (!stbl) return null;
    const stblChildren = scanMp4Boxes(view, stbl.start, stbl.end);

    const stsd = stblChildren.find(b => b.type === 'stsd');
    const stts = stblChildren.find(b => b.type === 'stts');
    const stsz = stblChildren.find(b => b.type === 'stsz');
    const stco = stblChildren.find(b => b.type === 'stco' || b.type === 'co64');
    const stsc = stblChildren.find(b => b.type === 'stsc');
    if (!stsd || !stts || !stsz || !stco || !stsc) return null;

    let sampleFourcc = '';
    if (stsd.start + 16 <= stsd.end) {
      for (let i = 0; i < 4; i++) sampleFourcc += String.fromCharCode(view.getUint8(stsd.start + 12 + i));
    }
    const isTx3g = sampleFourcc === 'tx3g' || sampleFourcc === 'text';
    const isWvtt = sampleFourcc === 'wvtt';
    if (!isTx3g && !isWvtt) return null;

    // Sample sizes
    const fixedSize = view.getUint32(stsz.start + 4);
    const sampleCount = view.getUint32(stsz.start + 8);
    if (sampleCount === 0 || sampleCount > 50000) return null;
    const sampleSizes: number[] = new Array(sampleCount);
    if (fixedSize !== 0) {
      sampleSizes.fill(fixedSize);
    } else {
      let sPos = stsz.start + 12;
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = view.getUint32(sPos);
        sPos += 4;
      }
    }

    // Sample durations from stts
    const sttsCount = view.getUint32(stts.start + 4);
    const sampleDurations: number[] = [];
    let tPos = stts.start + 8;
    for (let i = 0; i < sttsCount && sampleDurations.length < sampleCount; i++) {
      const count = view.getUint32(tPos);
      const delta = view.getUint32(tPos + 4);
      tPos += 8;
      for (let k = 0; k < count && sampleDurations.length < sampleCount; k++) {
        sampleDurations.push(delta);
      }
    }

    // Chunk offsets
    const isCo64 = stco.type === 'co64';
    const chunkCount = view.getUint32(stco.start + 4);
    const chunkOffsets: number[] = new Array(chunkCount);
    let cPos = stco.start + 8;
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = isCo64 ? Number(view.getBigUint64(cPos)) : view.getUint32(cPos);
      cPos += isCo64 ? 8 : 4;
    }

    // Sample-to-chunk
    const stscCount = view.getUint32(stsc.start + 4);
    const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
    let scPos = stsc.start + 8;
    for (let i = 0; i < stscCount; i++) {
      stscEntries.push({
        firstChunk: view.getUint32(scPos),
        samplesPerChunk: view.getUint32(scPos + 4)
      });
      scPos += 12;
    }

    const decoder = new TextDecoder('utf-8');
    const cues: Array<{ start: number; end: number; text: string }> = [];

    // Precompute per-chunk sample ranges so we can read chunks in fast parallel batches (64x faster!)
    interface ChunkJob {
      offset: number;
      byteLen: number;
      firstSampleIdx: number;
      sampleCountInChunk: number;
      startTicks: number;
    }
    const chunkJobs: ChunkJob[] = [];
    let sampleIdx = 0;
    let currentTicks = 0;
    let stscIdx = 0;

    for (let c = 0; c < chunkCount && sampleIdx < sampleCount; c++) {
      const chunkOneBased = c + 1;
      while (stscIdx + 1 < stscEntries.length && chunkOneBased >= stscEntries[stscIdx + 1].firstChunk) {
        stscIdx++;
      }
      const countInChunk = stscEntries[stscIdx]?.samplesPerChunk || 0;
      let chunkByteLen = 0;
      let chunkTicks = 0;
      for (let s = 0; s < countInChunk && sampleIdx + s < sampleCount; s++) {
        chunkByteLen += sampleSizes[sampleIdx + s];
        chunkTicks += sampleDurations[sampleIdx + s] ?? 0;
      }
      chunkJobs.push({
        offset: chunkOffsets[c],
        byteLen: chunkByteLen,
        firstSampleIdx: sampleIdx,
        sampleCountInChunk: Math.min(countInChunk, sampleCount - sampleIdx),
        startTicks: currentTicks
      });
      sampleIdx += countInChunk;
      currentTicks += chunkTicks;
    }

    const BATCH_SIZE = 64;
    for (let bStart = 0; bStart < chunkJobs.length; bStart += BATCH_SIZE) {
      const batch = chunkJobs.slice(bStart, bStart + BATCH_SIZE);
      const buffers = await Promise.all(
        batch.map(job =>
          job.byteLen > 0
            ? file.slice(job.offset, job.offset + job.byteLen).arrayBuffer()
            : Promise.resolve(new ArrayBuffer(0))
        )
      );

      for (let j = 0; j < batch.length; j++) {
        const job = batch[j];
        const chunkBuf = buffers[j];
        const chunkBytes = new Uint8Array(chunkBuf);
        const chunkView = new DataView(chunkBuf);

        let byteOff = 0;
        let tickCursor = job.startTicks;
        for (let s = 0; s < job.sampleCountInChunk; s++) {
          const sIdx = job.firstSampleIdx + s;
          const sSize = sampleSizes[sIdx];
          const durTicks = sampleDurations[sIdx] ?? 0;
          const startSec = Math.max(0, tickCursor / timescale + editListOffsetSec);
          const endSec = Math.max(startSec, (tickCursor + durTicks) / timescale + editListOffsetSec);

          if (sSize > 2 && byteOff + sSize <= chunkBytes.length) {
            if (isTx3g) {
              const textLen = chunkView.getUint16(byteOff);
              if (textLen > 0 && byteOff + 2 + textLen <= byteOff + sSize) {
                const rawText = decoder.decode(chunkBytes.subarray(byteOff + 2, byteOff + 2 + textLen));
                const clean = sanitizeSubtitleCueText(rawText);
                if (clean && endSec > startSec) {
                  cues.push({ start: startSec, end: endSec, text: clean });
                }
              }
            } else if (isWvtt) {
              const sampleBoxes = scanMp4Boxes(chunkView, byteOff, byteOff + sSize);
              for (const b of sampleBoxes) {
                if (b.type === 'vttc') {
                  const subBoxes = scanMp4Boxes(chunkView, b.start, b.end);
                  const payl = subBoxes.find(sb => sb.type === 'payl');
                  if (payl) {
                    const rawText = decoder.decode(chunkBytes.subarray(payl.start, payl.end));
                    const clean = sanitizeSubtitleCueText(rawText);
                    if (clean && endSec > startSec) {
                      cues.push({ start: startSec, end: endSec, text: clean });
                    }
                  }
                }
              }
            }
          }

          byteOff += sSize;
          tickCursor += durTicks;
        }
      }
    }

    if (cues.length === 0) return null;
    return emitSortedVtt(cues);
  } catch (err) {
    console.warn('[MediaMetadata] Fast MP4 subtitle extraction failed, will fall back to FFmpeg:', err);
    return null;
  }
}

// ==========================================
// 7. Browser Native Codec Capability Prober
// ==========================================

let cachedProbeVideo: HTMLVideoElement | null = null;
function getProbeVideo(): HTMLVideoElement | null {
  if (typeof document === 'undefined') return null;
  if (!cachedProbeVideo) cachedProbeVideo = document.createElement('video');
  return cachedProbeVideo;
}

export function isVideoCodecSupportedByBrowser(codec: string): boolean {
  const v = getProbeVideo();
  const c = codec.toUpperCase();
  if (!v) return c.includes('H.264') || c.includes('AVC') || c.includes('VP9') || c.includes('VP8');

  if (c.includes('H.264') || c.includes('AVC')) {
    return v.canPlayType('video/mp4; codecs="avc1.42E01E"') !== '';
  }
  if (c.includes('H.265') || c.includes('HEVC')) {
    return (
      v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') !== '' ||
      v.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"') !== ''
    );
  }
  if (c.includes('VP9')) {
    return v.canPlayType('video/webm; codecs="vp9"') !== '';
  }
  if (c.includes('VP8')) {
    return v.canPlayType('video/webm; codecs="vp8"') !== '';
  }
  if (c.includes('AV1')) {
    return v.canPlayType('video/mp4; codecs="av01.0.04M.08"') !== '';
  }
  if (c.includes('THEORA')) {
    return v.canPlayType('video/ogg; codecs="theora"') !== '';
  }
  // MPEG-4 Part 2 (DivX/Xvid), MPEG-2, MPEG-1, WMV, VC-1, ProRes, FLV1/Sorenson, MJPEG, RealVideo, etc.
  return false;
}

export function isAudioCodecSupportedByBrowser(codec: string, container?: string): boolean {
  const v = getProbeVideo();
  const c = codec.toUpperCase();
  const cont = (container || '').toUpperCase();
  const isMkvOrNonMp4 =
    cont.includes('MKV') ||
    cont.includes('MATROSKA') ||
    cont.includes('AVI') ||
    cont.includes('MPEG-TS') ||
    cont.includes('M2TS') ||
    cont.includes('FLV') ||
    cont.includes('WMV') ||
    cont.includes('VOB');

  // CRITICAL: Chromium / Chrome / Edge / Firefox Matroska (.mkv) demuxers NEVER decode
  // Dolby Digital (AC-3 / A/52), Dolby Digital Plus (E-AC-3 / DDP 5.1 / A/52 B),
  // DTS / DTS-HD, TrueHD / MLP, WMA, or MP2 inside MKV — even if Edge reports
  // canPlayType('audio/mp4; codecs="ec-3"') === 'probably' for MP4!
  if (
    c.includes('E-AC-3') ||
    c.includes('EAC3') ||
    c.includes('EC-3') ||
    c.includes('DDP') ||
    c.includes('A/52') ||
    c.includes('AC-3') ||
    c.includes('AC3')
  ) {
    if (isMkvOrNonMp4) return false;
    // Even for MP4, only allow native playback if the browser explicitly reports 'probably'
    if (!v) return false;
    const isEac3 = c.includes('E-AC-3') || c.includes('EAC3') || c.includes('EC-3') || c.includes('DDP') || c.includes('A/52 B');
    return v.canPlayType(isEac3 ? 'audio/mp4; codecs="ec-3"' : 'audio/mp4; codecs="ac-3"') === 'probably';
  }

  if (c.includes('DTS') || c.includes('TRUEHD') || c.includes('MLP') || c.includes('WMA') || c.includes('AMR') || c.includes('MP2') || c.includes('MP1') || c.includes('AC-4') || c.includes('AC4') || c.includes('APE')) {
    return false;
  }

  if (!v) return ['AAC', 'MP3', 'OPUS', 'VORBIS', 'FLAC'].some(k => c.includes(k));

  if (c.includes('AAC')) return v.canPlayType('audio/mp4; codecs="mp4a.40.2"') !== '';
  if (c.includes('MP3') || c.includes('MPEG/L3')) return v.canPlayType('audio/mpeg') !== '';
  if (c.includes('OPUS')) return v.canPlayType('audio/webm; codecs="opus"') !== '';
  if (c.includes('VORBIS')) return v.canPlayType('audio/webm; codecs="vorbis"') !== '';
  if (c.includes('FLAC')) return v.canPlayType('audio/flac') !== '' || v.canPlayType('audio/ogg; codecs="flac"') !== '';
  if (c.includes('PCM') || c.includes('WAV')) return !isMkvOrNonMp4 && v.canPlayType('audio/wav; codecs="1"') !== '';
  if (c.includes('ALAC')) return !isMkvOrNonMp4 && v.canPlayType('audio/mp4; codecs="alac"') === 'probably';
  return false;
}

// ==========================================
// 8. Full Container Codec & Stream Inspector (VLC Ctrl+J Parity)
// ==========================================

function mapMp4VideoFourcc(fourcc: string): string {
  const f = fourcc.toLowerCase();
  if (f === 'avc1' || f === 'avc3') return 'H.264 / AVC';
  if (f === 'hvc1' || f === 'hev1') return 'H.265 / HEVC';
  if (f === 'av01') return 'AV1';
  if (f === 'vp09') return 'VP9';
  if (f === 'vp08') return 'VP8';
  if (f === 'mp4v') return 'MPEG-4 Visual (DivX/Xvid)';
  if (f.startsWith('ap') && f.length === 4) return 'Apple ProRes';
  if (f === 'mjpa' || f === 'mjpb' || f === 'jpeg') return 'MJPEG';
  if (f === 's263' || f === 'h263') return 'H.263';
  if (f === 'dvh1' || f === 'dvhe') return 'Dolby Vision (HEVC)';
  return fourcc.trim().toUpperCase() || 'Video';
}

function parseMp4FullTracks(buffer: ArrayBuffer): {
  videoTracks: DetectedVideoTrack[];
  audioTracks: DetectedAudioTrack[];
  subtitleTracks: DetectedSubtitleTrack[];
} {
  const audioTracks = parseMp4AudioTracksFromBuffer(buffer).map(t => ({
    ...t,
    browserSupported: isAudioCodecSupportedByBrowser(t.codec || 'AAC')
  }));
  const videoTracks: DetectedVideoTrack[] = [];
  const subtitleTracks: DetectedSubtitleTrack[] = [];

  const view = new DataView(buffer);
  const rootBoxes = scanMp4Boxes(view, 0, buffer.byteLength);
  const moov = rootBoxes.find(b => b.type === 'moov');
  const searchStart = moov ? moov.start : 8;
  const searchEnd = moov ? moov.end : buffer.byteLength;
  const trakBoxes = scanMp4Boxes(view, searchStart, searchEnd).filter(b => b.type === 'trak');

  let subIdx = 0;
  for (let idx = 0; idx < trakBoxes.length; idx++) {
    const trak = trakBoxes[idx];
    const trakChildren = scanMp4Boxes(view, trak.start, trak.end);
    const mdia = trakChildren.find(b => b.type === 'mdia');
    if (!mdia) continue;
    const mdiaChildren = scanMp4Boxes(view, mdia.start, mdia.end);
    const hdlr = mdiaChildren.find(b => b.type === 'hdlr');
    if (!hdlr) continue;

    let handlerType = '';
    for (let i = 0; i < 4; i++) handlerType += String.fromCharCode(view.getUint8(hdlr.start + 8 + i));

    let trackId = idx + 1;
    const tkhd = trakChildren.find(b => b.type === 'tkhd');
    if (tkhd) {
      const ver = view.getUint8(tkhd.start);
      trackId = ver === 0 ? view.getUint32(tkhd.start + 12) : view.getUint32(tkhd.start + 20);
    }

    if (handlerType === 'vide') {
      let codecRaw = 'avc1';
      let width: number | undefined;
      let height: number | undefined;

      const minf = mdiaChildren.find(b => b.type === 'minf');
      if (minf) {
        const stbl = scanMp4Boxes(view, minf.start, minf.end).find(b => b.type === 'stbl');
        if (stbl) {
          const stsd = scanMp4Boxes(view, stbl.start, stbl.end).find(b => b.type === 'stsd');
          if (stsd && stsd.start + 16 <= stsd.end) {
            codecRaw = '';
            for (let i = 0; i < 4; i++) codecRaw += String.fromCharCode(view.getUint8(stsd.start + 12 + i));
            if (stsd.start + 44 <= stsd.end) {
              width = view.getUint16(stsd.start + 40);
              height = view.getUint16(stsd.start + 42);
            }
          }
        }
      }

      const codec = mapMp4VideoFourcc(codecRaw);
      videoTracks.push({
        trackId,
        codec,
        codecRaw,
        width: width && width > 0 && width < 16384 ? width : undefined,
        height: height && height > 0 && height < 16384 ? height : undefined,
        browserSupported: isVideoCodecSupportedByBrowser(codec)
      });
    } else if (handlerType === 'sbtl' || handlerType === 'text' || handlerType === 'subt') {
      let langCode = 'und';
      const mdhd = mdiaChildren.find(b => b.type === 'mdhd');
      if (mdhd) {
        const ver = view.getUint8(mdhd.start);
        const langPos = ver === 0 ? mdhd.start + 20 : mdhd.start + 28;
        if (langPos + 2 <= mdhd.end) langCode = decodeMp4LanguageCode(view.getUint16(langPos));
      }

      // Inspect stsd sample entry fourcc to distinguish TX3G / WebVTT / VobSub bitmap
      let subFourcc = '';
      const minf = mdiaChildren.find(b => b.type === 'minf');
      if (minf) {
        const stbl = scanMp4Boxes(view, minf.start, minf.end).find(b => b.type === 'stbl');
        if (stbl) {
          const stsd = scanMp4Boxes(view, stbl.start, stbl.end).find(b => b.type === 'stsd');
          if (stsd && stsd.start + 16 <= stsd.end) {
            for (let i = 0; i < 4; i++) subFourcc += String.fromCharCode(view.getUint8(stsd.start + 12 + i));
          }
        }
      }

      // Read optional track name from udta -> name / titl
      let trackTitle = '';
      const udta = trakChildren.find(b => b.type === 'udta');
      if (udta) {
        const nameBox = scanMp4Boxes(view, udta.start, udta.end).find(b => b.type === 'name' || b.type === 'titl');
        if (nameBox) {
          for (let i = nameBox.start; i < nameBox.end; i++) {
            const ch = view.getUint8(i);
            if (ch >= 32 && ch <= 126) trackTitle += String.fromCharCode(ch);
          }
          trackTitle = trackTitle.trim();
        }
      }

      const lowerFourcc = subFourcc.toLowerCase();
      const isBitmapSub = lowerFourcc === 'mp4s' || lowerFourcc === 'subp';
      const readableCodec =
        lowerFourcc === 'wvtt' ? 'WebVTT'
          : isBitmapSub ? 'VobSub (Bitmap)'
            : lowerFourcc === 'stpp' ? 'TTML'
              : 'TX3G / Text';

      const langName = resolveLanguageName(langCode);
      const currentIdx = subIdx++;
      const baseLabel = trackTitle
        ? (langCode !== 'und' && !trackTitle.toLowerCase().includes(langName.toLowerCase())
            ? `${langName} — ${trackTitle}`
            : trackTitle)
        : (langCode !== 'und' ? langName : `Subtitle Track ${currentIdx + 1}`);

      subtitleTracks.push({
        id: `embedded_sub_${trackId}`,
        trackId,
        streamIndex: currentIdx,
        label: `${baseLabel} (${readableCodec})`,
        language: langName,
        languageCode: langCode !== 'und' ? langCode : undefined,
        codec: readableCodec,
        textBased: !isBitmapSub,
        isDefault: currentIdx === 0
      });
    }
  }

  return { videoTracks, audioTracks, subtitleTracks };
}

function parseMatroskaFullTracks(buffer: ArrayBuffer): {
  videoTracks: DetectedVideoTrack[];
  audioTracks: DetectedAudioTrack[];
  subtitleTracks: DetectedSubtitleTrack[];
} {
  const audioTracks = parseMatroskaAudioTracksFromBuffer(buffer).map(t => ({
    ...t,
    browserSupported: isAudioCodecSupportedByBrowser(t.codec || 'Audio', 'Matroska (MKV)')
  }));
  const videoTracks: DetectedVideoTrack[] = [];
  const subtitleTracks: DetectedSubtitleTrack[] = [];

  const bytes = new Uint8Array(buffer);
  let offset = 0;
  let subStreamIdx = 0;

  while (offset <= bytes.length - 4) {
    if (bytes[offset] === 0x16 && bytes[offset + 1] === 0x54 && bytes[offset + 2] === 0xae && bytes[offset + 3] === 0x6b) {
      if (offset >= 3 && bytes[offset - 3] === 0x53 && bytes[offset - 2] === 0xab) {
        offset++;
        continue;
      }
      const sizeVint = readEbmlVint(bytes, offset + 4);
      if (!sizeVint) break;
      const tracksEnd = offset + 4 + sizeVint.length + sizeVint.value;
      let pos = offset + 4 + sizeVint.length;

      while (pos < tracksEnd && pos < bytes.length) {
        const trackEntryEl = readEbmlElementId(bytes, pos);
        if (!trackEntryEl) { pos++; continue; }
        const entrySize = readEbmlVint(bytes, pos + trackEntryEl.length);
        if (!entrySize) { pos++; continue; }
        const entryEnd = pos + trackEntryEl.length + entrySize.length + entrySize.value;

        if (trackEntryEl.id === 0xAE) {
          let p = pos + trackEntryEl.length + entrySize.length;
          let trackNumber = 1;
          let trackType = 0;
          let trackName = '';
          let language = 'und';
          let codecId = '';
          let flagDefault = true; // Matroska spec default is 1 (true)
          let flagForced = false; // Matroska spec default is 0 (false)
          let width: number | undefined;
          let height: number | undefined;

          while (p < entryEnd && p < bytes.length) {
            const childEl = readEbmlElementId(bytes, p);
            if (!childEl) { p++; continue; }
            const childSize = readEbmlVint(bytes, p + childEl.length);
            if (!childSize) { p++; continue; }
            const valStart = p + childEl.length + childSize.length;

            if (childEl.id === 0xD7 && childSize.value > 0) {
              let tn = 0;
              for (let k = 0; k < childSize.value && valStart + k < bytes.length; k++) {
                tn = tn * 256 + bytes[valStart + k];
              }
              trackNumber = tn;
            } else if (childEl.id === 0x83 && childSize.value > 0) {
              trackType = bytes[valStart];
            } else if (childEl.id === 0x88 && childSize.value > 0) {
              flagDefault = bytes[valStart + childSize.value - 1] !== 0;
            } else if (childEl.id === 0x55AA && childSize.value > 0) {
              flagForced = bytes[valStart + childSize.value - 1] !== 0;
            } else if (childEl.id === 0x536E) {
              trackName = new TextDecoder().decode(bytes.slice(valStart, valStart + childSize.value)).trim();
            } else if (childEl.id === 0x22B59C || childEl.id === 0x22B59D) {
              const langStr = new TextDecoder().decode(bytes.slice(valStart, valStart + childSize.value)).trim();
              if (langStr) language = langStr;
            } else if (childEl.id === 0x86) {
              codecId = new TextDecoder().decode(bytes.slice(valStart, valStart + childSize.value)).trim();
            } else if (childEl.id === 0xE0) {
              // Video sub-elements (PixelWidth 0xB0, PixelHeight 0xBA)
              let vp = valStart;
              const vEnd = valStart + childSize.value;
              while (vp < vEnd && vp < bytes.length) {
                const vEl = readEbmlElementId(bytes, vp);
                if (!vEl) { vp++; continue; }
                const vSize = readEbmlVint(bytes, vp + vEl.length);
                if (!vSize) { vp++; continue; }
                const vValStart = vp + vEl.length + vSize.length;
                if (vEl.id === 0xB0 && vSize.value <= 4) {
                  let w = 0;
                  for (let k = 0; k < vSize.value; k++) w = (w << 8) | bytes[vValStart + k];
                  width = w;
                } else if (vEl.id === 0xBA && vSize.value <= 4) {
                  let h = 0;
                  for (let k = 0; k < vSize.value; k++) h = (h << 8) | bytes[vValStart + k];
                  height = h;
                }
                vp = vValStart + vSize.value;
              }
            }
            p = valStart + childSize.value;
          }

          if (trackType === 1) {
            let readable = codecId.replace(/^V_/, '');
            if (codecId.includes('AVC')) readable = 'H.264 / AVC';
            else if (codecId.includes('HEVC') || codecId.includes('MPEGH')) readable = 'H.265 / HEVC';
            else if (codecId.includes('VP9')) readable = 'VP9';
            else if (codecId.includes('VP8')) readable = 'VP8';
            else if (codecId.includes('AV1')) readable = 'AV1';
            else if (codecId.includes('MPEG2')) readable = 'MPEG-2';
            else if (codecId.includes('MPEG4/ISO/ASP') || codecId.includes('MPEG4/ISO/SP') || codecId.includes('MS/VFW')) readable = 'MPEG-4 (DivX/Xvid)';
            else if (codecId.includes('THEORA')) readable = 'Theora';
            else if (codecId.includes('PRORES')) readable = 'Apple ProRes';

            videoTracks.push({
              trackId: trackNumber,
              codec: readable || 'Video',
              codecRaw: codecId,
              width,
              height,
              browserSupported: isVideoCodecSupportedByBrowser(readable)
            });
          } else if (trackType === 17 || (trackType === 32 && codecId.toUpperCase().includes('WEBVTT'))) {
            // Subtitle track (TrackType === 0x11 = 17, or WebM D_WEBVTT metadata trackType 0x20 = 32)
            const upperSub = codecId.toUpperCase();
            const isBitmap = upperSub.includes('PGS') || upperSub.includes('VOBSUB') || upperSub.includes('DVBSUB');
            const isText = !isBitmap && (
              upperSub.includes('UTF8') ||
              upperSub.includes('ASS') ||
              upperSub.includes('SSA') ||
              upperSub.includes('WEBVTT') ||
              upperSub.includes('TEXT') ||
              upperSub.includes('SUBT') ||
              upperSub.includes('SRT') ||
              upperSub.includes('USF') ||
              upperSub.includes('ASCII')
            );
            let readableSub = codecId.replace(/^[SD]_/, '');
            if (upperSub.includes('UTF8') || upperSub.includes('SUBT')) readableSub = 'SRT / Text';
            else if (upperSub.includes('ASS')) readableSub = 'ASS';
            else if (upperSub.includes('SSA')) readableSub = 'SSA';
            else if (upperSub.includes('WEBVTT')) readableSub = 'WebVTT';
            else if (upperSub.includes('HDMV/PGS')) readableSub = 'PGS (Bitmap)';
            else if (upperSub.includes('VOBSUB')) readableSub = 'VobSub (Bitmap)';

            const langName = resolveLanguageName(language);
            const forcedTag = flagForced && !trackName.toLowerCase().includes('forced') ? ' [Forced]' : '';
            const label = trackName
              ? (language !== 'und' && !trackName.toLowerCase().includes(langName.toLowerCase())
                  ? `${langName} — ${trackName}${forcedTag} (${readableSub})`
                  : `${trackName}${forcedTag} (${readableSub})`)
              : (language !== 'und' ? `${langName}${forcedTag} (${readableSub})` : `Embedded Subtitle ${subStreamIdx + 1}${forcedTag} (${readableSub})`);

            subtitleTracks.push({
              id: `embedded_sub_${trackNumber}`,
              trackId: trackNumber,
              streamIndex: subStreamIdx++,
              label,
              language: langName,
              languageCode: language !== 'und' ? language : undefined,
              codec: readableSub,
              textBased: isText,
              isDefault: flagDefault,
              isForced: flagForced
            });
          }
          pos = entryEnd;
        } else {
          pos = pos + trackEntryEl.length + entrySize.length + entrySize.value;
        }
      }
      break;
    }
    offset++;
  }

  return { videoTracks, audioTracks, subtitleTracks };
}

async function parseAviVideoCodec(file: File): Promise<DetectedVideoTrack[]> {
  try {
    const slice = await getAviHeaderSlice(file);
    const view = new DataView(slice);
    const bytes = new Uint8Array(slice);
    const tracks: DetectedVideoTrack[] = [];

    // Scan for 'vids' stream header in RIFF AVI
    for (let i = 12; i < bytes.length - 16; i++) {
      if (bytes[i] === 0x76 && bytes[i + 1] === 0x69 && bytes[i + 2] === 0x64 && bytes[i + 3] === 0x73) {
        let handler = '';
        for (let k = 0; k < 4; k++) {
          const ch = bytes[i + 4 + k];
          if (ch >= 32 && ch <= 126) handler += String.fromCharCode(ch);
        }
        const upper = handler.toUpperCase();
        let codec = upper || 'AVI Video';
        if (upper === 'H264' || upper === 'X264' || upper === 'AVC1') codec = 'H.264 / AVC';
        else if (upper === 'XVID' || upper === 'DIVX' || upper === 'DX50' || upper === 'FMP4' || upper === 'MP4V') codec = `MPEG-4 (${upper})`;
        else if (upper === 'MJPG' || upper === 'MJPA') codec = 'MJPEG';
        else if (upper === 'HEVC' || upper === 'H265') codec = 'H.265 / HEVC';
        else if (upper === 'WMV3' || upper === 'WVC1') codec = 'WMV / VC-1';

        tracks.push({
          trackId: 1,
          codec,
          codecRaw: handler,
          browserSupported: isVideoCodecSupportedByBrowser(codec)
        });
        break;
      }
    }
    // Check avih for width/height (offset 32+32, 32+36 inside avih)
    if (tracks.length > 0) {
      for (let i = 12; i < Math.min(bytes.length - 48, 2048); i++) {
        if (bytes[i] === 0x61 && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x69 && bytes[i + 3] === 0x68) {
          const w = view.getUint32(i + 8 + 32, true);
          const h = view.getUint32(i + 8 + 36, true);
          if (w > 0 && w < 16384 && h > 0 && h < 16384) {
            tracks[0].width = w;
            tracks[0].height = h;
          }
          break;
        }
      }
    }
    return tracks;
  } catch {
    return [];
  }
}

async function parseFlvContainer(file: File): Promise<{
  videoTracks: DetectedVideoTrack[];
  audioTracks: DetectedAudioTrack[];
}> {
  const videoTracks: DetectedVideoTrack[] = [];
  const audioTracks: DetectedAudioTrack[] = [];
  try {
    const slice = await file.slice(0, Math.min(file.size, 512 * 1024)).arrayBuffer();
    const bytes = new Uint8Array(slice);
    if (bytes.length < 13 || bytes[0] !== 0x46 || bytes[1] !== 0x4C || bytes[2] !== 0x56) {
      return { videoTracks, audioTracks };
    }
    const headerLen = (bytes[5] << 24) | (bytes[6] << 16) | (bytes[7] << 8) | bytes[8];
    let pos = headerLen + 4; // Skip PreviousTagSize0
    let foundV = false;
    let foundA = false;

    while (pos + 15 < bytes.length && (!foundV || !foundA)) {
      const tagType = bytes[pos];
      const dataSize = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
      const dataStart = pos + 11;

      if (tagType === 9 && !foundV && dataStart < bytes.length) {
        const codecId = bytes[dataStart] & 0x0f;
        const map: Record<number, string> = {
          2: 'Sorenson H.263 (FLV1)',
          3: 'Screen Video',
          4: 'On2 VP6',
          5: 'On2 VP6 Alpha',
          7: 'H.264 / AVC',
          12: 'H.265 / HEVC'
        };
        const codec = map[codecId] || `FLV Video (${codecId})`;
        videoTracks.push({
          trackId: 1,
          codec,
          codecRaw: `flv_${codecId}`,
          browserSupported: isVideoCodecSupportedByBrowser(codec)
        });
        foundV = true;
      } else if (tagType === 8 && !foundA && dataStart < bytes.length) {
        const fmt = (bytes[dataStart] >> 4) & 0x0f;
        const map: Record<number, string> = {
          0: 'PCM',
          1: 'ADPCM',
          2: 'MP3',
          3: 'PCM (LE)',
          4: 'Nellymoser 16kHz',
          6: 'Nellymoser',
          10: 'AAC',
          11: 'Speex'
        };
        const codec = map[fmt] || `FLV Audio (${fmt})`;
        audioTracks.push({
          id: 'embedded_1',
          trackId: 1,
          label: `Track 1: Audio (${codec})`,
          codec,
          browserSupported: isAudioCodecSupportedByBrowser(codec),
          isEmbedded: true
        });
        foundA = true;
      }

      if (dataSize <= 0) break;
      pos = dataStart + dataSize + 4;
    }
  } catch {
    // ignore
  }
  return { videoTracks, audioTracks };
}

/**
 * Inspects any media file container and codecs (VLC Codec Information parity)
 * and recommends the fastest compatible client-side playback engine.
 */
export async function inspectMediaContainer(file: File): Promise<MediaContainerInfo> {
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const headSlice = await file.slice(0, Math.min(file.size, 64 * 1024)).arrayBuffer();
  const headBytes = new Uint8Array(headSlice);

  let container = ext.toUpperCase() || 'Unknown';
  let containerSupported = false;
  let videoTracks: DetectedVideoTrack[] = [];
  let audioTracks: DetectedAudioTrack[] = [];
  let subtitleTracks: DetectedSubtitleTrack[] = [];

  const isMp4 = ['mp4', 'm4v', 'mov', 'qt', '3gp', '3g2', 'f4v'].includes(ext) || isMp4Signature(headSlice);
  const isMkv = ['mkv', 'webm', 'mka'].includes(ext) || isEbmlSignature(headSlice);
  const isAvi = ['avi', 'divx', 'xvid'].includes(ext) || isAviSignature(headSlice);
  const isMpegTs = ['ts', 'm2ts', 'mts'].includes(ext) || isMpegTsSignature(headSlice);
  const isFlv = ext === 'flv' || (headBytes.length >= 3 && headBytes[0] === 0x46 && headBytes[1] === 0x4C && headBytes[2] === 0x56);
  const isAsfWmv = ['wmv', 'asf', 'wma'].includes(ext) || (headBytes.length >= 4 && headBytes[0] === 0x30 && headBytes[1] === 0x26 && headBytes[2] === 0xB2 && headBytes[3] === 0x75);
  const isMpegPs = ['mpg', 'mpeg', 'mpe', 'm2v', 'vob'].includes(ext) || (headBytes.length >= 4 && headBytes[0] === 0x00 && headBytes[1] === 0x00 && headBytes[2] === 0x01 && (headBytes[3] === 0xBA || headBytes[3] === 0xB3));
  const isOgg = ['ogg', 'ogv', 'oga', 'opus'].includes(ext) || (headBytes.length >= 4 && headBytes[0] === 0x4F && headBytes[1] === 0x67 && headBytes[2] === 0x67 && headBytes[3] === 0x53);

  if (isMp4) {
    container = ext === 'mov' || ext === 'qt' ? 'QuickTime (MOV)' : ext === '3gp' ? '3GPP' : 'MP4';
    containerSupported = true;
    const moovBuf = await findAndReadMp4Moov(file);
    if (moovBuf) {
      const parsed = parseMp4FullTracks(moovBuf);
      videoTracks = parsed.videoTracks;
      audioTracks = parsed.audioTracks;
      subtitleTracks = parsed.subtitleTracks;
    }
  } else if (isMkv) {
    container = ext === 'webm' ? 'WebM' : 'Matroska (MKV)';
    // Chromium/Edge support MKV natively when codecs are supported; WebM supported everywhere
    const v = getProbeVideo();
    containerSupported = ext === 'webm' || !!(v && (v.canPlayType('video/x-matroska') !== '' || v.canPlayType('video/webm') !== ''));
    const tracksBuf = await findAndReadMatroskaTracks(file);
    if (tracksBuf) {
      const parsed = parseMatroskaFullTracks(tracksBuf);
      videoTracks = parsed.videoTracks;
      audioTracks = parsed.audioTracks;
      subtitleTracks = parsed.subtitleTracks;
    }

    // Fallback heuristic if MKV Tracks atom was beyond scan window, using standard release naming (DDP5.1 / EAC3 / AC3 / DTS / TrueHD / Atmos)
    if (audioTracks.length === 0) {
      const upperName = file.name.toUpperCase();
      if (/\b(DDP\s*5\.1|DDP5\.1|DDP\s*2\.0|DDP|E-?AC-?3|EC-?3|DD\+|ATMOS)\b/.test(upperName)) {
        audioTracks = [{
          id: 'embedded_1',
          trackId: 1,
          label: 'Track 1: Dolby Digital Plus (E-AC-3)',
          codec: 'E-AC-3',
          browserSupported: false,
          isEmbedded: true
        }];
      } else if (/\b(DD\s*5\.1|DD5\.1|AC-?3)\b/.test(upperName)) {
        audioTracks = [{
          id: 'embedded_1',
          trackId: 1,
          label: 'Track 1: Dolby Digital (AC-3)',
          codec: 'AC-3',
          browserSupported: false,
          isEmbedded: true
        }];
      } else if (/\b(DTS-?HD|DTS-?MA|DTS-?X|DTS)\b/.test(upperName)) {
        audioTracks = [{
          id: 'embedded_1',
          trackId: 1,
          label: 'Track 1: DTS Audio',
          codec: 'DTS',
          browserSupported: false,
          isEmbedded: true
        }];
      } else if (/\b(TRUEHD)\b/.test(upperName)) {
        audioTracks = [{
          id: 'embedded_1',
          trackId: 1,
          label: 'Track 1: Dolby TrueHD',
          codec: 'TrueHD',
          browserSupported: false,
          isEmbedded: true
        }];
      }
    }
  } else if (isAvi) {
    container = 'AVI (RIFF)';
    containerSupported = false;
    videoTracks = await parseAviVideoCodec(file);
    audioTracks = (await parseAviAudioTracks(file)).map(t => ({
      ...t,
      browserSupported: isAudioCodecSupportedByBrowser(t.codec || 'Audio', 'AVI')
    }));
  } else if (isFlv) {
    container = 'Flash Video (FLV)';
    containerSupported = false;
    const parsed = await parseFlvContainer(file);
    videoTracks = parsed.videoTracks;
    audioTracks = parsed.audioTracks.map(t => ({
      ...t,
      browserSupported: isAudioCodecSupportedByBrowser(t.codec || 'Audio', 'FLV')
    }));
  } else if (isMpegTs) {
    container = ext === 'm2ts' || ext === 'mts' ? 'Blu-ray M2TS' : 'MPEG-TS';
    containerSupported = false;
    audioTracks = (await parseMpegTsAudioTracks(file)).map(t => ({
      ...t,
      browserSupported: isAudioCodecSupportedByBrowser(t.codec || 'Audio', 'MPEG-TS')
    }));
  } else if (isAsfWmv) {
    container = 'Windows Media (WMV / ASF)';
    containerSupported = false;
    videoTracks = [{ trackId: 1, codec: 'WMV / VC-1', browserSupported: false }];
    audioTracks = [{ id: 'embedded_1', trackId: 1, label: 'Track 1: Windows Media Audio (WMA)', codec: 'WMA', browserSupported: false, isEmbedded: true }];
  } else if (isMpegPs) {
    container = ext === 'vob' ? 'DVD Video (VOB)' : 'MPEG-1/2 Program Stream';
    containerSupported = false;
    videoTracks = [{ trackId: 1, codec: 'MPEG-2 Video', browserSupported: false }];
  } else if (isOgg) {
    container = 'Ogg Media';
    containerSupported = true;
  } else if (['rm', 'rmvb', 'mxf', 'nut', 'dv', 'wtv'].includes(ext)) {
    container = ext.toUpperCase();
    containerSupported = false;
  }

  // Decide the optimal client-side playback engine
  const primaryVideo = videoTracks[0];
  const primaryAudio = audioTracks[0];
  const videoOk = !primaryVideo || primaryVideo.browserSupported;
  const audioOk = !primaryAudio || primaryAudio.browserSupported !== false;

  let recommendedEngine: PlaybackEngineType = 'native';
  let reason = 'Hardware-accelerated native browser playback';

  if ((isFlv || isMpegTs) && videoOk && audioOk && (!primaryVideo || primaryVideo.codec.includes('H.264') || primaryVideo.codec.includes('HEVC'))) {
    // mpegts.js plays H.264/HEVC + AAC/MP3 inside FLV and MPEG-TS instantaneously via MSE
    recommendedEngine = 'mpegts';
    reason = `${container} stream — instant MSE transmux playback`;
  } else if (containerSupported && videoOk && !audioOk && primaryAudio) {
    // Classic VLC case: MKV/MP4 with H.264/VP9/AV1 video + AC-3 / E-AC-3 / DTS / TrueHD audio!
    // Video plays natively at full hardware speed; FFmpeg decodes ONLY the audio track to AAC!
    recommendedEngine = 'ffmpeg-audio-bridge';
    reason = `Audio codec (${primaryAudio.codec}) is unsupported natively — Universal Audio Bridge will decode audio in-browser`;
  } else if (!containerSupported && videoOk) {
    // e.g., AVI/MOV/FLV/MKV with H.264 video (stream-copy remux is 50x-200x realtime!)
    recommendedEngine = 'ffmpeg-remux';
    reason = audioOk
      ? `${container} container — instant stream-copy remux to MP4`
      : `${container} container with ${primaryAudio?.codec || 'unsupported'} audio — fast video copy + AAC audio decode`;
  } else if (!videoOk || !containerSupported) {
    recommendedEngine = 'ffmpeg-transcode';
    reason = `${primaryVideo ? primaryVideo.codec : container} is not natively supported by this browser — Universal Codec Engine (FFmpeg WASM) ready`;
  }

  return {
    container,
    extension: ext,
    fileSize: file.size,
    videoTracks,
    audioTracks,
    subtitleTracks,
    containerSupported,
    recommendedEngine,
    reason
  };
}
