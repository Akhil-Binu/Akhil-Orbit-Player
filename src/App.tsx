import React, { useState, useEffect, useRef, Suspense, lazy } from 'react';
import { 
  FolderOpen, UploadCloud, GraduationCap, ChevronLeft, 
  ChevronRight, CheckCircle2, Bookmark, FileText, Sparkles, BookOpen,
  Music, HelpCircle, Link2, ExternalLink, PanelRightClose, PanelRightOpen,
  Lock, ShieldCheck, Radio, Globe, Play, Trash2, X, ListVideo, Monitor, MonitorPause
} from 'lucide-react';
import { parseDirectory, parseFileList, buildCourseDataFromFolder, getFileObject } from './utils/fileSystem';
import type { CourseData, CourseFile } from './utils/fileSystem';
import type { VideoBookmark } from './components/BookmarksPanel';
import { convertSubtitleToVtt, decodeSubtitleFile, formatVttTimestamp, parseVttToCues } from './utils/mediaMetadata';
import type { CodecJobProgress } from './utils/codecEngine';
import {
  DEMO_STREAMS,
  createSingleStreamCourse,
  parseM3uPlaylist,
  isIptvChannelPlaylist,
  getRecentStreams,
  saveRecentStream,
  removeRecentStream,
  type RecentStreamItem
} from './utils/streamUtils';

const ScreencastModal = lazy(() => import('./components/ScreencastModal').then(m => ({ default: m.ScreencastModal })));
const Sidebar = lazy(() => import('./components/Sidebar').then(m => ({ default: m.Sidebar })));
const VideoPlayer = lazy(() => import('./components/VideoPlayer').then(m => ({ default: m.VideoPlayer })));
const NotesPanel = lazy(() => import('./components/NotesPanel').then(m => ({ default: m.NotesPanel })));
const BookmarksPanel = lazy(() => import('./components/BookmarksPanel').then(m => ({ default: m.BookmarksPanel })));
const ArchiveViewer = lazy(() => import('./components/ArchiveViewer').then(m => ({ default: m.ArchiveViewer })));
const DocumentViewer = lazy(() => import('./components/DocumentViewer').then(m => ({ default: m.DocumentViewer })));

async function isOrbitEncryptedFile(file: File): Promise<boolean> {
  if (file.name.toLowerCase().endsWith('.orbit')) return true;
  if (file.size < 26) return false;
  try {
    const slice = await file.slice(0, 8).arrayBuffer();
    return new TextDecoder().decode(slice) === 'ORBITENC';
  } catch {
    return false;
  }
}

const LazyLoaderFallback: React.FC<{ label?: string }> = ({ label = 'Loading module...' }) => (
  <div style={{
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    gap: '12px',
    color: 'var(--text-secondary)',
    fontSize: '0.88rem'
  }}>
    <div style={{
      width: '28px',
      height: '28px',
      border: '3px solid rgba(99, 102, 241, 0.2)',
      borderTopColor: 'var(--color-primary)',
      borderRadius: '50%',
      animation: 'spin 0.8s linear infinite'
    }} />
    <span>{label}</span>
  </div>
);

