export type FileType = 'video' | 'audio' | 'pdf' | 'markdown' | 'text' | 'image' | 'code' | 'html' | 'subtitle' | 'url' | 'archive' | 'document' | 'playlist' | 'stream' | 'unknown';

export interface SubtitleTrack {
  label: string;
  srclang: string;
  path?: string;
  handle?: FileSystemFileHandle;
  file?: File;
  getFile?: () => Promise<File>;
}

export interface AudioTrack {
  id: string;
  label: string;
  language?: string;
  handle?: FileSystemFileHandle;
  file?: File;
  getFile?: () => Promise<File>;
}

export interface CourseFile {
  name: string;
  path: string;
  type: FileType;
  handle?: FileSystemFileHandle;
  file?: File;
  getFile?: () => Promise<File>;
  size: number;
  subtitles?: SubtitleTrack[];
  audioTracks?: AudioTrack[];
  streamUrl?: string;
}

export interface CourseFolder {
  name: string;
  path: string;
  files: CourseFile[];
  subfolders: CourseFolder[];
}

export interface CourseData {
  title: string;
  structure: CourseFolder;
  flatLessons: CourseFile[];
}

// Map extensions to our supported Course file types
export function getFileType(fileName: string): FileType {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  
  if (['vtt', 'srt', 'ass', 'ssa', 'sbv', 'sub', 'lrc'].includes(ext)) {
    return 'subtitle';
  }
  if (ext === 'url') {
    return 'url';
  }
  if (ext === 'strm') {
    return 'stream';
  }
  if (ext === 'm3u' || ext === 'm3u8' || ext === 'mpd') {
    return 'playlist';
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'jar'].includes(ext)) {
    return 'archive';
  }
  if (['docx', 'doc', 'dotx', 'odt', 'rtf', 'pptx', 'ppt', 'ppsx', 'odp', 'xlsx', 'xls', 'csv', 'tsv', 'ods'].includes(ext)) {
    return 'document';
  }
  if ([
    'mp4', 'm4v', 'webm', 'ogg', 'ogv', 'mkv', 'mov', 'qt', 'avi', 'divx', 'xvid',
    'ts', 'm2ts', 'mts', 'mpg', 'mpeg', 'mpe', 'm2v', 'vob', '3gp', '3g2',
    'flv', 'f4v', 'wmv', 'asf', 'rm', 'rmvb', 'mxf', 'nut', 'dv', 'wtv'
  ].includes(ext)) {
    return 'video';
  }
  if ([
    'mp3', 'wav', 'aac', 'flac', 'm4a', 'm4b', 'oga', 'opus', 'wma',
    'ac3', 'eac3', 'dts', 'alac', 'aiff', 'aif', 'ape', 'wv', 'amr', 'mka', 'caf', 'mp2', 'spx'
  ].includes(ext)) {
    return 'audio';
  }
  if (ext === 'pdf') {
    return 'pdf';
  }
  if (ext === 'md') {
    return 'markdown';
  }
  if (ext === 'txt') {
    return 'text';
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'].includes(ext)) {
    return 'image';
  }
  if (ext === 'html') {
    return 'html';
  }
  if (['css', 'js', 'ts', 'tsx', 'json', 'py', 'java', 'cpp', 'c', 'sh'].includes(ext)) {
    return 'code';
  }
  
  return 'unknown';
}

// Extends files or folder names with a sorting rank based on numerical prefixes
// E.g. "01-Intro" -> 1, "Lesson 10" -> 10, "Basics" -> Infinity (sorts last)
function getSortRank(name: string): number {
  const cleanName = name.trim();
  // Match prefix numbers like "01", "1.2", "1_2", "1-2"
  const match = cleanName.match(/^(\d+(?:\.\d+)?)/);
  if (match) {
    return parseFloat(match[1]);
  }
  return Infinity; // Put non-numbered items at the end
}

// Compare two names alphabetically or by numeric prefix
export function compareNames(a: string, b: string): number {
  const rankA = getSortRank(a);
  const rankB = getSortRank(b);
  
  if (rankA !== rankB) {
    return rankA - rankB;
  }
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

const SUBTITLE_LANG_MAP: Record<string, { code: string; name: string }> = {
  en: { code: 'en', name: 'English' }, eng: { code: 'en', name: 'English' }, english: { code: 'en', name: 'English' },
  es: { code: 'es', name: 'Spanish' }, spa: { code: 'es', name: 'Spanish' }, spanish: { code: 'es', name: 'Spanish' },
  fr: { code: 'fr', name: 'French' }, fra: { code: 'fr', name: 'French' }, fre: { code: 'fr', name: 'French' }, french: { code: 'fr', name: 'French' },
  de: { code: 'de', name: 'German' }, deu: { code: 'de', name: 'German' }, ger: { code: 'de', name: 'German' }, german: { code: 'de', name: 'German' },
  zh: { code: 'zh', name: 'Chinese' }, zho: { code: 'zh', name: 'Chinese' }, chi: { code: 'zh', name: 'Chinese' }, chinese: { code: 'zh', name: 'Chinese' },
  ja: { code: 'ja', name: 'Japanese' }, jpn: { code: 'ja', name: 'Japanese' }, japanese: { code: 'ja', name: 'Japanese' },
  ko: { code: 'ko', name: 'Korean' }, kor: { code: 'ko', name: 'Korean' }, korean: { code: 'ko', name: 'Korean' },
  pt: { code: 'pt', name: 'Portuguese' }, por: { code: 'pt', name: 'Portuguese' }, portuguese: { code: 'pt', name: 'Portuguese' },
  it: { code: 'it', name: 'Italian' }, ita: { code: 'it', name: 'Italian' }, italian: { code: 'it', name: 'Italian' },
  ru: { code: 'ru', name: 'Russian' }, rus: { code: 'ru', name: 'Russian' }, russian: { code: 'ru', name: 'Russian' },
  ml: { code: 'ml', name: 'Malayalam' }, mal: { code: 'ml', name: 'Malayalam' }, malayalam: { code: 'ml', name: 'Malayalam' },
  ta: { code: 'ta', name: 'Tamil' }, tam: { code: 'ta', name: 'Tamil' }, tamil: { code: 'ta', name: 'Tamil' },
  te: { code: 'te', name: 'Telugu' }, tel: { code: 'te', name: 'Telugu' }, telugu: { code: 'te', name: 'Telugu' },
  kn: { code: 'kn', name: 'Kannada' }, kan: { code: 'kn', name: 'Kannada' }, kannada: { code: 'kn', name: 'Kannada' },
  hi: { code: 'hi', name: 'Hindi' }, hin: { code: 'hi', name: 'Hindi' }, hindi: { code: 'hi', name: 'Hindi' },
  ar: { code: 'ar', name: 'Arabic' }, ara: { code: 'ar', name: 'Arabic' }, arabic: { code: 'ar', name: 'Arabic' },
  bn: { code: 'bn', name: 'Bengali' }, ben: { code: 'bn', name: 'Bengali' }, bengali: { code: 'bn', name: 'Bengali' },
  ur: { code: 'ur', name: 'Urdu' }, urd: { code: 'ur', name: 'Urdu' }, urdu: { code: 'ur', name: 'Urdu' },
  nl: { code: 'nl', name: 'Dutch' }, nld: { code: 'nl', name: 'Dutch' }, dut: { code: 'nl', name: 'Dutch' }, dutch: { code: 'nl', name: 'Dutch' },
  tr: { code: 'tr', name: 'Turkish' }, tur: { code: 'tr', name: 'Turkish' }, turkish: { code: 'tr', name: 'Turkish' },
  pl: { code: 'pl', name: 'Polish' }, pol: { code: 'pl', name: 'Polish' }, polish: { code: 'pl', name: 'Polish' },
  vi: { code: 'vi', name: 'Vietnamese' }, vie: { code: 'vi', name: 'Vietnamese' }, vietnamese: { code: 'vi', name: 'Vietnamese' },
  id: { code: 'id', name: 'Indonesian' }, ind: { code: 'id', name: 'Indonesian' }, indonesian: { code: 'id', name: 'Indonesian' },
  th: { code: 'th', name: 'Thai' }, tha: { code: 'th', name: 'Thai' }, thai: { code: 'th', name: 'Thai' },
  sv: { code: 'sv', name: 'Swedish' }, swe: { code: 'sv', name: 'Swedish' }, swedish: { code: 'sv', name: 'Swedish' },
  uk: { code: 'uk', name: 'Ukrainian' }, ukr: { code: 'uk', name: 'Ukrainian' }, ukrainian: { code: 'uk', name: 'Ukrainian' },
  fa: { code: 'fa', name: 'Persian' }, fas: { code: 'fa', name: 'Persian' }, per: { code: 'fa', name: 'Persian' }, persian: { code: 'fa', name: 'Persian' },
  he: { code: 'he', name: 'Hebrew' }, heb: { code: 'he', name: 'Hebrew' }, hebrew: { code: 'he', name: 'Hebrew' },
  ms: { code: 'ms', name: 'Malay' }, msa: { code: 'ms', name: 'Malay' }, may: { code: 'ms', name: 'Malay' }, malay: { code: 'ms', name: 'Malay' },
  el: { code: 'el', name: 'Greek' }, ell: { code: 'el', name: 'Greek' }, greek: { code: 'el', name: 'Greek' },
  cs: { code: 'cs', name: 'Czech' }, ces: { code: 'cs', name: 'Czech' }, czech: { code: 'cs', name: 'Czech' },
  da: { code: 'da', name: 'Danish' }, dan: { code: 'da', name: 'Danish' }, danish: { code: 'da', name: 'Danish' },
  fi: { code: 'fi', name: 'Finnish' }, fin: { code: 'fi', name: 'Finnish' }, finnish: { code: 'fi', name: 'Finnish' },
  no: { code: 'no', name: 'Norwegian' }, nor: { code: 'no', name: 'Norwegian' }, norwegian: { code: 'no', name: 'Norwegian' },
  ro: { code: 'ro', name: 'Romanian' }, ron: { code: 'ro', name: 'Romanian' }, romanian: { code: 'ro', name: 'Romanian' },
  hu: { code: 'hu', name: 'Hungarian' }, hun: { code: 'hu', name: 'Hungarian' }, hungarian: { code: 'hu', name: 'Hungarian' }
};

function stripExtension(fileName: string): string {
  const dotIdx = fileName.lastIndexOf('.');
  return dotIdx > 0 ? fileName.substring(0, dotIdx) : fileName;
}

function isBoundaryMatch(subBaseLower: string, videoBaseLower: string): boolean {
  if (subBaseLower === videoBaseLower) return true;
  if (!subBaseLower.startsWith(videoBaseLower)) return false;
  const nextChar = subBaseLower.charAt(videoBaseLower.length);
  return nextChar === '.' || nextChar === '_' || nextChar === '-' || nextChar === ' ' || nextChar === '(' || nextChar === '[';
}

export function deriveSubtitleMetadata(subFileName: string, matchedVideoBase?: string): { label: string; srclang: string } {
  const subBase = stripExtension(subFileName);
  const ext = subFileName.split('.').pop()?.toUpperCase() || '';

  let suffix = subBase;
  if (matchedVideoBase) {
    if (isBoundaryMatch(subBase.toLowerCase(), matchedVideoBase.toLowerCase())) {
      suffix = subBase.substring(matchedVideoBase.length);
    }
  }
  const cleanSuffix = suffix.trim().replace(/^[-_.([\s]+|[-_.)\]\s]+$/g, '').trim();

  if (!cleanSuffix) {
    return { label: ext ? `Default (${ext})` : 'Default', srclang: 'en' };
  }

  // Check regional BCP-47 tag patterns (e.g. en-US, pt-BR, zh-CN, es-419, zh-Hans)
  const regionMatch = cleanSuffix.match(/(?:^|[\s._([-])([a-z]{2,3})-([a-z0-9]{2,4})(?:$|[\s._)\]-])/i);
  let matchedLang: { code: string; name: string } | null = null;
  let regionLabel = '';
  if (regionMatch) {
    const baseKey = regionMatch[1].toLowerCase();
    if (SUBTITLE_LANG_MAP[baseKey]) {
      matchedLang = SUBTITLE_LANG_MAP[baseKey];
      regionLabel = regionMatch[2].toUpperCase();
    }
  }

  const tokens = cleanSuffix
    .split(/[\s._()[\]-]+/)
    .map(t => t.trim())
    .filter(Boolean);

  const qualifiers: string[] = [];
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === 'sdh') {
      if (!qualifiers.includes('SDH')) qualifiers.push('SDH');
      continue;
    }
    if (lower === 'forced') {
      if (!qualifiers.includes('Forced')) qualifiers.push('Forced');
      continue;
    }
    if (lower === 'cc') {
      if (!qualifiers.includes('CC')) qualifiers.push('CC');
      continue;
    }
    if (lower === 'commentary') {
      if (!qualifiers.includes('Commentary')) qualifiers.push('Commentary');
      continue;
    }
    if (lower === 'signs') {
      if (!qualifiers.includes('Signs')) qualifiers.push('Signs');
      continue;
    }
    if (!matchedLang && SUBTITLE_LANG_MAP[lower]) {
      matchedLang = SUBTITLE_LANG_MAP[lower];
    }
  }

  // Handle "en.hi.srt" where HI means Hearing Impaired rather than Hindi
  if (matchedLang && matchedLang.code !== 'hi' && tokens.some(t => t.toLowerCase() === 'hi')) {
    if (!qualifiers.includes('SDH')) qualifiers.push('SDH');
  }

  if (matchedLang) {
    const parts: string[] = [matchedLang.name];
    if (regionLabel) parts.push(`(${regionLabel})`);
    if (qualifiers.length > 0) parts.push(`[${qualifiers.join(', ')}]`);
    return {
      label: parts.join(' '),
      srclang: regionLabel ? `${matchedLang.code}-${regionLabel}` : matchedLang.code
    };
  }

  // Readable custom label from cleaned suffix (e.g., "Director Commentary", "2_English")
  const readable = cleanSuffix
    .replace(/[_]+/g, ' ')
    .replace(/^\d+\s+/, '')
    .trim();
  const finalLabel = readable
    ? readable.charAt(0).toUpperCase() + readable.slice(1)
    : (ext ? `Subtitles (${ext})` : 'Subtitles');
  return { label: finalLabel, srclang: 'und' };
}