export default function App() {
  const [courseData, setCourseData] = useState<CourseData | null>(null);
  const [currentLesson, setCurrentLesson] = useState<CourseFile | null>(null);
  const [currentContentUrl, setCurrentContentUrl] = useState<string | null>(null);
  const [currentTextContent, setCurrentTextContent] = useState<string>('');
  const [currentFileObject, setCurrentFileObject] = useState<File | null>(null);
  const [audioTranscodeProgress, setAudioTranscodeProgress] = useState<CodecJobProgress | null>(null);
  const [isAudioTranscoded, setIsAudioTranscoded] = useState<boolean>(false);

  // Network Streaming / IPTV Modal states
  const [showStreamModal, setShowStreamModal] = useState<boolean>(false);
  const [streamUrlInput, setStreamUrlInput] = useState<string>('');
  const [streamTitleInput, setStreamTitleInput] = useState<string>('');
  const [streamModalError, setStreamModalError] = useState<string>('');
  const [isLoadingStreamUrl, setIsLoadingStreamUrl] = useState<boolean>(false);
  const [recentStreams, setRecentStreams] = useState<RecentStreamItem[]>(() => getRecentStreams());
  const [showScreencastModal, setShowScreencastModal] = useState<boolean>(false);
  
  // Track completions and bookmarks in LocalStorage
  const [completedLessons, setCompletedLessons] = useState<Record<string, boolean>>({});
  const [bookmarks, setBookmarks] = useState<VideoBookmark[]>([]);
  const [videoCurrentTime, setVideoCurrentTime] = useState<number>(0);
  
  // Layout states (auto-collapse drawers on mobile/tablet <= 1180px so main player gets full width)
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(() => {
    if (typeof window !== 'undefined') return window.innerWidth > 1180;
    return true;
  });
  const [isRightPanelOpen, setIsRightPanelOpen] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 1180) return false;
    const saved = localStorage.getItem('orbit_show_right_panel');
    return saved !== null ? saved === 'true' : true;
  });
  const [rightPanelTab, setRightPanelTab] = useState<'notes' | 'bookmarks'>('notes');
  const [autoPauseOnBlur, setAutoPauseOnBlur] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('orbit_auto_pause_on_blur');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('orbit_auto_pause_on_blur', String(autoPauseOnBlur));
    } catch {
      // ignore
    }
  }, [autoPauseOnBlur]);

  useEffect(() => {
    if (typeof window === 'undefined' || window.innerWidth > 1180) {
      localStorage.setItem('orbit_show_right_panel', String(isRightPanelOpen));
    }
  }, [isRightPanelOpen]);

  // Auto-collapse drawers if viewport shrinks to tablet/mobile width
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1180px)');
    const handleChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        setIsSidebarOpen(false);
        setIsRightPanelOpen(false);
      }
    };
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);
  const [isLoading, setIsLoading] = useState(false);
  const [cryptoProgress, setCryptoProgress] = useState<{ active: boolean; percent: number; status: string } | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 4000);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);
  const [dragOver, setDragOver] = useState(false);
  const [isAudioPlaying, setIsAudioPlaying] = useState(false);
  const [currentSubtitles, setCurrentSubtitles] = useState<{ label: string; srclang: string; url: string; vttText?: string }[]>([]);
  const loadLessonRequestIdRef = useRef<number>(0);
  const [currentAudioTracks, setCurrentAudioTracks] = useState<{
    id: string;
    label: string;
    language?: string;
    languageCode?: string;
    codec?: string;
    url?: string;
    isEmbedded?: boolean;
    embeddedIndex?: number;
    trackId?: number;
    isExternal?: boolean;
  }[]>([]);

  // Sync completion states with local storage when course loads
  useEffect(() => {
    if (!courseData) return;
    const key = `completed_${courseData.title}`;
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        setCompletedLessons(JSON.parse(saved));
      } else {
        setCompletedLessons({});
      }
    } catch (e) {
      console.error('Error loading completion states', e);
    }

    // Proactively warm FFmpeg WASM core + 1 standby worker in idle background
    // when the loaded course contains MKV/AVI/TS/WMV or exotic audio formats.
    const needsCodecPrewarm = courseData.flatLessons.some((l) => {
      const ext = l.name.split('.').pop()?.toLowerCase() || '';
      return [
        'mkv', 'avi', 'wmv', 'flv', 'ts', 'm2ts', 'mts', 'vob', 'mpg', 'mpeg', 'rmvb', 'divx',
        'wma', 'ac3', 'eac3', 'dts', 'alac', 'aiff', 'aif', 'ape', 'wv', 'amr', 'mka', 'caf', 'mp2', 'spx'
      ].includes(ext);
    });
    if (needsCodecPrewarm) {
      import('./utils/codecEngine')
        .then(({ prewarmFFmpegCore }) => prewarmFFmpegCore(true))
        .catch(() => {});
    }
  }, [courseData]);

  // Sync bookmarks for active lesson
  useEffect(() => {
    if (!courseData || !currentLesson) return;
    const key = `bookmarks_${courseData.title}_${currentLesson.path}`;
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        setBookmarks(JSON.parse(saved));
      } else {
        setBookmarks([]);
      }
    } catch (e) {
      console.error('Error loading bookmarks', e);
    }
    setVideoCurrentTime(0);
  }, [courseData, currentLesson]);

  // Global panel shortcut listener ([ for sidebar, ] for right panel)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement;
      if (
        activeEl && 
        (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || (activeEl as HTMLElement).isContentEditable)
      ) {
        return;
      }
      if (e.key === ']' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setIsRightPanelOpen(prev => !prev);
      } else if (e.key === '[' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setIsSidebarOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Revoke Object URLs on lesson switch to prevent memory leaks
  useEffect(() => {
    return () => {
      if (currentContentUrl) {
        URL.revokeObjectURL(currentContentUrl);
      }
    };
  }, [currentContentUrl]);

  // Handle subtitles URLs cleanup
  useEffect(() => {
    return () => {
      currentSubtitles.forEach(track => {
        URL.revokeObjectURL(track.url);
      });
    };
  }, [currentSubtitles]);

  // Handle audio tracks URLs cleanup
  useEffect(() => {
    return () => {
      currentAudioTracks.forEach(track => {
        if (track.url) URL.revokeObjectURL(track.url);
      });
    };
  }, [currentAudioTracks]);

  // Helper to load selected lesson content
  const loadLesson = async (lesson: CourseFile) => {
    const requestId = ++loadLessonRequestIdRef.current;
    setIsLoading(true);
    try {
      // Clear previous URL & subtitles & audio tracks & file objects immediately
      if (currentContentUrl) {
        setCurrentContentUrl(null);
      }
      setCurrentSubtitles([]);
      setCurrentAudioTracks([]);
      setCurrentTextContent('');
      setCurrentFileObject(null);
      setAudioTranscodeProgress(null);
      setIsAudioTranscoded(false);

      // Direct Network Stream Lesson (HLS .m3u8, MPEG-DASH .mpd, HTTP-FLV, HTTP-TS, IPTV channel, Direct URL)
      if (lesson.streamUrl) {
        if (requestId !== loadLessonRequestIdRef.current) return;
        setCurrentFileObject(null);
        setCurrentContentUrl(lesson.streamUrl);
        setCurrentLesson(lesson);
        return;
      }

      const fileObj = await getFileObject(lesson);
      if (requestId !== loadLessonRequestIdRef.current) return;

      // Local .strm stream shortcut file (contains an HTTP/HTTPS stream URL)
      if (lesson.type === 'stream') {
        const raw = (await fileObj.text()).trim();
        const urlMatch = raw.match(/https?:\/\/[^\s"'<>]+/i);
        if (urlMatch) {
          setCurrentFileObject(null);
          setCurrentContentUrl(urlMatch[0]);
          setCurrentLesson({ ...lesson, type: 'video', streamUrl: urlMatch[0] });
          return;
        }
      }

      // Local .m3u / .m3u8 / .mpd playlist inside a local folder
      if (lesson.type === 'playlist') {
        const raw = await fileObj.text();
        if (isIptvChannelPlaylist(raw)) {
          const parsedCourse = parseM3uPlaylist(raw, fileObj.name);
          if (parsedCourse.flatLessons.length > 0) {
            setCourseData(parsedCourse);
            loadLesson(parsedCourse.flatLessons[0]);
            return;
          }
        }
        const urlMatch = raw.match(/https?:\/\/[^\s"'<>]+/i);
        if (urlMatch) {
          setCurrentFileObject(null);
          setCurrentContentUrl(urlMatch[0]);
          setCurrentLesson({ ...lesson, type: 'video', streamUrl: urlMatch[0] });
          return;
        }
      }

      if (['video', 'audio', 'pdf', 'image', 'html'].includes(lesson.type)) {
        const ext = fileObj.name.split('.').pop()?.toLowerCase() || '';
        const needsAudioTranscode =
          lesson.type === 'audio' &&
          ['wma', 'ac3', 'eac3', 'dts', 'alac', 'aiff', 'aif', 'ape', 'wv', 'amr', 'mka', 'caf', 'mp2', 'spx'].includes(ext);

        if (needsAudioTranscode) {
          setCurrentFileObject(fileObj);
          setCurrentLesson(lesson);
          setIsLoading(false);
          setAudioTranscodeProgress({
            stage: 'loading-core',
            progress: 5,
            message: `Decoding ${ext.toUpperCase()} audio via Universal Codec Engine...`
          });
          try {
            const { transcodeUniversalAudioFile } = await import('./utils/codecEngine');
            const decodedUrl = await transcodeUniversalAudioFile(fileObj, (p) => {
              if (requestId === loadLessonRequestIdRef.current) {
                setAudioTranscodeProgress(p);
              }
            });
            if (requestId !== loadLessonRequestIdRef.current) {
              URL.revokeObjectURL(decodedUrl);
              return;
            }
            setCurrentContentUrl(decodedUrl);
            setIsAudioTranscoded(true);
          } catch (err) {
            if (requestId !== loadLessonRequestIdRef.current) return;
            console.warn('Universal audio transcode failed, falling back to raw URL:', err);
            setCurrentContentUrl(URL.createObjectURL(fileObj));
          } finally {
            if (requestId === loadLessonRequestIdRef.current) {
              setAudioTranscodeProgress(null);
            }
          }
          return;
        }

        const url = URL.createObjectURL(fileObj);
        if (requestId !== loadLessonRequestIdRef.current) {
          URL.revokeObjectURL(url);
          return;
        }
        // Atomically bind fileObj, URL, and lesson together and clear spinner immediately so
        // VideoPlayer mounts & starts audio/video loading without waiting on companion files!
        setCurrentFileObject(fileObj);
        setCurrentContentUrl(url);
        setCurrentLesson(lesson);
        setIsLoading(false);

        // Load subtitle tracks if video (supports .vtt, .srt, .ass, .ssa, .sbv, .sub, .lrc with auto encoding detection)
        if (lesson.type === 'video' && lesson.subtitles && lesson.subtitles.length > 0) {
          const settledTracks = await Promise.all(
            lesson.subtitles.map(async (track) => {
              try {
                const trackFile = await getFileObject(track as any);
                const rawText = await decodeSubtitleFile(trackFile);
                const vttText = convertSubtitleToVtt(rawText, trackFile.name);
                const vttBlob = new Blob([vttText], { type: 'text/vtt;charset=utf-8' });
                const trackUrl = URL.createObjectURL(vttBlob);
                return {
                  label: track.label,
                  srclang: track.srclang,
                  url: trackUrl,
                  vttText
                };
              } catch (subErr) {
                console.warn(`Failed to load subtitle track "${track.label}":`, subErr);
                return null;
              }
            })
          );
          const resolvedTracks = settledTracks.filter((t): t is NonNullable<typeof t> => t !== null);
          if (requestId !== loadLessonRequestIdRef.current) {
            resolvedTracks.forEach(t => URL.revokeObjectURL(t.url));
            return;
          }
          setCurrentSubtitles(resolvedTracks);
        }

        // Load companion audio files from course folder (VideoPlayer inspects embedded container streams directly)
        if (lesson.type === 'video' && lesson.audioTracks && lesson.audioTracks.length > 0) {
          const settledAudio = await Promise.all(
            lesson.audioTracks.map(async (track) => {
              try {
                const trackFile = await getFileObject(track as any);
                const trackUrl = URL.createObjectURL(trackFile);
                return {
                  id: track.id,
                  label: track.label,
                  language: track.language,
                  url: trackUrl,
                  isExternal: true
                };
              } catch (audioErr) {
                console.warn(`Failed to load companion audio track "${track.label}":`, audioErr);
                return null;
              }
            })
          );
          const companionTracks = settledAudio.filter((t): t is NonNullable<typeof t> => t !== null);
          if (requestId !== loadLessonRequestIdRef.current) {
            companionTracks.forEach(t => { if (t.url) URL.revokeObjectURL(t.url); });
            return;
          }
          setCurrentAudioTracks(companionTracks);
        }
        return;
      } else if (lesson.type === 'subtitle') {
        const text = await decodeSubtitleFile(fileObj);
        if (requestId !== loadLessonRequestIdRef.current) return;
        const htmlContent = convertVttToHtml(text, lesson.name);
        const htmlBlob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(htmlBlob);
        setCurrentContentUrl(url);
      } else if (lesson.type === 'url') {
        const text = await fileObj.text();
        if (requestId !== loadLessonRequestIdRef.current) return;
        const targetUrl = parseUrlContent(text);
        setCurrentContentUrl(targetUrl);
      } else if (['markdown', 'text', 'code'].includes(lesson.type)) {
        const text = await fileObj.text();
        if (requestId !== loadLessonRequestIdRef.current) return;
        setCurrentTextContent(text);
      }

      if (requestId !== loadLessonRequestIdRef.current) return;
      // Atomically set active lesson and matching file object
      setCurrentFileObject(fileObj);
      setCurrentLesson(lesson);
    } catch (err) {
      if (requestId !== loadLessonRequestIdRef.current) return;
      console.error('Error loading lesson file:', err);
      alert('Failed to load file from local storage. Please ensure access is allowed.');
    } finally {
      if (requestId === loadLessonRequestIdRef.current) {
        setIsLoading(false);
      }
    }
  };

  // Toggle item complete status
  const handleToggleCompleted = (path: string) => {
    if (!courseData) return;
    const key = `completed_${courseData.title}`;
    const updated = {
      ...completedLessons,
      [path]: !completedLessons[path]
    };
    setCompletedLessons(updated);
    localStorage.setItem(key, JSON.stringify(updated));
  };

  // Trigger when a video finishes
  const handleVideoEnded = () => {
    if (!courseData || !currentLesson) return;
    
    // 1. Mark current lesson completed
    if (!completedLessons[currentLesson.path]) {
      handleToggleCompleted(currentLesson.path);
    }

    // 2. Play next lesson automatically
    const currentIndex = courseData.flatLessons.findIndex(f => f.path === currentLesson.path);
    if (currentIndex !== -1 && currentIndex < courseData.flatLessons.length - 1) {
      const nextLesson = courseData.flatLessons[currentIndex + 1];
      loadLesson(nextLesson);
    }
  };

  // Bookmark actions
  const handleAddBookmark = (timestamp: number, note: string) => {
    if (!courseData || !currentLesson) return;
    const key = `bookmarks_${courseData.title}_${currentLesson.path}`;
    const newBookmark: VideoBookmark = {
      id: Math.random().toString(36).substr(2, 9),
      timestamp,
      note,
      createdAt: Date.now()
    };
    const updated = [...bookmarks, newBookmark];
    setBookmarks(updated);
    localStorage.setItem(key, JSON.stringify(updated));
    setIsRightPanelOpen(true);
    setRightPanelTab('bookmarks');
  };

  const handleDeleteBookmark = (id: string) => {
    if (!courseData || !currentLesson) return;
    const key = `bookmarks_${courseData.title}_${currentLesson.path}`;
    const updated = bookmarks.filter(b => b.id !== id);
    setBookmarks(updated);
    localStorage.setItem(key, JSON.stringify(updated));
  };

  const handleSeek = (timestamp: number) => {
    window.dispatchEvent(new CustomEvent('orbit:seek-to', { detail: { timestamp, play: true } }));
  };

  // Handle Directory selection via File System Access API
  const handleSelectDirectory = async () => {
    setIsLoading(true);
    try {
      const dirHandle = await (window as any).showDirectoryPicker();
      const parsedFolder = await parseDirectory(dirHandle);
      const data = buildCourseDataFromFolder(parsedFolder);
      setCourseData(data);
      
      // Auto-load first lesson
      if (data.flatLessons.length > 0) {
        loadLesson(data.flatLessons[0]);
      }
    } catch (err: any) {
      if (err.name !== 'AbortError') {
        console.error('Directory Picker Error:', err);
        alert('Failed to read folder. Please try the standard folder upload fallback.');
      }
    } finally {
      setIsLoading(false);
    }
  };

  // Handle Opening an Encrypted .orbit file
  const handleOpenEncryptedFile = async (file: File) => {
    setCryptoProgress({ active: true, percent: 10, status: 'Decrypting .orbit container...' });
    try {
      const { importEncryptedOrbitCourse } = await import('./utils/orbitCrypto');
      const data = await importEncryptedOrbitCourse(file, (percent, status) => {
        setCryptoProgress({ active: true, percent, status });
      });
      setCourseData(data);
      if (data.flatLessons.length > 0) {
        loadLesson(data.flatLessons[0]);
      }
      showToast(`Loaded encrypted course: ${data.title}`);
    } catch (err: any) {
      console.error('Failed to import .orbit course:', err);
      alert(err.message || 'Failed to decrypt .orbit file.');
    } finally {
      setCryptoProgress(null);
    }
  };

  // Handle Exporting the active course to an Encrypted .orbit file
  const handleExportEncryptedCourse = async () => {
    if (!courseData) return;
    setCryptoProgress({ active: true, percent: 5, status: 'Packaging & Encrypting course...' });
    try {
      const { exportEncryptedOrbitCourse } = await import('./utils/orbitCrypto');
      const { blob, fileName } = await exportEncryptedOrbitCourse(courseData, (percent, status) => {
        setCryptoProgress({ active: true, percent, status });
      });
      
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      
      showToast(`Exported ${fileName}! (Only playable in Orbit Player)`);
    } catch (err: any) {
      console.error('Failed to export .orbit course:', err);
      alert('Failed to export encrypted course: ' + (err.message || err));
    } finally {
      setCryptoProgress(null);
    }
  };

  // Handle Directory fallback selection
  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const firstFile = e.target.files[0];
    if (firstFile.name.toLowerCase().endsWith('.orbit') || await isOrbitEncryptedFile(firstFile)) {
      await handleOpenEncryptedFile(firstFile);
      return;
    }
    setIsLoading(true);
    try {
      const data = parseFileList(e.target.files);
      setCourseData(data);
      if (data.flatLessons.length > 0) {
        loadLesson(data.flatLessons[0]);
      }
    } catch (err) {
      console.error(err);
      alert('Error parsing course directory.');
    } finally {
      setIsLoading(false);
    }
  };

  // Drag & drop logic for fallback
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    
    // Check files
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const firstFile = e.dataTransfer.files[0];
      if (firstFile.name.toLowerCase().endsWith('.orbit') || await isOrbitEncryptedFile(firstFile)) {
        await handleOpenEncryptedFile(firstFile);
        return;
      }

      setIsLoading(true);
      try {
        const data = parseFileList(e.dataTransfer.files);
        setCourseData(data);
        if (data.flatLessons.length > 0) {
          loadLesson(data.flatLessons[0]);
        }
      } catch (err) {
        console.error(err);
        alert('Error parsing course files. Ensure you drag and drop folders or .orbit files.');
      } finally {
        setIsLoading(false);
      }
    }
  };

  const handleCloseCourse = () => {
    loadLessonRequestIdRef.current++;
    if (currentContentUrl) {
      setCurrentContentUrl(null);
    }
    setCurrentSubtitles([]);
    setCurrentAudioTracks([]);
    setCurrentFileObject(null);
    setCourseData(null);
    setCurrentLesson(null);
    setCurrentTextContent('');
    setCompletedLessons({});
    setBookmarks([]);
  };

  const handlePlayRecordedScreencast = (file: File) => {
    try {
      const data = parseFileList([file]);
      setCourseData(data);
      if (data.flatLessons.length > 0) {
        loadLesson(data.flatLessons[0]);
      }
      showToast(`Loaded screencast: ${file.name}`);
    } catch (err) {
      console.error('Failed to load recorded screencast:', err);
      showToast('Failed to open recorded screencast.');
    }
  };

  // Navigate to Next/Prev lesson
  const handleNavigateLesson = (direction: 'next' | 'prev') => {
    if (!courseData || !currentLesson) return;
    const currentIndex = courseData.flatLessons.findIndex(f => f.path === currentLesson.path);
    if (currentIndex === -1) return;

    if (direction === 'next' && currentIndex < courseData.flatLessons.length - 1) {
      loadLesson(courseData.flatLessons[currentIndex + 1]);
    } else if (direction === 'prev' && currentIndex > 0) {
      loadLesson(courseData.flatLessons[currentIndex - 1]);
    }
  };

  // Check if we are on first or last lesson
  const isFirstLesson = () => {
    if (!courseData || !currentLesson) return true;
    return courseData.flatLessons.findIndex(f => f.path === currentLesson.path) === 0;
  };

  const isLastLesson = () => {
    if (!courseData || !currentLesson) return true;
    const idx = courseData.flatLessons.findIndex(f => f.path === currentLesson.path);
    return idx === courseData.flatLessons.length - 1;
  };

  // Render main content depending on file type
  const renderContent = () => {
    if (isLoading) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '16px' }}>
          <div style={{
            width: '40px',
            height: '40px',
            border: '4px solid rgba(99, 102, 241, 0.1)',
            borderTopColor: 'var(--color-primary)',
            borderRadius: '50%',
            animation: 'spin 1s linear infinite'
          }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <span style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>Loading course content...</span>
        </div>
      );
    }

    if (!currentLesson) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '12px', color: 'var(--text-muted)' }}>
          <BookOpen size={48} style={{ opacity: 0.3 }} />
          <span>Select a lesson from the sidebar to begin learning.</span>
        </div>
      );
    }

    const currentFlatIndex = courseData && currentLesson
      ? courseData.flatLessons.findIndex(f => f.path === currentLesson.path)
      : -1;
    const hasNextLesson = !!(courseData && currentFlatIndex !== -1 && currentFlatIndex < courseData.flatLessons.length - 1);

    switch (currentLesson.type) {
      case 'video':
        return currentContentUrl ? (
          <Suspense fallback={<LazyLoaderFallback label="Loading media engine..." />}>
            <VideoPlayer
              videoSrc={currentContentUrl}
              fileObj={currentFileObject}
              subtitles={currentSubtitles}
              audioTracks={currentAudioTracks}
              lessonName={currentLesson.name}
              lessonPath={currentLesson.path}
              courseId={courseData?.title || 'default'}
              onVideoEnded={handleVideoEnded}
              onTimeUpdate={setVideoCurrentTime}
              onAddBookmark={handleAddBookmark}
              bookmarks={bookmarks}
              hasNextLesson={hasNextLesson}
              autoPauseOnBlur={autoPauseOnBlur}
              isLessonCompleted={!!completedLessons[currentLesson.path]}
              onToggleCompleted={() => handleToggleCompleted(currentLesson.path)}
              onVideoCompleted={() => {
                if (courseData && currentLesson && !completedLessons[currentLesson.path]) {
                  handleToggleCompleted(currentLesson.path);
                }
              }}
            />
          </Suspense>
        ) : null;
        
      case 'audio':
        return (currentContentUrl || audioTranscodeProgress) ? (
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            padding: '32px',
            background: 'var(--bg-card)',
            border: '1px solid var(--border-color)',
            borderRadius: '16px',
            textAlign: 'center',
            gap: '24px'
          }}>
            <div style={{
              width: '120px',
              height: '120px',
              borderRadius: '50%',
              background: 'var(--gradient-accent)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: 'var(--shadow-neon)',
              animation: isAudioPlaying ? 'pulse 2s infinite' : 'none'
            }}>
              <Music size={48} color="white" />
            </div>
            <div>
              <h3 style={{ fontSize: '1.25rem', fontWeight: 600, marginBottom: '6px' }}>{currentLesson.name}</h3>
              <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
                {isAudioTranscoded ? 'Audio Lesson • Decoded via Universal Codec Engine (AAC)' : 'Audio Lesson'}
              </p>
            </div>
            {audioTranscodeProgress ? (
              <div style={{ width: '100%', maxWidth: '380px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '0.84rem', color: '#a5b4fc', fontWeight: 500 }}>
                  {audioTranscodeProgress.message}
                </div>
                <div style={{ width: '100%', height: '6px', borderRadius: '999px', background: 'rgba(255,255,255,0.1)', overflow: 'hidden' }}>
                  <div style={{
                    width: `${Math.max(5, audioTranscodeProgress.progress)}%`,
                    height: '100%',
                    background: 'var(--gradient-accent)',
                    transition: 'width 0.2s ease'
                  }} />
                </div>
              </div>
            ) : currentContentUrl ? (
              <audio 
                src={currentContentUrl} 
                controls 
                style={{ width: '100%', maxWidth: '400px' }}
                onPlay={() => setIsAudioPlaying(true)}
                onPause={() => setIsAudioPlaying(false)}
                onError={async () => {
                  if (!currentFileObject || isAudioTranscoded || audioTranscodeProgress) return;
                  setAudioTranscodeProgress({
                    stage: 'loading-core',
                    progress: 5,
                    message: `Decoding ${currentFileObject.name} via Universal Codec Engine...`
                  });
                  try {
                    const { transcodeUniversalAudioFile } = await import('./utils/codecEngine');
                    const decodedUrl = await transcodeUniversalAudioFile(currentFileObject, (p) => setAudioTranscodeProgress(p));
                    if (currentContentUrl) URL.revokeObjectURL(currentContentUrl);
                    setCurrentContentUrl(decodedUrl);
                    setIsAudioTranscoded(true);
                  } catch (err) {
                    console.warn('Audio fallback transcode failed:', err);
                  } finally {
                    setAudioTranscodeProgress(null);
                  }
                }}
                onEnded={() => {
                  setIsAudioPlaying(false);
                  handleToggleCompleted(currentLesson.path);
                }}
              />
            ) : null}
            <button 
              onClick={() => handleToggleCompleted(currentLesson.path)}
              style={{
                background: completedLessons[currentLesson.path] ? 'var(--color-success)' : 'rgba(255,255,255,0.05)',
                color: completedLessons[currentLesson.path] ? 'white' : 'var(--text-secondary)',
                border: '1px solid var(--border-color)',
                padding: '8px 18px',
                borderRadius: '20px',
                fontSize: '0.85rem',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                transition: 'all var(--transition-fast)'
              }}
            >
              <CheckCircle2 size={16} />
              {completedLessons[currentLesson.path] ? 'Completed' : 'Mark as Completed'}
            </button>
          </div>
        ) : null;
      case 'html':
        return currentContentUrl ? (
          <iframe
            src={currentContentUrl}
            style={{
              width: '100%',
              height: '100%',
              border: '1px solid var(--border-color)',
              borderRadius: '16px',
              background: '#ffffff'
            }}
            title={currentLesson.name}
            sandbox="allow-scripts allow-forms"
          />
        ) : null;
        
      case 'pdf':
        return currentFileObject && currentContentUrl ? (
          <DocumentViewer
            lesson={currentLesson}
            fileObj={currentFileObject}
            contentUrl={currentContentUrl}
            onToggleCompleted={handleToggleCompleted}
            isCompleted={!!completedLessons[currentLesson.path]}
          />
        ) : null;
        
      case 'markdown':
        return (
          <div style={{
            height: '100%',
            overflowY: 'auto',
            background: 'var(--bg-card)',
            border: '1px solid var(--border-color)',
            borderRadius: '16px',
            padding: '32px'
          }} className="markdown-body">
            {/* Quick Title overlay */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-color)', paddingBottom: '12px', marginBottom: '24px' }}>
              <h1 style={{ margin: 0, fontSize: '1.6rem' }}>{currentLesson.name}</h1>
              <button 
                onClick={() => handleToggleCompleted(currentLesson.path)}
                style={{
                  background: completedLessons[currentLesson.path] ? 'var(--color-success)' : 'rgba(255,255,255,0.05)',
                  color: completedLessons[currentLesson.path] ? 'white' : 'var(--text-secondary)',
                  border: '1px solid var(--border-color)',
                  padding: '6px 14px',
                  borderRadius: '20px',
                  fontSize: '0.82rem',
                  fontWeight: 500,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  transition: 'all var(--transition-fast)'
                }}
              >
                <CheckCircle2 size={14} />
                {completedLessons[currentLesson.path] ? 'Completed' : 'Mark as Completed'}
              </button>
            </div>
            {/* Simple Markdown renderer */}
            <div dangerouslySetInnerHTML={{ __html: parseMarkdownText(currentTextContent) }} />
          </div>
        );
        
      case 'text':
      case 'code':
        return (
          <div style={{
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            border: '1px solid var(--border-color)',
            borderRadius: '16px',
            overflow: 'hidden'
          }}>
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 20px',
              backgroundColor: 'rgba(0,0,0,0.3)',
              borderBottom: '1px solid var(--border-color)'
            }}>
              <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', fontFamily: 'Fira Code, monospace' }}>
                {currentLesson.name}
              </span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  onClick={() => navigator.clipboard.writeText(currentTextContent)}
                  style={{
                    background: 'rgba(255,255,255,0.05)',
                    border: 'none',
                    borderRadius: '6px',
                    padding: '4px 10px',
                    fontSize: '0.8rem',
                    cursor: 'pointer'
                  }}
                >
                  Copy
                </button>
                <button 
                  onClick={() => handleToggleCompleted(currentLesson.path)}
                  style={{
                    background: completedLessons[currentLesson.path] ? 'var(--color-success)' : 'rgba(255,255,255,0.05)',
                    color: completedLessons[currentLesson.path] ? 'white' : 'var(--text-secondary)',
                    border: 'none',
                    borderRadius: '6px',
                    padding: '4px 10px',
                    fontSize: '0.8rem',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px'
                  }}
                >
                  <CheckCircle2 size={13} />
                  {completedLessons[currentLesson.path] ? 'Completed' : 'Mark as Completed'}
                </button>
              </div>
            </div>
            <pre style={{
              flex: 1,
              margin: 0,
              padding: '20px',
              background: '#0d0d11',
              overflow: 'auto',
              color: '#38bdf8',
              fontFamily: 'Fira Code, monospace',
              fontSize: '0.88rem',
              lineHeight: '1.5'
            }}>
              <code>{currentTextContent}</code>
            </pre>
          </div>
        );

      case 'url':
        return currentContentUrl ? (
          <div style={{
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px'
          }}>
            <div style={{
              padding: '24px',
              background: 'var(--bg-card)',
              border: '1px solid var(--border-color)',
              borderRadius: '16px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
              gap: '16px'
            }}>
              <div style={{
                width: '48px',
                height: '48px',
                borderRadius: '12px',
                background: 'rgba(96, 165, 250, 0.1)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#60a5fa'
              }}>
                <Link2 size={24} />
              </div>
              <div>
                <h3 style={{ fontSize: '1.2rem', fontWeight: 600 }}>External Link Resource</h3>
                <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', marginTop: '4px', wordBreak: 'break-all' }}>
                  {currentContentUrl}
                </p>
              </div>
              <div style={{ display: 'flex', gap: '12px' }}>
                {isSafeHttpUrl(currentContentUrl) && (
                  <a
                    href={currentContentUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      background: 'var(--gradient-accent)',
                      color: 'white',
                      textDecoration: 'none',
                      padding: '10px 20px',
                      borderRadius: '8px',
                      fontSize: '0.9rem',
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      boxShadow: 'var(--shadow-sm)',
                      cursor: 'pointer'
                    }}
                  >
                    Open in New Tab
                    <ExternalLink size={14} />
                  </a>
                )}
                <button 
                  onClick={() => handleToggleCompleted(currentLesson.path)}
                  style={{
                    background: completedLessons[currentLesson.path] ? 'var(--color-success)' : 'rgba(255,255,255,0.05)',
                    color: completedLessons[currentLesson.path] ? 'white' : 'var(--text-secondary)',
                    border: '1px solid var(--border-color)',
                    padding: '10px 20px',
                    borderRadius: '8px',
                    fontSize: '0.9rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    transition: 'all var(--transition-fast)'
                  }}
                >
                  <CheckCircle2 size={16} />
                  {completedLessons[currentLesson.path] ? 'Completed' : 'Mark as Completed'}
                </button>
              </div>
            </div>
            
            {/* Attempt frame preview */}
            {isSafeHttpUrl(currentContentUrl) && (
              <div style={{ flex: 1, position: 'relative', borderRadius: '16px', overflow: 'hidden', border: '1px solid var(--border-color)' }}>
                <iframe
                  src={currentContentUrl}
                  style={{ width: '100%', height: '100%', background: 'white' }}
                  title={currentLesson.name}
                  referrerPolicy="no-referrer"
                  sandbox="allow-scripts allow-forms allow-popups"
                />
              </div>
            )}
          </div>
        ) : null;

      case 'subtitle':
        return currentContentUrl ? (
          <iframe
            src={currentContentUrl}
            style={{
              width: '100%',
              height: '100%',
              border: '1px solid var(--border-color)',
              borderRadius: '16px',
              background: '#09090b'
            }}
            title={currentLesson.name}
            sandbox=""
          />
        ) : null;
        
      case 'image':
        return currentContentUrl ? (
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            background: 'var(--bg-card)',
            border: '1px solid var(--border-color)',
            borderRadius: '16px',
            padding: '16px'
          }}>
            <img 
              src={currentContentUrl} 
              alt={currentLesson.name} 
              style={{
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                borderRadius: '8px',
                boxShadow: 'var(--shadow-md)'
              }}
            />
          </div>
        ) : null;
        
      case 'archive':
        return currentFileObject ? (
          <Suspense fallback={<LazyLoaderFallback label="Loading archive explorer..." />}>
            <ArchiveViewer
              lesson={currentLesson}
              fileObj={currentFileObject}
              onToggleCompleted={handleToggleCompleted}
              isCompleted={!!completedLessons[currentLesson.path]}
            />
          </Suspense>
        ) : null;
        
      case 'document':
        return currentFileObject ? (
          <Suspense fallback={<LazyLoaderFallback label="Loading document viewer..." />}>
            <DocumentViewer
              lesson={currentLesson}
              fileObj={currentFileObject}
              contentUrl={currentContentUrl}
              onToggleCompleted={handleToggleCompleted}
              isCompleted={!!completedLessons[currentLesson.path]}
            />
          </Suspense>
        ) : null;
        
      default:
        return (
          <div style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            padding: '32px',
            background: 'var(--bg-card)',
            border: '1px solid var(--border-color)',
            borderRadius: '16px',
            textAlign: 'center',
            gap: '16px'
          }}>
            <HelpCircle size={48} style={{ opacity: 0.3 }} />
            <div>
              <h3 style={{ fontSize: '1.2rem', fontWeight: 600 }}>Unsupported file format</h3>
              <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginTop: '4px' }}>
                Cannot render this file type directly ({currentLesson.name}).
              </p>
            </div>
            {currentContentUrl && (
              <a
                href={currentContentUrl}
                download={currentLesson.name}
                style={{
                  background: 'var(--gradient-accent)',
                  color: 'white',
                  textDecoration: 'none',
                  padding: '8px 16px',
                  borderRadius: '8px',
                  fontSize: '0.88rem',
                  fontWeight: 500,
                  cursor: 'pointer'
                }}
              >
                Open / Download File
              </a>
            )}
          </div>
        );
    }
  };

  // Simple Markdown text renderer helper (escapes all HTML special chars first)
  const parseMarkdownText = (md: string) => {
    if (!md) return '';
    let html = escapeHtml(md);

    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>');
    html = html.replace(/^### (.*)$/gm, '<h3>$1</h3>');
    html = html.replace(/^## (.*)$/gm, '<h2>$1</h2>');
    html = html.replace(/^# (.*)$/gm, '<h1>$1</h1>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    html = html.replace(/^- (.*)$/gm, '<li>$1</li>');
    html = html.replace(/(<li>.*<\/li>)/g, '<ul>$1</ul>');
    html = html.replace(/<\/ul>\s*<ul>/g, '');
    
    return html;
  };

  const totalLessons = courseData ? courseData.flatLessons.length : 0;
  const completedCount = courseData ? courseData.flatLessons.filter(f => completedLessons[f.path]).length : 0;
  const percentComplete = totalLessons > 0 ? Math.round((completedCount / totalLessons) * 100) : 0;

  // Crypto Progress and Toast Notification Overlays
  const renderCryptoOverlays = () => (
    <>
      {cryptoProgress && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(9, 9, 11, 0.88)',
          backdropFilter: 'blur(8px)',
          zIndex: 100,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '20px'
        }}>
          <div style={{
            background: 'var(--bg-card)',
            border: '1px solid rgba(139, 92, 246, 0.4)',
            boxShadow: '0 0 30px rgba(139, 92, 246, 0.25)',
            borderRadius: '16px',
            padding: '28px',
            maxWidth: '420px',
            width: '100%',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '16px'
          }}>
            <div style={{
              width: '56px',
              height: '56px',
              borderRadius: '50%',
              background: 'linear-gradient(135deg, rgba(99, 102, 241, 0.2) 0%, rgba(139, 92, 246, 0.2) 100%)',
              border: '1px solid rgba(139, 92, 246, 0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#a78bfa'
            }}>
              <Lock size={26} />
            </div>

            <div>
              <h3 style={{ fontSize: '1.15rem', fontWeight: 600, color: 'white', marginBottom: '6px' }}>
                Orbit Container Security
              </h3>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                {cryptoProgress.status}
              </p>
            </div>

            {/* Progress Bar */}
            <div style={{ width: '100%', height: '8px', background: 'rgba(255,255,255,0.08)', borderRadius: '4px', overflow: 'hidden' }}>
              <div style={{
                width: `${cryptoProgress.percent}%`,
                height: '100%',
                background: 'linear-gradient(90deg, #6366f1, #a855f7)',
                borderRadius: '4px',
                transition: 'width 0.2s ease'
              }} />
            </div>

            <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              {cryptoProgress.percent}% completed
            </span>
          </div>
        </div>
      )}

      {toastMessage && (
        <div style={{
          position: 'fixed',
          bottom: '24px',
          right: '24px',
          background: 'rgba(20, 20, 28, 0.95)',
          border: '1px solid rgba(139, 92, 246, 0.4)',
          boxShadow: '0 8px 24px rgba(0,0,0,0.6), 0 0 15px rgba(139, 92, 246, 0.2)',
          color: 'white',
          padding: '12px 18px',
          borderRadius: '10px',
          fontSize: '0.85rem',
          fontWeight: 500,
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          zIndex: 90,
          backdropFilter: 'blur(10px)',
          animation: 'fadeIn 0.2s ease-out'
        }}>
          <ShieldCheck size={18} color="#34d399" />
          <span>{toastMessage}</span>
        </div>
      )}
    </>
  );

  // Network Stream & IPTV Playlist Handlers (VLC "Open Network Stream")
  const handlePlayNetworkStream = async (rawUrl: string, customTitle?: string) => {
    const cleanUrl = rawUrl.trim();
    if (!cleanUrl) {
      setStreamModalError('Please enter a valid stream URL (HLS .m3u8, DASH .mpd, IPTV .m3u, FLV, TS, or MP4).');
      return;
    }
    if (!/^https?:\/\//i.test(cleanUrl)) {
      setStreamModalError('Stream URL must start with http:// or https://');
      return;
    }

    setStreamModalError('');
    setIsLoadingStreamUrl(true);

    try {
      // Check if URL is an IPTV .m3u channel playlist
      const lower = cleanUrl.toLowerCase();
      if (lower.endsWith('.m3u') || lower.includes('.m3u?')) {
        try {
          const resp = await fetch(cleanUrl);
          if (resp.ok) {
            const text = await resp.text();
            if (isIptvChannelPlaylist(text)) {
              const playlistCourse = parseM3uPlaylist(text, customTitle || 'IPTV Playlist');
              if (playlistCourse.flatLessons.length > 0) {
                setRecentStreams(saveRecentStream(cleanUrl, customTitle || playlistCourse.title));
                setCourseData(playlistCourse);
                setShowStreamModal(false);
                setStreamUrlInput('');
                setStreamTitleInput('');
                loadLesson(playlistCourse.flatLessons[0]);
                return;
              }
            }
          }
        } catch {
          // If CORS blocks fetching .m3u, fall through to direct playback attempt
        }
      }

      const streamCourse = createSingleStreamCourse(cleanUrl, customTitle);
      setRecentStreams(saveRecentStream(cleanUrl, customTitle));
      setCourseData(streamCourse);
      setShowStreamModal(false);
      setStreamUrlInput('');
      setStreamTitleInput('');
      if (streamCourse.flatLessons.length > 0) {
        loadLesson(streamCourse.flatLessons[0]);
      }
    } catch (err: any) {
      setStreamModalError(err?.message || 'Failed to open network stream.');
    } finally {
      setIsLoadingStreamUrl(false);
    }
  };

  const handleOpenM3uPlaylistFile = async (file: File) => {
    setStreamModalError('');
    try {
      const text = await file.text();
      if (isIptvChannelPlaylist(text)) {
        const playlistCourse = parseM3uPlaylist(text, file.name);
        if (playlistCourse.flatLessons.length > 0) {
          setCourseData(playlistCourse);
          setShowStreamModal(false);
          loadLesson(playlistCourse.flatLessons[0]);
          return;
        }
      }
      const urlMatch = text.match(/https?:\/\/[^\s"'<>]+/i);
      if (urlMatch) {
        await handlePlayNetworkStream(urlMatch[0], file.name.replace(/\.[^/.]+$/, ''));
      } else {
        setStreamModalError('No playable http(s):// stream URLs were found inside this playlist file.');
      }
    } catch (err: any) {
      setStreamModalError(err?.message || 'Could not read playlist file.');
    }
  };

  const renderNetworkStreamModal = () => {
    if (!showStreamModal) return null;
    return (
      <div
        className="modal-backdrop"
        onClick={() => setShowStreamModal(false)}
        style={{
          zIndex: 100
        }}
      >
        <div
          className="glass-panel modal-dialog"
          onClick={(e) => e.stopPropagation()}
          style={{
            maxWidth: '580px',
            padding: '24px',
            background: 'rgba(16, 17, 25, 0.97)',
            border: '1px solid rgba(6, 182, 212, 0.35)',
            boxShadow: '0 24px 60px rgba(0, 0, 0, 0.75)',
            display: 'flex',
            flexDirection: 'column',
            gap: '18px'
          }}
        >
          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid rgba(255,255,255,0.08)', paddingBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{
                width: '36px',
                height: '36px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, rgba(6, 182, 212, 0.25), rgba(59, 130, 246, 0.25))',
                border: '1px solid rgba(6, 182, 212, 0.4)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}>
                <Radio size={18} color="#22d3ee" />
              </div>
              <div>
                <h2 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#ffffff' }}>Open Network Stream</h2>
                <p style={{ fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
                  HLS (.m3u8) • MPEG-DASH (.mpd) • HTTP-FLV / TS • IPTV (.m3u) • Direct URL
                </p>
              </div>
            </div>
            <button
              onClick={() => setShowStreamModal(false)}
              style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: '6px' }}
            >
              <X size={18} />
            </button>
          </div>

          {/* Stream URL Input Form */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handlePlayNetworkStream(streamUrlInput, streamTitleInput);
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}
          >
            <div>
              <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '5px' }}>
                Network Stream URL
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <div style={{ position: 'relative', flex: 1 }}>
                  <Globe size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                  <input
                    type="url"
                    required
                    autoFocus
                    placeholder="https://example.com/live/master.m3u8 or manifest.mpd"
                    value={streamUrlInput}
                    onChange={(e) => setStreamUrlInput(e.target.value)}
                    style={{ width: '100%', paddingLeft: '36px', fontSize: '0.86rem' }}
                  />
                </div>
              </div>
            </div>

            <div className="stream-title-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '5px' }}>
                  Title (Optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. Live Lecture / Channel Name"
                  value={streamTitleInput}
                  onChange={(e) => setStreamTitleInput(e.target.value)}
                  style={{ width: '100%', fontSize: '0.84rem' }}
                />
              </div>
              <button
                type="submit"
                disabled={isLoadingStreamUrl}
                style={{
                  background: 'linear-gradient(135deg, #06b6d4 0%, #3b82f6 100%)',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '10px 20px',
                  fontSize: '0.86rem',
                  fontWeight: 600,
                  cursor: isLoadingStreamUrl ? 'wait' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '7px',
                  height: '42px',
                  whiteSpace: 'nowrap'
                }}
              >
                <Play size={15} fill="white" />
                {isLoadingStreamUrl ? 'Opening...' : 'Play Stream'}
              </button>
            </div>

            {streamModalError && (
              <div style={{
                padding: '8px 12px',
                borderRadius: '8px',
                background: 'rgba(239, 68, 68, 0.14)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                color: '#fca5a5',
                fontSize: '0.78rem'
              }}>
                {streamModalError}
              </div>
            )}
          </form>

          {/* Load Local M3U / IPTV Playlist */}
          <div className="stream-playlist-row" style={{ padding: '10px 12px', borderRadius: '10px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <ListVideo size={18} color="#818cf8" />
              <div>
                <div style={{ fontSize: '0.82rem', fontWeight: 600, color: '#ffffff' }}>Load IPTV / Channel Playlist</div>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>Open a local .m3u, .m3u8, or .strm playlist into the sidebar</div>
              </div>
            </div>
            <label style={{
              background: 'rgba(99, 102, 241, 0.16)',
              border: '1px solid rgba(99, 102, 241, 0.4)',
              color: '#c7d2fe',
              borderRadius: '8px',
              padding: '6px 12px',
              fontSize: '0.76rem',
              fontWeight: 600,
              cursor: 'pointer',
              whiteSpace: 'nowrap'
            }}>
              Browse .m3u
              <input
                type="file"
                accept=".m3u,.m3u8,.strm"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleOpenM3uPlaylistFile(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>

          {/* Demo Adaptive Streams */}
          <div>
            <div style={{ fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: '8px' }}>
              Instant Demo Adaptive Streams
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {DEMO_STREAMS.map((demo) => (
                <button
                  key={demo.url}
                  onClick={() => handlePlayNetworkStream(demo.url, demo.title)}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid rgba(255,255,255,0.08)',
                    borderRadius: '8px',
                    padding: '9px 12px',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    transition: 'all 0.15s'
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = 'rgba(6, 182, 212, 0.1)';
                    e.currentTarget.style.borderColor = 'rgba(6, 182, 212, 0.35)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'rgba(255,255,255,0.03)';
                    e.currentTarget.style.borderColor = 'rgba(255,255,255,0.08)';
                  }}
                >
                  <div>
                    <div style={{ fontSize: '0.82rem', fontWeight: 600, color: '#ffffff' }}>{demo.title}</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>{demo.description}</div>
                  </div>
                  <span style={{
                    fontSize: '0.68rem',
                    fontWeight: 600,
                    padding: '3px 8px',
                    borderRadius: '999px',
                    background: 'rgba(6, 182, 212, 0.16)',
                    color: '#67e8f9',
                    whiteSpace: 'nowrap'
                  }}>
                    {demo.badge}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Recent Streams History */}
          {recentStreams.length > 0 && (
            <div>
              <div style={{ fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: '8px' }}>
                Recent Streams
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', maxHeight: '150px', overflowY: 'auto' }}>
                {recentStreams.map((item) => (
                  <div
                    key={item.url}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      padding: '7px 10px',
                      borderRadius: '8px',
                      background: 'rgba(255,255,255,0.03)',
                      border: '1px solid rgba(255,255,255,0.06)'
                    }}
                  >
                    <button
                      onClick={() => handlePlayNetworkStream(item.url, item.title)}
                      style={{
                        flex: 1,
                        background: 'none',
                        border: 'none',
                        textAlign: 'left',
                        cursor: 'pointer',
                        overflow: 'hidden'
                      }}
                    >
                      <div style={{ fontSize: '0.8rem', fontWeight: 600, color: '#ffffff', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {item.title}
                      </div>
                      <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        [{item.protocol.toUpperCase()}] {item.url}
                      </div>
                    </button>
                    <button
                      onClick={() => setRecentStreams(removeRecentStream(item.url))}
                      title="Remove from recent streams"
                      style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: '4px' }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  // Render upload landing page if no course is loaded
  if (!courseData) {
    return (
      <div 
        className="landing-wrapper"
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        style={{
          background: dragOver ? 'rgba(99, 102, 241, 0.05)' : 'transparent',
          transition: 'background 0.2s'
        }}
      >
        <div 
          className="glass-panel landing-card"
          style={{
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '24px',
            animation: 'fadeIn 0.5s ease',
            border: dragOver ? '2px dashed var(--color-primary)' : '1px solid var(--border-color)',
            boxShadow: dragOver ? 'var(--shadow-neon)' : 'var(--shadow-lg)'
          }}
        >
          {/* Logo Icon */}
          <div style={{
            width: '72px',
            height: '72px',
            borderRadius: '20px',
            background: 'var(--gradient-accent)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: 'var(--shadow-neon)'
          }}>
            <GraduationCap size={36} color="white" />
          </div>

          <div style={{ width: '100%', minWidth: 0 }}>
            <h1 className="landing-title">
              Akhil Orbit Player <Sparkles size={20} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
            </h1>
            <p style={{ color: 'var(--text-secondary)', marginTop: '8px', fontSize: '0.95rem', lineHeight: '1.5', overflowWrap: 'anywhere' }}>
              Load, play, and organize course contents directly from your local folders. Fast, private, and fully offline.
            </p>
            <div style={{ marginTop: '12px' }}>
              <a 
                href="https://akhil-orbit-player.vercel.app/" 
                target="_blank" 
                rel="noopener noreferrer"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '0.8rem',
                  color: 'var(--color-primary)',
                  textDecoration: 'none',
                  background: 'rgba(99, 102, 241, 0.08)',
                  padding: '5px 12px',
                  borderRadius: '20px',
                  border: '1px solid rgba(99, 102, 241, 0.15)',
                  transition: 'all 0.2s ease',
                  fontWeight: 500
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'rgba(99, 102, 241, 0.15)';
                  e.currentTarget.style.borderColor = 'var(--color-primary)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'rgba(99, 102, 241, 0.08)';
                  e.currentTarget.style.borderColor = 'rgba(99, 102, 241, 0.15)';
                }}
              >
                <ExternalLink size={12} />
                akhil-orbit-player.vercel.app
              </a>
            </div>
          </div>

          {/* Directory Selectors */}
          <div className="landing-actions">
            <button
              onClick={handleSelectDirectory}
              style={{
                background: 'var(--gradient-accent)',
                color: 'white',
                border: 'none',
                padding: '14px 20px',
                borderRadius: '10px',
                fontWeight: 600,
                fontSize: '0.95rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                boxShadow: 'var(--shadow-sm)',
                transition: 'transform 0.15s ease'
              }}
              onMouseEnter={(e) => e.currentTarget.style.transform = 'translateY(-1px)'}
              onMouseLeave={(e) => e.currentTarget.style.transform = 'none'}
            >
              <FolderOpen size={18} />
              Select Course Folder
            </button>

            {/* Folder Upload Fallback Form */}
            <label
              style={{
                background: 'rgba(255,255,255,0.03)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-color)',
                padding: '14px 20px',
                borderRadius: '10px',
                fontWeight: 500,
                fontSize: '0.92rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                transition: 'all 0.2s'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'var(--border-highlight)';
                e.currentTarget.style.background = 'rgba(255,255,255,0.05)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'var(--border-color)';
                e.currentTarget.style.background = 'rgba(255,255,255,0.03)';
              }}
            >
              <UploadCloud size={18} />
              Upload Directory (Fallback)
              <input
                type="file"
                // @ts-ignore - webkitdirectory is custom attribute
                webkitdirectory=""
                directory=""
                multiple
                onChange={handleFileInputChange}
                style={{ display: 'none' }}
              />
            </label>

            {/* Open Single Video / Media File */}
            <label
              style={{
                background: 'rgba(255,255,255,0.03)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-color)',
                padding: '12px 20px',
                borderRadius: '10px',
                fontWeight: 500,
                fontSize: '0.9rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                transition: 'all 0.2s'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'var(--border-highlight)';
                e.currentTarget.style.background = 'rgba(255,255,255,0.05)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'var(--border-color)';
                e.currentTarget.style.background = 'rgba(255,255,255,0.03)';
              }}
            >
              <Play size={16} style={{ color: '#818cf8' }} />
              Open Single Video / Media File
              <input
                type="file"
                accept="video/*,audio/*,.mkv,.mp4,.avi,.wmv,.flv,.ts,.m2ts,.mov,.webm,.m4v,.vob,.mpg,.mpeg,.3gp,.mp3,.flac,.wma,.ac3,.eac3,.dts,.ogg,.opus"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    const fakeFileList = e.target.files!;
                    const data = parseFileList(fakeFileList);
                    setCourseData(data);
                    if (data.flatLessons.length > 0) {
                      loadLesson(data.flatLessons[0]);
                    }
                  }
                  e.target.value = '';
                }}
                style={{ display: 'none' }}
              />
            </label>

            {/* Open Encrypted .orbit File */}
            <label
              style={{
                background: 'linear-gradient(135deg, rgba(99, 102, 241, 0.12) 0%, rgba(139, 92, 246, 0.12) 100%)',
                color: 'white',
                border: '1px solid rgba(139, 92, 246, 0.4)',
                padding: '14px 20px',
                borderRadius: '10px',
                fontWeight: 600,
                fontSize: '0.92rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                boxShadow: '0 0 15px rgba(139, 92, 246, 0.15)',
                transition: 'all 0.2s ease'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'var(--color-primary)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.4)';
                e.currentTarget.style.transform = 'none';
              }}
            >
              <Lock size={18} style={{ color: '#a78bfa' }} />
              Open Encrypted Course (.orbit)
              <input
                type="file"
                accept=".orbit"
                onChange={(e) => {
                  if (e.target.files && e.target.files[0]) {
                    handleOpenEncryptedFile(e.target.files[0]);
                  }
                }}
                style={{ display: 'none' }}
              />
            </label>

            {/* Open Network Stream (HLS / MPEG-DASH / IPTV / Direct URL) */}
            <button
              onClick={() => {
                setStreamModalError('');
                setShowStreamModal(true);
              }}
              style={{
                background: 'linear-gradient(135deg, rgba(6, 182, 212, 0.12) 0%, rgba(59, 130, 246, 0.12) 100%)',
                color: 'white',
                border: '1px solid rgba(6, 182, 212, 0.4)',
                padding: '14px 20px',
                borderRadius: '10px',
                fontWeight: 600,
                fontSize: '0.92rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                boxShadow: '0 0 15px rgba(6, 182, 212, 0.15)',
                transition: 'all 0.2s ease'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = '#22d3ee';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(6, 182, 212, 0.4)';
                e.currentTarget.style.transform = 'none';
              }}
            >
              <Radio size={18} style={{ color: '#22d3ee' }} />
              Open Network Stream (HLS / DASH / IPTV)
            </button>

            {/* Record Screencast (Screen / Window / Tab + Mic & System Audio) */}
            <button
              onClick={() => setShowScreencastModal(true)}
              style={{
                background: 'linear-gradient(135deg, rgba(244, 63, 94, 0.12) 0%, rgba(168, 85, 247, 0.12) 100%)',
                color: 'white',
                border: '1px solid rgba(244, 63, 94, 0.4)',
                padding: '14px 20px',
                borderRadius: '10px',
                fontWeight: 600,
                fontSize: '0.92rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                boxShadow: '0 0 15px rgba(244, 63, 94, 0.14)',
                transition: 'all 0.2s ease'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = '#fb7185';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(244, 63, 94, 0.4)';
                e.currentTarget.style.transform = 'none';
              }}
            >
              <Monitor size={18} style={{ color: '#fb7185' }} />
              Record Screencast (Screen / Window / Tab)
            </button>
          </div>

          <div style={{
            fontSize: '0.8rem',
            color: 'var(--text-muted)',
            lineHeight: '1.4',
            borderTop: '1px solid var(--border-color)',
            paddingTop: '16px',
            width: '100%'
          }}>
            Drag and drop a folder or <strong>.orbit</strong> file here to load instantly.<br />
            Supported: Live & VOD Streams (HLS .m3u8, DASH .mpd, IPTV .m3u), Screencasting & Cast to TV, MKV/AVI/MP4 (E-AC-3, DTS, HEVC), .orbit, PDFs & Code.
          </div>
        </div>

        {/* Open Source Footer */}
        <footer style={{
          marginTop: '20px',
          paddingBottom: '8px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexWrap: 'wrap',
          gap: '8px',
          width: '100%',
          maxWidth: '560px'
        }}>
          <a
            href="https://github.com/Akhil-Binu/Akhil-Orbit-Player"
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              padding: '7px 14px',
              borderRadius: '999px',
              background: 'rgba(255, 255, 255, 0.04)',
              border: '1px solid var(--border-color)',
              color: 'var(--text-secondary)',
              textDecoration: 'none',
              fontSize: '0.78rem',
              fontWeight: 500,
              transition: 'all 0.2s ease'
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'rgba(99, 102, 241, 0.12)';
              e.currentTarget.style.borderColor = 'rgba(99, 102, 241, 0.45)';
              e.currentTarget.style.color = '#ffffff';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'rgba(255, 255, 255, 0.04)';
              e.currentTarget.style.borderColor = 'var(--border-color)';
              e.currentTarget.style.color = 'var(--text-secondary)';
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style={{ flexShrink: 0 }}>
              <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
            </svg>
            <span style={{
              fontSize: '0.68rem',
              fontWeight: 700,
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
              padding: '2px 7px',
              borderRadius: '999px',
              background: 'rgba(16, 185, 129, 0.16)',
              border: '1px solid rgba(16, 185, 129, 0.4)',
              color: '#34d399'
            }}>
              Open Source
            </span>
            <span>Akhil-Binu/Akhil-Orbit-Player</span>
            <ExternalLink size={12} style={{ opacity: 0.75, flexShrink: 0 }} />
          </a>
        </footer>
        {renderCryptoOverlays()}
        {renderNetworkStreamModal()}
        {showScreencastModal && (
          <Suspense fallback={null}>
            <ScreencastModal
              isOpen={showScreencastModal}
              onClose={() => setShowScreencastModal(false)}
              onPlayRecordedFile={handlePlayRecordedScreencast}
            />
          </Suspense>
        )}
      </div>
    );
  }

  // Render course main dashboard player interface
  return (
    <div className="app-shell">
      {/* Mobile/Tablet Drawer Backdrop */}
      {(isSidebarOpen || (currentLesson && isRightPanelOpen)) && (
        <div
          className="app-drawer-backdrop"
          onClick={() => {
            setIsSidebarOpen(false);
            setIsRightPanelOpen(false);
          }}
        />
      )}

      {/* Sidebar Panel */}
      {isSidebarOpen && (
        <div className="glass-panel app-sidebar-drawer">
          {/* Header Action buttons */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', gap: '8px' }}>
            <button
              onClick={handleCloseCourse}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--text-secondary)',
                fontSize: '0.85rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                fontWeight: 500
              }}
            >
              <ChevronLeft size={16} />
              All Courses
            </button>

            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              {/* Export Encrypted .orbit Button */}
              <button
                onClick={handleExportEncryptedCourse}
                title="Export this course as an encrypted .orbit container (Can only be opened in Orbit Player)"
                style={{
                  background: 'rgba(139, 92, 246, 0.12)',
                  border: '1px solid rgba(139, 92, 246, 0.35)',
                  color: '#c4b5fd',
                  borderRadius: '6px',
                  padding: '4px 9px',
                  fontSize: '0.74rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  transition: 'all 0.15s ease'
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'rgba(139, 92, 246, 0.25)';
                  e.currentTarget.style.color = 'white';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'rgba(139, 92, 246, 0.12)';
                  e.currentTarget.style.color = '#c4b5fd';
                }}
              >
                <Lock size={12} />
                <span>Export .orbit</span>
              </button>

              {/* Mobile/Tablet Close Drawer Button */}
              <button
                className="app-drawer-close-btn"
                onClick={() => setIsSidebarOpen(false)}
                title="Close Sidebar"
                style={{
                  background: 'rgba(255,255,255,0.06)',
                  border: '1px solid var(--border-color)',
                  color: 'var(--text-secondary)',
                  borderRadius: '6px',
                  padding: '5px',
                  cursor: 'pointer'
                }}
              >
                <X size={15} />
              </button>
            </div>
          </div>

          <Suspense fallback={<LazyLoaderFallback label="Loading curriculum..." />}>
            <Sidebar
              courseData={courseData}
              currentLesson={currentLesson}
              onSelectLesson={(lesson) => {
                loadLesson(lesson);
                if (typeof window !== 'undefined' && window.innerWidth <= 1180) {
                  setIsSidebarOpen(false);
                }
              }}
              completedLessons={completedLessons}
              onToggleCompleted={handleToggleCompleted}
            />
          </Suspense>
        </div>
      )}

      {/* Main Core Viewer Section */}
      <div className="app-main-stage">
        {/* Top bar controls */}
        <div className="app-topbar">
          {/* Left cluster: Sidebar toggle + Brand chip + Progress pill */}
          <div className="app-topbar-left">
            <button
              onClick={() => {
                setIsSidebarOpen(prev => {
                  const next = !prev;
                  if (next && typeof window !== 'undefined' && window.innerWidth <= 1180) {
                    setIsRightPanelOpen(false);
                  }
                  return next;
                });
              }}
              title={isSidebarOpen ? "Collapse Course Sidebar ([)" : "Expand Course Sidebar ([)"}
              style={{
                background: 'rgba(255, 255, 255, 0.05)',
                border: '1px solid rgba(255, 255, 255, 0.09)',
                color: 'var(--text-primary)',
                borderRadius: '9px',
                width: '34px',
                height: '34px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                flexShrink: 0,
                transition: 'all var(--transition-fast)'
              }}
            >
              {isSidebarOpen ? <ChevronLeft size={17} /> : <ChevronRight size={17} />}
            </button>

            <button
              className="app-topbar-brand"
              onClick={handleCloseCourse}
              title="Back to Home / All Courses"
            >
              <span style={{
                width: '24px',
                height: '24px',
                borderRadius: '7px',
                background: 'var(--gradient-accent)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 0 12px rgba(99, 102, 241, 0.35)'
              }}>
                <GraduationCap size={14} color="#ffffff" />
              </span>
              <span className="app-topbar-brand-text">Orbit Player</span>
            </button>
          </div>

          {/* Course Progress Bar (inline on desktop, neat full-width row on mobile) */}
          {courseData && (
            <div className="app-topbar-progress">
              <span style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', whiteSpace: 'nowrap', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                <span className="app-topbar-label-desktop" style={{ fontWeight: 500 }}>Progress </span>
                <span style={{ color: '#e4e4e7' }}>{percentComplete}%</span>
              </span>
              <div style={{
                flex: 1,
                height: '6px',
                background: 'rgba(255, 255, 255, 0.08)',
                borderRadius: '999px',
                overflow: 'hidden'
              }}>
                <div style={{
                  width: `${percentComplete}%`,
                  height: '100%',
                  background: 'var(--gradient-accent)',
                  borderRadius: '999px',
                  boxShadow: '0 0 10px rgba(99, 102, 241, 0.5)',
                  transition: 'width 0.4s ease'
                }} />
              </div>
            </div>
          )}

          {/* Navigation & Action Controls */}
          {currentLesson && (
            <div className="app-topbar-actions">
              {/* Segmented Prev / Next Pill */}
              <div className="app-topbar-segmented">
                <button
                  className="app-topbar-btn"
                  disabled={isFirstLesson()}
                  onClick={() => handleNavigateLesson('prev')}
                  title="Previous Lesson"
                  style={{
                    background: 'transparent',
                    border: 'none',
                    borderRadius: 0,
                    color: isFirstLesson() ? 'var(--text-muted)' : 'var(--text-primary)',
                    padding: '0 11px',
                    fontSize: '0.8rem',
                    fontWeight: 500,
                    cursor: isFirstLesson() ? 'default' : 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    opacity: isFirstLesson() ? 0.4 : 1
                  }}
                >
                  <ChevronLeft size={14} />
                  <span className="app-topbar-label">Prev</span>
                </button>
                <div style={{ width: '1px', height: '16px', background: 'rgba(255, 255, 255, 0.1)' }} />
                <button
                  className="app-topbar-btn"
                  disabled={isLastLesson()}
                  onClick={() => handleNavigateLesson('next')}
                  title="Next Lesson"
                  style={{
                    background: 'transparent',
                    border: 'none',
                    borderRadius: 0,
                    color: isLastLesson() ? 'var(--text-muted)' : 'var(--text-primary)',
                    padding: '0 11px',
                    fontSize: '0.8rem',
                    fontWeight: 500,
                    cursor: isLastLesson() ? 'default' : 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    opacity: isLastLesson() ? 0.4 : 1
                  }}
                >
                  <span className="app-topbar-label">Next</span>
                  <ChevronRight size={14} />
                </button>
              </div>

              {/* Mark as Completed Button */}
              <button
                className="app-topbar-btn"
                onClick={() => handleToggleCompleted(currentLesson.path)}
                title={completedLessons[currentLesson.path] ? "Mark as Incomplete" : "Mark as Completed"}
                style={{
                  background: completedLessons[currentLesson.path] 
                    ? 'rgba(16, 185, 129, 0.16)' 
                    : 'rgba(255, 255, 255, 0.04)',
                  border: completedLessons[currentLesson.path] 
                    ? '1px solid rgba(16, 185, 129, 0.45)' 
                    : '1px solid rgba(255, 255, 255, 0.09)',
                  color: completedLessons[currentLesson.path] ? '#34d399' : '#d4d4d8',
                  padding: '0 12px',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: completedLessons[currentLesson.path] ? '0 0 12px rgba(16, 185, 129, 0.16)' : 'none'
                }}
              >
                <CheckCircle2 size={14} style={{ color: completedLessons[currentLesson.path] ? '#10b981' : 'currentColor' }} />
                <span className="app-topbar-label">{completedLessons[currentLesson.path] ? 'Completed' : 'Complete'}</span>
              </button>

              <div className="app-topbar-divider" />

              {/* Open Network Stream Quick Trigger */}
              <button
                className="app-topbar-btn"
                onClick={() => {
                  setStreamModalError('');
                  setShowStreamModal(true);
                }}
                title="Open Network Stream (HLS / DASH / IPTV URL)"
                style={{
                  background: 'rgba(6, 182, 212, 0.12)',
                  border: '1px solid rgba(6, 182, 212, 0.35)',
                  color: '#67e8f9',
                  padding: '0 11px',
                  fontSize: '0.79rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <Radio size={14} />
                <span className="app-topbar-label">Stream</span>
              </button>

              {/* Record Screencast Quick Trigger */}
              <button
                className="app-topbar-btn"
                onClick={() => setShowScreencastModal(true)}
                title="Record Screencast (Screen / Window / Tab with System Audio & Mic)"
                style={{
                  background: 'rgba(244, 63, 94, 0.12)',
                  border: '1px solid rgba(244, 63, 94, 0.35)',
                  color: '#fda4af',
                  padding: '0 11px',
                  fontSize: '0.79rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <Monitor size={14} />
                <span className="app-topbar-label">Screencast</span>
              </button>

              {/* Auto-Pause on Tab Switch / Window Blur Toggle */}
              {currentLesson.type === 'video' && (
                <button
                  type="button"
                  className="app-topbar-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const next = !autoPauseOnBlur;
                    setAutoPauseOnBlur(next);
                    showToast(
                      next
                        ? 'Auto-Pause ON — video will pause on tab/window switch'
                        : 'Auto-Pause OFF — video will keep playing in background'
                    );
                  }}
                  aria-pressed={autoPauseOnBlur}
                  title={
                    autoPauseOnBlur
                      ? 'Auto-pause on tab/window switch: ON (click to turn off)'
                      : 'Auto-pause on tab/window switch: OFF (click to turn on)'
                  }
                  style={{
                    background: autoPauseOnBlur ? 'rgba(245, 158, 11, 0.18)' : 'rgba(255, 255, 255, 0.04)',
                    border: autoPauseOnBlur ? '1px solid rgba(245, 158, 11, 0.55)' : '1px solid rgba(255, 255, 255, 0.12)',
                    color: autoPauseOnBlur ? '#fcd34d' : '#a1a1aa',
                    padding: '0 11px',
                    fontSize: '0.79rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    userSelect: 'none'
                  }}
                >
                  <MonitorPause size={14} style={{ pointerEvents: 'none', flexShrink: 0 }} />
                  <span className="app-topbar-label" style={{ pointerEvents: 'none' }}>Auto-Pause</span>
                  <span style={{
                    fontSize: '0.66rem',
                    fontWeight: 700,
                    lineHeight: 1.2,
                    padding: '2px 6px',
                    borderRadius: '5px',
                    background: autoPauseOnBlur ? 'rgba(245, 158, 11, 0.3)' : 'rgba(255, 255, 255, 0.1)',
                    color: autoPauseOnBlur ? '#fef3c7' : '#d4d4d8',
                    letterSpacing: '0.03em',
                    pointerEvents: 'none'
                  }}>
                    {autoPauseOnBlur ? 'ON' : 'OFF'}
                  </span>
                </button>
              )}

              {/* Turn off/on Notes & Bookmarks Button */}
              <button
                className="app-topbar-btn"
                onClick={() => {
                  setIsRightPanelOpen(prev => {
                    const next = !prev;
                    if (next && typeof window !== 'undefined' && window.innerWidth <= 1180) {
                      setIsSidebarOpen(false);
                    }
                    return next;
                  });
                }}
                title={isRightPanelOpen ? "Turn off Notes & Bookmarks section (])" : "Turn on Notes & Bookmarks section (])"}
                style={{
                  background: isRightPanelOpen ? 'rgba(99, 102, 241, 0.18)' : 'rgba(255, 255, 255, 0.04)',
                  border: isRightPanelOpen ? '1px solid rgba(99, 102, 241, 0.45)' : '1px solid rgba(255, 255, 255, 0.09)',
                  color: isRightPanelOpen ? '#a5b4fc' : '#d4d4d8',
                  padding: '0 11px',
                  fontSize: '0.79rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                {isRightPanelOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
                <span className="app-topbar-label">Notes</span>
              </button>
            </div>
          )}
        </div>

        {/* Content Box */}
        <div className="app-content-box">
          {renderContent()}
        </div>
      </div>

      {/* Right Interaction Panel (Notes & Bookmarks) */}
      {currentLesson && isRightPanelOpen && (
        <div className="glass-panel app-right-drawer">
          {/* Panel Selector tabs + Close button */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            marginBottom: '16px',
            borderBottom: '1px solid var(--border-color)',
            paddingBottom: '12px'
          }}>
            <div style={{ display: 'flex', gap: '8px', flex: 1 }}>
              <button
                onClick={() => setRightPanelTab('notes')}
                style={{
                  flex: 1,
                  background: rightPanelTab === 'notes' ? 'var(--bg-active)' : 'transparent',
                  border: rightPanelTab === 'notes' ? '1px solid var(--border-highlight)' : '1px solid transparent',
                  color: rightPanelTab === 'notes' ? 'var(--color-primary)' : 'var(--text-secondary)',
                  borderRadius: '8px',
                  padding: '8px',
                  fontSize: '0.85rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  transition: 'all var(--transition-fast)'
                }}
              >
                <FileText size={14} />
                Notes
              </button>
              
              {currentLesson.type === 'video' && (
                <button
                  onClick={() => setRightPanelTab('bookmarks')}
                  style={{
                    flex: 1,
                    background: rightPanelTab === 'bookmarks' ? 'var(--bg-active)' : 'transparent',
                    border: rightPanelTab === 'bookmarks' ? '1px solid var(--border-highlight)' : '1px solid transparent',
                    color: rightPanelTab === 'bookmarks' ? 'var(--color-primary)' : 'var(--text-secondary)',
                    borderRadius: '8px',
                    padding: '8px',
                    fontSize: '0.85rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    transition: 'all var(--transition-fast)'
                  }}
                >
                  <Bookmark size={14} />
                  Bookmarks
                </button>
              )}
            </div>

            {/* Turn off / close button */}
            <button
              onClick={() => setIsRightPanelOpen(false)}
              title="Turn off Notes & Bookmarks (])"
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--text-muted)',
                borderRadius: '6px',
                padding: '6px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all var(--transition-fast)'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = 'var(--text-primary)';
                e.currentTarget.style.background = 'rgba(255, 255, 255, 0.05)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = 'var(--text-muted)';
                e.currentTarget.style.background = 'transparent';
              }}
            >
              <PanelRightClose size={16} />
            </button>
          </div>

          {/* Panel active slot */}
          <div style={{ flex: 1, height: '0px' }}>
            <Suspense fallback={<LazyLoaderFallback label="Loading panel..." />}>
              {rightPanelTab === 'notes' || currentLesson.type !== 'video' ? (
                <NotesPanel 
                  courseId={courseData.title}
                  lessonPath={currentLesson.path}
                />
              ) : (
                <BookmarksPanel
                  bookmarks={bookmarks}
                  currentTime={videoCurrentTime}
                  onAddBookmark={handleAddBookmark}
                  onDeleteBookmark={handleDeleteBookmark}
                  onSeek={handleSeek}
                />
              )}
            </Suspense>
          </div>
        </div>
      )}
      {renderCryptoOverlays()}
      {renderNetworkStreamModal()}
      {showScreencastModal && (
        <Suspense fallback={null}>
          <ScreencastModal
            isOpen={showScreencastModal}
            onClose={() => setShowScreencastModal(false)}
            onPlayRecordedFile={handlePlayRecordedScreencast}
          />
        </Suspense>
      )}
    </div>
  );
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function convertVttToHtml(rawSubtitleText: string, fileName: string): string {
  const vttText = convertSubtitleToVtt(rawSubtitleText, fileName);
  const cues = parseVttToCues(vttText);
  const safeFileName = escapeHtml(fileName);
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Transcript: ${safeFileName}</title>
  <style>
    body {
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background-color: #09090b;
      color: #e4e4e7;
      padding: 32px;
      margin: 0;
      line-height: 1.6;
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      color: #ffffff;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      padding-bottom: 12px;
      margin-top: 0;
      margin-bottom: 24px;
    }
    .cue {
      display: flex;
      gap: 16px;
      margin-bottom: 16px;
      align-items: flex-start;
    }
    .timestamp {
      font-family: monospace;
      color: #6366f1;
      background: rgba(99, 102, 241, 0.1);
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 0.82rem;
      font-weight: 600;
      flex-shrink: 0;
    }
    .text {
      margin: 0;
      font-size: 0.92rem;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <h1>Transcript: ${safeFileName}</h1>
  ${cues.length === 0 ? '<p style="color: #71717a; font-style: italic;">No speech cues detected in subtitle file.</p>' : ''}
  ${cues.map(cue => {
    const cleanText = cue.text.replace(/<\/?(?:i|b|u)>/gi, '');
    const ts = formatVttTimestamp(cue.startTime).split('.')[0];
    return '<div class="cue"><span class="timestamp">' + escapeHtml(ts) + '</span><p class="text">' + escapeHtml(cleanText) + '</p></div>';
  }).join('')}
</body>
</html>
  `.trim();
}

function parseUrlContent(content: string): string {
  const match = content.match(/URL\s*=\s*(https?:\/\/[^\s\r\n]+)/i);
  const candidate = match ? match[1] : (content.match(/(https?:\/\/[^\s\r\n]+)/i)?.[1] || '');
  return isSafeHttpUrl(candidate) ? candidate : '';
}