function attachSubtitleToVideo(video: CourseFile, subFile: CourseFile, matchedVideoBase?: string) {
  if (!video.subtitles) {
    video.subtitles = [];
  }
  if (video.subtitles.some(existing => existing.path && existing.path === subFile.path)) {
    return;
  }
  const { label, srclang } = deriveSubtitleMetadata(subFile.name, matchedVideoBase);
  video.subtitles.push({
    label,
    srclang,
    path: subFile.path,
    handle: subFile.handle,
    file: subFile.file,
    getFile: subFile.getFile
  });
}

export function matchSubtitles(folder: CourseFolder) {
  const subFiles = folder.files.filter(f => f.type === 'subtitle');
  const videoFiles = folder.files.filter(f => f.type === 'video');

  // Sort video candidates by basename length descending so "10.mp4" beats "1.mp4" and "Lesson 1 - Intro.mp4" beats "Lesson 1.mp4"
  const sortedVideos = [...videoFiles].sort(
    (a, b) => stripExtension(b.name).length - stripExtension(a.name).length
  );

  // 1. Match subtitle files in the same folder
  subFiles.forEach(sub => {
    const subBaseLower = stripExtension(sub.name).toLowerCase();
    let matchingVideo = sortedVideos.find(video =>
      isBoundaryMatch(subBaseLower, stripExtension(video.name).toLowerCase())
    );

    // Single-video folder fallback (e.g. user drops movie.mkv + english.srt together)
    if (!matchingVideo && videoFiles.length === 1) {
      matchingVideo = videoFiles[0];
    }

    if (matchingVideo) {
      attachSubtitleToVideo(matchingVideo, sub, stripExtension(matchingVideo.name));
    }
  });

  // 2. Match subtitles inside conventional Subs / Subtitles / Captions subfolders
  if (videoFiles.length > 0) {
    const subFolderNames = new Set(['subs', 'subtitles', 'subtitle', 'captions', 'sub', 'cc']);
    folder.subfolders.forEach(sf => {
      if (!subFolderNames.has(sf.name.trim().toLowerCase())) return;

      // Direct files inside Subs/
      sf.files
        .filter(f => f.type === 'subtitle')
        .forEach(sub => {
          const subBaseLower = stripExtension(sub.name).toLowerCase();
          let matchingVideo = sortedVideos.find(video =>
            isBoundaryMatch(subBaseLower, stripExtension(video.name).toLowerCase())
          );
          if (!matchingVideo && videoFiles.length === 1) {
            matchingVideo = videoFiles[0];
          }
          if (matchingVideo) {
            attachSubtitleToVideo(matchingVideo, sub, stripExtension(matchingVideo.name));
          }
        });

      // Nested per-video folders inside Subs/<VideoBase>/*.srt
      sf.subfolders.forEach(nested => {
        const nestedNameLower = nested.name.toLowerCase();
        const matchingVideo =
          sortedVideos.find(video => isBoundaryMatch(nestedNameLower, stripExtension(video.name).toLowerCase())) ||
          (videoFiles.length === 1 ? videoFiles[0] : undefined);

        if (matchingVideo) {
          nested.files
            .filter(f => f.type === 'subtitle')
            .forEach(sub => attachSubtitleToVideo(matchingVideo, sub, stripExtension(matchingVideo.name)));
        }
      });
    });
  }

  folder.subfolders.forEach(matchSubtitles);
}

export function matchAudioTracks(folder: CourseFolder) {
  const audioFiles = folder.files.filter(f => f.type === 'audio');
  const videoFiles = folder.files.filter(f => f.type === 'video');

  const langMap: Record<string, string> = {
    en: 'English',
    es: 'Spanish',
    fr: 'French',
    de: 'German',
    zh: 'Chinese',
    ja: 'Japanese',
    ko: 'Korean',
    pt: 'Portuguese',
    it: 'Italian',
    ru: 'Russian',
    hi: 'Hindi', hin: 'Hindi',
    ml: 'Malayalam', mal: 'Malayalam',
    ta: 'Tamil', tam: 'Tamil',
    te: 'Telugu', tel: 'Telugu',
    kn: 'Kannada', kan: 'Kannada',
    ar: 'Arabic', ara: 'Arabic',
    bn: 'Bengali',
    nl: 'Dutch',
    tr: 'Turkish'
  };

  audioFiles.forEach(audio => {
    const audioBase = audio.name.substring(0, audio.name.lastIndexOf('.'));
    const matchingVideo = videoFiles.find(video => {
      const videoBase = video.name.substring(0, video.name.lastIndexOf('.')).toLowerCase();
      return audioBase.toLowerCase().startsWith(videoBase);
    });

    if (matchingVideo) {
      if (!matchingVideo.audioTracks) {
        matchingVideo.audioTracks = [];
      }

      const videoBase = matchingVideo.name.substring(0, matchingVideo.name.lastIndexOf('.'));
      const suffix = audioBase.substring(videoBase.length).trim().replace(/^[-_.(\[]+|[-_.)\]]+$/g, '').trim();

      let label = 'Alternate Audio';
      let lang = '';

      if (!suffix) {
        const ext = audio.name.split('.').pop()?.toUpperCase() || 'Audio';
        label = `Secondary Audio (${ext})`;
      } else {
        const lowerSuffix = suffix.toLowerCase();
        if (langMap[lowerSuffix]) {
          lang = lowerSuffix;
          label = langMap[lowerSuffix];
        } else {
          const matchedLang = Object.entries(langMap).find(([code, name]) => 
            lowerSuffix === code || 
            lowerSuffix === name.toLowerCase() ||
            lowerSuffix.includes(code) || 
            lowerSuffix.includes(name.toLowerCase())
          );
          if (matchedLang) {
            lang = matchedLang[0];
            label = matchedLang[1];
          } else {
            label = suffix.charAt(0).toUpperCase() + suffix.slice(1);
          }
        }
      }

      matchingVideo.audioTracks.push({
        id: `track_${audio.name}`,
        label,
        language: lang,
        handle: audio.handle,
        file: audio.file,
        getFile: audio.getFile
      });
    }
  });

  folder.subfolders.forEach(matchAudioTracks);
}

/**
 * Recursively parse directory structure using File System Access API
 */
export async function parseDirectory(
  directoryHandle: FileSystemDirectoryHandle,
  currentPath = ''
): Promise<CourseFolder> {
  const folder: CourseFolder = {
    name: directoryHandle.name,
    path: currentPath || directoryHandle.name,
    files: [],
    subfolders: []
  };

  for await (const entry of directoryHandle.values()) {
    const entryPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
    
    if (entry.kind === 'file') {
      const file = await entry.getFile();
      const type = getFileType(entry.name);
      
      // We skip common hidden files and system trash files
      if (entry.name.startsWith('.') || entry.name === 'Thumbs.db') continue;

      folder.files.push({
        name: entry.name,
        path: entryPath,
        type,
        handle: entry,
        size: file.size
      });
    } else if (entry.kind === 'directory') {
      // Skip common hidden folders like .git, .vscode, node_modules
      if (entry.name.startsWith('.') || ['node_modules', 'dist', 'out'].includes(entry.name)) continue;

      const subFolder = await parseDirectory(entry, entryPath);
      // Only include subfolder if it has contents
      if (subFolder.files.length > 0 || subFolder.subfolders.length > 0) {
        folder.subfolders.push(subFolder);
      }
    }
  }

  // Sort files and folders numerically
  folder.files.sort((a, b) => compareNames(a.name, b.name));
  folder.subfolders.sort((a, b) => compareNames(a.name, b.name));

  return folder;
}

/**
 * Parse a flat array of Files from directory upload fallback
 */
export function parseFileList(files: FileList | File[]): CourseData {
  const fileArray = Array.from(files).filter(file => {
    const rawPath = file.webkitRelativePath || file.name;
    const parts = rawPath.split('/');
    // Skip hidden files/directories
    return !parts.some(part => part.startsWith('.') || part === 'node_modules' || part === 'Thumbs.db');
  });

  if (fileArray.length === 0) {
    throw new Error('No files found in the directory.');
  }

  // Find the root folder name (for single-file selection, webkitRelativePath is empty)
  const firstRelPath = fileArray[0].webkitRelativePath;
  const hasDirectoryPrefix = Boolean(firstRelPath && firstRelPath.includes('/'));
  const rootDirName = hasDirectoryPrefix
    ? firstRelPath.split('/')[0]
    : (fileArray.length === 1 ? fileArray[0].name.replace(/\.[^/.]+$/, '') : 'Local Media');

  const rootFolder: CourseFolder = {
    name: rootDirName,
    path: rootDirName,
    files: [],
    subfolders: []
  };

  // Build tree structure
  fileArray.forEach(file => {
    const relPath = file.webkitRelativePath || file.name;
    const parts = relPath.split('/');
    
    let currentFolder = rootFolder;
    
    // Trailing folder parts (only when paths include rootDir/subDir/file)
    if (hasDirectoryPrefix && parts.length > 2) {
      for (let i = 1; i < parts.length - 1; i++) {
        const folderName = parts[i];
        const folderPath = parts.slice(0, i + 1).join('/');
        
        let nextFolder = currentFolder.subfolders.find(f => f.name === folderName);
        if (!nextFolder) {
          nextFolder = {
            name: folderName,
            path: folderPath,
            files: [],
            subfolders: []
          };
          currentFolder.subfolders.push(nextFolder);
        }
        currentFolder = nextFolder;
      }
    }

    const fileName = parts[parts.length - 1] || file.name;
    const fileType = getFileType(fileName);
    
    currentFolder.files.push({
      name: fileName,
      path: relPath,
      type: fileType,
      file: file,
      size: file.size
    });
  });

  // Sort helper function
  const sortFolder = (f: CourseFolder) => {
    f.files.sort((a, b) => compareNames(a.name, b.name));
    f.subfolders.sort((a, b) => compareNames(a.name, b.name));
    f.subfolders.forEach(sortFolder);
  };
  
  sortFolder(rootFolder);
  matchSubtitles(rootFolder);
  matchAudioTracks(rootFolder);

  // Flatten active lessons for playback queue
  const flatLessons: CourseFile[] = [];
  const collectLessons = (f: CourseFolder) => {
    f.files.forEach(file => {
      // Only include playable/viewable files in general course list
      if (['video', 'audio', 'pdf', 'markdown', 'text', 'code', 'html', 'subtitle', 'url', 'archive', 'document', 'stream', 'playlist'].includes(file.type)) {
        flatLessons.push(file);
      }
    });
    f.subfolders.forEach(collectLessons);
  };
  collectLessons(rootFolder);

  return {
    title: rootDirName,
    structure: rootFolder,
    flatLessons
  };
}

/**
 * Complete directory parse to CourseData (for showDirectoryPicker)
 */
export function buildCourseDataFromFolder(rootFolder: CourseFolder): CourseData {
  matchSubtitles(rootFolder);
  matchAudioTracks(rootFolder);
  const flatLessons: CourseFile[] = [];
  const collectLessons = (f: CourseFolder) => {
    f.files.forEach(file => {
      if (['video', 'audio', 'pdf', 'markdown', 'text', 'code', 'html', 'subtitle', 'url', 'archive', 'document'].includes(file.type)) {
        flatLessons.push(file);
      }
    });
    f.subfolders.forEach(collectLessons);
  };
  collectLessons(rootFolder);

  return {
    title: rootFolder.name,
    structure: rootFolder,
    flatLessons
  };
}

/**
 * Read File from file system handle or raw File upload
 */
export async function getFileObject(courseFile: CourseFile): Promise<File> {
  if (courseFile.file) {
    return courseFile.file;
  }
  if (courseFile.getFile) {
    return await courseFile.getFile();
  }
  if (courseFile.handle) {
    return await courseFile.handle.getFile();
  }
  throw new Error(`Cannot retrieve file object for ${courseFile.path}`);
}
