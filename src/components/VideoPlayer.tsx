import React, { useRef, useState, useEffect, useMemo, useCallback } from 'react';
import { 
  Play, Pause, Volume2, VolumeX, Maximize, Minimize, 
  Settings, Bookmark, RotateCcw, ChevronLeft, ChevronRight, ChevronDown, Minus, Plus,
  Headphones, Check, Upload, CheckCircle2, Cpu, Info, X, RefreshCw, AlertTriangle, Radio, Sliders,
  Cast, PictureInPicture2, MonitorUp, Tv
} from 'lucide-react';
import type Hls from 'hls.js';
import type * as dashjs from 'dashjs';
import type mpegts from 'mpegts.js';
import { detectStreamProtocol } from '../utils/streamUtils';
import {
  promptWirelessCast,
  toggleVideoPiP,
  openSecondScreenCastWindow,
  updateSecondScreenSubtitle
} from '../utils/screencast';
import {
  extractMp4AudioTrack,
  extractMp4SubtitleTrack,
  inspectMediaContainer,
  convertSubtitleToVtt,
  decodeSubtitleFile,
  parseVttToCues,
  resolveLanguageName,
  type MediaContainerInfo,
  type DetectedSubtitleTrack,
  type PlaybackEngineType,
  type ParsedSubtitleCue
} from '../utils/mediaMetadata';
import { deriveSubtitleMetadata } from '../utils/fileSystem';
import {
  StreamingMkvSubtitleExtractor,
  cuesToWebVtt,
  type StreamingSubtitleProgress
} from '../utils/embeddedSubtitles';
import {
  extractUniversalAudioTrack,
  extractUniversalSubtitleTrack,
  remuxOrTranscodeVideo,
  cancelActiveCodecJob,
  prewarmFFmpegCore,
  canStreamCopyAudioCodec,
  StreamingAudioBridge,
  isStreamingAudioBridgeSupported,
  type CodecJobProgress,
  type RemuxTranscodeMode,
  type StreamingAudioStatus
} from '../utils/codecEngine';

export interface SubtitleTrackUrl {
  id?: string;
  label: string;
  srclang: string;
  url: string;
  vttText?: string;
  isCustom?: boolean;
  sourceType?: 'companion' | 'custom' | 'embedded' | 'embedded-extracted' | 'hls' | 'dash' | 'native';
  streamTrackIndex?: number;
  embeddedId?: string;
  embeddedTrack?: DetectedSubtitleTrack;
}

type SubtitleFontSize = 'sm' | 'md' | 'lg' | 'xl';

/**
 * Safely renders subtitle cue text with basic inline formatting (<i>, <b>, <u>) and line breaks
 * without using dangerouslySetInnerHTML.
 */
function renderFormattedSubtitleText(raw: string): React.ReactNode {
  const tokenRe = /(<\/?(?:i|b|u)>|\n)/gi;
  const parts = raw.split(tokenRe);
  const stack: Array<'i' | 'b' | 'u'> = [];
  const nodes: React.ReactNode[] = [];

  parts.forEach((part, idx) => {
    if (!part) return;
    if (part === '\n') {
      nodes.push(<br key={`br_${idx}`} />);
      return;
    }
    const lower = part.toLowerCase();
    if (lower === '<i>' || lower === '<b>' || lower === '<u>') {
      const tag = lower.charAt(1) as 'i' | 'b' | 'u';
      if (!stack.includes(tag)) stack.push(tag);
      return;
    }
    if (lower === '</i>' || lower === '</b>' || lower === '</u>') {
      const tag = lower.charAt(2) as 'i' | 'b' | 'u';
      const pos = stack.lastIndexOf(tag);
      if (pos !== -1) stack.splice(pos, 1);
      return;
    }

    let node: React.ReactNode = part;
    if (stack.includes('u')) node = <u>{node}</u>;
    if (stack.includes('i')) node = <em>{node}</em>;
    if (stack.includes('b')) node = <strong>{node}</strong>;
    nodes.push(<React.Fragment key={`t_${idx}`}>{node}</React.Fragment>);
  });

  return nodes;
}

export interface AudioTrackOption {
  id: string;
  label: string;
  language?: string;
  languageCode?: string;
  url?: string;
  isInternal?: boolean;
  internalIndex?: number;
  isCustom?: boolean;
  isEmbedded?: boolean;
  embeddedIndex?: number;
  trackId?: number;
  codec?: string;
  channels?: number;
}

export interface VideoBookmark {
  id: string;
  timestamp: number;
  note: string;
  createdAt: number;
}

interface VideoPlayerProps {
  videoSrc: string;
  fileObj?: File | null;
  subtitles?: SubtitleTrackUrl[];
  audioTracks?: AudioTrackOption[];
  lessonName: string;
  lessonPath: string;
  courseId: string;
  onVideoEnded: () => void;
  onTimeUpdate: (time: number) => void;
  onAddBookmark: (timestamp: number, note: string) => void;
  bookmarks?: VideoBookmark[];
  hasNextLesson?: boolean;
  autoPauseOnBlur?: boolean;
  onVideoCompleted?: () => void;
  isLessonCompleted?: boolean;
  onToggleCompleted?: () => void;
}

const SkipBack10Icon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
    <path d="M3 3v5h5" />
    <text x="12" y="15" fontSize="7" fontWeight="bold" fontFamily="sans-serif" textAnchor="middle" fill="currentColor" stroke="none">10</text>
  </svg>
);

const SkipForward10Icon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12a9 9 0 1 1-9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
    <text x="12" y="15" fontSize="7" fontWeight="bold" fontFamily="sans-serif" textAnchor="middle" fill="currentColor" stroke="none">10</text>
  </svg>
);

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  videoSrc,
  fileObj,
  subtitles,
  audioTracks,
  lessonName,
  lessonPath,
  courseId,
  onVideoEnded,
  onTimeUpdate,
  onAddBookmark,
  bookmarks,
  hasNextLesson = false,
  autoPauseOnBlur = true,
  onVideoCompleted,
  isLessonCompleted = false,
  onToggleCompleted
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // YouTube-Style Hover Preview & Scrubber Refs & State
  const previewVideoRef = useRef<HTMLVideoElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const [isHoveringTimeline, setIsHoveringTimeline] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isPreciseSeeking, setIsPreciseSeeking] = useState(false);
  const [hoverTime, setHoverTime] = useState(0);
  const [hoverX, setHoverX] = useState(0);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const isPreviewSeekingRef = useRef(false);
  const pendingPreviewTimeRef = useRef<number | null>(null);
  const seekWatchdogTimerRef = useRef<any>(null);
  const loadingIndicatorTimerRef = useRef<any>(null);
  const seekDebounceTimerRef = useRef<any>(null);
  const lastRequestedTimeRef = useRef<number>(-1);
  const frameCacheRef = useRef<Map<number, ImageData>>(new Map());

  const wasPlayingBeforeScrubRef = useRef(false);
  const dragStartYRef = useRef(0);
  const dragStartXRef = useRef(0);
  const dragStartTimeRef = useRef(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeState, setCurrentTimeState] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showRemainingTime, setShowRemainingTime] = useState<boolean>(() => {
    try {
      return localStorage.getItem('orbit_show_remaining_time') === 'true';
    } catch {
      return false;
    }
  });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [isSubtitlesOn, setIsSubtitlesOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem('orbit_captions_enabled') === 'true';
    } catch {
      return false;
    }
  });
  const [selectedSubtitleIndex, setSelectedSubtitleIndex] = useState(0);
  const [customSubtitles, setCustomSubtitles] = useState<SubtitleTrackUrl[]>([]);
  const [streamSubtitleTracks, setStreamSubtitleTracks] = useState<SubtitleTrackUrl[]>([]);
  const [showSubtitleMenu, setShowSubtitleMenu] = useState(false);
  const [subtitleFontSize, setSubtitleFontSize] = useState<SubtitleFontSize>(() => {
    try {
      const saved = localStorage.getItem('orbit_subtitle_size');
      if (saved === 'sm' || saved === 'md' || saved === 'lg' || saved === 'xl') return saved;
    } catch {
      // ignore
    }
    return 'md';
  });
  const [subtitleSyncOffset, setSubtitleSyncOffset] = useState(0);
  const [activeSubtitleLines, setActiveSubtitleLines] = useState<string[]>([]);
  const [subtitleExtractProgress, setSubtitleExtractProgress] = useState<CodecJobProgress | null>(null);
  const [streamingSubProgress, setStreamingSubProgress] = useState<StreamingSubtitleProgress | null>(null);
  const [embeddedVttUrls, setEmbeddedVttUrls] = useState<Record<string, string>>({});
  const [subtitleCuesVersion, setSubtitleCuesVersion] = useState(0);
  const subtitleFileInputRef = useRef<HTMLInputElement>(null);
  const customSubtitleBlobUrlsRef = useRef<Set<string>>(new Set());
  const ownedAudioBlobUrlsRef = useRef<Set<string>>(new Set());
  const parsedCuesCacheRef = useRef<Map<string, ParsedSubtitleCue[]>>(new Map());
  const activeParsedCuesRef = useRef<ParsedSubtitleCue[]>([]);
  const lastRenderedCueTextsRef = useRef<string[]>([]);
  const mkvSubExtractorRef = useRef<StreamingMkvSubtitleExtractor | null>(null);
  const mkvCuesByTrackRef = useRef<Map<number, ParsedSubtitleCue[]>>(new Map());
  const mkvExtractionCompleteRef = useRef<boolean>(false);
  const activeEmbeddedTrackIdRef = useRef<number | null>(null);
  const ffmpegSubFallbackAttemptedRef = useRef<Set<string>>(new Set());
  const subtitleSyncOffsetRef = useRef(0);
  const isSubtitlesOnRef = useRef(isSubtitlesOn);
  const readActiveStreamCuesRef = useRef<() => void>(() => {});
  const trackElementsRef = useRef<Map<string, HTMLTrackElement>>(new Map());
  const toggleSubtitlesRef = useRef<() => void>(() => {});
  const resumeNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [resumeNotice, setResumeNotice] = useState('');
  const [isCompleted, setIsCompleted] = useState(false);
  const [countdown, setCountdown] = useState(8);
  const [isCountdownActive, setIsCountdownActive] = useState(false);

  // Audio track states
  const [selectedAudioTrackId, setSelectedAudioTrackId] = useState<string>('default');
  const [internalAudioTracks, setInternalAudioTracks] = useState<AudioTrackOption[]>([]);
  const [customAudioTracks, setCustomAudioTracks] = useState<AudioTrackOption[]>([]);
  const [detectedTracks, setDetectedTracks] = useState<AudioTrackOption[]>([]);
  const [isScanningTracks, setIsScanningTracks] = useState(false);
  const [showAudioMenu, setShowAudioMenu] = useState(false);
  const [audioSyncOffset, setAudioSyncOffset] = useState(0);
  const [isExtractingAudio, setIsExtractingAudio] = useState(false);
  const [extractedBlobUrls, setExtractedBlobUrls] = useState<Record<string, string>>({});

  // Universal VLC-Grade Codec Engine States
  const [mediaInfo, setMediaInfo] = useState<MediaContainerInfo | null>(null);
  const [activeEngine, setActiveEngine] = useState<PlaybackEngineType>('native');
  const [transcodedVideoUrl, setTranscodedVideoUrl] = useState<string | null>(null);
  const [codecJobProgress, setCodecJobProgress] = useState<CodecJobProgress | null>(null);
  const [audioBridgeProgress, setAudioBridgeProgress] = useState<CodecJobProgress | null>(null);
  const [streamingAudioStatus, setStreamingAudioStatus] = useState<StreamingAudioStatus | null>(null);
  const [streamingAudioTrackKey, setStreamingAudioTrackKey] = useState<string | null>(null);
  const [streamingAudioUrl, setStreamingAudioUrl] = useState<string | null>(null);
  const [codecError, setCodecError] = useState<string | null>(null);
  const [showCodecInfoModal, setShowCodecInfoModal] = useState(false);
  const [embeddedSubtitles, setEmbeddedSubtitles] = useState<DetectedSubtitleTrack[]>([]);
  const [isExtractingSubtitle, setIsExtractingSubtitle] = useState(false);
  const mpegtsPlayerRef = useRef<mpegts.Player | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const dashPlayerRef = useRef<dashjs.MediaPlayerClass | null>(null);
  const streamingAudioBridgeRef = useRef<StreamingAudioBridge | null>(null);
  const lastAudioBridgeParamsRef = useRef<{ file: File; streamIndex: number; codecHint?: string; trackKey: string } | null>(null);
  const audioBridgeAutoRetryRef = useRef<number>(0);
  const runUniversalAudioBridgeRef = useRef<
    ((targetFile: File, streamIndex: number, codecHint: string | undefined, sessionId: number, trackKey?: string) => Promise<void>) | null
  >(null);
  const activeLessonSessionRef = useRef<number>(0);
  const audioBridgeSessionRef = useRef<number>(0);
  const audioSwitchSeqRef = useRef<number>(0);
  const activeAudioSourceMetaRef = useRef<{
    trackId: string;
    streamIndex: number;
    codec?: string;
    isEmbedded?: boolean;
    isStreamingBridge: boolean;
  } | null>(null);
  const lastEscalatedAudioSrcRef = useRef<string>('');
  const audioBridgeRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasAttemptedFallbackRef = useRef<boolean>(false);
  const videoFallbackStageRef = useRef<'none' | 'remux' | 'transcode'>('none');

  // Network Streaming States (HLS / MPEG-DASH / Live IPTV / Adaptive Bitrate)
  const [qualityLevels, setQualityLevels] = useState<Array<{ index: number; label: string; height?: number; bitrate?: number }>>([]);
  const [selectedQualityIndex, setSelectedQualityIndex] = useState<number>(-1); // -1 = Auto
  const [currentAutoQualityLabel, setCurrentAutoQualityLabel] = useState<string>('');
  const [showQualityMenu, setShowQualityMenu] = useState<boolean>(false);
  const [isLiveStream, setIsLiveStream] = useState<boolean>(false);
  const [bufferedPercent, setBufferedPercent] = useState<number>(0);
  const [streamAudioTracks, setStreamAudioTracks] = useState<AudioTrackOption[]>([]);
  const isRemoteStream = /^https?:\/\//i.test(videoSrc || '');

  // Screencasting / Wireless Cast / Second Screen / PiP States
  const [showCastMenu, setShowCastMenu] = useState<boolean>(false);
  const [isInPiP, setIsInPiP] = useState<boolean>(false);
  const [isSecondScreenOpen, setIsSecondScreenOpen] = useState<boolean>(false);
  const secondScreenWinRef = useRef<Window | null>(null);

  // Stable refs for live audio & auto-pause state so callbacks never trigger effect restarts
  const volumeRef = useRef(volume);
  const isMutedRef = useRef(isMuted);
  const audioSyncOffsetRef = useRef(audioSyncOffset);
  const autoPauseOnBlurRef = useRef(autoPauseOnBlur);
  const isInPiPRef = useRef(isInPiP);
  const isSecondScreenOpenRef = useRef(isSecondScreenOpen);
  const activeAudioUrlRef = useRef<string | undefined>(undefined);
  const isScrubbingRef = useRef(isScrubbing);
  const autoPausedWhileAwayRef = useRef(false);
  const wasFocusedRef = useRef(typeof document !== 'undefined' ? document.hasFocus() : true);
  const userPausedRef = useRef(false);
  const backgroundAudioOnlyRef = useRef(false);
  const browserPausedVideoInBackgroundRef = useRef(false);
  const suppressNextAudioResyncRef = useRef(false);
  const [isWaitingForAudioSeek, setIsWaitingForAudioSeek] = useState(false);
  const [audioTelemetry, setAudioTelemetry] = useState<{
    mode: 'native' | 'bridged';
    playing: boolean;
    muted: boolean;
    readyState: number;
    driftMs: number;
  } | null>(null);
  const waitingForAudioSeekRef = useRef(false);
  const audioSeekWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isTransitioningPlayRef = useRef(false);
  const playTransitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekToTimeRef = useRef<(targetTime: number, opts?: { ensurePlaying?: boolean }) => void>(() => {});

  useEffect(() => { volumeRef.current = volume; }, [volume]);
  useEffect(() => { isMutedRef.current = isMuted; }, [isMuted]);
  useEffect(() => { audioSyncOffsetRef.current = audioSyncOffset; }, [audioSyncOffset]);
  useEffect(() => { autoPauseOnBlurRef.current = autoPauseOnBlur; }, [autoPauseOnBlur]);
  useEffect(() => { isInPiPRef.current = isInPiP; }, [isInPiP]);
  useEffect(() => { isSecondScreenOpenRef.current = isSecondScreenOpen; }, [isSecondScreenOpen]);
  useEffect(() => { isScrubbingRef.current = isScrubbing; }, [isScrubbing]);
  useEffect(() => { subtitleSyncOffsetRef.current = subtitleSyncOffset; }, [subtitleSyncOffset]);
  useEffect(() => { isSubtitlesOnRef.current = isSubtitlesOn; }, [isSubtitlesOn]);

  const showTimedNotice = useCallback((msg: string, durationMs: number = 2800) => {
    setResumeNotice(msg);
    if (resumeNoticeTimerRef.current) {
      clearTimeout(resumeNoticeTimerRef.current);
      resumeNoticeTimerRef.current = null;
    }
    if (msg && durationMs > 0) {
      resumeNoticeTimerRef.current = setTimeout(() => {
        setResumeNotice('');
        resumeNoticeTimerRef.current = null;
      }, durationMs);
    }
  }, []);

  const effectiveVideoSrc = transcodedVideoUrl || videoSrc;

  const destroyMkvSubExtractor = useCallback(() => {
    if (mkvSubExtractorRef.current) {
      try {
        mkvSubExtractorRef.current.destroy();
      } catch {
        // ignore
      }
      mkvSubExtractorRef.current = null;
    }
    mkvCuesByTrackRef.current.clear();
    mkvExtractionCompleteRef.current = false;
    activeEmbeddedTrackIdRef.current = null;
    ffmpegSubFallbackAttemptedRef.current.clear();
    setStreamingSubProgress(null);
  }, []);

  // Assemble complete subtitles list (companion folder tracks + HLS/DASH/native stream tracks + embedded container text tracks + custom tracks)
  const allSubtitles: SubtitleTrackUrl[] = useMemo(() => {
    const propTracks: SubtitleTrackUrl[] = (subtitles || []).map((t, idx) => ({
      ...t,
      id: t.id || `companion_${idx}_${t.url}`,
      sourceType: t.sourceType || 'companion'
    }));
    const embeddedTextTracks: SubtitleTrackUrl[] = embeddedSubtitles
      .filter(sub => sub.textBased)
      .map(sub => ({
        id: sub.id,
        label: sub.label,
        srclang: sub.languageCode || 'und',
        url: '',
        sourceType: 'embedded' as const,
        embeddedId: sub.id,
        embeddedTrack: sub
      }));
    return [...propTracks, ...streamSubtitleTracks, ...embeddedTextTracks, ...customSubtitles];
  }, [subtitles, streamSubtitleTracks, embeddedSubtitles, customSubtitles]);

  const bitmapEmbeddedSubtitles = useMemo(
    () => embeddedSubtitles.filter(sub => !sub.textBased),
    [embeddedSubtitles]
  );

  const safeSubtitleIndex = allSubtitles.length > 0
    ? Math.min(Math.max(0, selectedSubtitleIndex), allSubtitles.length - 1)
    : -1;
  const activeSubtitleTrack: SubtitleTrackUrl | null =
    isSubtitlesOn && safeSubtitleIndex >= 0 ? allSubtitles[safeSubtitleIndex] : null;
  const isSubtitlesActive = Boolean(activeSubtitleTrack);

  const resumeKey = `resume_${courseId}_${lessonPath}`;

  // Snap target time past tiny (~21ms) AAC encoder priming offset or chunk-seam micro-gaps in MSE buffered ranges
  const snapAudioTimeToBuffered = useCallback((audioEl: HTMLAudioElement, targetTime: number): number => {
    try {
      const b = audioEl.buffered;
      for (let i = 0; i < b.length; i++) {
        const start = b.start(i);
        const end = b.end(i);
        if (targetTime >= start && targetTime <= end - 0.01) {
          return targetTime;
        }
        // If targetTime is just slightly before the start of a buffered range (e.g. 0.000 vs 0.021 AAC priming or seam)
        if (targetTime < start && start - targetTime <= 0.3) {
          return Math.min(end, start + 0.005);
        }
      }
    } catch {
      // ignore
    }
    return targetTime;
  }, []);

  const isStrictlyInsideAudioBuffered = useCallback((audioEl: HTMLAudioElement, targetTime: number): boolean => {
    try {
      const b = audioEl.buffered;
      for (let i = 0; i < b.length; i++) {
        if (targetTime >= b.start(i) && targetTime <= b.end(i) - 0.01) {
          return true;
        }
      }
    } catch {
      // ignore
    }
    return false;
  }, []);

  const isAudioElementTimeBuffered = useCallback((audioEl: HTMLAudioElement, targetTime: number): boolean => {
    try {
      const b = audioEl.buffered;
      for (let i = 0; i < b.length; i++) {
        const start = b.start(i);
        const end = b.end(i);
        if (targetTime >= start - 0.25 && targetTime <= end - 0.03) {
          return true;
        }
        if (
          Number.isFinite(audioEl.duration) &&
          audioEl.duration > 0 &&
          targetTime >= audioEl.duration - 0.25 &&
          end >= audioEl.duration - 0.35 &&
          targetTime >= start - 0.25
        ) {
          return true;
        }
      }
    } catch {
      // ignore
    }
    return false;
  }, []);

  const clearAudioSeekWait = useCallback(() => {
    waitingForAudioSeekRef.current = false;
    setIsWaitingForAudioSeek(false);
    if (audioSeekWatchdogRef.current) {
      clearTimeout(audioSeekWatchdogRef.current);
      audioSeekWatchdogRef.current = null;
    }
  }, []);

  const markPlayTransition = useCallback(() => {
    isTransitioningPlayRef.current = true;
    if (playTransitionTimerRef.current) {
      clearTimeout(playTransitionTimerRef.current);
    }
    playTransitionTimerRef.current = setTimeout(() => {
      isTransitioningPlayRef.current = false;
      playTransitionTimerRef.current = null;
    }, 350);
  }, []);

  // Helper to cleanly tear down real-time StreamingAudioBridge
  const destroyStreamingAudioBridge = useCallback(() => {
    audioBridgeSessionRef.current += 1;
    if (audioBridgeRetryTimerRef.current) {
      clearTimeout(audioBridgeRetryTimerRef.current);
      audioBridgeRetryTimerRef.current = null;
    }
    clearAudioSeekWait();
    if (streamingAudioBridgeRef.current) {
      try {
        streamingAudioBridgeRef.current.destroy();
      } catch {
        // ignore
      }
      streamingAudioBridgeRef.current = null;
    }
    setStreamingAudioStatus(null);
    setStreamingAudioUrl(null);
    setStreamingAudioTrackKey(null);
  }, [clearAudioSeekWait]);

  // Helper to cleanly tear down mpegts.js, hls.js, and dash.js instances
  const destroyMpegtsPlayer = useCallback(() => {
    if (mpegtsPlayerRef.current) {
      try {
        mpegtsPlayerRef.current.pause();
        mpegtsPlayerRef.current.unload();
        mpegtsPlayerRef.current.detachMediaElement();
        mpegtsPlayerRef.current.destroy();
      } catch {
        // ignore
      }
      mpegtsPlayerRef.current = null;
    }
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {
        // ignore
      }
      hlsRef.current = null;
    }
    if (dashPlayerRef.current) {
      try {
        dashPlayerRef.current.reset();
      } catch {
        // ignore
      }
      dashPlayerRef.current = null;
    }
  }, []);

  // Launch Universal FFmpeg Remux / Transcode pipeline
  const runUniversalVideoConversion = useCallback(async (
    targetFile: File,
    mode: RemuxTranscodeMode,
    sessionId: number
  ) => {
    // Always terminate any active streaming audio worker FIRST so two FFmpeg WASM instances never compete for RAM
    destroyStreamingAudioBridge();
    destroyMpegtsPlayer();
    setCodecError(null);
    setActiveEngine(mode === 'full-transcode' ? 'ffmpeg-transcode' : 'ffmpeg-remux');

    try {
      const result = await remuxOrTranscodeVideo(targetFile, mode, (prog) => {
        if (sessionId !== activeLessonSessionRef.current) return;
        setCodecJobProgress(prog);
      });

      if (sessionId !== activeLessonSessionRef.current) {
        URL.revokeObjectURL(result.url);
        return;
      }

      setTranscodedVideoUrl(prev => {
        if (prev) URL.revokeObjectURL(prev);
        return result.url;
      });
      setActiveEngine(result.appliedMode === 'full-transcode' ? 'ffmpeg-transcode' : 'ffmpeg-remux');
      setCodecJobProgress(null);
      setResumeNotice(
        result.appliedMode === 'remux-copy'
          ? 'Universal Engine: Lossless Remux Ready'
          : result.appliedMode === 'remux-audio-aac'
            ? 'Universal Engine: Video Copy + AAC Audio Ready'
            : 'Universal Engine: H.264 + AAC Transcode Ready'
      );
      setTimeout(() => setResumeNotice(''), 4000);
    } catch (err: unknown) {
      if (sessionId !== activeLessonSessionRef.current) return;
      console.error('[VideoPlayer] Universal codec conversion failed:', err);
      setCodecJobProgress(null);
      const errMsg =
        err instanceof Error
          ? err.message
          : typeof err === 'string' && err.trim()
            ? err.trim()
            : 'Universal Codec Engine encountered an error decoding this file.';
      setCodecError(errMsg);
    }
  }, [destroyMpegtsPlayer, destroyStreamingAudioBridge]);

  // Launch Universal Audio Bridge (native hardware video + FFmpeg-decoded AAC audio for E-AC-3 / DDP 5.1 / AC-3 / DTS / TrueHD / WMA)
  const runUniversalAudioBridge = useCallback(async (
    targetFile: File,
    streamIndex: number,
    codecHint: string | undefined,
    sessionId: number,
    trackKey: string = 'default'
  ) => {
    lastAudioBridgeParamsRef.current = { file: targetFile, streamIndex, codecHint, trackKey };
    destroyStreamingAudioBridge();
    const bridgeId = audioBridgeSessionRef.current;

    // Use Real-Time Chunked MSE StreamingAudioBridge whenever MSE is supported!
    // Starts E-AC-3 (DDP 5.1) / AC-3 / DTS / TrueHD audio in < 1 second instead of waiting for full-file decode!
    const currentVideoDuration = videoRef.current?.duration || 0;
    const useStreaming = isStreamingAudioBridgeSupported();

    if (useStreaming) {
      setActiveEngine('ffmpeg-audio-bridge');
      setAudioBridgeProgress(null);

      // Start decoding directly at the saved resume position if video hasn't loaded metadata yet,
      // avoiding a wasted 0:00 decode + immediate worker recycle when resuming a lecture/movie!
      let initialPlayhead = videoRef.current?.currentTime || 0;
      if (initialPlayhead < 1 && trackKey === 'default') {
        try {
          const savedResume = parseFloat(localStorage.getItem(resumeKey) || '0');
          if (
            Number.isFinite(savedResume) &&
            savedResume > 2 &&
            (!Number.isFinite(currentVideoDuration) || currentVideoDuration <= 0 || savedResume < currentVideoDuration - 5)
          ) {
            initialPlayhead = savedResume;
          }
        } catch {
          // ignore
        }
      }

      const bridge = new StreamingAudioBridge({
        file: targetFile,
        audioStreamIndex: streamIndex,
        codecLabel: codecHint || 'E-AC-3',
        initialTimeSec: initialPlayhead,
        totalDurationSec: Number.isFinite(currentVideoDuration) && currentVideoDuration > 0 ? currentVideoDuration : 0,
        onStatus: (status) => {
          if (
            sessionId !== activeLessonSessionRef.current ||
            bridgeId !== audioBridgeSessionRef.current ||
            streamingAudioBridgeRef.current !== bridge
          ) {
            return;
          }
          if (status.state === 'ready') {
            audioBridgeAutoRetryRef.current = 0;
            setStreamingAudioStatus(status);
            return;
          }
          if (status.state === 'error' && audioBridgeAutoRetryRef.current < 2) {
            audioBridgeAutoRetryRef.current += 1;
            const retryAttempt = audioBridgeAutoRetryRef.current;
            console.warn(`[VideoPlayer] Silent audio bridge auto-retry #${retryAttempt}...`);
            if (audioBridgeRetryTimerRef.current) {
              clearTimeout(audioBridgeRetryTimerRef.current);
            }
            audioBridgeRetryTimerRef.current = setTimeout(() => {
              audioBridgeRetryTimerRef.current = null;
              if (
                sessionId !== activeLessonSessionRef.current ||
                bridgeId !== audioBridgeSessionRef.current
              ) {
                return;
              }
              runUniversalAudioBridgeRef.current?.(targetFile, streamIndex, codecHint, sessionId, trackKey);
            }, 1500);
            return;
          }
          setStreamingAudioStatus(status);
        },
        onChunkReady: (chunkStart, chunkEnd) => {
          if (
            sessionId !== activeLessonSessionRef.current ||
            bridgeId !== audioBridgeSessionRef.current ||
            streamingAudioBridgeRef.current !== bridge
          ) {
            return;
          }
          const v = videoRef.current;
          const a = audioRef.current;
          if (!v || !a) return;
          const isBgAudioMode = backgroundAudioOnlyRef.current;
          const rawTarget = isBgAudioMode
            ? a.currentTime
            : Math.max(0, v.currentTime + audioSyncOffsetRef.current);
          if (rawTarget >= chunkStart - 0.5 && rawTarget <= chunkEnd + 0.5) {
            v.muted = true;
            a.playbackRate = v.playbackRate;
            a.volume = isMutedRef.current ? 0 : volumeRef.current;
            a.muted = isMutedRef.current;
            const snappedT = snapAudioTimeToBuffered(a, rawTarget);
            const wasWaitingForSeek = waitingForAudioSeekRef.current;
            if (wasWaitingForSeek) {
              clearAudioSeekWait();
            }
            if (
              wasWaitingForSeek ||
              (!isBgAudioMode && Math.abs(a.currentTime - snappedT) > 0.25) ||
              (!isStrictlyInsideAudioBuffered(a, a.currentTime) && Math.abs(a.currentTime - snappedT) > 0.002) ||
              a.paused
            ) {
              try {
                a.currentTime = snappedT;
              } catch {
                // ignore
              }
            }
            const isHiddenWithAutoPause =
              autoPauseOnBlurRef.current &&
              !isInPiPRef.current &&
              !isSecondScreenOpenRef.current &&
              (document.hidden || document.visibilityState === 'hidden');
            const shouldPlayAudio = (wasWaitingForSeek || !v.paused || isBgAudioMode) && !userPausedRef.current;
            if (shouldPlayAudio && !isHiddenWithAutoPause) {
              markPlayTransition();
              if (wasWaitingForSeek && v.paused && !isBgAudioMode) {
                v.play().then(() => setIsPlaying(true)).catch(() => {});
              }
              if (a.paused || wasWaitingForSeek || a.readyState < 3) {
                a.play().catch(e => console.log('Streaming audio resume err:', e));
              }
            }
          }
        }
      });

      streamingAudioBridgeRef.current = bridge;
      const mseUrl = bridge.start();
      activeAudioSourceMetaRef.current = {
        trackId: trackKey,
        streamIndex,
        codec: codecHint,
        isEmbedded: true,
        isStreamingBridge: true,
      };
      // IMPORTANT: Store MSE URL in dedicated state so <audio> attaches it ONCE (never double-attach MediaSource!)
      setStreamingAudioTrackKey(trackKey);
      setStreamingAudioUrl(mseUrl);

      if (videoRef.current) {
        videoRef.current.muted = true;
      }

      return;
    }

    // Small / short file fast one-shot path
    setAudioBridgeProgress({
      stage: 'loading-core',
      progress: 5,
      message: `Decoding ${codecHint || 'unsupported'} audio track...`
    });
    try {
      const url = await extractUniversalAudioTrack(targetFile, streamIndex, codecHint, (prog) => {
        if (sessionId !== activeLessonSessionRef.current) return;
        setAudioBridgeProgress(prog);
      });

      if (sessionId !== activeLessonSessionRef.current) {
        URL.revokeObjectURL(url);
        return;
      }

      ownedAudioBlobUrlsRef.current.add(url);
      activeAudioSourceMetaRef.current = {
        trackId: trackKey,
        streamIndex,
        codec: codecHint,
        isEmbedded: true,
        isStreamingBridge: false,
      };
      setExtractedBlobUrls(prev => ({ ...prev, [trackKey]: url }));
      setActiveEngine('ffmpeg-audio-bridge');
      setAudioBridgeProgress(null);

      if (videoRef.current) {
        videoRef.current.muted = true;
      }
      setResumeNotice(`Audio Bridge Active (${codecHint || 'Decoded'} → AAC)`);
      setTimeout(() => setResumeNotice(''), 3500);
    } catch (err) {
      if (sessionId !== activeLessonSessionRef.current) return;
      console.warn('[VideoPlayer] Universal Audio Bridge failed:', err);
      setAudioBridgeProgress(null);
    }
  }, [destroyStreamingAudioBridge, snapAudioTimeToBuffered, isStrictlyInsideAudioBuffered, clearAudioSeekWait, markPlayTransition, resumeKey]);

  runUniversalAudioBridgeRef.current = runUniversalAudioBridge;

  // Full container & codec inspection + automatic VLC-grade engine routing on fileObj change
  useEffect(() => {
    const sessionId = ++activeLessonSessionRef.current;
    hasAttemptedFallbackRef.current = false;
    videoFallbackStageRef.current = 'none';
    destroyMpegtsPlayer();
    destroyStreamingAudioBridge();
    destroyMkvSubExtractor();
    cancelActiveCodecJob();

    setMediaInfo(null);
    setActiveEngine('native');
    setCodecJobProgress(null);
    setAudioBridgeProgress(null);
    setCodecError(null);
    setEmbeddedSubtitles([]);
    setTranscodedVideoUrl(prev => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });

    setQualityLevels([]);
    setSelectedQualityIndex(-1);
    setCurrentAutoQualityLabel('');
    setShowQualityMenu(false);
    setIsLiveStream(false);
    setBufferedPercent(0);
    setStreamAudioTracks([]);
    setStreamSubtitleTracks([]);
    setActiveSubtitleLines([]);
    lastRenderedCueTextsRef.current = [];

    let isCancelled = false;

    // Network Stream Mode (HLS .m3u8, MPEG-DASH .mpd, HTTP-FLV, HTTP-TS, Direct HTTP/HTTPS)
    if (!fileObj && /^https?:\/\//i.test(videoSrc || '')) {
      setDetectedTracks([]);
      setIsScanningTracks(false);

      const protocol = detectStreamProtocol(videoSrc);
      const videoEl = videoRef.current;
      if (!videoEl) return;

      (async () => {
        if (protocol === 'hls') {
          const { default: HlsLib } = await import('hls.js');
          if (isCancelled || sessionId !== activeLessonSessionRef.current) return;

          if (HlsLib.isSupported()) {
            setActiveEngine('hls');
            let recoveredNetwork = false;
            let recoveredMedia = false;

            const hls = new HlsLib({
              enableWorker: true,
              lowLatencyMode: true,
              backBufferLength: 90
            });
            hls.subtitleDisplay = false;
            hlsRef.current = hls;
            hls.loadSource(videoSrc);
            hls.attachMedia(videoEl);

            const syncHlsSubtitles = (rawTracks: Array<{ name?: string; lang?: string; id?: number }>) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              const mapped: SubtitleTrackUrl[] = (rawTracks || []).map((t, idx) => {
                const langCode = t.lang || 'und';
                const resolved = langCode !== 'und' ? resolveLanguageName(langCode) : '';
                const label = t.name
                  ? (resolved && !t.name.toLowerCase().includes(resolved.toLowerCase()) ? `${t.name} (${resolved})` : t.name)
                  : (resolved || `Subtitle ${idx + 1}`);
                return {
                  id: `hls_sub_${idx}_${langCode}`,
                  label,
                  srclang: langCode,
                  url: '',
                  sourceType: 'hls',
                  streamTrackIndex: idx
                };
              });
              setStreamSubtitleTracks(mapped);
            };

            hls.on(HlsLib.Events.MANIFEST_PARSED, (_evt, data) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              const levels = (data.levels || []).map((lvl, idx) => {
                const kbps = lvl.bitrate ? `${Math.round(lvl.bitrate / 1000)} kbps` : '';
                const res = lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`;
                return {
                  index: idx,
                  label: kbps ? `${res} (${kbps})` : res,
                  height: lvl.height,
                  bitrate: lvl.bitrate
                };
              });
              // Deduplicate and sort descending by resolution/bitrate
              levels.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));
              setQualityLevels(levels);
              if (hls.subtitleTracks && hls.subtitleTracks.length > 0) {
                syncHlsSubtitles(hls.subtitleTracks);
              }
              videoEl.play().then(() => setIsPlaying(true)).catch(() => {});
            });

            hls.on(HlsLib.Events.LEVEL_LOADED, (_evt, data) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              if (data?.details) {
                setIsLiveStream(Boolean(data.details.live));
              }
            });

            hls.on(HlsLib.Events.LEVEL_SWITCHED, (_evt, data) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              const lvl = hls.levels?.[data.level];
              if (lvl?.height) {
                setCurrentAutoQualityLabel(`${lvl.height}p`);
              }
            });

            hls.on(HlsLib.Events.AUDIO_TRACKS_UPDATED, (_evt, data) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              const tracks: AudioTrackOption[] = (data.audioTracks || []).map((t, idx) => ({
                id: `hls_audio_${idx}`,
                label: t.name || t.lang || `Audio ${idx + 1}`,
                language: t.lang || undefined,
                internalIndex: idx,
                isInternal: true
              }));
              setStreamAudioTracks(tracks);
            });

            hls.on(HlsLib.Events.SUBTITLE_TRACKS_UPDATED, (_evt, data) => {
              syncHlsSubtitles(data.subtitleTracks || hls.subtitleTracks || []);
              if (!isSubtitlesOnRef.current) {
                hls.subtitleDisplay = false;
                hls.subtitleTrack = -1;
              }
            });

            hls.on(HlsLib.Events.SUBTITLE_FRAG_PROCESSED, () => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              readActiveStreamCuesRef.current();
            });

            hls.on(HlsLib.Events.SUBTITLE_TRACK_LOADED, () => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              readActiveStreamCuesRef.current();
            });

            hls.on(HlsLib.Events.ERROR, (_evt, data) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              if (!data.fatal) return;
              if (data.type === HlsLib.ErrorTypes.NETWORK_ERROR && !recoveredNetwork) {
                recoveredNetwork = true;
                hls.startLoad();
              } else if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR && !recoveredMedia) {
                recoveredMedia = true;
                hls.recoverMediaError();
              } else {
                setCodecError(
                  data.details === 'manifestLoadError'
                    ? 'Unable to load HLS stream (.m3u8). The remote server may be offline or blocking browser CORS requests.'
                    : `HLS stream playback error: ${data.details || data.type}`
                );
              }
            });
          } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
            setActiveEngine('native');
            videoEl.src = videoSrc;
            videoEl.play().then(() => setIsPlaying(true)).catch(() => {});
          } else {
            setCodecError('HLS playback is not supported in this browser.');
          }
        } else if (protocol === 'dash') {
          setActiveEngine('dash');
          try {
            const dashLib = await import('dashjs');
            if (isCancelled || sessionId !== activeLessonSessionRef.current) return;

            const player = dashLib.MediaPlayer().create();
            dashPlayerRef.current = player;
            player.initialize(videoEl, videoSrc, true);

            const syncDashSubtitles = () => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              const dashTexts = player.getTracksFor('text') || [];
              const mappedSubs: SubtitleTrackUrl[] = dashTexts.map((t: any, idx: number) => {
                const langCode = t.lang || 'und';
                const labelText = t.labels?.[0]?.text;
                const resolved = langCode !== 'und' ? resolveLanguageName(langCode) : '';
                return {
                  id: `dash_sub_${idx}_${langCode}`,
                  label: labelText || resolved || `Subtitle ${idx + 1}`,
                  srclang: langCode,
                  url: '',
                  sourceType: 'dash',
                  streamTrackIndex: idx
                };
              });
              setStreamSubtitleTracks(mappedSubs);
              if (!isSubtitlesOnRef.current) {
                try {
                  player.enableText(false);
                  player.setTextTrack(-1);
                } catch {
                  // ignore
                }
              }
            };

            player.on(dashLib.MediaPlayer.events.STREAM_INITIALIZED, () => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              setIsLiveStream(Boolean(player.isDynamic()));
              const reps = player.getRepresentationsByType('video') || [];
              const levels = reps.map((rep: any, idx: number) => {
                const kbps = rep.bandwidth ? `${Math.round(rep.bandwidth / 1000)} kbps` : '';
                const res = rep.height ? `${rep.height}p` : `Level ${idx + 1}`;
                return {
                  index: idx,
                  label: kbps ? `${res} (${kbps})` : res,
                  height: rep.height,
                  bitrate: rep.bandwidth
                };
              });
              levels.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));
              setQualityLevels(levels);

              const dashAudios = player.getTracksFor('audio') || [];
              const mappedAudio: AudioTrackOption[] = dashAudios.map((t: any, idx: number) => ({
                id: `dash_audio_${idx}`,
                label: t.labels?.[0]?.text || t.lang || `Audio Track ${idx + 1}`,
                language: t.lang || undefined,
                internalIndex: idx,
                isInternal: true
              }));
              setStreamAudioTracks(mappedAudio);
              syncDashSubtitles();
            });

            if (dashLib.MediaPlayer.events.TEXT_TRACKS_ADDED) {
              player.on(dashLib.MediaPlayer.events.TEXT_TRACKS_ADDED, () => {
                syncDashSubtitles();
              });
            }

            player.on(dashLib.MediaPlayer.events.QUALITY_CHANGE_RENDERED, (e: any) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              if (e?.mediaType === 'video' && e?.newRepresentation?.height) {
                setCurrentAutoQualityLabel(`${e.newRepresentation.height}p`);
              }
            });

            player.on(dashLib.MediaPlayer.events.ERROR, (e: any) => {
              if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
              console.warn('[VideoPlayer] dash.js error:', e);
              setCodecError(
                'Unable to load MPEG-DASH (.mpd) stream. Check that the stream URL is reachable and allows CORS.'
              );
            });
          } catch (err: any) {
            if (!isCancelled) setCodecError(err?.message || 'Failed to initialize MPEG-DASH stream engine.');
          }
        } else if (protocol === 'flv' || protocol === 'mpegts') {
          try {
            const { default: mpegtsLib } = await import('mpegts.js');
            if (isCancelled || sessionId !== activeLessonSessionRef.current) return;

            if (mpegtsLib.isSupported()) {
              setActiveEngine('mpegts');
              const player = mpegtsLib.createPlayer(
                {
                  type: protocol === 'flv' ? 'flv' : 'mpegts',
                  url: videoSrc,
                  isLive: true
                },
                {
                  enableWorker: false,
                  enableStashBuffer: true
                }
              );
              mpegtsPlayerRef.current = player;
              player.attachMediaElement(videoEl);
              player.on(mpegtsLib.Events.ERROR, (_errType, errDetail) => {
                if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
                setCodecError(`Live ${protocol.toUpperCase()} stream error: ${String(errDetail)}`);
              });
              player.load();
              videoEl.play().then(() => setIsPlaying(true)).catch(() => {});
            } else {
              setActiveEngine('native');
              videoEl.play().then(() => setIsPlaying(true)).catch(() => {});
            }
          } catch (err: any) {
            if (!isCancelled) setCodecError(err?.message || `Failed to start ${protocol.toUpperCase()} stream.`);
          }
        } else {
          setActiveEngine('native');
          videoEl.play().then(() => setIsPlaying(true)).catch(() => {});
        }
      })();

      return () => {
        isCancelled = true;
        destroyMpegtsPlayer();
      };
    }

    if (!fileObj) {
      setDetectedTracks([]);
      setIsScanningTracks(false);
      return;
    }

    setIsScanningTracks(true);

    // Pre-warm FFmpeg WASM core immediately in parallel with container inspection for formats
    // that frequently rely on the Universal Audio Bridge / Codec Engine.
    const extLower = fileObj.name.split('.').pop()?.toLowerCase() || '';
    if (['mkv', 'avi', 'wmv', 'flv', 'ts', 'm2ts', 'mts', 'vob', 'mpg', 'mpeg', 'rmvb', 'divx'].includes(extLower)) {
      prewarmFFmpegCore();
    }

    inspectMediaContainer(fileObj)
      .then(async (info) => {
        if (isCancelled || sessionId !== activeLessonSessionRef.current) return;

        setMediaInfo(info);
        setEmbeddedSubtitles(info.subtitleTracks);

        if (
          info.recommendedEngine.startsWith('ffmpeg') ||
          info.audioTracks.some(at => at.browserSupported === false) ||
          info.audioTracks.length > 1
        ) {
          prewarmFFmpegCore();
        }

        // If no companion subtitles exist and container has embedded text subtitles, pick the best default track
        // (preferring non-forced Default English -> non-forced Default -> non-forced English -> first non-forced -> 0)
        const textSubs = info.subtitleTracks.filter(s => s.textBased);
        if ((subtitles?.length || 0) === 0 && textSubs.length > 0) {
          const isEnglish = (s: DetectedSubtitleTrack) =>
            (s.languageCode || '').toLowerCase().startsWith('en') ||
            (s.language || '').toLowerCase() === 'english';
          const bestIdx =
            textSubs.findIndex(s => !s.isForced && s.isDefault && isEnglish(s)) !== -1
              ? textSubs.findIndex(s => !s.isForced && s.isDefault && isEnglish(s))
              : textSubs.findIndex(s => !s.isForced && s.isDefault) !== -1
                ? textSubs.findIndex(s => !s.isForced && s.isDefault)
                : textSubs.findIndex(s => !s.isForced && isEnglish(s)) !== -1
                  ? textSubs.findIndex(s => !s.isForced && isEnglish(s))
                  : textSubs.findIndex(s => !s.isForced) !== -1
                    ? textSubs.findIndex(s => !s.isForced)
                    : 0;
          setSelectedSubtitleIndex(bestIdx);
        }

        if (info.audioTracks.length > 0) {
          const mapped: AudioTrackOption[] = info.audioTracks.map((et, idx) => ({
            id: et.id,
            label: et.label,
            language: et.language,
            languageCode: et.languageCode,
            codec: et.codec,
            channels: et.channels,
            isEmbedded: true,
            embeddedIndex: idx,
            trackId: et.trackId
          }));
          setDetectedTracks(mapped);
        }

        // Route to optimal playback engine
        if (info.recommendedEngine === 'mpegts' && videoRef.current) {
          try {
            const { default: mpegtsLib } = await import('mpegts.js');
            if (isCancelled || sessionId !== activeLessonSessionRef.current) return;

            if (mpegtsLib.isSupported() && videoRef.current) {
              setActiveEngine('mpegts');
              const isFlv = info.extension === 'flv' || info.container.includes('FLV');
              const player = mpegtsLib.createPlayer(
                {
                  type: isFlv ? 'flv' : 'mpegts',
                  url: videoSrc,
                  isLive: false
                },
                {
                  enableWorker: false,
                  lazyLoad: false
                }
              );
              mpegtsPlayerRef.current = player;
              player.attachMediaElement(videoRef.current);
              player.on(mpegtsLib.Events.ERROR, (_errType, errDetail) => {
                if (isCancelled || sessionId !== activeLessonSessionRef.current) return;
                console.warn('[VideoPlayer] mpegts.js error, escalating to Universal FFmpeg Engine:', errDetail);
                destroyMpegtsPlayer();
                if (!hasAttemptedFallbackRef.current) {
                  hasAttemptedFallbackRef.current = true;
                  runUniversalVideoConversion(fileObj, 'remux-audio-aac', sessionId);
                }
              });
              player.load();
              return;
            }
          } catch (err) {
            console.warn('[VideoPlayer] mpegts.js init error, escalating to FFmpeg:', err);
            destroyMpegtsPlayer();
            if (!isCancelled) {
              hasAttemptedFallbackRef.current = true;
              runUniversalVideoConversion(fileObj, 'remux-audio-aac', sessionId);
            }
            return;
          }
          setActiveEngine('native');
        } else if (info.recommendedEngine === 'ffmpeg-audio-bridge') {
          // Hardware video plays instantly while FFmpeg decodes unsupported AC-3/DTS/TrueHD/WMA audio!
          const primaryAudio = info.audioTracks[0];
          runUniversalAudioBridge(fileObj, 0, primaryAudio?.codec, sessionId, 'default');
        } else if (info.recommendedEngine === 'ffmpeg-remux') {
          hasAttemptedFallbackRef.current = true;
          videoFallbackStageRef.current = 'remux';
          const primaryAudio = info.audioTracks[0];
          const preferred: RemuxTranscodeMode =
            primaryAudio && primaryAudio.browserSupported === false ? 'remux-audio-aac' : 'remux-copy';
          runUniversalVideoConversion(fileObj, preferred, sessionId);
        } else if (info.recommendedEngine === 'ffmpeg-transcode') {
          hasAttemptedFallbackRef.current = true;
          videoFallbackStageRef.current = 'transcode';
          runUniversalVideoConversion(fileObj, 'full-transcode', sessionId);
        } else {
          setActiveEngine('native');
        }
      })
      .catch(err => console.warn('[VideoPlayer] Media inspection error:', err))
      .finally(() => {
        if (!isCancelled && sessionId === activeLessonSessionRef.current) {
          setIsScanningTracks(false);
        }
      });

    return () => {
      isCancelled = true;
      destroyMpegtsPlayer();
      destroyStreamingAudioBridge();
    };
  }, [fileObj, videoSrc, destroyMpegtsPlayer, destroyStreamingAudioBridge, runUniversalVideoConversion, runUniversalAudioBridge]);

  // Safety-net handler if native <video> fails to decode (e.g. HEVC 10-bit, weird profile, unsupported codec)
  const handleVideoMediaError = useCallback(() => {
    if (!fileObj || codecJobProgress) return;
    const v = videoRef.current;
    if (!v || !v.error || !v.currentSrc?.startsWith('blob:')) return;
    // MEDIA_ERR_DECODE (3) or MEDIA_ERR_SRC_NOT_SUPPORTED (4)
    if (v.error.code === 3 || v.error.code === 4) {
      const sessionId = activeLessonSessionRef.current;
      if (videoFallbackStageRef.current === 'none') {
        const videoUnsupported = mediaInfo?.videoTracks?.[0]?.browserSupported === false;
        const targetMode: RemuxTranscodeMode = videoUnsupported ? 'full-transcode' : 'remux-audio-aac';
        videoFallbackStageRef.current = videoUnsupported ? 'transcode' : 'remux';
        hasAttemptedFallbackRef.current = true;
        console.warn(`[VideoPlayer] Native HTML5 video failed (code ${v.error.code}) — activating Universal Codec Engine (${targetMode})`);
        runUniversalVideoConversion(fileObj, targetMode, sessionId);
      } else if (videoFallbackStageRef.current === 'remux') {
        videoFallbackStageRef.current = 'transcode';
        hasAttemptedFallbackRef.current = true;
        console.warn(`[VideoPlayer] Remuxed video failed playback (code ${v.error.code}) — escalating to full H.264/AAC decode`);
        runUniversalVideoConversion(fileObj, 'full-transcode', sessionId);
      }
    }
  }, [fileObj, codecJobProgress, mediaInfo, runUniversalVideoConversion]);

  // Merge prop tracks and directly detected tracks without duplicates
  const rawTrackList = [
    ...(audioTracks || []),
    ...detectedTracks.filter(dt => !(audioTracks || []).some(at => at.id === dt.id))
  ];

  // Partition embedded and external tracks
  const embeddedList = rawTrackList.filter(t => t.isEmbedded);
  const externalList = rawTrackList.filter(t => !t.isEmbedded);

  // Assemble complete audio tracks list with VLC parity (including HLS/DASH stream audio tracks!)
  const resolveTrackUrl = (trackId: string, existingUrl?: string) => {
    if (streamingAudioUrl && streamingAudioTrackKey === trackId) return streamingAudioUrl;
    return extractedBlobUrls[trackId] || existingUrl;
  };

  const allAudioTracks: AudioTrackOption[] = [
    ...(streamAudioTracks.length > 0
      ? streamAudioTracks
      : embeddedList.length > 0
        ? [
            {
              ...embeddedList[0],
              id: 'default',
              label: `${embeddedList[0].label} (Main)`,
              url: resolveTrackUrl('default', undefined)
            },
            ...embeddedList.slice(1).map(t => ({
              ...t,
              url: resolveTrackUrl(t.id, t.url)
            }))
          ]
        : [
            {
              id: 'default',
              label: internalAudioTracks.length > 0 ? `${internalAudioTracks[0].label} (Default)` : 'Default Audio (Main)',
              language: internalAudioTracks[0]?.language || 'default',
              url: resolveTrackUrl('default', undefined)
            },
            ...internalAudioTracks.slice(1)
          ]
    ),
    ...externalList,
    ...customAudioTracks
  ];

  const activeAudioTrack = allAudioTracks.find(t => t.id === selectedAudioTrackId) || allAudioTracks[0];

  // Single authoritative effect to bind audioRef.src ONCE per URL (prevents MediaSource double-attach!)
  useEffect(() => {
    const a = audioRef.current;
    const v = videoRef.current;
    if (!a) return;

    const targetUrl = activeAudioTrack?.url || '';
    const currentBound = a.dataset.boundSrc || '';

    if (!targetUrl) {
      clearAudioSeekWait();
      if (currentBound) {
        a.pause();
        a.removeAttribute('src');
        a.dataset.boundSrc = '';
        a.load();
      }
      if (v) {
        v.muted = isMutedRef.current;
        v.volume = volumeRef.current;
      }
      return;
    }

    if (currentBound !== targetUrl) {
      a.dataset.boundSrc = targetUrl;
      a.src = targetUrl;
      a.playbackRate = v ? v.playbackRate : playbackRate;
      a.volume = isMutedRef.current ? 0 : volumeRef.current;
      a.muted = isMutedRef.current;

      if (v) {
        v.muted = true;
        const targetT = Math.max(0, v.currentTime + audioSyncOffsetRef.current);
        if (!streamingAudioBridgeRef.current) {
          try {
            a.currentTime = snapAudioTimeToBuffered(a, targetT);
          } catch {
            // ignore until metadata loads
          }
          const isHiddenWithAutoPause =
            autoPauseOnBlurRef.current &&
            !isInPiPRef.current &&
            !isSecondScreenOpenRef.current &&
            (document.hidden || document.visibilityState === 'hidden');
          if ((!v.paused || backgroundAudioOnlyRef.current) && !userPausedRef.current && !isHiddenWithAutoPause) {
            markPlayTransition();
            a.play().catch(err => console.log('Audio bind play err:', err));
          }
        }
      }
    }
  }, [activeAudioTrack?.url, playbackRate, clearAudioSeekWait, snapAudioTimeToBuffered, markPlayTransition]);

  // Keep <video> and <audio> hardware mute & volume deterministically synchronized across source/remux/bridge transitions
  useEffect(() => {
    const v = videoRef.current;
    const a = audioRef.current;
    const hasBridgedOrExternalAudio = Boolean(activeAudioTrack?.url);
    if (v) {
      v.muted = hasBridgedOrExternalAudio ? true : isMuted;
      v.volume = volume;
    }
    if (a && hasBridgedOrExternalAudio) {
      a.muted = isMuted;
      a.volume = isMuted ? 0 : volume;
    }
  }, [activeAudioTrack?.url, isMuted, volume, effectiveVideoSrc]);

  // Reset states on source change
  useEffect(() => {
    setIsPlaying(false);
    setCurrentTimeState(0);
    setDuration(0);
    setResumeNotice('');
    setShowSpeedMenu(false);
    setShowAudioMenu(false);
    setShowSubtitleMenu(false);
    destroyMkvSubExtractor();
    customSubtitleBlobUrlsRef.current.forEach(url => URL.revokeObjectURL(url));
    customSubtitleBlobUrlsRef.current.clear();
    ownedAudioBlobUrlsRef.current.forEach(url => URL.revokeObjectURL(url));
    ownedAudioBlobUrlsRef.current.clear();
    setCustomAudioTracks([]);
    setAudioTelemetry(null);
    parsedCuesCacheRef.current.clear();
    activeParsedCuesRef.current = [];
    lastRenderedCueTextsRef.current = [];
    setCustomSubtitles([]);
    setStreamSubtitleTracks([]);
    setEmbeddedVttUrls({});
    setSelectedSubtitleIndex(0);
    setSubtitleSyncOffset(0);
    setActiveSubtitleLines([]);
    setSubtitleExtractProgress(null);
    setSelectedAudioTrackId('default');
    setAudioSyncOffset(0);
    setInternalAudioTracks([]);
    setDetectedTracks([]);
    setIsExtractingAudio(false);
    setExtractedBlobUrls({});
    setIsCompleted(false);
    setCountdown(8);
    setIsCountdownActive(false);
    audioBridgeAutoRetryRef.current = 0;
    audioSwitchSeqRef.current += 1;
    activeAudioSourceMetaRef.current = null;
    lastEscalatedAudioSrcRef.current = '';
    userPausedRef.current = false;
    backgroundAudioOnlyRef.current = false;
    browserPausedVideoInBackgroundRef.current = false;
    suppressNextAudioResyncRef.current = false;
    clearAudioSeekWait();
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
      audioRef.current.dataset.boundSrc = '';
      audioRef.current.load();
    }
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
      videoRef.current.muted = isMuted;
      if (videoRef.current.readyState >= 1) {
        const d = videoRef.current.duration;
        if (Number.isFinite(d) && d > 0) {
          setDuration(d);
        }
      }
    }
  }, [videoSrc, lessonPath]);

  // Clean up custom subtitle/audio blob URLs, MKV subtitle demuxer, and timers on unmount ONLY
  // (Never revoke while adding additional custom/extracted audio or subtitle tracks!)
  useEffect(() => {
    const subBlobUrls = customSubtitleBlobUrlsRef.current;
    const audioBlobUrls = ownedAudioBlobUrlsRef.current;
    return () => {
      destroyMkvSubExtractor();
      subBlobUrls.forEach(url => URL.revokeObjectURL(url));
      subBlobUrls.clear();
      audioBlobUrls.forEach(url => URL.revokeObjectURL(url));
      audioBlobUrls.clear();
      if (resumeNoticeTimerRef.current) {
        clearTimeout(resumeNoticeTimerRef.current);
        resumeNoticeTimerRef.current = null;
      }
      if (audioSeekWatchdogRef.current) {
        clearTimeout(audioSeekWatchdogRef.current);
        audioSeekWatchdogRef.current = null;
      }
      if (playTransitionTimerRef.current) {
        clearTimeout(playTransitionTimerRef.current);
        playTransitionTimerRef.current = null;
      }
      if (audioBridgeRetryTimerRef.current) {
        clearTimeout(audioBridgeRetryTimerRef.current);
        audioBridgeRetryTimerRef.current = null;
      }
    };
  }, [destroyMkvSubExtractor]);

  // Close menus on outside click
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.player-menu-popover') && !target.closest('.player-menu-trigger')) {
        setShowSpeedMenu(false);
        setShowAudioMenu(false);
        setShowSubtitleMenu(false);
        setShowQualityMenu(false);
        setShowCastMenu(false);
      }
    };
    window.addEventListener('click', handleOutsideClick);
    return () => window.removeEventListener('click', handleOutsideClick);
  }, []);

  // Keyboard shortcut listeners
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore browser/OS modifier shortcuts (Ctrl+K, Ctrl+L, Ctrl+R, Alt+Space, etc.)
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      // Ignore if user is typing in notes/bookmarks
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl?.tagName === 'INPUT' || activeEl?.tagName === 'TEXTAREA' || activeEl?.isContentEditable) {
        return;
      }
      
      switch (e.code) {
        case 'Space':
        case 'KeyK':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowRight':
          e.preventDefault();
          seek(5);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          seek(-5);
          break;
        case 'KeyL':
          e.preventDefault();
          seek(10);
          break;
        case 'KeyJ':
          e.preventDefault();
          seek(-10);
          break;
        case 'KeyR':
          e.preventDefault();
          handleReplay();
          break;
        case 'KeyF':
          e.preventDefault();
          toggleFullscreen();
          break;
        case 'KeyM':
          e.preventDefault();
          toggleMute();
          break;
        case 'KeyC':
          e.preventDefault();
          toggleSubtitlesRef.current();
          break;
        case 'KeyA':
          e.preventDefault();
          cycleAudioTrack();
          break;
        case 'KeyI':
          e.preventDefault();
          setShowCodecInfoModal(prev => !prev);
          break;
        case 'KeyP':
          e.preventDefault();
          handleTogglePiP();
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isPlaying, isFullscreen, isMuted, isSubtitlesOn, duration, selectedAudioTrackId, allAudioTracks, activeAudioTrack]);

  useEffect(() => {
    activeAudioUrlRef.current = activeAudioTrack?.url;
  }, [activeAudioTrack?.url]);

  // Auto-pause video & bridged audio when switching browser tabs or focusing another window (controlled from top header toggle)
  useEffect(() => {
    autoPauseOnBlurRef.current = autoPauseOnBlur;

    if (!autoPauseOnBlur) {
      autoPausedWhileAwayRef.current = false;

      // Auto-Pause OFF: if Chrome paused a muted/audio-less <video> while the tab was hidden
      // (e.g. during bridged audio or muted playback), seamlessly resync & resume <video> on return.
      const handleVisibleRecovery = () => {
        if (autoPauseOnBlurRef.current) return;
        if (document.hidden || document.visibilityState === 'hidden') return;
        const v = videoRef.current;
        const a = audioRef.current;
        if (!v || v.ended || userPausedRef.current) {
          backgroundAudioOnlyRef.current = false;
          browserPausedVideoInBackgroundRef.current = false;
          return;
        }

        if (backgroundAudioOnlyRef.current) {
          backgroundAudioOnlyRef.current = false;
          if (a && !a.paused && !a.ended) {
            const targetVideoTime = Math.max(0, a.currentTime - audioSyncOffsetRef.current);
            if (Math.abs(v.currentTime - targetVideoTime) > 0.15) {
              suppressNextAudioResyncRef.current = true;
              try {
                v.currentTime = targetVideoTime;
              } catch {
                suppressNextAudioResyncRef.current = false;
              }
            }
            v.play().catch(() => {});
            setIsPlaying(true);
          } else if (v.paused) {
            v.play().catch(() => {});
          }
          return;
        }

        if (browserPausedVideoInBackgroundRef.current) {
          browserPausedVideoInBackgroundRef.current = false;
          if (v.paused) {
            v.play().catch(() => {});
          }
        }
      };

      document.addEventListener('visibilitychange', handleVisibleRecovery);
      return () => {
        document.removeEventListener('visibilitychange', handleVisibleRecovery);
      };
    }

    backgroundAudioOnlyRef.current = false;
    browserPausedVideoInBackgroundRef.current = false;
    wasFocusedRef.current = document.hasFocus();
    let focusOutTimer: number | null = null;

    const triggerAutoPause = () => {
      if (!autoPauseOnBlurRef.current) return;
      if (isInPiPRef.current || isSecondScreenOpenRef.current) return;
      const v = videoRef.current;
      const a = audioRef.current;
      const isVideoPlaying = !!(v && !v.paused && !v.ended);
      const isAudioPlaying = !!(a && !a.paused && !a.ended);
      if (!isVideoPlaying && !isAudioPlaying) return;

      backgroundAudioOnlyRef.current = false;
      browserPausedVideoInBackgroundRef.current = false;
      if (v && !v.paused) v.pause();
      if (a && !a.paused) a.pause();
      setIsPlaying(false);
      autoPausedWhileAwayRef.current = true;
      setResumeNotice('Auto-paused (switched tab/window)');
      setTimeout(() => setResumeNotice(''), 3000);
    };

    const showReturnedNoticeIfNeeded = () => {
      if (autoPausedWhileAwayRef.current) {
        autoPausedWhileAwayRef.current = false;
        setResumeNotice('Auto-paused while away');
        setTimeout(() => setResumeNotice(''), 2500);
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden || document.visibilityState === 'hidden') {
        wasFocusedRef.current = false;
        triggerAutoPause();
      } else if (document.hasFocus()) {
        wasFocusedRef.current = true;
        showReturnedNoticeIfNeeded();
      }
    };

    const handleWindowBlur = () => {
      wasFocusedRef.current = false;
      triggerAutoPause();
    };

    const handleWindowFocus = () => {
      wasFocusedRef.current = true;
      if (!document.hidden) {
        showReturnedNoticeIfNeeded();
      }
    };

    const handleFocusOut = () => {
      if (focusOutTimer !== null) {
        window.clearTimeout(focusOutTimer);
      }
      focusOutTimer = window.setTimeout(() => {
        focusOutTimer = null;
        if (!document.hasFocus()) {
          wasFocusedRef.current = false;
          triggerAutoPause();
        }
      }, 60);
    };

    const handlePageHide = () => {
      wasFocusedRef.current = false;
      triggerAutoPause();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('focusout', handleFocusOut);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('pagehide', handlePageHide);

    // Guard against hidden tabs, focus transitions, or background audio restart races
    const focusPoll = window.setInterval(() => {
      const isHidden = document.hidden || document.visibilityState === 'hidden';
      const hasFocus = document.hasFocus();
      if (isHidden) {
        wasFocusedRef.current = false;
        triggerAutoPause();
      } else if (!hasFocus && (wasFocusedRef.current || autoPausedWhileAwayRef.current)) {
        wasFocusedRef.current = false;
        triggerAutoPause();
      } else if (hasFocus) {
        wasFocusedRef.current = true;
      }
    }, 250);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('focusout', handleFocusOut);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('pagehide', handlePageHide);
      if (focusOutTimer !== null) {
        window.clearTimeout(focusOutTimer);
      }
      window.clearInterval(focusPoll);
    };
  }, [autoPauseOnBlur]);

  // Wire OS / browser Media Session play/pause/seek actions + internal Bookmark seek events
  useEffect(() => {
    const handleCustomSeekEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<{ timestamp?: number; play?: boolean }>).detail;
      if (detail && typeof detail.timestamp === 'number' && Number.isFinite(detail.timestamp)) {
        seekToTimeRef.current(detail.timestamp, { ensurePlaying: Boolean(detail.play) });
      }
    };
    window.addEventListener('orbit:seek-to', handleCustomSeekEvent);

    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
      return () => {
        window.removeEventListener('orbit:seek-to', handleCustomSeekEvent);
      };
    }
    const ms = navigator.mediaSession;
    try {
      ms.setActionHandler('pause', () => {
        clearAudioSeekWait();
        userPausedRef.current = true;
        backgroundAudioOnlyRef.current = false;
        browserPausedVideoInBackgroundRef.current = false;
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
        setIsPlaying(false);
      });
      ms.setActionHandler('play', () => {
        userPausedRef.current = false;
        const v = videoRef.current;
        const a = audioRef.current;
        const isHidden = document.hidden || document.visibilityState === 'hidden';
        if (autoPauseOnBlurRef.current && !isInPiPRef.current && !isSecondScreenOpenRef.current && isHidden) {
          return;
        }
        if (isHidden && activeAudioUrlRef.current && a && a.dataset.boundSrc) {
          backgroundAudioOnlyRef.current = true;
          a.play().then(() => setIsPlaying(true)).catch(() => {});
          return;
        }
        backgroundAudioOnlyRef.current = false;
        browserPausedVideoInBackgroundRef.current = false;
        markPlayTransition();
        v?.play().then(() => setIsPlaying(true)).catch(() => {});
        if (activeAudioUrlRef.current && a && a.dataset.boundSrc && a.paused) {
          a.play().catch(() => {});
        }
      });
      ms.setActionHandler('seekbackward', (details) => {
        const offset = details?.seekOffset ?? 10;
        const base =
          backgroundAudioOnlyRef.current && audioRef.current
            ? Math.max(0, audioRef.current.currentTime - audioSyncOffsetRef.current)
            : (videoRef.current?.currentTime ?? 0);
        seekToTimeRef.current(Math.max(0, base - offset));
      });
      ms.setActionHandler('seekforward', (details) => {
        const offset = details?.seekOffset ?? 10;
        const base =
          backgroundAudioOnlyRef.current && audioRef.current
            ? Math.max(0, audioRef.current.currentTime - audioSyncOffsetRef.current)
            : (videoRef.current?.currentTime ?? 0);
        seekToTimeRef.current(base + offset);
      });
      ms.setActionHandler('seekto', (details) => {
        if (details && typeof details.seekTime === 'number' && Number.isFinite(details.seekTime)) {
          seekToTimeRef.current(details.seekTime);
        }
      });
    } catch {
      // Some browsers restrict specific MediaSession handlers
    }
    return () => {
      window.removeEventListener('orbit:seek-to', handleCustomSeekEvent);
      try {
        ms.setActionHandler('pause', null);
        ms.setActionHandler('play', null);
        ms.setActionHandler('seekbackward', null);
        ms.setActionHandler('seekforward', null);
        ms.setActionHandler('seekto', null);
      } catch {
        // ignore
      }
    };
  }, [clearAudioSeekWait, markPlayTransition]);

  // Keep bottom control bar persistently visible in standard/cinema view (like docked YouTube player);
  // auto-hide after 3s of idle mouse ONLY inside true Fullscreen when no menus/scrubbing are active.
  useEffect(() => {
    const anyMenuOpen =
      showSpeedMenu || showAudioMenu || showSubtitleMenu || showQualityMenu || showCastMenu || showCodecInfoModal;

    if (!isFullscreen || !isPlaying || isHoveringTimeline || isScrubbing || anyMenuOpen) {
      setShowControls(true);
      return;
    }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const scheduleHide = () => {
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(() => setShowControls(false), 3000);
    };

    const handleMouseMove = () => {
      setShowControls(true);
      scheduleHide();
    };

    const handleMouseLeave = () => {
      if (isFullscreen && isPlaying && !isScrubbing && !anyMenuOpen) {
        setShowControls(false);
      }
    };

    scheduleHide();
    const container = containerRef.current;
    if (container) {
      container.addEventListener('mousemove', handleMouseMove);
      container.addEventListener('mouseleave', handleMouseLeave);
    }

    return () => {
      if (container) {
        container.removeEventListener('mousemove', handleMouseMove);
        container.removeEventListener('mouseleave', handleMouseLeave);
      }
      if (timeout) clearTimeout(timeout);
    };
  }, [
    isFullscreen,
    isPlaying,
    isHoveringTimeline,
    isScrubbing,
    showSpeedMenu,
    showAudioMenu,
    showSubtitleMenu,
    showQualityMenu,
    showCastMenu,
    showCodecInfoModal
  ]);

  const togglePlay = () => {
    if (!videoRef.current) return;
    const currentlyPlaying =
      waitingForAudioSeekRef.current ||
      !videoRef.current.paused ||
      (backgroundAudioOnlyRef.current && !!audioRef.current && !audioRef.current.paused);
    if (currentlyPlaying) {
      clearAudioSeekWait();
      userPausedRef.current = true;
      backgroundAudioOnlyRef.current = false;
      browserPausedVideoInBackgroundRef.current = false;
      if (!videoRef.current.paused) {
        videoRef.current.pause();
      }
      if (audioRef.current && !audioRef.current.paused) {
        audioRef.current.pause();
      }
      setIsPlaying(false);
    } else {
      userPausedRef.current = false;
      backgroundAudioOnlyRef.current = false;
      browserPausedVideoInBackgroundRef.current = false;
      markPlayTransition();
      if (!activeAudioTrack.url) {
        videoRef.current.muted = isMuted;
        videoRef.current.volume = volume;
      }
      videoRef.current
        .play()
        .then(() => {
          wasFocusedRef.current = document.hasFocus();
          setIsPlaying(true);
        })
        .catch(err => {
          console.log('Playback error:', err);
          setIsPlaying(false);
        });
      if (audioRef.current && activeAudioTrack.url) {
        videoRef.current.muted = true;
        audioRef.current.playbackRate = videoRef.current.playbackRate;
        audioRef.current.volume = isMuted ? 0 : volume;
        audioRef.current.muted = isMuted;
        const rawT = Math.max(0, videoRef.current.currentTime + audioSyncOffset);
        const snappedT = snapAudioTimeToBuffered(audioRef.current, rawT);
        try {
          audioRef.current.currentTime = snappedT;
        } catch {
          // ignore
        }
        audioRef.current.play().catch(err => console.log('Audio playback error:', err));
      }
    }
  };

  /**
   * Authoritative lockstep seek handler used across Backward/Forward (-10s/+10s) buttons,
   * Arrow/J/L/Home/End shortcuts, Replay, Timeline click/scrub, Bookmarks, and MediaSession.
   * Ensures <audio> (MSE StreamingAudioBridge or external/extracted audio) and <video> never diverge.
   */
  const seekToTime = (rawTargetTime: number, opts?: { ensurePlaying?: boolean }) => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(rawTargetTime)) return;
    const a = audioRef.current;

    const vidDur = v.duration;
    const maxSeekTime =
      Number.isFinite(vidDur) && vidDur > 0
        ? vidDur
        : duration > 0
          ? duration
          : (v.seekable && v.seekable.length > 0
              ? v.seekable.end(v.seekable.length - 1)
              : Number.POSITIVE_INFINITY);

    const newTime = Math.max(0, Math.min(rawTargetTime, maxSeekTime));

    const shouldResumePlay =
      Boolean(opts?.ensurePlaying) ||
      waitingForAudioSeekRef.current ||
      (!userPausedRef.current && (!v.paused || isPlaying || (backgroundAudioOnlyRef.current && !!a && !a.paused)));

    if ((isCompleted || isCountdownActive) && (!Number.isFinite(maxSeekTime) || newTime < maxSeekTime - 0.25)) {
      setIsCompleted(false);
      setIsCountdownActive(false);
    }

    backgroundAudioOnlyRef.current = false;
    browserPausedVideoInBackgroundRef.current = false;

    try {
      v.currentTime = newTime;
    } catch {
      // ignore if media not yet seekable
    }
    setCurrentTimeState(newTime);
    mkvSubExtractorRef.current?.prioritizeTime(newTime);
    if (isSubtitlesActive) {
      if (activeParsedCuesRef.current.length > 0) {
        evaluateParsedCuesAtTime(newTime);
      } else {
        readActiveStreamCues();
      }
    }

    const activeUrl = activeAudioTrack?.url;
    if (!activeUrl || !a) {
      clearAudioSeekWait();
      v.muted = isMutedRef.current;
      v.volume = volumeRef.current;
      if (shouldResumePlay && v.paused) {
        userPausedRef.current = false;
        v.play().then(() => setIsPlaying(true)).catch(() => {});
      }
      return;
    }

    v.muted = true;
    a.playbackRate = v.playbackRate;
    a.volume = isMutedRef.current ? 0 : volumeRef.current;
    a.muted = isMutedRef.current;

    const rawAudioTime = Math.max(0, newTime + audioSyncOffsetRef.current);
    const bridge = streamingAudioBridgeRef.current;

    if (bridge) {
      bridge.seekTo(newTime);
      const hasBufferedAudio = isAudioElementTimeBuffered(a, rawAudioTime) || bridge.isTimeBuffered(rawAudioTime);

      if (hasBufferedAudio) {
        clearAudioSeekWait();
        const snappedT = snapAudioTimeToBuffered(a, rawAudioTime);
        try {
          a.currentTime = snappedT;
        } catch {
          // ignore
        }
        if (shouldResumePlay) {
          userPausedRef.current = false;
          markPlayTransition();
          setIsPlaying(true);
          if (v.paused) {
            v.play().catch(() => {});
          }
          a.play().catch(() => {});
        }
      } else if (shouldResumePlay) {
        // Target audio chunk is being decoded by FFmpeg WASM right now (~0.4-1s):
        // hold <video> at the exact sought frame so video never runs ahead silently without sound!
        userPausedRef.current = false;
        waitingForAudioSeekRef.current = true;
        setIsWaitingForAudioSeek(true);
        setIsPlaying(true);
        if (!v.paused) v.pause();
        if (!a.paused) a.pause();
        try {
          a.currentTime = rawAudioTime;
        } catch {
          // ignore
        }
        if (audioSeekWatchdogRef.current) {
          clearTimeout(audioSeekWatchdogRef.current);
        }
        audioSeekWatchdogRef.current = setTimeout(() => {
          if (!waitingForAudioSeekRef.current) return;
          clearAudioSeekWait();
          if (!userPausedRef.current && videoRef.current) {
            markPlayTransition();
            videoRef.current.play().catch(() => {});
            if (audioRef.current && activeAudioUrlRef.current) {
              const fallbackT = snapAudioTimeToBuffered(
                audioRef.current,
                Math.max(0, videoRef.current.currentTime + audioSyncOffsetRef.current)
              );
              try {
                audioRef.current.currentTime = fallbackT;
              } catch {
                // ignore
              }
              audioRef.current.play().catch(() => {});
            }
          }
        }, 8000);
      } else {
        clearAudioSeekWait();
        try {
          a.currentTime = rawAudioTime;
        } catch {
          // ignore
        }
      }
      return;
    }

    // External / pure-JS MP4 extracted / one-shot FFmpeg bridged audio track
    clearAudioSeekWait();
    const snappedT = snapAudioTimeToBuffered(a, rawAudioTime);
    try {
      a.currentTime = snappedT;
    } catch {
      // ignore until metadata loads
    }
    if (shouldResumePlay) {
      userPausedRef.current = false;
      markPlayTransition();
      setIsPlaying(true);
      if (v.paused) {
        v.play().catch(() => {});
      }
      a.play().catch(() => {});
    }
  };

  useEffect(() => {
    seekToTimeRef.current = seekToTime;
  });

  const seek = (amount: number) => {
    if (!videoRef.current) return;
    const baseTime =
      backgroundAudioOnlyRef.current && audioRef.current
        ? Math.max(0, audioRef.current.currentTime - audioSyncOffsetRef.current)
        : videoRef.current.currentTime;
    seekToTime(baseTime + amount);
  };

  const formatTime = (secs: number) => {
    if (isNaN(secs) || secs < 0) return '00:00';
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = Math.floor(secs % 60);
    
    const minutesStr = m.toString().padStart(2, '0');
    const secondsStr = s.toString().padStart(2, '0');

    if (h > 0) {
      return `${h}:${minutesStr}:${secondsStr}`;
    }
    return `${minutesStr}:${secondsStr}`;
  };

  const activeBookmarks = useMemo(() => {
    if (bookmarks && bookmarks.length > 0) return bookmarks;
    const key = `bookmarks_${courseId}_${lessonPath}`;
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as VideoBookmark[]) : [];
    } catch {
      return [];
    }
  }, [bookmarks, courseId, lessonPath]);

  const matchedBookmark = useMemo(() => {
    if (!activeBookmarks || activeBookmarks.length === 0) return null;
    return activeBookmarks.find(bm => Math.abs(bm.timestamp - hoverTime) <= 3);
  }, [activeBookmarks, hoverTime]);

  // Draw decoded frame to preview canvas
  const drawVideoToCanvas = useCallback(() => {
    const videoEl = previewVideoRef.current;
    const canvas = previewCanvasRef.current;
    if (!videoEl || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    try {
      const vw = videoEl.videoWidth;
      const vh = videoEl.videoHeight;
      if (vw > 0 && vh > 0) {
        const cw = canvas.width;
        const ch = canvas.height;
        const scale = Math.min(cw / vw, ch / vh);
        const dw = vw * scale;
        const dh = vh * scale;
        const dx = (cw - dw) / 2;
        const dy = (ch - dh) / 2;
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(videoEl, dx, dy, dw, dh);
        setHasRenderedFrame(true);

        // Cache this frame for fast return scrubbing (round to nearest 2 seconds)
        const key = Math.round(videoEl.currentTime / 2) * 2;
        if (frameCacheRef.current.size < 60) {
          try {
            const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
            frameCacheRef.current.set(key, data);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }, []);

  // Try to paint immediately from in-memory cache
  const tryRenderFromCache = useCallback((targetTime: number): boolean => {
    const canvas = previewCanvasRef.current;
    if (!canvas) return false;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    const key = Math.round(targetTime / 2) * 2;
    const cached = frameCacheRef.current.get(key);
    if (cached) {
      try {
        ctx.putImageData(cached, 0, 0);
        setHasRenderedFrame(true);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }, []);

  const executePreviewSeek = useCallback((targetTime: number) => {
    const videoEl = previewVideoRef.current;
    if (!videoEl || !duration || isNaN(targetTime)) return;
    const clampedTime = Math.max(0, Math.min(duration, targetTime));

    // Instant cache hit: render immediately with 0ms delay!
    if (tryRenderFromCache(clampedTime)) {
      setIsPreviewLoading(false);
      if (loadingIndicatorTimerRef.current) clearTimeout(loadingIndicatorTimerRef.current);
      if (seekWatchdogTimerRef.current) clearTimeout(seekWatchdogTimerRef.current);
      isPreviewSeekingRef.current = false;
      return;
    }

    // If already seeking, queue this as the next target
    if (isPreviewSeekingRef.current) {
      pendingPreviewTimeRef.current = clampedTime;
      return;
    }

    if (videoEl.readyState < 1) {
      pendingPreviewTimeRef.current = clampedTime;
      return;
    }

    isPreviewSeekingRef.current = true;
    lastRequestedTimeRef.current = clampedTime;

    // Show loading spinner ONLY if seek takes > 250ms (never flicker on fast seeks!)
    if (loadingIndicatorTimerRef.current) clearTimeout(loadingIndicatorTimerRef.current);
    loadingIndicatorTimerRef.current = setTimeout(() => {
      if (isPreviewSeekingRef.current) {
        setIsPreviewLoading(true);
      }
    }, 250);

    // Watchdog Anti-Stall: If seeked does not fire within 500ms, unlock and recover
    if (seekWatchdogTimerRef.current) clearTimeout(seekWatchdogTimerRef.current);
    seekWatchdogTimerRef.current = setTimeout(() => {
      if (isPreviewSeekingRef.current) {
        isPreviewSeekingRef.current = false;
        setIsPreviewLoading(false);
        if (pendingPreviewTimeRef.current !== null) {
          const next = pendingPreviewTimeRef.current;
          pendingPreviewTimeRef.current = null;
          executePreviewSeek(next);
        }
      }
    }, 500);

    try {
      videoEl.currentTime = clampedTime;
    } catch {
      isPreviewSeekingRef.current = false;
      setIsPreviewLoading(false);
      if (seekWatchdogTimerRef.current) clearTimeout(seekWatchdogTimerRef.current);
      if (loadingIndicatorTimerRef.current) clearTimeout(loadingIndicatorTimerRef.current);
    }
  }, [duration, tryRenderFromCache]);

  const schedulePreviewSeek = useCallback((targetTime: number) => {
    // Instant cache hit
    if (tryRenderFromCache(targetTime)) {
      setIsPreviewLoading(false);
      if (seekDebounceTimerRef.current) clearTimeout(seekDebounceTimerRef.current);
      return;
    }

    // Debounce seeks by 35ms during rapid cursor movement to protect decoder pipeline
    if (seekDebounceTimerRef.current) {
      clearTimeout(seekDebounceTimerRef.current);
    }
    seekDebounceTimerRef.current = setTimeout(() => {
      executePreviewSeek(targetTime);
    }, 35);
  }, [executePreviewSeek, tryRenderFromCache]);

  const handlePreviewSeeked = useCallback(() => {
    if (loadingIndicatorTimerRef.current) clearTimeout(loadingIndicatorTimerRef.current);
    if (seekWatchdogTimerRef.current) clearTimeout(seekWatchdogTimerRef.current);
    setIsPreviewLoading(false);
    isPreviewSeekingRef.current = false;

    // Draw newly decoded frame to canvas immediately
    drawVideoToCanvas();

    if (pendingPreviewTimeRef.current !== null) {
      const nextTime = pendingPreviewTimeRef.current;
      pendingPreviewTimeRef.current = null;
      executePreviewSeek(nextTime);
    }
  }, [drawVideoToCanvas, executePreviewSeek]);

  const handlePreviewLoadedMetadata = useCallback(() => {
    const videoEl = previewVideoRef.current;
    if (videoEl) {
      try {
        videoEl.currentTime = 0;
      } catch {
        // ignore
      }
    }
    if (pendingPreviewTimeRef.current !== null) {
      const t = pendingPreviewTimeRef.current;
      pendingPreviewTimeRef.current = null;
      executePreviewSeek(t);
    }
  }, [executePreviewSeek]);

  const handlePreviewError = useCallback(() => {
    if (loadingIndicatorTimerRef.current) clearTimeout(loadingIndicatorTimerRef.current);
    if (seekWatchdogTimerRef.current) clearTimeout(seekWatchdogTimerRef.current);
    setIsPreviewLoading(false);
    isPreviewSeekingRef.current = false;
  }, []);

  useEffect(() => {
    frameCacheRef.current.clear();
    setHasRenderedFrame(false);
    setIsPreviewLoading(false);
    isPreviewSeekingRef.current = false;
    pendingPreviewTimeRef.current = null;
    if (seekWatchdogTimerRef.current) clearTimeout(seekWatchdogTimerRef.current);
    if (loadingIndicatorTimerRef.current) clearTimeout(loadingIndicatorTimerRef.current);
    if (seekDebounceTimerRef.current) clearTimeout(seekDebounceTimerRef.current);

    if (previewVideoRef.current && effectiveVideoSrc) {
      try {
        previewVideoRef.current.currentTime = 0;
      } catch {
        // ignore
      }
    }
  }, [effectiveVideoSrc]);

  const handleTimelineMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!duration || !progressBarRef.current) return;
    e.preventDefault();

    const rect = progressBarRef.current.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const fraction = Math.max(0, Math.min(1, offsetX / rect.width));
    const newTime = fraction * duration;

    wasPlayingBeforeScrubRef.current = isPlaying || waitingForAudioSeekRef.current;
    clearAudioSeekWait();
    isScrubbingRef.current = true;
    backgroundAudioOnlyRef.current = false;
    browserPausedVideoInBackgroundRef.current = false;
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }

    setIsScrubbing(true);
    dragStartYRef.current = e.clientY;
    dragStartXRef.current = e.clientX;
    dragStartTimeRef.current = newTime;

    setHoverX(offsetX);
    setHoverTime(newTime);
    schedulePreviewSeek(newTime);

    if (videoRef.current) {
      videoRef.current.currentTime = newTime;
      setCurrentTimeState(newTime);
      streamingAudioBridgeRef.current?.seekTo(newTime);
      if (audioRef.current && activeAudioTrack.url) {
        const snappedT = snapAudioTimeToBuffered(audioRef.current, Math.max(0, newTime + audioSyncOffset));
        try {
          audioRef.current.currentTime = snappedT;
        } catch {
          // ignore
        }
      }
    }
  };

  useEffect(() => {
    if (!isScrubbing) return;

    const handleGlobalMouseMove = (e: MouseEvent) => {
      if (!progressBarRef.current || !duration) return;
      const rect = progressBarRef.current.getBoundingClientRect();

      const deltaY = dragStartYRef.current - e.clientY;
      const isPullUp = deltaY > 35;
      setIsPreciseSeeking(isPullUp);

      let targetTime = 0;
      if (isPullUp) {
        const deltaX = e.clientX - dragStartXRef.current;
        const timeOffset = (deltaX / 100) * 5;
        targetTime = Math.max(0, Math.min(duration, dragStartTimeRef.current + timeOffset));
        const barX = (targetTime / duration) * rect.width;
        setHoverX(barX);
      } else {
        const offsetX = e.clientX - rect.left;
        const fraction = Math.max(0, Math.min(1, offsetX / rect.width));
        targetTime = fraction * duration;
        setHoverX(Math.max(0, Math.min(rect.width, offsetX)));
      }

      setHoverTime(targetTime);
      schedulePreviewSeek(targetTime);

      if (videoRef.current) {
        videoRef.current.currentTime = targetTime;
        setCurrentTimeState(targetTime);
        if (audioRef.current && activeAudioTrack.url) {
          const snappedT = snapAudioTimeToBuffered(audioRef.current, Math.max(0, targetTime + audioSyncOffset));
          try {
            audioRef.current.currentTime = snappedT;
          } catch {
            // ignore
          }
        }
      }
    };

    const handleGlobalMouseUp = () => {
      isScrubbingRef.current = false;
      setIsScrubbing(false);
      setIsPreciseSeeking(false);

      if (videoRef.current) {
        if (wasPlayingBeforeScrubRef.current) {
          userPausedRef.current = false;
          seekToTimeRef.current(videoRef.current.currentTime, { ensurePlaying: true });
        } else {
          seekToTimeRef.current(videoRef.current.currentTime);
        }
      }
    };

    window.addEventListener('mousemove', handleGlobalMouseMove);
    window.addEventListener('mouseup', handleGlobalMouseUp);

    return () => {
      window.removeEventListener('mousemove', handleGlobalMouseMove);
      window.removeEventListener('mouseup', handleGlobalMouseUp);
    };
  }, [isScrubbing, duration, schedulePreviewSeek, activeAudioTrack, audioSyncOffset]);

  const handleTimelineMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!duration || !progressBarRef.current || isScrubbing) return;
    const rect = progressBarRef.current.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const fraction = Math.max(0, Math.min(1, offsetX / rect.width));
    const time = fraction * duration;

    setHoverX(offsetX);
    setHoverTime(time);
    setIsHoveringTimeline(true);
    schedulePreviewSeek(time);
  };

  const handleTimelineMouseEnter = () => {
    setIsHoveringTimeline(true);
  };

  const handleTimelineMouseLeave = () => {
    if (!isScrubbing) {
      setIsHoveringTimeline(false);
    }
  };

  const handleTimelineTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!duration || !progressBarRef.current || e.touches.length === 0) return;
    const touch = e.touches[0];
    const rect = progressBarRef.current.getBoundingClientRect();
    const offsetX = touch.clientX - rect.left;
    const fraction = Math.max(0, Math.min(1, offsetX / rect.width));
    const newTime = fraction * duration;

    wasPlayingBeforeScrubRef.current = isPlaying || waitingForAudioSeekRef.current;
    clearAudioSeekWait();
    isScrubbingRef.current = true;
    backgroundAudioOnlyRef.current = false;
    browserPausedVideoInBackgroundRef.current = false;
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }

    setIsScrubbing(true);
    setIsHoveringTimeline(true);
    dragStartYRef.current = touch.clientY;
    dragStartXRef.current = touch.clientX;
    dragStartTimeRef.current = newTime;

    setHoverX(offsetX);
    setHoverTime(newTime);
    schedulePreviewSeek(newTime);

    if (videoRef.current) {
      videoRef.current.currentTime = newTime;
      setCurrentTimeState(newTime);
      streamingAudioBridgeRef.current?.seekTo(newTime);
      if (audioRef.current && activeAudioTrack.url) {
        const snappedT = snapAudioTimeToBuffered(audioRef.current, Math.max(0, newTime + audioSyncOffset));
        try {
          audioRef.current.currentTime = snappedT;
        } catch {
          // ignore
        }
      }
    }
  };

  const handleTimelineTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!isScrubbing || !duration || !progressBarRef.current || e.touches.length === 0) return;
    const touch = e.touches[0];
    const rect = progressBarRef.current.getBoundingClientRect();

    const deltaY = dragStartYRef.current - touch.clientY;
    const isPullUp = deltaY > 35;
    setIsPreciseSeeking(isPullUp);

    let targetTime = 0;
    if (isPullUp) {
      const deltaX = touch.clientX - dragStartXRef.current;
      const timeOffset = (deltaX / 100) * 5;
      targetTime = Math.max(0, Math.min(duration, dragStartTimeRef.current + timeOffset));
      setHoverX((targetTime / duration) * rect.width);
    } else {
      const offsetX = touch.clientX - rect.left;
      const fraction = Math.max(0, Math.min(1, offsetX / rect.width));
      targetTime = fraction * duration;
      setHoverX(Math.max(0, Math.min(rect.width, offsetX)));
    }

    setHoverTime(targetTime);
    schedulePreviewSeek(targetTime);

    if (videoRef.current) {
      videoRef.current.currentTime = targetTime;
      setCurrentTimeState(targetTime);
      if (audioRef.current && activeAudioTrack.url) {
        const snappedT = snapAudioTimeToBuffered(audioRef.current, Math.max(0, targetTime + audioSyncOffset));
        try {
          audioRef.current.currentTime = snappedT;
        } catch {
          // ignore
        }
      }
    }
  };

  const handleTimelineTouchEnd = () => {
    isScrubbingRef.current = false;
    setIsScrubbing(false);
    setIsPreciseSeeking(false);
    setIsHoveringTimeline(false);

    if (videoRef.current) {
      if (wasPlayingBeforeScrubRef.current) {
        userPausedRef.current = false;
        seekToTime(videoRef.current.currentTime, { ensurePlaying: true });
      } else {
        seekToTime(videoRef.current.currentTime);
      }
    }
  };

  const handleTimelineKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      seek(-5);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      seek(5);
    } else if (e.key === 'Home') {
      e.preventDefault();
      seekToTime(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      if (duration) {
        seekToTime(duration);
      }
    }
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    const newMute = !isMuted;
    if (activeAudioTrack.url) {
      videoRef.current.muted = true;
      if (audioRef.current) {
        audioRef.current.muted = newMute;
        audioRef.current.volume = newMute ? 0 : volume;
      }
    } else {
      videoRef.current.muted = newMute;
      videoRef.current.volume = volume;
    }
    setIsMuted(newMute);
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!videoRef.current) return;
    const newVol = parseFloat(e.target.value);
    const shouldMute = newVol === 0;
    videoRef.current.volume = newVol;
    videoRef.current.muted = activeAudioTrack.url ? true : shouldMute;
    if (audioRef.current) {
      audioRef.current.volume = newVol;
      audioRef.current.muted = shouldMute;
    }
    setVolume(newVol);
    setIsMuted(shouldMute);
  };

  const changeSpeed = (rate: number, closeMenu: boolean = false) => {
    const clamped = Math.round(Math.min(4, Math.max(0.25, rate)) * 100) / 100;
    if (videoRef.current) {
      videoRef.current.playbackRate = clamped;
    }
    if (audioRef.current) {
      audioRef.current.playbackRate = clamped;
    }
    setPlaybackRate(clamped);
    if (closeMenu) {
      setShowSpeedMenu(false);
    }
  };

  const handleSelectAudioTrack = async (trackId: string) => {
    const switchSeq = ++audioSwitchSeqRef.current;
    setSelectedAudioTrackId(trackId);
    setShowAudioMenu(false);

    const track = allAudioTracks.find(t => t.id === trackId);
    const trackLabel = track ? track.label : 'Default';
    setResumeNotice(`Audio: ${trackLabel}`);
    setTimeout(() => setResumeNotice(''), 3000);

    if (!videoRef.current) return;

    // 0. HLS / MPEG-DASH multi-track stream audio switching
    if (trackId.startsWith('hls_audio_') && hlsRef.current && track?.internalIndex !== undefined) {
      activeAudioSourceMetaRef.current = null;
      hlsRef.current.audioTrack = track.internalIndex;
      return;
    }
    if (trackId.startsWith('dash_audio_') && dashPlayerRef.current && track?.internalIndex !== undefined) {
      activeAudioSourceMetaRef.current = null;
      const dashTracks = dashPlayerRef.current.getTracksFor('audio') || [];
      if (dashTracks[track.internalIndex]) {
        dashPlayerRef.current.setCurrentTrack(dashTracks[track.internalIndex]);
      }
      return;
    }

    if (trackId === 'default') {
      const primaryAudio = mediaInfo?.audioTracks?.[0];
      if (streamingAudioUrl && streamingAudioTrackKey === 'default') {
        activeAudioSourceMetaRef.current = {
          trackId: 'default',
          streamIndex: 0,
          codec: primaryAudio?.codec,
          isEmbedded: true,
          isStreamingBridge: true,
        };
        playExternalAudio(streamingAudioUrl);
        return;
      }
      const bridgedDefaultUrl = extractedBlobUrls['default'];
      if (bridgedDefaultUrl) {
        activeAudioSourceMetaRef.current = {
          trackId: 'default',
          streamIndex: 0,
          codec: primaryAudio?.codec,
          isEmbedded: true,
          isStreamingBridge: false,
        };
        playExternalAudio(bridgedDefaultUrl);
        return;
      }
      if (fileObj && primaryAudio && primaryAudio.browserSupported === false) {
        await runUniversalAudioBridge(fileObj, 0, primaryAudio.codec, activeLessonSessionRef.current, 'default');
        return;
      }
      destroyStreamingAudioBridge();
      activeAudioSourceMetaRef.current = null;
      if (audioRef.current) {
        audioRef.current.pause();
      }
      const videoEl = videoRef.current as any;
      if (videoEl.audioTracks && videoEl.audioTracks.length > 0) {
        for (let i = 0; i < videoEl.audioTracks.length; i++) {
          videoEl.audioTracks[i].enabled = (i === 0);
        }
      }
      setActiveEngine(prev => prev === 'ffmpeg-audio-bridge' ? 'native' : prev);
      videoRef.current.muted = isMuted;
      videoRef.current.volume = volume;
      return;
    }

    // 1. Check if browser supports native container audioTracks ONLY when no local fileObj is available
    // (Chromium's experimental video.audioTracks frequently skips surround tracks or goes silent on MKV/MP4 switches!)
    const videoEl = videoRef.current as any;
    const isCodecSupportedNatively = !track?.codec || ['AAC', 'MP3', 'Opus', 'Vorbis', 'FLAC'].includes(track.codec);
    const targetIdx = track?.embeddedIndex !== undefined ? track.embeddedIndex : (track?.internalIndex ?? 0);
    if (
      !fileObj &&
      videoEl.audioTracks &&
      videoEl.audioTracks.length > 1 &&
      isCodecSupportedNatively &&
      targetIdx >= 0 &&
      targetIdx < videoEl.audioTracks.length
    ) {
      destroyStreamingAudioBridge();
      activeAudioSourceMetaRef.current = null;
      if (audioRef.current) audioRef.current.pause();
      for (let i = 0; i < videoEl.audioTracks.length; i++) {
        videoEl.audioTracks[i].enabled = (i === targetIdx);
      }
      videoRef.current.muted = isMuted;
      videoRef.current.volume = volume;
      return;
    }

    const streamIndex = track?.embeddedIndex !== undefined ? track.embeddedIndex : 0;

    // 2. If it's an external URL (already has track.url or cached in extractedBlobUrls)
    const targetUrl = track?.url || extractedBlobUrls[trackId];
    if (targetUrl) {
      if (streamingAudioTrackKey !== trackId) {
        destroyStreamingAudioBridge();
      }
      activeAudioSourceMetaRef.current = {
        trackId: track?.id || trackId,
        streamIndex,
        codec: track?.codec,
        isEmbedded: track?.isEmbedded,
        isStreamingBridge: streamingAudioTrackKey === trackId,
      };
      playExternalAudio(targetUrl);
      return;
    }

    // 3. Embedded track extraction: try instant pure-JS MP4 AAC demuxer first, then Universal FFmpeg Codec Engine (MKV/AVI/TS/MOV/AC-3/E-AC-3/DTS/TrueHD/Opus/FLAC/WMA/MP3)
    if (track?.isEmbedded && fileObj) {
      setIsExtractingAudio(true);
      setResumeNotice(`Demuxing ${track.label}...`);
      const sessionId = activeLessonSessionRef.current;
      try {
        const targetTrackId = track.trackId || (track.embeddedIndex !== undefined ? track.embeddedIndex + 1 : 1);

        // Fast path: Pure JS zero-copy ISO-BMFF extraction for AAC in MP4/MOV (~15ms)
        let extractedUrl = await extractMp4AudioTrack(fileObj, targetTrackId);
        if (switchSeq !== audioSwitchSeqRef.current || sessionId !== activeLessonSessionRef.current) {
          if (extractedUrl) URL.revokeObjectURL(extractedUrl);
          return;
        }

        // Second fast path: Lossless zero-reencode stream copy (`-c:a copy`) for native 1-2ch codecs
        // (AAC, MP3, Opus, Vorbis, FLAC) on small files (<= 25 MB) -> ~0.2-0.5s one-shot;
        // Larger containers, multi-channel streams, or copy failures escalate immediately to real-time MSE StreamingAudioBridge!
        if (!extractedUrl) {
          const mseSupported = isStreamingAudioBridgeSupported();
          const canFastCopy = canStreamCopyAudioCodec(track.codec, track.channels) && fileObj.size <= 25 * 1024 * 1024;
          const shouldStreamInRealtime = mseSupported && !canFastCopy;

          if (shouldStreamInRealtime) {
            await runUniversalAudioBridge(fileObj, streamIndex, track.codec, sessionId, track.id);
            if (switchSeq === audioSwitchSeqRef.current) {
              setIsExtractingAudio(false);
            }
            return;
          }

          destroyStreamingAudioBridge();
          try {
            extractedUrl = await extractUniversalAudioTrack(
              fileObj,
              streamIndex,
              track.codec,
              (prog) => {
                if (sessionId !== activeLessonSessionRef.current || switchSeq !== audioSwitchSeqRef.current) return;
                setAudioBridgeProgress(prog);
              },
              { copyOnly: mseSupported, channels: track.channels }
            );
          } catch (copyErr) {
            if (switchSeq !== audioSwitchSeqRef.current || sessionId !== activeLessonSessionRef.current) {
              return;
            }
            if (mseSupported) {
              console.info('[VideoPlayer] Fast stream-copy unavailable, switching to StreamingAudioBridge:', copyErr);
              setAudioBridgeProgress(null);
              await runUniversalAudioBridge(fileObj, streamIndex, track.codec, sessionId, track.id);
              if (switchSeq === audioSwitchSeqRef.current) {
                setIsExtractingAudio(false);
              }
              return;
            }
            throw copyErr;
          }
          if (sessionId === activeLessonSessionRef.current && switchSeq === audioSwitchSeqRef.current) {
            setAudioBridgeProgress(null);
          }
        } else {
          destroyStreamingAudioBridge();
        }

        if (sessionId !== activeLessonSessionRef.current || switchSeq !== audioSwitchSeqRef.current) {
          if (extractedUrl) URL.revokeObjectURL(extractedUrl);
          return;
        }

        if (extractedUrl) {
          ownedAudioBlobUrlsRef.current.add(extractedUrl);
          activeAudioSourceMetaRef.current = {
            trackId: track.id,
            streamIndex,
            codec: track.codec,
            isEmbedded: true,
            isStreamingBridge: false,
          };
          setExtractedBlobUrls(prev => ({ ...prev, [track.id]: extractedUrl! }));
          playExternalAudio(extractedUrl);
          setActiveEngine(prev => prev === 'native' ? 'ffmpeg-audio-bridge' : prev);
          setResumeNotice(`Playing: ${track.label}`);
          setTimeout(() => setResumeNotice(''), 3000);
        } else {
          setResumeNotice(`Could not extract ${track.label}`);
          setTimeout(() => setResumeNotice(''), 4000);
        }
      } catch (err) {
        if (switchSeq === audioSwitchSeqRef.current) {
          console.warn('Audio extraction error:', err);
          setAudioBridgeProgress(null);
          setResumeNotice(`Failed to decode ${track.label}`);
          setTimeout(() => setResumeNotice(''), 3500);
        }
      } finally {
        if (switchSeq === audioSwitchSeqRef.current) {
          setIsExtractingAudio(false);
        }
      }
    }
  };

  const playExternalAudio = (url: string) => {
    if (!videoRef.current) return;
    videoRef.current.muted = true;
    const a = audioRef.current;
    if (a) {
      if (a.dataset.boundSrc !== url) {
        a.dataset.boundSrc = url;
        a.src = url;
      }
      a.playbackRate = videoRef.current.playbackRate || playbackRate;
      a.volume = isMuted ? 0 : volume;
      a.muted = isMuted;
      if (a.readyState >= 1) {
        const rawT = Math.max(0, videoRef.current.currentTime + audioSyncOffset);
        const snappedT = snapAudioTimeToBuffered(a, rawT);
        try {
          a.currentTime = snappedT;
        } catch {
          // ignore until metadata loads
        }
      }
      if (!videoRef.current.paused && !userPausedRef.current) {
        markPlayTransition();
        a.play().catch(e => console.log('Audio track playback error:', e));
      }
    }
  };

  const handleCustomAudioUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const url = URL.createObjectURL(file);
    ownedAudioBlobUrlsRef.current.add(url);
    const baseName = file.name.replace(/\.[^/.]+$/, '');
    const newTrack: AudioTrackOption = {
      id: `custom_${Date.now()}`,
      label: `${baseName} (Custom)`,
      url,
      isCustom: true
    };
    setCustomAudioTracks(prev => [...prev, newTrack]);
    handleSelectAudioTrack(newTrack.id);
    e.target.value = '';
  };

  const adjustAudioSync = (delta: number) => {
    const newOffset = Math.round((audioSyncOffset + delta) * 10) / 10;
    if (newOffset >= -5 && newOffset <= 5) {
      audioSyncOffsetRef.current = newOffset;
      setAudioSyncOffset(newOffset);
      if (audioRef.current && videoRef.current && activeAudioTrack.url) {
        const snappedT = snapAudioTimeToBuffered(
          audioRef.current,
          Math.max(0, videoRef.current.currentTime + newOffset)
        );
        try {
          audioRef.current.currentTime = snappedT;
        } catch {
          // ignore
        }
      }
    }
  };

  const cycleAudioTrack = () => {
    if (allAudioTracks.length <= 1) return;
    const currentIndex = allAudioTracks.findIndex(t => t.id === selectedAudioTrackId);
    const nextIndex = (currentIndex + 1) % allAudioTracks.length;
    handleSelectAudioTrack(allAudioTracks[nextIndex].id);
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;

    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().then(() => {
        setIsFullscreen(true);
      }).catch(err => console.log('Fullscreen error:', err));
    } else {
      document.exitFullscreen();
      setIsFullscreen(false);
    }
  };

  // Sync PiP events & close second-screen cast window on unmount
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onEnterPiP = () => setIsInPiP(true);
    const onLeavePiP = () => setIsInPiP(false);
    v.addEventListener('enterpictureinpicture', onEnterPiP);
    v.addEventListener('leavepictureinpicture', onLeavePiP);
    return () => {
      v.removeEventListener('enterpictureinpicture', onEnterPiP);
      v.removeEventListener('leavepictureinpicture', onLeavePiP);
      if (secondScreenWinRef.current && !secondScreenWinRef.current.closed) {
        try { secondScreenWinRef.current.close(); } catch { /* ignore */ }
      }
    };
  }, []);

  const handleWirelessCast = async () => {
    setShowCastMenu(false);
    if (!videoRef.current) return;
    const res = await promptWirelessCast(videoRef.current);
    setResumeNotice(res.message);
    setTimeout(() => setResumeNotice(''), 4500);
  };

  const handleTogglePiP = async () => {
    setShowCastMenu(false);
    if (!videoRef.current) return;
    try {
      const entered = await toggleVideoPiP(videoRef.current);
      setIsInPiP(entered);
      setResumeNotice(entered ? 'Picture-in-Picture Active' : 'Exited Picture-in-Picture');
      setTimeout(() => setResumeNotice(''), 2500);
    } catch (err: any) {
      setResumeNotice(err?.message || 'Picture-in-Picture unavailable');
      setTimeout(() => setResumeNotice(''), 3000);
    }
  };

  const handleToggleSecondScreen = () => {
    setShowCastMenu(false);
    if (secondScreenWinRef.current && !secondScreenWinRef.current.closed) {
      secondScreenWinRef.current.close();
      secondScreenWinRef.current = null;
      setIsSecondScreenOpen(false);
      setResumeNotice('Closed Second-Screen Cast Window');
      setTimeout(() => setResumeNotice(''), 2500);
      return;
    }
    if (!videoRef.current) return;
    const win = openSecondScreenCastWindow(videoRef.current, lessonName, () => {
      secondScreenWinRef.current = null;
      setIsSecondScreenOpen(false);
    });
    if (win) {
      secondScreenWinRef.current = win;
      setIsSecondScreenOpen(true);
      setResumeNotice('Casting to Second-Screen Cinema Window — drag to TV/Monitor & click Fullscreen');
      setTimeout(() => setResumeNotice(''), 4500);
    } else {
      setResumeNotice('Popup blocked — allow popups for Second-Screen TV Cinema Window');
      setTimeout(() => setResumeNotice(''), 4000);
    }
  };

  // Sync fullscreen state in case user exits using ESC key
  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  const persistCaptionsPref = useCallback((enabled: boolean) => {
    try {
      localStorage.setItem('orbit_captions_enabled', String(enabled));
    } catch {
      // ignore
    }
  }, []);

  const handleChangeSubtitleSize = useCallback((size: SubtitleFontSize) => {
    setSubtitleFontSize(size);
    try {
      localStorage.setItem('orbit_subtitle_size', size);
    } catch {
      // ignore
    }
  }, []);

  const adjustSubtitleSync = useCallback((delta: number) => {
    setSubtitleSyncOffset(prev => {
      const next = Math.round((prev + delta) * 100) / 100;
      subtitleSyncOffsetRef.current = next;
      return next;
    });
  }, []);

  const updateRenderedSubtitleLines = useCallback((nextLines: string[]) => {
    const prev = lastRenderedCueTextsRef.current;
    if (prev.length === nextLines.length && prev.every((v, idx) => v === nextLines[idx])) {
      return;
    }
    lastRenderedCueTextsRef.current = nextLines;
    setActiveSubtitleLines(nextLines);
  }, []);

  const evaluateParsedCuesAtTime = useCallback((videoTime: number) => {
    const cues = activeParsedCuesRef.current;
    if (!cues || cues.length === 0) {
      updateRenderedSubtitleLines([]);
      return;
    }
    // Positive delay means subtitles appear later -> look up cue at (videoTime - delay)
    const lookupTime = videoTime - subtitleSyncOffsetRef.current;
    const active: string[] = [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (cue.startTime > lookupTime) break;
      if (lookupTime >= cue.startTime && lookupTime <= cue.endTime) {
        active.push(cue.text);
      }
    }
    updateRenderedSubtitleLines(active);
  }, [updateRenderedSubtitleLines]);

  const readActiveStreamCues = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || !videoEl.textTracks) return;
    const orbitTracks = new Set<TextTrack>();
    trackElementsRef.current.forEach((el) => {
      if (el?.track) orbitTracks.add(el.track);
    });

    const lines: string[] = [];
    const textTracks = videoEl.textTracks;
    for (let i = 0; i < textTracks.length; i++) {
      const tt = textTracks[i];
      if (orbitTracks.has(tt)) continue;
      if (tt.mode === 'disabled') continue;
      if (!isInPiPRef.current && tt.mode === 'showing') {
        try {
          tt.mode = 'hidden';
        } catch {
          // ignore
        }
      }
      if (tt.activeCues && tt.activeCues.length > 0) {
        for (let c = 0; c < tt.activeCues.length; c++) {
          const cue = tt.activeCues[c] as any;
          if (typeof cue?.text === 'string' && cue.text.trim()) {
            lines.push(cue.text.trim());
          }
        }
      }
    }
    updateRenderedSubtitleLines(lines);
  }, [updateRenderedSubtitleLines]);

  readActiveStreamCuesRef.current = readActiveStreamCues;

  // Ref for selecting a newly added custom/extracted track cleanly once it lands in allSubtitles
  const pendingSelectSubtitleIdRef = useRef<string | null>(null);
  useEffect(() => {
    const pendingId = pendingSelectSubtitleIdRef.current;
    if (!pendingId) return;
    const idx = allSubtitles.findIndex(t => t.id === pendingId);
    if (idx !== -1) {
      pendingSelectSubtitleIdRef.current = null;
      setSelectedSubtitleIndex(idx);
      setIsSubtitlesOn(true);
      persistCaptionsPref(true);
    }
  }, [allSubtitles, persistCaptionsPref]);

  // Keep native HTML5 <track> elements synchronized (disabled in normal/fullscreen to avoid duplicate captions,
  // enabled in Picture-in-Picture so floating PiP windows display native captions!)
  const syncOrbitTrackElements = useCallback(() => {
    const activeId = activeSubtitleTrack?.id;
    trackElementsRef.current.forEach((el, trackKey) => {
      if (!el?.track) return;
      const shouldShowNative = Boolean(isInPiPRef.current && activeId && trackKey === activeId);
      const desiredMode: TextTrackMode = shouldShowNative ? 'showing' : 'disabled';
      if (el.track.mode !== desiredMode) {
        try {
          el.track.mode = desiredMode;
        } catch {
          // ignore
        }
      }
    });
  }, [activeSubtitleTrack?.id]);

  // Helper: FFmpeg WASM fallback extractor (only used for non-MKV/MP4 containers or rare edge-case streams)
  const extractEmbeddedViaFfmpeg = useCallback(async (sub: DetectedSubtitleTrack, sessionId: number) => {
    if (!fileObj || isExtractingSubtitle) return;
    if (ffmpegSubFallbackAttemptedRef.current.has(sub.id)) return;
    ffmpegSubFallbackAttemptedRef.current.add(sub.id);

    setIsExtractingSubtitle(true);
    setSubtitleExtractProgress({
      stage: 'loading-core',
      progress: 5,
      message: `Extracting subtitle: ${sub.label}...`
    });
    try {
      const extracted = await extractUniversalSubtitleTrack(fileObj, sub.streamIndex, (prog) => {
        if (sessionId !== activeLessonSessionRef.current) return;
        setSubtitleExtractProgress(prog);
      });
      if (sessionId !== activeLessonSessionRef.current) {
        URL.revokeObjectURL(extracted.url);
        return;
      }
      const parsed = parseVttToCues(extracted.vttText);
      customSubtitleBlobUrlsRef.current.add(extracted.url);
      parsedCuesCacheRef.current.set(sub.id, parsed);
      setEmbeddedVttUrls(prev => ({ ...prev, [sub.id]: extracted.url }));
      if (activeEmbeddedTrackIdRef.current === sub.trackId) {
        activeParsedCuesRef.current = parsed;
        setSubtitleCuesVersion(v => v + 1);
      }
      showTimedNotice(`Captions Ready: ${sub.label}`, 2500);
    } catch (err: any) {
      if (sessionId !== activeLessonSessionRef.current) return;
      console.warn('[VideoPlayer] FFmpeg embedded subtitle fallback failed:', err);
      showTimedNotice(err?.message || `Could not extract ${sub.label}`, 3800);
    } finally {
      if (sessionId === activeLessonSessionRef.current) {
        setIsExtractingSubtitle(false);
        setSubtitleExtractProgress(null);
      }
    }
  }, [fileObj, isExtractingSubtitle, showTimedNotice]);

  // 1. Load & parse cues for URL/VTT tracks, instant streaming MKV/WebM/MP4 embedded tracks, or HLS/DASH/native streams
  useEffect(() => {
    let cancelled = false;
    const track = activeSubtitleTrack;
    activeEmbeddedTrackIdRef.current = track?.sourceType === 'embedded' ? (track.embeddedTrack?.trackId ?? null) : null;

    if (!track) {
      activeParsedCuesRef.current = [];
      updateRenderedSubtitleLines([]);
      if (hlsRef.current) {
        try {
          hlsRef.current.subtitleDisplay = false;
          hlsRef.current.subtitleTrack = -1;
        } catch {
          // ignore
        }
      }
      if (dashPlayerRef.current) {
        try {
          dashPlayerRef.current.enableText(false);
          dashPlayerRef.current.setTextTrack(-1);
        } catch {
          // ignore
        }
      }
      if (videoRef.current?.textTracks) {
        const tracks = videoRef.current.textTracks;
        for (let i = 0; i < tracks.length; i++) {
          try {
            tracks[i].mode = 'disabled';
          } catch {
            // ignore
          }
        }
      }
      syncOrbitTrackElements();
      return;
    }

    // Stream-managed tracks (HLS / MPEG-DASH / native browser container)
    if (track.sourceType === 'hls' || track.sourceType === 'dash' || track.sourceType === 'native') {
      activeParsedCuesRef.current = [];
      syncOrbitTrackElements();

      if (track.sourceType === 'hls' && hlsRef.current && typeof track.streamTrackIndex === 'number') {
        try {
          hlsRef.current.subtitleDisplay = isInPiP;
          hlsRef.current.subtitleTrack = track.streamTrackIndex;
        } catch (err) {
          console.warn('[VideoPlayer] Failed switching HLS subtitle track:', err);
        }
      } else if (track.sourceType === 'dash' && dashPlayerRef.current && typeof track.streamTrackIndex === 'number') {
        try {
          dashPlayerRef.current.setTextTrack(track.streamTrackIndex);
          dashPlayerRef.current.enableText(true);
        } catch (err) {
          console.warn('[VideoPlayer] Failed switching DASH subtitle track:', err);
        }
      } else if (track.sourceType === 'native' && videoRef.current?.textTracks && typeof track.streamTrackIndex === 'number') {
        const orbitTracks = new Set<TextTrack>();
        trackElementsRef.current.forEach((el) => {
          if (el?.track) orbitTracks.add(el.track);
        });
        let nativeIdx = 0;
        for (let i = 0; i < videoRef.current.textTracks.length; i++) {
          const tt = videoRef.current.textTracks[i];
          if (orbitTracks.has(tt)) continue;
          try {
            tt.mode = nativeIdx === track.streamTrackIndex ? (isInPiP ? 'showing' : 'hidden') : 'disabled';
          } catch {
            // ignore
          }
          nativeIdx++;
        }
      }

      readActiveStreamCues();
      return;
    }

    // Disable any active stream subtitle engine when using embedded/companion/custom tracks
    if (hlsRef.current) {
      try {
        hlsRef.current.subtitleDisplay = false;
        hlsRef.current.subtitleTrack = -1;
      } catch {
        // ignore
      }
    }
    if (dashPlayerRef.current) {
      try {
        dashPlayerRef.current.enableText(false);
        dashPlayerRef.current.setTextTrack(-1);
      } catch {
        // ignore
      }
    }
    syncOrbitTrackElements();

    // Instant Embedded Container Subtitles (MKV / WebM / MP4 / MOV — 100% pure-JS fast path with FFmpeg fallback)
    if (track.sourceType === 'embedded' && track.embeddedTrack && fileObj) {
      const sub = track.embeddedTrack;
      const sessionId = activeLessonSessionRef.current;

      // 0ms cache hit if already fully extracted!
      const cachedEmbedded = parsedCuesCacheRef.current.get(sub.id);
      if (cachedEmbedded) {
        activeParsedCuesRef.current = cachedEmbedded;
        setSubtitleCuesVersion(v => v + 1);
        return;
      }

      const containerUpper = (mediaInfo?.container || '').toUpperCase();
      const extLower = (mediaInfo?.extension || fileObj.name.split('.').pop() || '').toLowerCase();
      const isMkvOrWebm = containerUpper.includes('MKV') || containerUpper.includes('MATROSKA') || containerUpper.includes('WEBM') || extLower === 'mkv' || extLower === 'webm';
      const isMp4Family = containerUpper.includes('MP4') || containerUpper.includes('QUICKTIME') || containerUpper.includes('3GPP') || ['mp4', 'm4v', 'mov', 'qt', '3gp'].includes(extLower);

      if (isMkvOrWebm) {
        // Serve any already-demuxed cues for this track immediately (0ms language switching!)
        const existingStreamed = mkvCuesByTrackRef.current.get(sub.trackId);
        if (existingStreamed && existingStreamed.length > 0) {
          activeParsedCuesRef.current = existingStreamed;
          setSubtitleCuesVersion(v => v + 1);
        } else {
          activeParsedCuesRef.current = [];
          updateRenderedSubtitleLines([]);
        }

        const currentPlayhead = videoRef.current?.currentTime || 0;

        if (!mkvSubExtractorRef.current && !mkvExtractionCompleteRef.current) {
          const extractor = new StreamingMkvSubtitleExtractor({
            file: fileObj,
            initialTimeSec: currentPlayhead,
            onProgress: (prog) => {
              if (sessionId !== activeLessonSessionRef.current) return;
              if (prog.state === 'ready') {
                setStreamingSubProgress(null);
              } else if (prog.state === 'error') {
                setStreamingSubProgress(null);
              } else {
                setStreamingSubProgress(prog);
              }
            },
            onCuesUpdate: (cuesMap, isComplete) => {
              if (sessionId !== activeLessonSessionRef.current) return;
              mkvCuesByTrackRef.current = cuesMap;
              if (isComplete) {
                mkvExtractionCompleteRef.current = true;
                setStreamingSubProgress(null);

                // Cache complete cues & build WebVTT Blob URLs for PiP for every extracted embedded track
                const newUrls: Record<string, string> = {};
                cuesMap.forEach((trackCues, trackNum) => {
                  const trackIdKey = `embedded_sub_${trackNum}`;
                  parsedCuesCacheRef.current.set(trackIdKey, trackCues);
                  if (trackCues.length > 0) {
                    const vttBlob = new Blob([cuesToWebVtt(trackCues)], { type: 'text/vtt;charset=utf-8' });
                    const vttUrl = URL.createObjectURL(vttBlob);
                    customSubtitleBlobUrlsRef.current.add(vttUrl);
                    newUrls[trackIdKey] = vttUrl;
                  }
                });
                if (Object.keys(newUrls).length > 0) {
                  setEmbeddedVttUrls(prev => ({ ...prev, ...newUrls }));
                }
              }

              const activeTrackNum = activeEmbeddedTrackIdRef.current;
              if (activeTrackNum !== null) {
                const liveCues = cuesMap.get(activeTrackNum) || [];
                activeParsedCuesRef.current = liveCues;
                setSubtitleCuesVersion(v => v + 1);

                // Automatic FFmpeg fallback ONLY if pure-JS complete scan found 0 cues for the active track
                if (isComplete && liveCues.length === 0) {
                  const activeMeta = embeddedSubtitles.find(e => e.trackId === activeTrackNum);
                  if (activeMeta && activeMeta.textBased) {
                    extractEmbeddedViaFfmpeg(activeMeta, sessionId);
                  }
                }
              }
            }
          });
          mkvSubExtractorRef.current = extractor;
          extractor.start();
        } else if (mkvSubExtractorRef.current && !mkvExtractionCompleteRef.current) {
          mkvSubExtractorRef.current.prioritizeTime(currentPlayhead);
        } else if (mkvExtractionCompleteRef.current && (!existingStreamed || existingStreamed.length === 0)) {
          extractEmbeddedViaFfmpeg(sub, sessionId);
        }
        return;
      }

      if (isMp4Family) {
        activeParsedCuesRef.current = [];
        updateRenderedSubtitleLines([]);
        extractMp4SubtitleTrack(fileObj, sub.trackId)
          .then((fastVtt) => {
            if (cancelled || sessionId !== activeLessonSessionRef.current) return;
            if (fastVtt && fastVtt.includes('-->')) {
              const parsed = parseVttToCues(fastVtt);
              parsedCuesCacheRef.current.set(sub.id, parsed);
              const vttBlob = new Blob([fastVtt], { type: 'text/vtt;charset=utf-8' });
              const vttUrl = URL.createObjectURL(vttBlob);
              customSubtitleBlobUrlsRef.current.add(vttUrl);
              setEmbeddedVttUrls(prev => ({ ...prev, [sub.id]: vttUrl }));
              if (activeEmbeddedTrackIdRef.current === sub.trackId) {
                activeParsedCuesRef.current = parsed;
                setSubtitleCuesVersion(v => v + 1);
              }
            } else {
              // Fragmented MP4 or non-tx3g/wvtt -> fall back to FFmpeg WASM
              extractEmbeddedViaFfmpeg(sub, sessionId);
            }
          })
          .catch(() => {
            if (cancelled || sessionId !== activeLessonSessionRef.current) return;
            extractEmbeddedViaFfmpeg(sub, sessionId);
          });
        return () => {
          cancelled = true;
        };
      }

      // Exotic containers (MPEG-TS, AVI, etc.) -> FFmpeg WASM extraction
      extractEmbeddedViaFfmpeg(sub, sessionId);
      return;
    }

    // URL / VTT-backed tracks (companion folder or user-uploaded custom subtitle)
    const cacheKey = track.url || track.id || '';
    const cached = cacheKey ? parsedCuesCacheRef.current.get(cacheKey) : undefined;
    if (cached) {
      activeParsedCuesRef.current = cached;
      setSubtitleCuesVersion(v => v + 1);
      return;
    }

    if (track.vttText) {
      const parsed = parseVttToCues(track.vttText);
      if (cacheKey) parsedCuesCacheRef.current.set(cacheKey, parsed);
      activeParsedCuesRef.current = parsed;
      setSubtitleCuesVersion(v => v + 1);
      return;
    }

    if (track.url) {
      fetch(track.url)
        .then(res => res.text())
        .then(raw => {
          if (cancelled) return;
          const vtt = convertSubtitleToVtt(raw, `${track.label}.vtt`);
          const parsed = parseVttToCues(vtt);
          if (cacheKey) parsedCuesCacheRef.current.set(cacheKey, parsed);
          activeParsedCuesRef.current = parsed;
          setSubtitleCuesVersion(v => v + 1);
        })
        .catch(err => {
          if (cancelled) return;
          console.warn('[VideoPlayer] Failed loading subtitle cues from URL:', err);
          activeParsedCuesRef.current = [];
          updateRenderedSubtitleLines([]);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [
    activeSubtitleTrack,
    fileObj,
    mediaInfo,
    embeddedSubtitles,
    isInPiP,
    syncOrbitTrackElements,
    readActiveStreamCues,
    updateRenderedSubtitleLines,
    extractEmbeddedViaFfmpeg
  ]);

  // 2. Listen to video.textTracks cuechange & addtrack for HLS / DASH / native stream subtitles
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl || !videoEl.textTracks) return;
    const textTracks = videoEl.textTracks;
    const isStreamSub =
      activeSubtitleTrack?.sourceType === 'hls' ||
      activeSubtitleTrack?.sourceType === 'dash' ||
      activeSubtitleTrack?.sourceType === 'native';

    const boundTracks: TextTrack[] = [];

    const handleCueChange = () => {
      if (isStreamSub) {
        readActiveStreamCues();
      }
    };

    const bindTrack = (tt: TextTrack) => {
      const orbitTracks = new Set<TextTrack>();
      trackElementsRef.current.forEach((el) => {
        if (el?.track) orbitTracks.add(el.track);
      });
      if (orbitTracks.has(tt)) return;
      if (!boundTracks.includes(tt)) {
        tt.addEventListener('cuechange', handleCueChange);
        boundTracks.push(tt);
      }
    };

    const discoverNativeTracks = () => {
      if (activeEngine !== 'native') return;
      const orbitTracks = new Set<TextTrack>();
      trackElementsRef.current.forEach((el) => {
        if (el?.track) orbitTracks.add(el.track);
      });
      const nativeSubs: SubtitleTrackUrl[] = [];
      let nativeIdx = 0;
      for (let i = 0; i < textTracks.length; i++) {
        const tt = textTracks[i];
        if (orbitTracks.has(tt)) continue;
        if (tt.kind === 'subtitles' || tt.kind === 'captions') {
          const langCode = tt.language || 'und';
          const resolved = langCode !== 'und' ? resolveLanguageName(langCode) : '';
          nativeSubs.push({
            id: `native_sub_${nativeIdx}_${langCode}`,
            label: tt.label || resolved || `Track ${nativeIdx + 1}`,
            srclang: langCode,
            url: '',
            sourceType: 'native',
            streamTrackIndex: nativeIdx
          });
        }
        nativeIdx++;
      }
      if (nativeSubs.length > 0) {
        setStreamSubtitleTracks(prev => {
          if (prev.length === nativeSubs.length && prev.every((p, idx) => p.id === nativeSubs[idx].id)) {
            return prev;
          }
          return nativeSubs;
        });
      }
    };

    for (let i = 0; i < textTracks.length; i++) {
      bindTrack(textTracks[i]);
    }
    discoverNativeTracks();
    if (isStreamSub) readActiveStreamCues();

    const handleAddTrack = (evt: TrackEvent) => {
      if (evt.track) bindTrack(evt.track);
      discoverNativeTracks();
      if (isStreamSub) readActiveStreamCues();
    };
    const handleTrackChange = () => {
      if (isStreamSub) readActiveStreamCues();
    };

    textTracks.addEventListener('addtrack', handleAddTrack);
    textTracks.addEventListener('change', handleTrackChange);

    return () => {
      textTracks.removeEventListener('addtrack', handleAddTrack);
      textTracks.removeEventListener('change', handleTrackChange);
      boundTracks.forEach(tt => tt.removeEventListener('cuechange', handleCueChange));
    };
  }, [activeSubtitleTrack, activeEngine, isInPiP, readActiveStreamCues]);

  // 3. Immediate cue evaluation (works even while paused!) + smooth 60fps rAF cue sync during playback
  useEffect(() => {
    if (!isSubtitlesActive) {
      updateRenderedSubtitleLines([]);
      return;
    }
    const isStreamSub =
      activeSubtitleTrack?.sourceType === 'hls' ||
      activeSubtitleTrack?.sourceType === 'dash' ||
      activeSubtitleTrack?.sourceType === 'native';

    if (isStreamSub) {
      readActiveStreamCues();
      return;
    }

    const currentT = videoRef.current ? videoRef.current.currentTime : currentTimeState;
    evaluateParsedCuesAtTime(currentT);

    if (!isPlaying) return;

    let rafId = 0;
    const tick = () => {
      if (videoRef.current) {
        evaluateParsedCuesAtTime(videoRef.current.currentTime);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [
    isSubtitlesActive,
    activeSubtitleTrack,
    subtitleCuesVersion,
    subtitleSyncOffset,
    isPlaying,
    evaluateParsedCuesAtTime,
    readActiveStreamCues,
    updateRenderedSubtitleLines
  ]);

  // 4. Mirror live subtitle cues onto open Second-Screen / TV Cast window
  useEffect(() => {
    if (!isSecondScreenOpen) return;
    updateSecondScreenSubtitle(secondScreenWinRef.current, isSubtitlesActive ? activeSubtitleLines : []);
  }, [isSecondScreenOpen, isSubtitlesActive, activeSubtitleLines]);

  const toggleSubtitles = useCallback(() => {
    setShowSubtitleMenu(false);
    setShowAudioMenu(false);
    setShowSpeedMenu(false);
    setShowQualityMenu(false);
    setShowCastMenu(false);

    if (allSubtitles.length === 0) {
      if (bitmapEmbeddedSubtitles.length > 0) {
        setShowSubtitleMenu(true);
        showTimedNotice('Embedded tracks are bitmap-only (PGS/VobSub) — load an external .srt or .vtt file', 3800);
        return;
      }

      if (subtitleFileInputRef.current) {
        subtitleFileInputRef.current.click();
      }
      showTimedNotice('No subtitles found in video — choose a .vtt, .srt, .ass, or .sub file', 3500);
      return;
    }

    const newOn = !isSubtitlesActive;
    setIsSubtitlesOn(newOn);
    persistCaptionsPref(newOn);

    if (newOn) {
      const targetIdx = safeSubtitleIndex >= 0 ? safeSubtitleIndex : 0;
      if (targetIdx !== selectedSubtitleIndex) setSelectedSubtitleIndex(targetIdx);
      const activeTrack = allSubtitles[targetIdx] || allSubtitles[0];
      showTimedNotice(`Captions On (${activeTrack?.label || 'Active'})`, 2500);
    } else {
      showTimedNotice('Captions Off', 2200);
    }
  }, [
    allSubtitles,
    bitmapEmbeddedSubtitles,
    isSubtitlesActive,
    safeSubtitleIndex,
    selectedSubtitleIndex,
    persistCaptionsPref,
    showTimedNotice
  ]);

  toggleSubtitlesRef.current = toggleSubtitles;

  const handleSelectSubtitleTrack = (index: number) => {
    if (index === -1) {
      setIsSubtitlesOn(false);
      persistCaptionsPref(false);
      showTimedNotice('Captions Off', 2200);
    } else {
      setSelectedSubtitleIndex(index);
      setIsSubtitlesOn(true);
      persistCaptionsPref(true);
      const activeTrack = allSubtitles[index];
      showTimedNotice(`Captions: ${activeTrack?.label || 'Active'}`, 2500);
    }
    setShowSubtitleMenu(false);
  };

  const handleCustomSubtitleLoad = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const rawText = await decodeSubtitleFile(file);
      const vttText = convertSubtitleToVtt(rawText, file.name);
      const parsedCues = parseVttToCues(vttText);
      const vttBlob = new Blob([vttText], { type: 'text/vtt;charset=utf-8' });
      const trackUrl = URL.createObjectURL(vttBlob);
      customSubtitleBlobUrlsRef.current.add(trackUrl);
      parsedCuesCacheRef.current.set(trackUrl, parsedCues);

      const videoBase = lessonName.replace(/\.[^/.]+$/, '');
      const derived = deriveSubtitleMetadata(file.name, videoBase);
      const cleanFileLabel = file.name.replace(/\.[^/.]+$/, '');
      const label = derived.srclang !== 'und' && derived.label !== 'Default' && !derived.label.startsWith('Default (')
        ? derived.label
        : cleanFileLabel;

      const trackId = `custom_sub_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const newTrack: SubtitleTrackUrl = {
        id: trackId,
        label,
        srclang: derived.srclang === 'und' ? 'custom' : derived.srclang,
        url: trackUrl,
        vttText,
        isCustom: true,
        sourceType: 'custom'
      };

      pendingSelectSubtitleIdRef.current = trackId;
      setCustomSubtitles(prev => [...prev, newTrack]);
      setIsSubtitlesOn(true);
      persistCaptionsPref(true);

      if (parsedCues.length === 0) {
        showTimedNotice(`Loaded "${newTrack.label}" — no timed cues detected in file`, 4000);
      } else {
        showTimedNotice(`Loaded Subtitle: ${newTrack.label} (${parsedCues.length} cues)`, 3000);
      }
    } catch (err) {
      console.error('Failed to load subtitle file:', err);
      showTimedNotice('Error loading subtitle file', 3200);
    }

    if (subtitleFileInputRef.current) {
      subtitleFileInputRef.current.value = '';
    }
    setShowSubtitleMenu(false);
  };

  const handleLoadedMetadata = () => {
    if (!videoRef.current) return;
    const videoDuration = videoRef.current.duration;
    if (!Number.isFinite(videoDuration) || videoDuration === Infinity) {
      setIsLiveStream(true);
      setDuration(0);
    } else {
      setDuration(videoDuration);
      streamingAudioBridgeRef.current?.setDuration(videoDuration);
    }

    // Synchronize subtitle track elements and evaluate cues at starting/resumed position
    syncOrbitTrackElements();
    if (isSubtitlesActive && activeParsedCuesRef.current.length > 0) {
      evaluateParsedCuesAtTime(videoRef.current.currentTime);
    }

    // Inspect native audioTracks if available
    const videoEl = videoRef.current as any;
    if (videoEl && videoEl.audioTracks && videoEl.audioTracks.length > 0) {
      const nativeList: AudioTrackOption[] = [];
      for (let i = 0; i < videoEl.audioTracks.length; i++) {
        const at = videoEl.audioTracks[i];
        nativeList.push({
          id: `internal_${i}`,
          label: at.label || `Track ${i + 1}${at.language ? ` [${at.language}]` : ''}`,
          language: at.language,
          isInternal: true,
          internalIndex: i
        });
      }
      setInternalAudioTracks(nativeList);
    }

    // Read resume time
    const savedTime = parseFloat(localStorage.getItem(resumeKey) || '0');
    if (savedTime > 2 && savedTime < videoDuration - 5) {
      videoRef.current.currentTime = savedTime;
      setCurrentTimeState(savedTime);
      streamingAudioBridgeRef.current?.seekTo(savedTime);
      mkvSubExtractorRef.current?.prioritizeTime(savedTime);
      if (isSubtitlesActive && activeParsedCuesRef.current.length > 0) {
        evaluateParsedCuesAtTime(savedTime);
      }
      if (audioRef.current && activeAudioTrack.url) {
        const snappedT = snapAudioTimeToBuffered(audioRef.current, Math.max(0, savedTime + audioSyncOffset));
        try {
          audioRef.current.currentTime = snappedT;
        } catch {
          // ignore
        }
      }
      setResumeNotice(`Resumed from last position (${formatTime(savedTime)})`);
      setTimeout(() => setResumeNotice(''), 4000);
    } else {
      streamingAudioBridgeRef.current?.notifyTime(0);
    }
  };

  const handleDurationChange = () => {
    if (!videoRef.current) return;
    const videoDuration = videoRef.current.duration;
    if (!Number.isFinite(videoDuration) || videoDuration === Infinity) {
      setIsLiveStream(true);
      setDuration(0);
    } else if (videoDuration > 0) {
      setDuration(videoDuration);
      streamingAudioBridgeRef.current?.setDuration(videoDuration);
    }
  };

  const handleTimeUpdate = () => {
    if (!videoRef.current) return;
    const time = videoRef.current.currentTime;
    const videoDur = videoRef.current.duration;
    if (Number.isFinite(videoDur) && videoDur > 0 && Math.abs(videoDur - duration) > 0.25) {
      setDuration(videoDur);
      streamingAudioBridgeRef.current?.setDuration(videoDur);
    }
    setCurrentTimeState(time);
    onTimeUpdate(time);
    streamingAudioBridgeRef.current?.notifyTime(time);
    if (isSubtitlesActive) {
      if (activeParsedCuesRef.current.length > 0) {
        evaluateParsedCuesAtTime(time);
      } else {
        readActiveStreamCues();
      }
    }

    // Update buffered stream range indicator
    try {
      const b = videoRef.current.buffered;
      const d = videoRef.current.duration;
      if (b.length > 0 && Number.isFinite(d) && d > 0) {
        const end = b.end(b.length - 1);
        setBufferedPercent(Math.min(100, Math.max(0, (end / d) * 100)));
      }
    } catch {
      // ignore
    }

    // Synchronize external / streamed audio drift & ensure audio never stays paused/stalled while video plays
    if (!waitingForAudioSeekRef.current && !isScrubbingRef.current && !videoRef.current.paused) {
      if (audioRef.current && activeAudioTrack.url) {
        if (!videoRef.current.muted) {
          videoRef.current.muted = true;
        }
        const a = audioRef.current;
        const targetTime = Math.max(0, time + audioSyncOffset);
        const bridge = streamingAudioBridgeRef.current;
        if (bridge) {
          const isBufferedNow = isAudioElementTimeBuffered(a, targetTime) || bridge.isTimeBuffered(targetTime);
          if (isBufferedNow) {
            const snappedT = snapAudioTimeToBuffered(a, targetTime);
            const inPrimingOrSeamGap =
              !isStrictlyInsideAudioBuffered(a, a.currentTime) && Math.abs(a.currentTime - snappedT) > 0.002;
            if (Math.abs(a.currentTime - snappedT) > 0.28 || inPrimingOrSeamGap) {
              try {
                a.currentTime = snappedT;
              } catch {
                // ignore
              }
            }
            if ((a.paused || a.readyState < 2) && !userPausedRef.current) {
              markPlayTransition();
              a.play().catch(() => {});
            }
          } else if (!userPausedRef.current) {
            // Video moved into an unbuffered MSE audio region (e.g. external seek): trigger urgent seek & lockstep wait
            seekToTime(time, { ensurePlaying: true });
          }
        } else {
          const snappedT = snapAudioTimeToBuffered(a, targetTime);
          const drift = Math.abs(a.currentTime - snappedT);
          if (drift > 0.25) {
            try {
              a.currentTime = snappedT;
            } catch {
              // ignore
            }
          }
          if (a.paused && !userPausedRef.current) {
            markPlayTransition();
            a.play().catch(() => {});
          }
        }
      } else if (videoRef.current.muted !== isMuted) {
        videoRef.current.muted = isMuted;
      }
    }

    if (audioRef.current && activeAudioTrack.url) {
      const a = audioRef.current;
      const expectedAudioT = Math.max(0, time + audioSyncOffset);
      setAudioTelemetry({
        mode: 'bridged',
        playing: !a.paused && !a.ended,
        muted: a.muted || a.volume === 0,
        readyState: a.readyState,
        driftMs: Math.round(Math.abs(a.currentTime - expectedAudioT) * 1000)
      });
    } else {
      const v = videoRef.current;
      setAudioTelemetry({
        mode: 'native',
        playing: !v.paused && !v.ended,
        muted: v.muted || v.volume === 0,
        readyState: v.readyState,
        driftMs: 0
      });
    }
    
    // Save progress to local storage (approx every 3 seconds or on milestones)
    if (Math.floor(time) % 3 === 0) {
      localStorage.setItem(resumeKey, time.toString());
    }
  };

  const handleReplay = () => {
    if (!videoRef.current) return;
    userPausedRef.current = false;
    backgroundAudioOnlyRef.current = false;
    browserPausedVideoInBackgroundRef.current = false;
    setIsCompleted(false);
    setIsCountdownActive(false);
    seekToTime(0, { ensurePlaying: true });
  };

  const handleVideoEnded = () => {
    backgroundAudioOnlyRef.current = false;
    browserPausedVideoInBackgroundRef.current = false;
    setIsPlaying(false);
    if (audioRef.current) {
      audioRef.current.pause();
    }
    localStorage.removeItem(resumeKey); // Clear resume marker when finished
    setIsCompleted(true);
    if (onVideoCompleted) {
      onVideoCompleted();
    }
    if (hasNextLesson) {
      setCountdown(8);
      setIsCountdownActive(true);
    }
  };

  // Countdown timer effect for auto-advance
  useEffect(() => {
    let interval: any;
    if (isCountdownActive && countdown > 0) {
      interval = setInterval(() => {
        setCountdown((prev) => prev - 1);
      }, 1000);
    } else if (isCountdownActive && countdown === 0) {
      setIsCountdownActive(false);
      onVideoEnded();
    }
    return () => clearInterval(interval);
  }, [isCountdownActive, countdown, onVideoEnded]);

  // Confetti particles effect on complete
  useEffect(() => {
    if (!isCompleted || !canvasRef.current) return;
    
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animationFrameId: number;
    let width = (canvas.width = canvas.offsetWidth || 800);
    let height = (canvas.height = canvas.offsetHeight || 450);

    const resizeCanvas = () => {
      if (!canvas) return;
      width = canvas.width = canvas.clientWidth;
      height = canvas.height = canvas.clientHeight;
    };
    window.addEventListener('resize', resizeCanvas);

    const colors = ['#6366f1', '#3b82f6', '#10b981', '#f59e0b', '#ec4899', '#a855f7'];
    const particles: Array<{
      x: number;
      y: number;
      size: number;
      color: string;
      speedX: number;
      speedY: number;
      rotation: number;
      rotationSpeed: number;
      opacity: number;
    }> = [];

    const particleCount = 120;
    for (let i = 0; i < particleCount; i++) {
      particles.push({
        x: width / 2,
        y: height / 2 + 50,
        size: Math.random() * 8 + 4,
        color: colors[Math.floor(Math.random() * colors.length)],
        speedX: (Math.random() - 0.5) * 12,
        speedY: -Math.random() * 15 - 5,
        rotation: Math.random() * 360,
        rotationSpeed: (Math.random() - 0.5) * 10,
        opacity: 1
      });
    }

    const render = () => {
      ctx.clearRect(0, 0, width, height);

      let alive = false;
      particles.forEach((p) => {
        if (p.opacity <= 0) return;
        alive = true;

        p.x += p.speedX;
        p.y += p.speedY;
        p.speedY += 0.25; // gravity
        p.speedX *= 0.98;
        p.rotation += p.rotationSpeed;
        p.opacity -= 0.005;

        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate((p.rotation * Math.PI) / 180);
        ctx.globalAlpha = Math.max(0, p.opacity);
        ctx.fillStyle = p.color;
        
        if (p.size % 2 === 0) {
          ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size);
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, p.size / 2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      });

      if (alive) {
        animationFrameId = requestAnimationFrame(render);
      }
    };

    render();

    return () => {
      cancelAnimationFrame(animationFrameId);
      window.removeEventListener('resize', resizeCanvas);
    };
  }, [isCompleted]);

  const handleBookmarkCurrent = () => {
    const note = prompt('Enter a short bookmark note:', `Bookmark at ${formatTime(currentTimeState)}`);
    if (note !== null) {
      onAddBookmark(currentTimeState, note.trim() || `Bookmark`);
    }
  };

  const speeds = [1.0, 1.25, 1.5, 2.0, 3.0];

  return (
    <div 
      ref={containerRef}
      className={isFullscreen ? 'vp-container is-fullscreen' : 'vp-container'}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        backgroundColor: '#050508',
        borderRadius: isFullscreen ? '0px' : '16px',
        overflow: 'hidden',
        boxShadow: isFullscreen ? 'none' : '0 24px 64px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255, 255, 255, 0.04)',
        border: isFullscreen ? 'none' : '1px solid rgba(255, 255, 255, 0.09)'
      }}
    >
      <div className="vp-stage">
        <video
          ref={videoRef}
          src={(activeEngine === 'mpegts' || activeEngine === 'hls' || activeEngine === 'dash') ? undefined : effectiveVideoSrc}
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onLoadedMetadata={handleLoadedMetadata}
          onDurationChange={handleDurationChange}
          onTimeUpdate={handleTimeUpdate}
          onEnded={handleVideoEnded}
          onError={handleVideoMediaError}
          onPlay={() => {
            const isHidden = document.hidden || document.visibilityState === 'hidden';
            if (autoPauseOnBlurRef.current && !isInPiPRef.current && !isSecondScreenOpenRef.current && isHidden) {
              videoRef.current?.pause();
              audioRef.current?.pause();
              setIsPlaying(false);
              autoPausedWhileAwayRef.current = true;
              return;
            }
            userPausedRef.current = false;
            backgroundAudioOnlyRef.current = false;
            browserPausedVideoInBackgroundRef.current = false;
            wasFocusedRef.current = document.hasFocus();
            autoPausedWhileAwayRef.current = false;
            setIsPlaying(true);
            if (audioRef.current && activeAudioTrack.url && videoRef.current) {
              videoRef.current.muted = true;
              const rawT = Math.max(0, videoRef.current.currentTime + audioSyncOffsetRef.current);
              const snappedT = snapAudioTimeToBuffered(audioRef.current, rawT);
              if (audioRef.current.paused || Math.abs(audioRef.current.currentTime - snappedT) > 0.35) {
                try { audioRef.current.currentTime = snappedT; } catch { /* ignore */ }
              }
              if (audioRef.current.paused) {
                audioRef.current.play().catch(() => {});
              }
            }
          }}
          onPause={() => {
            if (waitingForAudioSeekRef.current || isScrubbingRef.current) {
              return;
            }
            const v = videoRef.current;
            const a = audioRef.current;
            const isTabHidden = document.hidden || document.visibilityState === 'hidden';
            if (!autoPauseOnBlurRef.current && isTabHidden && !userPausedRef.current && !isScrubbingRef.current && v && !v.ended) {
              const hasBridgedAudio = Boolean(activeAudioUrlRef.current && a && a.dataset.boundSrc && !a.ended);
              if (hasBridgedAudio && a) {
                // Chromium pauses muted / video-only <video> elements in hidden tabs;
                // keep the audible bridged <audio> playing continuously in the background.
                backgroundAudioOnlyRef.current = true;
                setIsPlaying(true);
                if (a.paused) {
                  a.play().catch(() => {});
                }
                return;
              }
              // Muted or video-only <video> paused by browser while hidden; auto-resume on tab return.
              browserPausedVideoInBackgroundRef.current = true;
            }
            setIsPlaying(false);
            if (a && !a.paused) {
              a.pause();
            }
          }}
          onSeeked={() => {
            if (videoRef.current) {
              const v = videoRef.current;
              const seekedTime = v.currentTime;
              streamingAudioBridgeRef.current?.notifyTime(seekedTime);
              mkvSubExtractorRef.current?.prioritizeTime(seekedTime);
              if (isSubtitlesActive) {
                if (activeParsedCuesRef.current.length > 0) {
                  evaluateParsedCuesAtTime(seekedTime);
                } else {
                  readActiveStreamCues();
                }
              }
              if (suppressNextAudioResyncRef.current) {
                suppressNextAudioResyncRef.current = false;
                return;
              }
              if (waitingForAudioSeekRef.current || isScrubbingRef.current) {
                return;
              }
              const a = audioRef.current;
              if (a && activeAudioTrack.url) {
                v.muted = true;
                const rawT = Math.max(0, seekedTime + audioSyncOffsetRef.current);
                const bridge = streamingAudioBridgeRef.current;
                if (bridge && !isAudioElementTimeBuffered(a, rawT) && !bridge.isTimeBuffered(rawT)) {
                  if (!v.paused && !userPausedRef.current) {
                    seekToTime(seekedTime, { ensurePlaying: true });
                  } else {
                    bridge.seekTo(seekedTime);
                  }
                  return;
                }
                const snappedT = snapAudioTimeToBuffered(a, rawT);
                const inPrimingOrSeamGap =
                  !isStrictlyInsideAudioBuffered(a, a.currentTime) && Math.abs(a.currentTime - snappedT) > 0.002;
                if (a.paused || inPrimingOrSeamGap || Math.abs(a.currentTime - snappedT) > 0.2) {
                  try { a.currentTime = snappedT; } catch { /* ignore */ }
                }
                if (!v.paused && !userPausedRef.current && (a.paused || a.readyState < 2)) {
                  markPlayTransition();
                  a.play().catch(() => {});
                }
              } else {
                v.muted = isMutedRef.current;
              }
            }
          }}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            display: 'block',
            cursor: 'pointer'
          }}
        >
          {(allSubtitles || [])
            .map((track, idx) => {
              const trackKey = track.id || `${track.url}_${idx}`;
              const resolvedUrl = track.url || (track.id ? embeddedVttUrls[track.id] : '');
              if (!resolvedUrl) return null;
              return (
                <track
                  key={trackKey}
                  ref={(el) => {
                    if (el) {
                      trackElementsRef.current.set(trackKey, el);
                      const shouldShowNative = Boolean(isInPiPRef.current && activeSubtitleTrack?.id === trackKey);
                      try {
                        el.track.mode = shouldShowNative ? 'showing' : 'disabled';
                      } catch {
                        // ignore
                      }
                    } else {
                      trackElementsRef.current.delete(trackKey);
                    }
                  }}
                  data-orbit-track="true"
                  kind="subtitles"
                  src={resolvedUrl}
                  srcLang={track.srclang || 'en'}
                  label={track.label}
                  onLoad={syncOrbitTrackElements}
                />
              );
            })}
        </video>

        {/* Deterministic Custom Subtitle Overlay (works cleanly in docked view, fullscreen, pause & scrub; native <track> handles PiP) */}
        {isSubtitlesActive && activeSubtitleLines.length > 0 && (
          <div
            className="vp-subtitle-overlay"
            aria-live="polite"
            style={{
              position: 'absolute',
              left: '50%',
              bottom: isFullscreen ? (showControls ? '114px' : '32px') : '20px',
              transform: 'translateX(-50%)',
              width: 'min(92%, 960px)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '5px',
              pointerEvents: 'none',
              zIndex: 8,
              transition: 'bottom 0.22s ease',
              textAlign: 'center'
            }}
          >
            {activeSubtitleLines.map((cueText, idx) => {
              const sizeScale =
                subtitleFontSize === 'sm' ? (isFullscreen ? 'clamp(0.92rem, 1.5vw, 1.25rem)' : 'clamp(0.82rem, 1.35vw, 0.98rem)')
                  : subtitleFontSize === 'lg' ? (isFullscreen ? 'clamp(1.3rem, 2.35vw, 2rem)' : 'clamp(1.1rem, 2vw, 1.45rem)')
                    : subtitleFontSize === 'xl' ? (isFullscreen ? 'clamp(1.55rem, 2.85vw, 2.4rem)' : 'clamp(1.28rem, 2.4vw, 1.75rem)')
                      : (isFullscreen ? 'clamp(1.08rem, 1.9vw, 1.6rem)' : 'clamp(0.95rem, 1.65vw, 1.2rem)');
              return (
                <div
                  key={idx}
                  className="vp-subtitle-cue"
                  style={{
                    backgroundColor: 'rgba(8, 10, 16, 0.8)',
                    color: '#ffffff',
                    padding: isFullscreen ? '6px 15px' : '4px 12px',
                    borderRadius: '6px',
                    fontSize: sizeScale,
                    lineHeight: 1.42,
                    fontWeight: 500,
                    textShadow: '0 1px 3px rgba(0, 0, 0, 0.95), 0 0 10px rgba(0, 0, 0, 0.75)',
                    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.4)',
                    maxWidth: '100%',
                    wordBreak: 'break-word'
                  }}
                >
                  {renderFormattedSubtitleText(cueText)}
                </div>
              );
            })}
          </div>
        )}

        {/* Non-blocking Floating Pill for Embedded Subtitle Extraction Progress (FFmpeg fallback or initial MKV index) */}
        {(subtitleExtractProgress || (streamingSubProgress && streamingSubProgress.state !== 'ready' && streamingSubProgress.state !== 'error' && activeSubtitleLines.length === 0)) && !codecJobProgress && (
          <div style={{
            position: 'absolute',
            top: (audioBridgeProgress || streamingAudioStatus?.state === 'error') ? '56px' : '16px',
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(12, 14, 22, 0.72)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
            border: '1px solid rgba(99, 102, 241, 0.35)',
            borderRadius: '999px',
            padding: '6px 13px',
            display: 'flex',
            alignItems: 'center',
            gap: '9px',
            zIndex: 22,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
            maxWidth: '92%',
            pointerEvents: 'none'
          }}>
            <div style={{
              width: '13px',
              height: '13px',
              border: '2px solid rgba(129, 140, 248, 0.3)',
              borderTopColor: '#818cf8',
              borderRadius: '50%',
              animation: 'spin 0.7s linear infinite',
              flexShrink: 0
            }} />
            <span style={{ fontSize: '0.76rem', color: '#ffffff', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {subtitleExtractProgress ? subtitleExtractProgress.message : streamingSubProgress?.message}
            </span>
          </div>
        )}

        {/* Non-blocking Lockstep Audio Seek Sync Indicator (shown briefly if rewinding into an unbuffered surround/MKV audio chunk) */}
        {isWaitingForAudioSeek && !codecJobProgress && !audioBridgeProgress && streamingAudioStatus?.state !== 'error' && (
          <div style={{
            position: 'absolute',
            top: '16px',
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(12, 14, 22, 0.68)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
            border: '1px solid rgba(129, 140, 248, 0.35)',
            borderRadius: '999px',
            padding: '6px 13px',
            display: 'flex',
            alignItems: 'center',
            gap: '9px',
            zIndex: 22,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
            pointerEvents: 'none'
          }}>
            <div style={{
              width: '13px',
              height: '13px',
              border: '2px solid rgba(129, 140, 248, 0.3)',
              borderTopColor: '#818cf8',
              borderRadius: '50%',
              animation: 'spin 0.65s linear infinite',
              flexShrink: 0
            }} />
            <span style={{ fontSize: '0.76rem', color: '#ffffff', fontWeight: 500, whiteSpace: 'nowrap' }}>
              Syncing audio...
            </span>
          </div>
        )}

        {/* Non-blocking Floating Pill for Universal Audio Bridge (Only shown on errors or explicit one-shot conversions; live streaming runs silently) */}
        {(audioBridgeProgress || streamingAudioStatus?.state === 'error') && !codecJobProgress && (
          <div style={{
            position: 'absolute',
            top: '16px',
            left: '50%',
            transform: 'translateX(-50%)',
            background: streamingAudioStatus?.state === 'error' ? 'rgba(32, 12, 16, 0.72)' : 'rgba(12, 14, 22, 0.58)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
            border: streamingAudioStatus?.state === 'error' ? '1px solid rgba(239, 68, 68, 0.45)' : '1px solid rgba(255, 255, 255, 0.14)',
            borderRadius: '999px',
            padding: '7px 14px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            zIndex: 22,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
            maxWidth: '92%'
          }}>
            {streamingAudioStatus?.state === 'error' ? (
              <AlertTriangle size={14} color="#f87171" style={{ flexShrink: 0 }} />
            ) : (
              <div style={{
                width: '14px',
                height: '14px',
                border: '2px solid rgba(129, 140, 248, 0.3)',
                borderTopColor: '#818cf8',
                borderRadius: '50%',
                animation: 'spin 0.7s linear infinite',
                flexShrink: 0
              }} />
            )}
            <span style={{ fontSize: '0.78rem', color: '#ffffff', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {audioBridgeProgress
                ? `${audioBridgeProgress.message} (${audioBridgeProgress.progress}%)`
                : streamingAudioStatus?.message}
            </span>
            {streamingAudioStatus?.state === 'error' && fileObj && (
              <>
                <button
                  onClick={() => {
                    audioBridgeAutoRetryRef.current = 0;
                    const params = lastAudioBridgeParamsRef.current;
                    runUniversalAudioBridge(
                      params?.file || fileObj,
                      params?.streamIndex ?? 0,
                      params?.codecHint || 'E-AC-3',
                      activeLessonSessionRef.current,
                      params?.trackKey || 'default'
                    );
                  }}
                  style={{
                    background: 'rgba(16, 185, 129, 0.25)',
                    border: '1px solid rgba(16, 185, 129, 0.55)',
                    color: '#6ee7b7',
                    borderRadius: '999px',
                    padding: '2px 10px',
                    fontSize: '0.7rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    flexShrink: 0
                  }}
                >
                  Retry Audio
                </button>
                {fileObj.size <= 500 * 1024 * 1024 && (
                  <button
                    onClick={() => runUniversalVideoConversion(fileObj, 'remux-audio-aac', activeLessonSessionRef.current)}
                    style={{
                      background: 'rgba(99, 102, 241, 0.25)',
                      border: '1px solid rgba(99, 102, 241, 0.5)',
                      color: '#c7d2fe',
                      borderRadius: '999px',
                      padding: '2px 10px',
                      fontSize: '0.7rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      flexShrink: 0
                    }}
                  >
                    Remux MP4
                  </button>
                )}
              </>
            )}
            <button
              onClick={() => {
                if (audioBridgeProgress) {
                  cancelActiveCodecJob();
                  setAudioBridgeProgress(null);
                }
                if (streamingAudioStatus?.state === 'error') {
                  setStreamingAudioStatus(null);
                }
              }}
              title="Dismiss"
              style={{
                background: 'none',
                border: 'none',
                color: 'rgba(255,255,255,0.6)',
                cursor: 'pointer',
                padding: '2px',
                display: 'flex',
                alignItems: 'center'
              }}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* Toast Notice for Resuming */}
        {resumeNotice && (
          <div style={{
            position: 'absolute',
            top: '16px',
            left: '50%',
            transform: 'translateX(-50%)',
            backgroundColor: 'rgba(12, 14, 22, 0.56)',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            color: '#ffffff',
            padding: '7px 14px',
            borderRadius: '999px',
            fontSize: '0.8rem',
            fontWeight: 500,
            backdropFilter: 'blur(10px)',
            WebkitBackdropFilter: 'blur(10px)',
            boxShadow: '0 6px 20px rgba(0, 0, 0, 0.35)',
            pointerEvents: 'none',
            animation: 'fadeIn 0.3s ease',
            zIndex: 10
          }}>
            {resumeNotice}
          </div>
        )}
      </div>

      {/* Hidden audio element for external / FFmpeg-bridged audio track (src bound once via useEffect to protect MediaSource) */}
      <audio
        ref={audioRef}
        preload="auto"
        onLoadedMetadata={() => {
          const a = audioRef.current;
          const v = videoRef.current;
          if (!a || !v || !activeAudioUrlRef.current) return;
          v.muted = true;
          a.playbackRate = v.playbackRate;
          a.volume = isMutedRef.current ? 0 : volumeRef.current;
          a.muted = isMutedRef.current;
          if (!streamingAudioBridgeRef.current) {
            const rawT = Math.max(0, v.currentTime + audioSyncOffsetRef.current);
            const snappedT = snapAudioTimeToBuffered(a, rawT);
            if (Math.abs(a.currentTime - snappedT) > 0.1) {
              try {
                a.currentTime = snappedT;
              } catch {
                // ignore
              }
            }
            const isHidden = document.hidden || document.visibilityState === 'hidden';
            if ((!v.paused || backgroundAudioOnlyRef.current) && !userPausedRef.current && !(autoPauseOnBlurRef.current && !isInPiPRef.current && !isSecondScreenOpenRef.current && isHidden)) {
              markPlayTransition();
              a.play().catch(() => {});
            }
          }
        }}
        onError={() => {
          const a = audioRef.current;
          const meta = activeAudioSourceMetaRef.current;
          const failedSrc = a?.dataset.boundSrc || '';
          if (!meta || meta.isStreamingBridge || !meta.isEmbedded || !fileObj || !isStreamingAudioBridgeSupported()) {
            return;
          }
          const escalationKey = `${meta.trackId}:${failedSrc}`;
          if (lastEscalatedAudioSrcRef.current === escalationKey) return;
          lastEscalatedAudioSrcRef.current = escalationKey;
          console.warn('[VideoPlayer] Extracted audio element decode error, escalating to StreamingAudioBridge:', meta);
          if (failedSrc && ownedAudioBlobUrlsRef.current.has(failedSrc)) {
            URL.revokeObjectURL(failedSrc);
            ownedAudioBlobUrlsRef.current.delete(failedSrc);
          }
          setExtractedBlobUrls(prev => {
            const next = { ...prev };
            delete next[meta.trackId];
            return next;
          });
          runUniversalAudioBridge(fileObj, meta.streamIndex, meta.codec, activeLessonSessionRef.current, meta.trackId);
        }}
        onPlay={() => {
          if (isTransitioningPlayRef.current || isScrubbingRef.current || waitingForAudioSeekRef.current) {
            return;
          }
          const isHidden = document.hidden || document.visibilityState === 'hidden';
          if (
            (videoRef.current && videoRef.current.paused && !videoRef.current.seeking && !backgroundAudioOnlyRef.current) ||
            (autoPauseOnBlurRef.current && !isInPiPRef.current && !isSecondScreenOpenRef.current && isHidden)
          ) {
            audioRef.current?.pause();
          }
        }}
        onCanPlay={() => {
          if (
            !waitingForAudioSeekRef.current &&
            !isScrubbingRef.current &&
            !userPausedRef.current &&
            videoRef.current &&
            !videoRef.current.paused &&
            audioRef.current &&
            audioRef.current.paused &&
            activeAudioUrlRef.current
          ) {
            const isHidden = document.hidden || document.visibilityState === 'hidden';
            if (!(autoPauseOnBlurRef.current && !isInPiPRef.current && !isSecondScreenOpenRef.current && isHidden)) {
              markPlayTransition();
              audioRef.current.play().catch(() => {});
            }
          }
        }}
        onPause={() => {
          if (backgroundAudioOnlyRef.current && audioRef.current && !audioRef.current.ended) {
            backgroundAudioOnlyRef.current = false;
            userPausedRef.current = true;
            setIsPlaying(false);
          }
        }}
        onTimeUpdate={() => {
          if (!backgroundAudioOnlyRef.current || !audioRef.current || audioRef.current.paused) return;
          const mediaTime = Math.max(0, audioRef.current.currentTime - audioSyncOffsetRef.current);
          setCurrentTimeState(mediaTime);
          onTimeUpdate(mediaTime);
          streamingAudioBridgeRef.current?.notifyTime(mediaTime);
          if (Math.floor(mediaTime) % 3 === 0) {
            localStorage.setItem(resumeKey, mediaTime.toString());
          }
        }}
        onEnded={() => {
          if (backgroundAudioOnlyRef.current) {
            backgroundAudioOnlyRef.current = false;
            handleVideoEnded();
          }
        }}
        style={{ display: 'none' }}
      />

      {/* Hidden file input for custom audio track loading */}
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.oga,.opus,.flac,.wma,.ac3,.eac3,.dts,.alac,.aiff,.ape,.amr,.mka"
        style={{ display: 'none' }}
        onChange={handleCustomAudioUpload}
      />

      {/* Hidden file input for custom subtitle track loading */}
      <input
        ref={subtitleFileInputRef}
        type="file"
        accept=".vtt,.srt,.ass,.ssa,.sbv,.sub,.lrc"
        style={{ display: 'none' }}
        onChange={handleCustomSubtitleLoad}
      />

      {/* Universal Codec Engine Full-Screen Progress Overlay (AVI / WMV / DivX / HEVC / VOB / MKV Remux & Transcode) */}
      {codecJobProgress && (
        <div style={{
          position: 'absolute',
          inset: 0,
          background: 'rgba(9, 9, 14, 0.92)',
          backdropFilter: 'blur(14px)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 25,
          padding: '28px',
          textAlign: 'center',
          gap: '16px',
          animation: 'fadeIn 0.25s ease'
        }}>
          <div style={{
            width: '56px',
            height: '56px',
            borderRadius: '16px',
            background: 'linear-gradient(135deg, rgba(99, 102, 241, 0.25), rgba(59, 130, 246, 0.25))',
            border: '1px solid rgba(99, 102, 241, 0.45)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: '0 0 28px rgba(99, 102, 241, 0.3)'
          }}>
            <Cpu size={28} color="#818cf8" style={{ animation: 'spin 3s linear infinite' }} />
          </div>

          <div style={{ maxWidth: '460px' }}>
            <div style={{ fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#818cf8', marginBottom: '6px' }}>
              Universal Codec Engine • VLC Compatibility Mode
            </div>
            <h3 style={{ fontSize: '1.1rem', fontWeight: 600, color: '#ffffff', marginBottom: '6px' }}>
              {codecJobProgress.message}
            </h3>
            {codecJobProgress.detail && (
              <p style={{ fontSize: '0.82rem', color: 'rgba(255,255,255,0.65)', lineHeight: 1.45 }}>
                {codecJobProgress.detail}
              </p>
            )}
            {mediaInfo && (
              <div style={{
                marginTop: '10px',
                display: 'inline-flex',
                flexWrap: 'wrap',
                justifyContent: 'center',
                gap: '6px'
              }}>
                <span style={{ fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px', background: 'rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.85)' }}>
                  Container: {mediaInfo.container}
                </span>
                {mediaInfo.videoTracks[0] && (
                  <span style={{ fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px', background: 'rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.85)' }}>
                    Video: {mediaInfo.videoTracks[0].codec}
                  </span>
                )}
                {mediaInfo.audioTracks[0] && (
                  <span style={{ fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px', background: 'rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.85)' }}>
                    Audio: {mediaInfo.audioTracks[0].codec}
                  </span>
                )}
              </div>
            )}
          </div>

          <div style={{ width: '100%', maxWidth: '360px' }}>
            <div style={{
              width: '100%',
              height: '6px',
              borderRadius: '999px',
              background: 'rgba(255,255,255,0.12)',
              overflow: 'hidden'
            }}>
              <div style={{
                width: `${Math.max(4, codecJobProgress.progress)}%`,
                height: '100%',
                background: 'linear-gradient(90deg, #6366f1, #38bdf8)',
                borderRadius: '999px',
                transition: 'width 0.25s ease'
              }} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '6px', fontSize: '0.72rem', color: 'rgba(255,255,255,0.55)' }}>
              <span>100% Client-Side (Private)</span>
              <span>{codecJobProgress.progress}%</span>
            </div>
          </div>

          <button
            onClick={() => {
              cancelActiveCodecJob();
              setCodecJobProgress(null);
              setActiveEngine('native');
              setResumeNotice('Conversion cancelled — using native playback');
              setTimeout(() => setResumeNotice(''), 3000);
            }}
            style={{
              marginTop: '4px',
              padding: '7px 16px',
              borderRadius: '8px',
              background: 'rgba(255,255,255,0.08)',
              border: '1px solid rgba(255,255,255,0.16)',
              color: 'rgba(255,255,255,0.85)',
              fontSize: '0.78rem',
              fontWeight: 500,
              cursor: 'pointer'
            }}
          >
            Cancel
          </button>
        </div>
      )}

      {/* Codec Error / Recovery Overlay */}
      {codecError && !codecJobProgress && (
        <div style={{
          position: 'absolute',
          inset: 0,
          background: 'rgba(9, 9, 14, 0.92)',
          backdropFilter: 'blur(12px)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 24,
          padding: '28px',
          textAlign: 'center',
          gap: '14px'
        }}>
          <AlertTriangle size={36} color="#f59e0b" />
          <h3 style={{ fontSize: '1.05rem', fontWeight: 600, color: '#ffffff' }}>
            Codec Compatibility Recovery
          </h3>
          <p style={{ fontSize: '0.84rem', color: 'rgba(255,255,255,0.7)', maxWidth: '440px', lineHeight: 1.5 }}>
            {codecError}
          </p>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'center' }}>
            {fileObj && (
              <button
                onClick={() => runUniversalVideoConversion(fileObj, 'full-transcode', activeLessonSessionRef.current)}
                style={{
                  padding: '9px 18px',
                  borderRadius: '8px',
                  background: 'var(--gradient-accent)',
                  border: 'none',
                  color: '#ffffff',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <RefreshCw size={14} />
                Retry Universal Decode (H.264/AAC)
              </button>
            )}
            <button
              onClick={() => setCodecError(null)}
              style={{
                padding: '9px 16px',
                borderRadius: '8px',
                background: 'rgba(255,255,255,0.08)',
                border: '1px solid rgba(255,255,255,0.16)',
                color: '#ffffff',
                fontSize: '0.82rem',
                cursor: 'pointer'
              }}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* VLC-Style Media & Codec Information Modal (Shortcut: I) */}
      {showCodecInfoModal && (
        <div
          onClick={() => setShowCodecInfoModal(false)}
          style={{
            position: 'absolute',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.72)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 40,
            padding: '20px'
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: '520px',
              maxHeight: '85%',
              overflowY: 'auto',
              background: 'rgba(18, 19, 28, 0.97)',
              border: '1px solid rgba(255,255,255,0.14)',
              borderRadius: '14px',
              padding: '20px',
              boxShadow: '0 20px 50px rgba(0,0,0,0.75)',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
              color: '#f4f4f5'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid rgba(255,255,255,0.1)', paddingBottom: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Cpu size={18} color="#818cf8" />
                <span style={{ fontWeight: 700, fontSize: '0.96rem' }}>Media & Codec Information (VLC Inspector)</span>
              </div>
              <button
                onClick={() => setShowCodecInfoModal(false)}
                style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.65)', cursor: 'pointer', padding: '4px' }}
              >
                <X size={16} />
              </button>
            </div>

            {/* Engine & Container Summary */}
            <div className="vp-codec-grid">
              <div style={{ background: 'rgba(255,255,255,0.04)', padding: '10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.07)' }}>
                <div style={{ color: 'rgba(255,255,255,0.5)', fontSize: '0.68rem', marginBottom: '3px' }}>ACTIVE ENGINE</div>
                <div style={{ fontWeight: 600, color: activeEngine === 'native' ? '#34d399' : '#818cf8' }}>
                  {activeEngine === 'native' && '⚡ Native Hardware'}
                  {activeEngine === 'hls' && '📡 HLS Adaptive Stream (hls.js)'}
                  {activeEngine === 'dash' && '📡 MPEG-DASH Adaptive Stream (dash.js)'}
                  {activeEngine === 'mpegts' && '📡 MSE Stream Engine (mpegts.js)'}
                  {activeEngine === 'ffmpeg-audio-bridge' && '🎧 Universal Audio Bridge (FFmpeg)'}
                  {activeEngine === 'ffmpeg-remux' && '⚡ Fast Remux Engine (FFmpeg)'}
                  {activeEngine === 'ffmpeg-transcode' && '🎞️ Universal Codec Engine (FFmpeg)'}
                </div>
                {streamingAudioStatus && (
                  <div style={{ fontSize: '0.68rem', marginTop: '4px', color: streamingAudioStatus.state === 'error' ? '#f87171' : '#34d399' }}>
                    {streamingAudioStatus.state === 'ready'
                      ? `Live Buffer: ${streamingAudioStatus.bufferedAheadSec}s ahead (${streamingAudioStatus.message})`
                      : streamingAudioStatus.message}
                  </div>
                )}
                {audioTelemetry && (
                  <div style={{ fontSize: '0.68rem', marginTop: '3px', color: audioTelemetry.playing && !audioTelemetry.muted ? '#6ee7b7' : 'rgba(255,255,255,0.6)' }}>
                    {audioTelemetry.mode === 'bridged'
                      ? `Audio Sync: ${audioTelemetry.playing ? 'Playing' : 'Paused'} • ${audioTelemetry.muted ? 'Muted' : 'Audible'} (RS:${audioTelemetry.readyState}, Δ${audioTelemetry.driftMs}ms)`
                      : `Audio Output: ${audioTelemetry.playing ? 'Playing' : 'Paused'} • ${audioTelemetry.muted ? 'Muted' : 'Audible'} (RS:${audioTelemetry.readyState})`}
                  </div>
                )}
              </div>
              <div style={{ background: 'rgba(255,255,255,0.04)', padding: '10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.07)' }}>
                <div style={{ color: 'rgba(255,255,255,0.5)', fontSize: '0.68rem', marginBottom: '3px' }}>CONTAINER</div>
                <div style={{ fontWeight: 600 }}>
                  {mediaInfo?.container || 'Detected Media'} ({fileObj ? `${(fileObj.size / (1024 * 1024)).toFixed(1)} MB` : 'Stream'})
                </div>
              </div>
            </div>

            {/* Video Streams */}
            <div>
              <div style={{ fontSize: '0.7rem', fontWeight: 700, color: 'rgba(255,255,255,0.5)', textTransform: 'uppercase', marginBottom: '6px' }}>
                Video Streams ({mediaInfo?.videoTracks.length || 0})
              </div>
              {mediaInfo && mediaInfo.videoTracks.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {mediaInfo.videoTracks.map((vt, i) => (
                    <div key={i} style={{ background: 'rgba(255,255,255,0.04)', padding: '8px 10px', borderRadius: '8px', fontSize: '0.78rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <strong>{vt.codec}</strong>
                        {vt.width && vt.height ? <span style={{ color: 'rgba(255,255,255,0.6)', marginLeft: '8px' }}>{vt.width}×{vt.height}</span> : null}
                      </div>
                      <span style={{
                        fontSize: '0.68rem',
                        padding: '2px 7px',
                        borderRadius: '999px',
                        background: vt.browserSupported ? 'rgba(16,185,129,0.18)' : 'rgba(245,158,11,0.18)',
                        color: vt.browserSupported ? '#34d399' : '#fbbf24'
                      }}>
                        {vt.browserSupported ? 'Native HW' : 'FFmpeg WASM'}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: '0.76rem', color: 'rgba(255,255,255,0.5)' }}>
                  Standard video stream ({videoRef.current?.videoWidth || '—'}×{videoRef.current?.videoHeight || '—'})
                </div>
              )}
            </div>

            {/* Audio Streams */}
            <div>
              <div style={{ fontSize: '0.7rem', fontWeight: 700, color: 'rgba(255,255,255,0.5)', textTransform: 'uppercase', marginBottom: '6px' }}>
                Audio Streams ({mediaInfo?.audioTracks.length || allAudioTracks.length})
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', maxHeight: '130px', overflowY: 'auto' }}>
                {(mediaInfo?.audioTracks || []).map((at, i) => (
                  <div key={i} style={{ background: 'rgba(255,255,255,0.04)', padding: '7px 10px', borderRadius: '8px', fontSize: '0.76rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{at.label}</span>
                    <span style={{
                      fontSize: '0.66rem',
                      padding: '2px 7px',
                      borderRadius: '999px',
                      flexShrink: 0,
                      background: at.browserSupported !== false ? 'rgba(16,185,129,0.18)' : 'rgba(129,140,248,0.2)',
                      color: at.browserSupported !== false ? '#34d399' : '#a5b4fc'
                    }}>
                      {at.browserSupported !== false ? 'Native' : 'FFmpeg Bridge'}
                    </span>
                  </div>
                ))}
                {(!mediaInfo || mediaInfo.audioTracks.length === 0) && (
                  <div style={{ fontSize: '0.76rem', color: 'rgba(255,255,255,0.5)' }}>Primary audio stream active</div>
                )}
              </div>
            </div>

            {/* Embedded Subtitles */}
            {embeddedSubtitles.length > 0 && (
              <div>
                <div style={{ fontSize: '0.7rem', fontWeight: 700, color: 'rgba(255,255,255,0.5)', textTransform: 'uppercase', marginBottom: '6px' }}>
                  Embedded Subtitles ({embeddedSubtitles.length})
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {embeddedSubtitles.map((sub) => (
                    <span key={sub.id} style={{ fontSize: '0.72rem', padding: '3px 8px', borderRadius: '6px', background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.8)' }}>
                      {sub.label}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Manual Universal Compatibility Controls (Just in case a quirky file plays silently or with black screen) */}
            {fileObj && (
              <div style={{ borderTop: '1px solid rgba(255,255,255,0.1)', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.55)' }}>
                  Experiencing missing audio (AC-3/DTS/TrueHD) or black screen (HEVC/DivX/WMV)? Force Universal Codec Engine:
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    onClick={() => {
                      setShowCodecInfoModal(false);
                      runUniversalAudioBridge(fileObj, 0, mediaInfo?.audioTracks[0]?.codec, activeLessonSessionRef.current, 'default');
                    }}
                    style={{
                      flex: 1,
                      padding: '8px 12px',
                      borderRadius: '8px',
                      background: 'rgba(99, 102, 241, 0.16)',
                      border: '1px solid rgba(99, 102, 241, 0.4)',
                      color: '#a5b4fc',
                      fontSize: '0.76rem',
                      fontWeight: 600,
                      cursor: 'pointer'
                    }}
                  >
                    🎧 Decode Audio to AAC
                  </button>
                  <button
                    onClick={() => {
                      setShowCodecInfoModal(false);
                      runUniversalVideoConversion(fileObj, 'remux-audio-aac', activeLessonSessionRef.current);
                    }}
                    style={{
                      flex: 1,
                      padding: '8px 12px',
                      borderRadius: '8px',
                      background: 'rgba(59, 130, 246, 0.16)',
                      border: '1px solid rgba(59, 130, 246, 0.4)',
                      color: '#93c5fd',
                      fontSize: '0.76rem',
                      fontWeight: 600,
                      cursor: 'pointer'
                    }}
                  >
                    ⚡ Fast Remux MP4
                  </button>
                  <button
                    onClick={() => {
                      setShowCodecInfoModal(false);
                      runUniversalVideoConversion(fileObj, 'full-transcode', activeLessonSessionRef.current);
                    }}
                    style={{
                      flex: 1,
                      padding: '8px 12px',
                      borderRadius: '8px',
                      background: 'rgba(245, 158, 11, 0.16)',
                      border: '1px solid rgba(245, 158, 11, 0.4)',
                      color: '#fcd34d',
                      fontSize: '0.76rem',
                      fontWeight: 600,
                      cursor: 'pointer'
                    }}
                  >
                    🎞️ Full H.264 Decode
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Confetti Canvas */}
      {isCompleted && (
        <canvas
          ref={canvasRef}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
            zIndex: 14
          }}
        />
      )}

      {/* Completion Overlay */}
      {isCompleted && (
        <div style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(9, 9, 11, 0.92)',
          backdropFilter: 'blur(12px)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 15,
          color: 'white',
          animation: 'fadeIn 0.3s ease-out',
          textAlign: 'center',
          padding: '24px'
        }}>
          <style>{`
            @keyframes scaleIn {
              0% { transform: scale(0.3); opacity: 0; }
              50% { transform: scale(1.05); }
              70% { transform: scale(0.9); }
              100% { transform: scale(1); opacity: 1; }
            }
            @keyframes drawCheck {
              to { strokeDashoffset: 0; }
            }
          `}</style>

          {/* Animated Checkmark Badge */}
          <div style={{
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '84px',
            height: '84px',
            borderRadius: '50%',
            background: 'var(--gradient-glow)',
            border: '2px solid var(--color-success)',
            boxShadow: '0 0 30px rgba(16, 185, 129, 0.4)',
            marginBottom: '20px',
            animation: 'scaleIn 0.5s cubic-bezier(0.175, 0.885, 0.32, 1.275) forwards'
          }}>
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="var(--color-success)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" style={{
                strokeDasharray: 50,
                strokeDashoffset: 50,
                animation: 'drawCheck 0.4s ease-out 0.3s forwards'
              }} />
            </svg>
          </div>

          <h2 style={{
            fontSize: '1.8rem',
            fontWeight: 700,
            marginBottom: '8px',
            background: 'linear-gradient(135deg, #10b981 0%, #6366f1 100%)',
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent',
            letterSpacing: '-0.02em'
          }}>
            Lesson Completed!
          </h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.95rem', marginBottom: '32px', maxWidth: '80%' }}>
            {lessonName}
          </p>

          {hasNextLesson && isCountdownActive && (
            <div style={{
              width: '100%',
              maxWidth: '320px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '12px',
              marginBottom: '32px',
              background: 'rgba(255,255,255,0.03)',
              padding: '16px',
              borderRadius: '12px',
              border: '1px solid rgba(255,255,255,0.05)'
            }}>
              <span style={{ fontSize: '0.85rem', color: 'rgba(255,255,255,0.8)', fontWeight: 500 }}>
                Next lesson in <strong style={{ color: 'var(--color-primary)', fontVariationSettings: '"tnum" 1' }}>{countdown}</strong> seconds
              </span>
              <div style={{
                width: '100%',
                height: '4px',
                backgroundColor: 'rgba(255,255,255,0.1)',
                borderRadius: '2px',
                overflow: 'hidden'
              }}>
                <div style={{
                  height: '100%',
                  backgroundColor: 'var(--color-primary)',
                  width: `${(countdown / 8) * 100}%`,
                  transition: 'width 1s linear'
                }} />
              </div>
              <button
                onClick={() => setIsCountdownActive(!isCountdownActive)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'rgba(255,255,255,0.5)',
                  fontSize: '0.75rem',
                  cursor: 'pointer',
                  textDecoration: 'underline'
                }}
              >
                {isCountdownActive ? 'Pause Countdown' : 'Resume Countdown'}
              </button>
            </div>
          )}

          <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              onClick={handleReplay}
              style={{
                background: 'rgba(255,255,255,0.08)',
                border: '1px solid rgba(255,255,255,0.15)',
                color: 'white',
                padding: '10px 20px',
                borderRadius: '8px',
                fontSize: '0.9rem',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                transition: 'all 0.2s'
              }}
              onMouseEnter={(e) => e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.15)'}
              onMouseLeave={(e) => e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.08)'}
            >
              <RotateCcw size={16} />
              Replay
            </button>

            {hasNextLesson && (
              <button
                onClick={onVideoEnded}
                style={{
                  background: 'var(--gradient-accent)',
                  border: 'none',
                  color: 'white',
                  padding: '10px 20px',
                  borderRadius: '8px',
                  fontSize: '0.9rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  transition: 'all 0.2s',
                  boxShadow: 'var(--shadow-neon)'
                }}
                onMouseEnter={(e) => e.currentTarget.style.transform = 'translateY(-1px)'}
                onMouseLeave={(e) => e.currentTarget.style.transform = 'none'}
              >
                Next Lesson
                <ChevronRight size={16} />
              </button>
            )}

            <button
              onClick={() => {
                setIsCountdownActive(false);
                setIsCompleted(false);
              }}
              style={{
                background: 'none',
                border: '1px solid rgba(255,255,255,0.08)',
                color: 'rgba(255,255,255,0.6)',
                padding: '10px 20px',
                borderRadius: '8px',
                fontSize: '0.9rem',
                fontWeight: 500,
                cursor: 'pointer',
                transition: 'all 0.2s'
              }}
              onMouseEnter={(e) => e.currentTarget.style.borderColor = 'rgba(255,255,255,0.2)'}
              onMouseLeave={(e) => e.currentTarget.style.borderColor = 'rgba(255,255,255,0.08)'}
            >
              Stay
            </button>
          </div>
        </div>
      )}

      {/* Subtle Fullscreen-only slim bottom progress line when controls auto-hide */}
      {!showControls && isFullscreen && duration > 0 && (
        <div style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          height: '3px',
          background: 'rgba(255, 255, 255, 0.16)',
          zIndex: 5,
          pointerEvents: 'none'
        }}>
          <div style={{
            width: `${Math.min(100, Math.max(0, (currentTimeState / duration) * 100))}%`,
            height: '100%',
            background: 'linear-gradient(90deg, #6366f1 0%, #ec4899 55%, #ef4444 100%)'
          }} />
        </div>
      )}

      {/* Controls Bar (Docked below video stage in normal view; overlaid in Fullscreen) */}
      {showControls && (
        <div
          className={isFullscreen ? 'vp-controls vp-controls-overlay' : 'vp-controls vp-controls-docked'}
          style={{
            display: 'flex',
            flexDirection: 'column',
            transition: 'opacity 0.25s ease',
            opacity: 1
          }}
        >
          {/* YouTube-Style Progress Bar with Floating Frame Preview */}
          {(() => {
            const barWidth = progressBarRef.current ? progressBarRef.current.clientWidth : 600;
            const PREVIEW_WIDTH = Math.min(210, Math.max(120, Math.floor(barWidth * 0.65)));
            const PREVIEW_HEIGHT = Math.round((PREVIEW_WIDTH * 9) / 16);
            const HALF_PREVIEW = PREVIEW_WIDTH / 2;
            const clampedPreviewX = barWidth <= PREVIEW_WIDTH + 16
              ? barWidth / 2
              : Math.max(HALF_PREVIEW + 8, Math.min(barWidth - HALF_PREVIEW - 8, hoverX));
            const playedPercent = duration > 0 ? Math.min(100, Math.max(0, (currentTimeState / duration) * 100)) : 0;
            const hoverPercent = duration > 0 ? Math.min(100, Math.max(0, (hoverTime / duration) * 100)) : 0;

            return (
              <div className="vp-timeline-row">
                <span style={{ 
                  fontSize: '0.8rem', 
                  color: '#ffffff', 
                  fontVariationSettings: '"tnum" 1',
                  fontVariantNumeric: 'tabular-nums',
                  minWidth: duration >= 3600 ? '54px' : '42px', 
                  textAlign: 'left', 
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                  userSelect: 'none',
                  fontWeight: 500
                }}>
                  {formatTime(currentTimeState)}
                </span>

                {/* Custom Interactive Timeline Track */}
                <div
                  ref={progressBarRef}
                  tabIndex={0}
                  role="slider"
                  aria-label="Video timeline"
                  aria-valuemin={0}
                  aria-valuemax={duration || 100}
                  aria-valuenow={currentTimeState}
                  onMouseEnter={handleTimelineMouseEnter}
                  onMouseLeave={handleTimelineMouseLeave}
                  onMouseMove={handleTimelineMouseMove}
                  onMouseDown={handleTimelineMouseDown}
                  onTouchStart={handleTimelineTouchStart}
                  onTouchMove={handleTimelineTouchMove}
                  onTouchEnd={handleTimelineTouchEnd}
                  onKeyDown={handleTimelineKeyDown}
                  style={{
                    flex: 1,
                    height: '24px',
                    display: 'flex',
                    alignItems: 'center',
                    cursor: 'pointer',
                    position: 'relative',
                    touchAction: 'none',
                    outline: 'none'
                  }}
                >
                  {/* Floating YouTube-Style Preview Tooltip */}
                  <div style={{
                    position: 'absolute',
                    bottom: 'calc(100% + 14px)',
                    left: `${clampedPreviewX}px`,
                    transform: 'translateX(-50%)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    pointerEvents: 'none',
                    opacity: (isHoveringTimeline || isScrubbing) ? 1 : 0,
                    visibility: (isHoveringTimeline || isScrubbing) ? 'visible' : 'hidden',
                    transition: 'opacity 0.15s cubic-bezier(0.4, 0, 0.2, 1), transform 0.15s cubic-bezier(0.4, 0, 0.2, 1)',
                    zIndex: 35
                  }}>
                    {/* Pull up for precise seeking prompt */}
                    <div style={{
                      fontSize: '0.73rem',
                      fontWeight: 500,
                      color: isPreciseSeeking ? '#38bdf8' : 'rgba(255, 255, 255, 0.85)',
                      textShadow: '0 1px 3px rgba(0, 0, 0, 0.9)',
                      marginBottom: '6px',
                      letterSpacing: '0.01em',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '5px',
                      transition: 'color 0.15s ease'
                    }}>
                      {isPreciseSeeking ? (
                        <>
                          <span style={{ fontSize: '0.8rem' }}>⚡</span>
                          <span>Precise seeking mode</span>
                        </>
                      ) : (
                        <span>Pull up for precise seeking</span>
                      )}
                    </div>

                    {/* Video Thumbnail Preview Card */}
                    <div style={{
                      width: `${PREVIEW_WIDTH}px`,
                      height: `${PREVIEW_HEIGHT}px`,
                      borderRadius: '8px',
                      overflow: 'hidden',
                      background: '#000000',
                      border: isPreciseSeeking ? '1.5px solid #38bdf8' : '1.5px solid rgba(255, 255, 255, 0.3)',
                      boxShadow: '0 10px 30px rgba(0, 0, 0, 0.85), 0 0 0 1px rgba(0, 0, 0, 0.5)',
                      position: 'relative',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      transition: 'border-color 0.2s ease'
                    }}>
                      {/* Zero-flicker Hardware Canvas Buffer */}
                      <canvas
                        ref={previewCanvasRef}
                        width={210}
                        height={118}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'contain',
                          display: hasRenderedFrame ? 'block' : 'none',
                          backgroundColor: '#000000',
                          pointerEvents: 'none'
                        }}
                      />

                      {/* Video element for frame decoding (visible only before first canvas frame) */}
                      <video
                        ref={previewVideoRef}
                        src={!isRemoteStream ? (effectiveVideoSrc || undefined) : undefined}
                        muted
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={handlePreviewLoadedMetadata}
                        onSeeked={handlePreviewSeeked}
                        onError={handlePreviewError}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'contain',
                          display: hasRenderedFrame ? 'none' : 'block',
                          backgroundColor: '#000000',
                          pointerEvents: 'none'
                        }}
                      />

                      {/* Non-intrusive subtle loading indicator in top corner (only if seek takes > 250ms) */}
                      {isPreviewLoading && (
                        <div style={{
                          position: 'absolute',
                          top: '6px',
                          right: '6px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          background: 'rgba(0, 0, 0, 0.65)',
                          backdropFilter: 'blur(4px)',
                          padding: '4px',
                          borderRadius: '50%',
                          zIndex: 10
                        }}>
                          <div style={{
                            width: '12px',
                            height: '12px',
                            border: '2px solid rgba(255, 255, 255, 0.25)',
                            borderTopColor: '#ef4444',
                            borderRadius: '50%',
                            animation: 'spin 0.6s linear infinite'
                          }} />
                        </div>
                      )}
                    </div>

                    {/* Timestamp Pill (e.g. 12:38) */}
                    <div style={{
                      marginTop: '6px',
                      background: 'rgba(32, 32, 36, 0.94)',
                      backdropFilter: 'blur(8px)',
                      border: '1px solid rgba(255, 255, 255, 0.18)',
                      borderRadius: '9999px',
                      padding: '3px 12px',
                      color: '#ffffff',
                      fontSize: '0.78rem',
                      fontWeight: 600,
                      boxShadow: '0 4px 12px rgba(0, 0, 0, 0.6)',
                      fontVariationSettings: '"tnum" 1',
                      letterSpacing: '0.02em',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px'
                    }}>
                      <span>{formatTime(hoverTime)}</span>
                      {matchedBookmark && (
                        <span style={{
                          color: '#fbbf24',
                          fontSize: '0.72rem',
                          fontWeight: 500,
                          maxWidth: '130px',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}>
                          • {matchedBookmark.note}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Background Track Bar */}
                  <div style={{
                    position: 'relative',
                    width: '100%',
                    height: (isHoveringTimeline || isScrubbing) ? '6px' : '4px',
                    borderRadius: '3px',
                    background: 'rgba(255, 255, 255, 0.2)',
                    transition: 'height 0.15s ease'
                  }}>
                    {/* Buffered Stream Range Bar */}
                    {bufferedPercent > 0 && (
                      <div style={{
                        position: 'absolute',
                        left: 0,
                        top: 0,
                        bottom: 0,
                        width: `${bufferedPercent}%`,
                        background: 'rgba(255, 255, 255, 0.28)',
                        borderRadius: '3px',
                        pointerEvents: 'none',
                        transition: 'width 0.25s ease'
                      }} />
                    )}

                    {/* Ghost Hover Track Bar */}
                    <div style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      bottom: 0,
                      width: `${hoverPercent}%`,
                      background: 'rgba(255, 255, 255, 0.35)',
                      borderRadius: '3px',
                      opacity: (isHoveringTimeline || isScrubbing) ? 1 : 0,
                      transition: 'opacity 0.1s ease',
                      pointerEvents: 'none'
                    }} />

                    {/* Played Progress Bar (Cinema Gradient) */}
                    <div style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      bottom: 0,
                      width: `${playedPercent}%`,
                      background: 'linear-gradient(90deg, #6366f1 0%, #ec4899 55%, #ef4444 100%)',
                      boxShadow: '0 0 10px rgba(239, 68, 68, 0.45)',
                      borderRadius: '3px',
                      zIndex: 2,
                      pointerEvents: 'none'
                    }} />

                    {/* Bookmark Chapter Markers */}
                    {activeBookmarks.map((bm, idx) => {
                      const percent = duration > 0 ? (bm.timestamp / duration) * 100 : 0;
                      if (percent < 0 || percent > 100) return null;
                      return (
                        <div
                          key={bm.id || idx}
                          title={`${bm.note} (${formatTime(bm.timestamp)})`}
                          style={{
                            position: 'absolute',
                            left: `${percent}%`,
                            top: 0,
                            bottom: 0,
                            width: '2px',
                            background: '#fbbf24',
                            zIndex: 3,
                            transform: 'translateX(-50%)',
                            pointerEvents: 'none',
                            borderRadius: '1px'
                          }}
                        />
                      );
                    })}

                    {/* Scrubber Circular Thumb */}
                    <div style={{
                      position: 'absolute',
                      left: `${playedPercent}%`,
                      top: '50%',
                      transform: (isHoveringTimeline || isScrubbing) ? 'translate(-50%, -50%) scale(1)' : 'translate(-50%, -50%) scale(0)',
                      width: '13px',
                      height: '13px',
                      borderRadius: '50%',
                      background: '#ef4444',
                      boxShadow: '0 0 6px rgba(239, 68, 68, 0.8), 0 0 0 2px #ffffff',
                      zIndex: 5,
                      transition: 'transform 0.15s cubic-bezier(0.4, 0, 0.2, 1)',
                      pointerEvents: 'none'
                    }} />
                  </div>
                </div>

                {isLiveStream ? (
                  <button
                    onClick={() => {
                      const v = videoRef.current;
                      if (!v) return;
                      if (v.seekable && v.seekable.length > 0) {
                        v.currentTime = v.seekable.end(v.seekable.length - 1) - 0.5;
                      }
                      v.play().catch(() => {});
                    }}
                    title="Jump to Live Edge"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      background: 'rgba(239, 68, 68, 0.2)',
                      border: '1px solid rgba(239, 68, 68, 0.55)',
                      color: '#fca5a5',
                      borderRadius: '999px',
                      padding: '2px 9px',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      letterSpacing: '0.04em',
                      cursor: 'pointer',
                      userSelect: 'none'
                    }}
                  >
                    <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#ef4444', boxShadow: '0 0 8px #ef4444' }} />
                    LIVE
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowRemainingTime(prev => {
                        const next = !prev;
                        try {
                          localStorage.setItem('orbit_show_remaining_time', String(next));
                        } catch {
                          // ignore
                        }
                        return next;
                      });
                    }}
                    title={showRemainingTime ? 'Remaining time — click to show full duration' : 'Full duration — click to show remaining time'}
                    aria-label={showRemainingTime ? 'Remaining time — click to show full duration' : 'Full duration — click to show remaining time'}
                    style={{
                      background: showRemainingTime ? 'rgba(255, 255, 255, 0.08)' : 'none',
                      border: '1px solid transparent',
                      borderColor: showRemainingTime ? 'rgba(255, 255, 255, 0.14)' : 'transparent',
                      borderRadius: '6px',
                      padding: '2px 6px',
                      fontSize: '0.8rem',
                      color: showRemainingTime ? '#ffffff' : 'rgba(255, 255, 255, 0.78)',
                      fontVariationSettings: '"tnum" 1',
                      fontVariantNumeric: 'tabular-nums',
                      minWidth: duration >= 3600 ? '64px' : '52px',
                      textAlign: 'right',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                      cursor: 'pointer',
                      userSelect: 'none',
                      fontWeight: 500,
                      transition: 'background 0.15s ease, color 0.15s ease'
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)';
                      e.currentTarget.style.color = '#ffffff';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = showRemainingTime ? 'rgba(255, 255, 255, 0.08)' : 'transparent';
                      e.currentTarget.style.color = showRemainingTime ? '#ffffff' : 'rgba(255, 255, 255, 0.78)';
                    }}
                  >
                    {showRemainingTime
                      ? `-${formatTime(Math.max(0, duration - currentTimeState))}`
                      : formatTime(duration)}
                  </button>
                )}
              </div>
            );
          })()}

          {/* Button Toolbar */}
          <div className="vp-toolbar">
            {/* Left buttons */}
            <div className="vp-toolbar-left">
              {/* Skip Back 10s */}
              <button 
                className="vp-icon-btn"
                onClick={() => seek(-10)} 
                title="Seek backward 10s (J)"
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'rgba(255,255,255,0.8)',
                  cursor: 'pointer',
                  padding: '4px'
                }}
                onMouseEnter={(e) => e.currentTarget.style.color = 'white'}
                onMouseLeave={(e) => e.currentTarget.style.color = 'rgba(255,255,255,0.8)'}
              >
                <SkipBack10Icon />
              </button>

              {/* Play/Pause */}
              <button 
                onClick={togglePlay} 
                title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
                style={{
                  background: 'rgba(255, 255, 255, 0.14)',
                  border: '1px solid rgba(255, 255, 255, 0.18)',
                  color: 'white',
                  cursor: 'pointer',
                  width: '34px',
                  height: '34px',
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  transition: 'all 0.15s ease',
                  boxShadow: '0 2px 10px rgba(0,0,0,0.35)'
                }}
              >
                {isPlaying ? <Pause size={17} fill="white" /> : <Play size={17} fill="white" style={{ marginLeft: '2px' }} />}
              </button>

              {/* Skip Forward 10s */}
              <button 
                className="vp-icon-btn"
                onClick={() => seek(10)} 
                title="Seek forward 10s (L)"
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'rgba(255,255,255,0.8)',
                  cursor: 'pointer',
                  padding: '4px'
                }}
                onMouseEnter={(e) => e.currentTarget.style.color = 'white'}
                onMouseLeave={(e) => e.currentTarget.style.color = 'rgba(255,255,255,0.8)'}
              >
                <SkipForward10Icon />
              </button>

              {/* Replay Button */}
              <button 
                className="vp-hide-mobile vp-icon-btn"
                onClick={handleReplay} 
                title="Replay Video (R)"
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'rgba(255,255,255,0.8)',
                  cursor: 'pointer',
                  padding: '4px'
                }}
                onMouseEnter={(e) => e.currentTarget.style.color = 'white'}
                onMouseLeave={(e) => e.currentTarget.style.color = 'rgba(255,255,255,0.8)'}
              >
                <RotateCcw size={18} />
              </button>

              {/* Volume Slider */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }} className="volume-control">
                <button 
                  className="vp-icon-btn"
                  onClick={toggleMute}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'white',
                    cursor: 'pointer',
                    padding: '4px'
                  }}
                >
                  {isMuted || volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}
                </button>
                <input
                  className="vp-volume-slider"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  style={{
                    width: '60px',
                    height: '3px',
                    background: `linear-gradient(to right, var(--color-primary) ${(isMuted ? 0 : volume) * 100}%, rgba(255,255,255,0.2) ${(isMuted ? 0 : volume) * 100}%)`,
                    transition: 'background 0.1s ease'
                  }}
                />
              </div>

              {/* CC Captions Button with Options Menu */}
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <button
                  className="player-menu-trigger"
                  onClick={toggleSubtitles}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setShowAudioMenu(false);
                    setShowSpeedMenu(false);
                    setShowQualityMenu(false);
                    setShowCastMenu(false);
                    setShowSubtitleMenu(prev => !prev);
                  }}
                  title={
                    isSubtitlesActive
                      ? `Turn off captions (C) — Active: ${activeSubtitleTrack?.label || 'On'}`
                      : allSubtitles.length > 0
                        ? `Turn on captions (C) — ${allSubtitles.length} track(s) available`
                        : 'Closed Captions (C) — Click to load .vtt, .srt, .ass, or .sub file'
                  }
                  style={{
                    background: 'none',
                    border: 'none',
                    color: isSubtitlesActive ? 'var(--color-primary)' : 'rgba(255,255,255,0.85)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '4px 6px',
                    borderRadius: '4px',
                    transition: 'all 0.2s',
                    backgroundColor: showSubtitleMenu ? 'rgba(255,255,255,0.12)' : 'transparent'
                  }}
                  onMouseEnter={(e) => {
                    if (!showSubtitleMenu) e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.1)';
                  }}
                  onMouseLeave={(e) => {
                    if (!showSubtitleMenu) e.currentTarget.style.backgroundColor = 'transparent';
                  }}
                >
                  <div style={{
                    border: isSubtitlesActive ? '1.5px solid var(--color-primary)' : '1.5px solid rgba(255,255,255,0.7)',
                    backgroundColor: isSubtitlesActive ? 'var(--color-primary)' : 'transparent',
                    color: isSubtitlesActive ? '#ffffff' : 'rgba(255,255,255,0.85)',
                    borderRadius: '3px',
                    padding: '1px 4px',
                    fontSize: '0.65rem',
                    fontWeight: 'bold',
                    lineHeight: '1.2',
                    letterSpacing: '0.5px',
                    boxShadow: isSubtitlesActive ? '0 0 8px rgba(99, 102, 241, 0.4)' : 'none',
                    transition: 'all 0.2s'
                  }}>
                    CC
                  </div>
                </button>

                {/* Subtitle menu chevron dropdown trigger */}
                <button
                  className="player-menu-trigger"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowAudioMenu(false);
                    setShowSpeedMenu(false);
                    setShowQualityMenu(false);
                    setShowCastMenu(false);
                    setShowSubtitleMenu(prev => !prev);
                  }}
                  title="Subtitle & Caption Options"
                  style={{
                    background: 'none',
                    border: 'none',
                    color: showSubtitleMenu ? 'var(--color-primary)' : 'rgba(255,255,255,0.6)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    padding: '4px 3px',
                    marginLeft: '0px',
                    borderRadius: '3px',
                    transition: 'color 0.2s'
                  }}
                  onMouseEnter={(e) => e.currentTarget.style.color = 'white'}
                  onMouseLeave={(e) => e.currentTarget.style.color = showSubtitleMenu ? 'var(--color-primary)' : 'rgba(255,255,255,0.6)'}
                >
                  <ChevronDown size={12} />
                </button>

                {/* Subtitle Popover Menu */}
                {showSubtitleMenu && (
                  <div
                    className="player-menu-popover vp-popover"
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      position: 'absolute',
                      bottom: '84px',
                      left: 0,
                      backgroundColor: 'rgba(20, 20, 25, 0.97)',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: '10px',
                      padding: '8px 0',
                      minWidth: '250px',
                      maxWidth: '300px',
                      boxShadow: '0 8px 32px rgba(0,0,0,0.65)',
                      backdropFilter: 'blur(16px)',
                      WebkitBackdropFilter: 'blur(16px)',
                      zIndex: 35,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '2px'
                    }}
                  >
                    {/* Menu Header */}
                    <div style={{
                      padding: '4px 14px 8px',
                      borderBottom: '1px solid rgba(255,255,255,0.08)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between'
                    }}>
                      <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'rgba(255,255,255,0.92)' }}>
                        Subtitles / Captions
                      </span>
                      <span style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.48)' }}>
                        {streamingSubProgress && streamingSubProgress.state === 'streaming'
                          ? `Indexing ${streamingSubProgress.percent}%`
                          : `${allSubtitles.length} available`}
                      </span>
                    </div>

                    {/* Track Options */}
                    <div style={{ maxHeight: '190px', overflowY: 'auto', padding: '4px 0' }}>
                      {/* Off Option */}
                      <button
                        onClick={() => handleSelectSubtitleTrack(-1)}
                        style={{
                          width: '100%',
                          padding: '7px 14px',
                          background: !isSubtitlesActive ? 'rgba(99, 102, 241, 0.15)' : 'none',
                          border: 'none',
                          color: !isSubtitlesActive ? 'var(--color-primary)' : 'rgba(255,255,255,0.8)',
                          fontSize: '0.78rem',
                          textAlign: 'left',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          transition: 'background 0.15s'
                        }}
                        onMouseEnter={(e) => {
                          if (isSubtitlesActive) e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.06)';
                        }}
                        onMouseLeave={(e) => {
                          if (isSubtitlesActive) e.currentTarget.style.backgroundColor = 'transparent';
                        }}
                      >
                        <span style={{ fontWeight: !isSubtitlesActive ? 600 : 400 }}>Off</span>
                        {!isSubtitlesActive && <Check size={14} color="var(--color-primary)" />}
                      </button>

                      {/* Active / Ready Subtitle Tracks */}
                      {allSubtitles.map((track, idx) => {
                        const isSelected = isSubtitlesActive && safeSubtitleIndex === idx;
                        return (
                          <button
                            key={track.id || idx}
                            onClick={() => handleSelectSubtitleTrack(idx)}
                            style={{
                              width: '100%',
                              padding: '7px 14px',
                              background: isSelected ? 'rgba(99, 102, 241, 0.15)' : 'none',
                              border: 'none',
                              color: isSelected ? 'var(--color-primary)' : 'rgba(255,255,255,0.85)',
                              fontSize: '0.78rem',
                              textAlign: 'left',
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              transition: 'background 0.15s'
                            }}
                            onMouseEnter={(e) => {
                              if (!isSelected) e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.06)';
                            }}
                            onMouseLeave={(e) => {
                              if (!isSelected) e.currentTarget.style.backgroundColor = 'transparent';
                            }}
                          >
                            <span style={{
                              fontWeight: isSelected ? 600 : 400,
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              maxWidth: '165px'
                            }}>
                              {track.label}
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
                              {track.sourceType === 'embedded' && (
                                <span style={{
                                  fontSize: '0.58rem',
                                  padding: '1px 4px',
                                  borderRadius: '3px',
                                  backgroundColor: 'rgba(99, 102, 241, 0.18)',
                                  color: '#a5b4fc',
                                  fontWeight: 600
                                }}>
                                  EMB
                                </span>
                              )}
                              {track.srclang && track.srclang !== 'custom' && track.srclang !== 'und' && (
                                <span style={{
                                  fontSize: '0.62rem',
                                  padding: '1px 4px',
                                  borderRadius: '3px',
                                  backgroundColor: 'rgba(255,255,255,0.08)',
                                  color: 'rgba(255,255,255,0.6)'
                                }}>
                                  {track.srclang.toUpperCase()}
                                </span>
                              )}
                              {isSelected && <Check size={14} color="var(--color-primary)" />}
                            </div>
                          </button>
                        );
                      })}

                      {/* Bitmap-only Embedded Subtitles (Blu-ray PGS / DVD VobSub — read-only notice) */}
                      {bitmapEmbeddedSubtitles.length > 0 && (
                        <>
                          <div style={{
                            padding: '6px 14px 3px',
                            fontSize: '0.65rem',
                            fontWeight: 700,
                            textTransform: 'uppercase',
                            color: 'rgba(255,255,255,0.42)',
                            borderTop: '1px solid rgba(255,255,255,0.08)',
                            marginTop: '4px'
                          }}>
                            Image-Based Tracks (Unsupported)
                          </div>
                          {bitmapEmbeddedSubtitles.map((sub) => (
                            <button
                              key={sub.id}
                              onClick={() => showTimedNotice(`${sub.codec} is an image/bitmap track — load a text .srt/.vtt file instead`, 3800)}
                              style={{
                                width: '100%',
                                padding: '6px 14px',
                                background: 'none',
                                border: 'none',
                                color: 'rgba(255,255,255,0.42)',
                                fontSize: '0.74rem',
                                textAlign: 'left',
                                cursor: 'not-allowed',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '8px'
                              }}
                            >
                              <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '165px' }}>
                                {sub.label}
                              </span>
                              <span style={{
                                fontSize: '0.58rem',
                                padding: '1px 5px',
                                borderRadius: '3px',
                                flexShrink: 0,
                                background: 'rgba(255,255,255,0.06)',
                                color: 'rgba(255,255,255,0.45)'
                              }}>
                                Bitmap
                              </span>
                            </button>
                          ))}
                        </>
                      )}
                    </div>

                    {/* Subtitle Size & Timing Controls */}
                    <div style={{
                      borderTop: '1px solid rgba(255,255,255,0.08)',
                      padding: '7px 12px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px'
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                        <span style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.55)' }}>Text Size</span>
                        <div style={{ display: 'flex', gap: '3px' }}>
                          {(['sm', 'md', 'lg', 'xl'] as const).map((sz) => {
                            const active = subtitleFontSize === sz;
                            return (
                              <button
                                key={sz}
                                onClick={() => handleChangeSubtitleSize(sz)}
                                style={{
                                  background: active ? 'rgba(99, 102, 241, 0.28)' : 'rgba(255,255,255,0.07)',
                                  border: active ? '1px solid rgba(99, 102, 241, 0.6)' : '1px solid transparent',
                                  color: active ? '#c7d2fe' : 'rgba(255,255,255,0.75)',
                                  cursor: 'pointer',
                                  padding: '2px 7px',
                                  borderRadius: '4px',
                                  fontSize: '0.66rem',
                                  fontWeight: active ? 700 : 500,
                                  textTransform: 'uppercase'
                                }}
                              >
                                {sz === 'sm' ? 'S' : sz === 'md' ? 'M' : sz === 'lg' ? 'L' : 'XL'}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {isSubtitlesActive && activeSubtitleTrack?.sourceType !== 'hls' && activeSubtitleTrack?.sourceType !== 'dash' && activeSubtitleTrack?.sourceType !== 'native' && (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                          <span style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.55)' }}>
                            Delay: <strong style={{ color: '#ffffff' }}>{subtitleSyncOffset > 0 ? `+${subtitleSyncOffset}s` : `${subtitleSyncOffset}s`}</strong>
                          </span>
                          <div style={{ display: 'flex', gap: '3px' }}>
                            <button
                              onClick={() => adjustSubtitleSync(-0.5)}
                              title="Show subtitles 0.5s earlier"
                              style={{
                                background: 'rgba(255,255,255,0.08)',
                                border: 'none',
                                color: 'white',
                                cursor: 'pointer',
                                padding: '2px 5px',
                                borderRadius: '3px',
                                fontSize: '0.66rem'
                              }}
                            >
                              -0.5s
                            </button>
                            <button
                              onClick={() => {
                                subtitleSyncOffsetRef.current = 0;
                                setSubtitleSyncOffset(0);
                              }}
                              title="Reset subtitle timing offset"
                              style={{
                                background: 'rgba(255,255,255,0.08)',
                                border: 'none',
                                color: 'rgba(255,255,255,0.75)',
                                cursor: 'pointer',
                                padding: '2px 5px',
                                borderRadius: '3px',
                                fontSize: '0.66rem'
                              }}
                            >
                              0s
                            </button>
                            <button
                              onClick={() => adjustSubtitleSync(0.5)}
                              title="Delay subtitles by +0.5s"
                              style={{
                                background: 'rgba(255,255,255,0.08)',
                                border: 'none',
                                color: 'white',
                                cursor: 'pointer',
                                padding: '2px 5px',
                                borderRadius: '3px',
                                fontSize: '0.66rem'
                              }}
                            >
                              +0.5s
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Load Custom Subtitle File */}
                    <div style={{
                      borderTop: '1px solid rgba(255,255,255,0.08)',
                      padding: '4px 6px 2px'
                    }}>
                      <button
                        onClick={() => {
                          setShowSubtitleMenu(false);
                          subtitleFileInputRef.current?.click();
                        }}
                        style={{
                          width: '100%',
                          padding: '6px 10px',
                          background: 'none',
                          border: 'none',
                          color: 'rgba(255,255,255,0.78)',
                          fontSize: '0.74rem',
                          textAlign: 'left',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          borderRadius: '4px',
                          transition: 'all 0.15s'
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.08)';
                          e.currentTarget.style.color = 'white';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = 'transparent';
                          e.currentTarget.style.color = 'rgba(255,255,255,0.78)';
                        }}
                      >
                        <Upload size={12} />
                        <span>Load Subtitle (.vtt, .srt, .ass, .sub)...</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Quick Bookmark Trigger */}
              <button
                className="vp-pill-btn"
                onClick={handleBookmarkCurrent}
                title="Bookmark current timestamp"
                style={{
                  color: 'rgba(255,255,255,0.86)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '0.78rem',
                  fontWeight: 500,
                  padding: '0 9px'
                }}
              >
                <Bookmark size={14} />
                <span className="vp-btn-text">Bookmark</span>
              </button>

              {/* Mark as Completed Button inside VideoPlayer (shown in Fullscreen to avoid duplicating top bar) */}
              {onToggleCompleted && isFullscreen && (
                <button
                  className="vp-pill-btn"
                  onClick={onToggleCompleted}
                  title={isLessonCompleted ? "Mark lesson as incomplete" : "Mark lesson as completed"}
                  style={{
                    background: isLessonCompleted ? 'rgba(16, 185, 129, 0.2)' : 'rgba(255, 255, 255, 0.06)',
                    border: isLessonCompleted ? '1px solid rgba(16, 185, 129, 0.45)' : '1px solid rgba(255, 255, 255, 0.08)',
                    color: isLessonCompleted ? '#34d399' : 'rgba(255,255,255,0.88)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontSize: '0.78rem',
                    fontWeight: 600,
                    padding: '0 10px'
                  }}
                >
                  <CheckCircle2 size={14} />
                  <span className="vp-btn-text">{isLessonCompleted ? 'Completed' : 'Complete'}</span>
                </button>
              )}
            </div>

            {/* Centered Title Pill */}
            <div className="vp-title-wrap">
              <span className="vp-title" title={lessonName}>
                {lessonName}
              </span>
            </div>

            {/* Right buttons */}
            <div className="vp-toolbar-right" style={{ position: 'relative' }}>
              {/* Audio Track Selector */}
              <div style={{ position: 'relative' }}>
                <button
                  className="player-menu-trigger vp-pill-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowSpeedMenu(false);
                    setShowCastMenu(false);
                    setShowQualityMenu(false);
                    setShowSubtitleMenu(false);
                    setShowAudioMenu(!showAudioMenu);
                  }}
                  title="Audio Track (A)"
                  style={{
                    background: selectedAudioTrackId !== 'default' ? 'rgba(99, 102, 241, 0.2)' : 'rgba(255, 255, 255, 0.06)',
                    border: selectedAudioTrackId !== 'default' ? '1px solid rgba(99, 102, 241, 0.45)' : '1px solid rgba(255, 255, 255, 0.08)',
                    color: selectedAudioTrackId !== 'default' ? '#a5b4fc' : 'rgba(255,255,255,0.9)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontSize: '0.78rem',
                    fontWeight: 600,
                    padding: '0 9px'
                  }}
                >
                  <Headphones size={15} />
                  <span className="vp-btn-text" style={{ fontSize: '0.76rem' }}>
                    {selectedAudioTrackId === 'default'
                      ? 'Audio'
                      : (activeAudioTrack.language?.toUpperCase() || 'ALT')}
                  </span>
                </button>

                {/* Audio Track Popover Menu */}
                {showAudioMenu && (
                  <div
                    className="player-menu-popover vp-popover"
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      position: 'absolute',
                      bottom: '84px',
                      right: 0,
                      backgroundColor: 'rgba(20, 20, 25, 0.96)',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: '10px',
                      padding: '8px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      width: '320px',
                      zIndex: 35,
                      boxShadow: '0 8px 24px rgba(0,0,0,0.6)',
                      backdropFilter: 'blur(12px)',
                      animation: 'fadeIn 0.15s ease-out'
                    }}
                  >
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '4px 8px 6px 8px',
                      borderBottom: '1px solid rgba(255,255,255,0.08)',
                      marginBottom: '2px'
                    }}>
                      <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'white', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <Headphones size={13} color="var(--color-primary)" />
                        Audio Track
                      </span>
                      <span style={{ fontSize: '0.65rem', color: 'rgba(255,255,255,0.5)', background: 'rgba(255,255,255,0.08)', padding: '2px 6px', borderRadius: '8px' }}>
                        {isScanningTracks ? 'Scanning...' : `${allAudioTracks.length} available`}
                      </span>
                    </div>

                    {/* Demuxing status indicator */}
                    {isExtractingAudio && (
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '6px 8px',
                        backgroundColor: 'rgba(99, 102, 241, 0.15)',
                        border: '1px solid rgba(99, 102, 241, 0.3)',
                        borderRadius: '6px',
                        fontSize: '0.7rem',
                        color: 'var(--color-primary)'
                      }}>
                        <div style={{
                          width: '10px',
                          height: '10px',
                          border: '2px solid var(--color-primary)',
                          borderTopColor: 'transparent',
                          borderRadius: '50%',
                          animation: 'spin 0.8s linear infinite'
                        }} />
                        <span>Demuxing container audio track...</span>
                      </div>
                    )}

                    <div style={{ maxHeight: '180px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      {allAudioTracks.map(track => {
                        const isSelected = selectedAudioTrackId === track.id;
                        return (
                          <button
                            key={track.id}
                            onClick={() => handleSelectAudioTrack(track.id)}
                            style={{
                              background: isSelected ? 'rgba(99, 102, 241, 0.15)' : 'none',
                              border: isSelected ? '1px solid rgba(99, 102, 241, 0.35)' : '1px solid transparent',
                              color: isSelected ? 'var(--color-primary)' : 'white',
                              cursor: 'pointer',
                              padding: '6px 8px',
                              fontSize: '0.76rem',
                              textAlign: 'left',
                              borderRadius: '6px',
                              fontWeight: isSelected ? 600 : 400,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              transition: 'background 0.15s ease'
                            }}
                            onMouseEnter={(e) => {
                              if (!isSelected) e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.06)';
                            }}
                            onMouseLeave={(e) => {
                              if (!isSelected) e.currentTarget.style.backgroundColor = 'transparent';
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {isSelected ? (
                                <Check size={13} style={{ flexShrink: 0 }} />
                              ) : (
                                <span style={{ width: 13, height: 13, display: 'inline-block', flexShrink: 0 }} />
                              )}
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {track.label}
                              </span>
                            </div>
                            {track.id === 'default' ? (
                              <span style={{ fontSize: '0.62rem', color: 'rgba(255,255,255,0.4)', textTransform: 'uppercase', flexShrink: 0 }}>
                                Main
                              </span>
                            ) : track.language ? (
                              <span style={{ fontSize: '0.62rem', background: 'rgba(255,255,255,0.1)', padding: '1px 4px', borderRadius: '3px', textTransform: 'uppercase', flexShrink: 0 }}>
                                {track.language}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>

                    {/* Audio Sync Adjustment */}
                    {selectedAudioTrackId !== 'default' && (
                      <div style={{
                        marginTop: '4px',
                        padding: '6px 8px',
                        background: 'rgba(0,0,0,0.3)',
                        borderRadius: '6px',
                        border: '1px solid rgba(255,255,255,0.06)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between'
                      }}>
                        <span style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.6)' }}>
                          Sync: <strong style={{ color: 'white' }}>{audioSyncOffset > 0 ? `+${audioSyncOffset}s` : `${audioSyncOffset}s`}</strong>
                        </span>
                        <div style={{ display: 'flex', gap: '3px' }}>
                          <button
                            onClick={(e) => { e.stopPropagation(); adjustAudioSync(-0.1); }}
                            title="Delay audio by -0.1s"
                            style={{
                              background: 'rgba(255,255,255,0.08)',
                              border: 'none',
                              color: 'white',
                              cursor: 'pointer',
                              padding: '2px 5px',
                              borderRadius: '3px',
                              fontSize: '0.68rem'
                            }}
                          >
                            -0.1s
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); setAudioSyncOffset(0); }}
                            title="Reset sync offset"
                            style={{
                              background: 'rgba(255,255,255,0.08)',
                              border: 'none',
                              color: 'rgba(255,255,255,0.7)',
                              cursor: 'pointer',
                              padding: '2px 5px',
                              borderRadius: '3px',
                              fontSize: '0.68rem'
                            }}
                          >
                            0s
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); adjustAudioSync(0.1); }}
                            title="Advance audio by +0.1s"
                            style={{
                              background: 'rgba(255,255,255,0.08)',
                              border: 'none',
                              color: 'white',
                              cursor: 'pointer',
                              padding: '2px 5px',
                              borderRadius: '3px',
                              fontSize: '0.68rem'
                            }}
                          >
                            +0.1s
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Load custom audio file button */}
                    <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', marginTop: '4px', paddingTop: '4px' }}>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                        style={{
                          width: '100%',
                          background: 'none',
                          border: '1px dashed rgba(255,255,255,0.2)',
                          color: 'rgba(255,255,255,0.8)',
                          cursor: 'pointer',
                          padding: '5px 8px',
                          fontSize: '0.72rem',
                          borderRadius: '6px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '6px',
                          transition: 'all 0.15s ease'
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.borderColor = 'var(--color-primary)';
                          e.currentTarget.style.color = 'white';
                          e.currentTarget.style.backgroundColor = 'rgba(99, 102, 241, 0.08)';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.borderColor = 'rgba(255,255,255,0.2)';
                          e.currentTarget.style.color = 'rgba(255,255,255,0.8)';
                          e.currentTarget.style.backgroundColor = 'transparent';
                        }}
                      >
                        <Upload size={12} />
                        Load Custom Audio Track...
                      </button>
                    </div>

                    {/* Chrome/Edge Flag Tip */}
                    {embeddedList.length > 1 && (
                      <div style={{
                        marginTop: '4px',
                        padding: '5px 7px',
                        backgroundColor: 'rgba(255, 255, 255, 0.03)',
                        border: '1px solid rgba(255, 255, 255, 0.08)',
                        borderRadius: '6px',
                        fontSize: '0.64rem',
                        color: 'rgba(255, 255, 255, 0.65)',
                        lineHeight: '1.3'
                      }}>
                        <span style={{ color: 'var(--color-primary)', fontWeight: 600 }}>💡 Tip for Chrome/Edge:</span>
                        <div>
                          Native hardware track switching can be enabled in <code style={{ color: 'white', fontSize: '0.62rem' }}>chrome://flags/#enable-experimental-web-platform-features</code>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Adaptive Quality Selector (HLS / MPEG-DASH) */}
              {qualityLevels.length > 0 && (
                <div style={{ position: 'relative' }}>
                  <button
                    className="player-menu-trigger vp-pill-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowAudioMenu(false);
                      setShowSpeedMenu(false);
                      setShowSubtitleMenu(false);
                      setShowCastMenu(false);
                      setShowQualityMenu(prev => !prev);
                    }}
                    title="Stream Quality / Resolution"
                    style={{
                      background: selectedQualityIndex !== -1 ? 'rgba(99, 102, 241, 0.2)' : 'rgba(255, 255, 255, 0.06)',
                      border: selectedQualityIndex !== -1 ? '1px solid rgba(99, 102, 241, 0.45)' : '1px solid rgba(255, 255, 255, 0.08)',
                      color: selectedQualityIndex !== -1 ? '#a5b4fc' : 'rgba(255,255,255,0.9)',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '5px',
                      fontSize: '0.76rem',
                      fontWeight: 600,
                      padding: '0 9px'
                    }}
                  >
                    <Sliders size={14} />
                    <span>
                      {selectedQualityIndex === -1
                        ? (currentAutoQualityLabel ? `Auto (${currentAutoQualityLabel})` : 'Auto')
                        : (qualityLevels.find(q => q.index === selectedQualityIndex)?.height
                            ? `${qualityLevels.find(q => q.index === selectedQualityIndex)?.height}p`
                            : 'HD')}
                    </span>
                  </button>

                  {showQualityMenu && (
                    <div
                      className="player-menu-popover vp-popover"
                      onClick={(e) => e.stopPropagation()}
                      style={{
                        position: 'absolute',
                        bottom: '84px',
                        right: 0,
                        backgroundColor: 'rgba(20, 20, 25, 0.96)',
                        border: '1px solid rgba(255,255,255,0.12)',
                        borderRadius: '8px',
                        padding: '6px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '2px',
                        minWidth: '160px',
                        maxHeight: '220px',
                        overflowY: 'auto',
                        zIndex: 35,
                        boxShadow: '0 8px 24px rgba(0,0,0,0.6)',
                        backdropFilter: 'blur(12px)'
                      }}
                    >
                      <div style={{ fontSize: '0.7rem', padding: '4px 8px', color: 'rgba(255,255,255,0.45)', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                        <Radio size={11} color="#818cf8" />
                        <span>Stream Quality</span>
                      </div>
                      <button
                        onClick={() => {
                          setSelectedQualityIndex(-1);
                          if (hlsRef.current) hlsRef.current.currentLevel = -1;
                          if (dashPlayerRef.current) {
                            dashPlayerRef.current.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: true } } } });
                          }
                          setShowQualityMenu(false);
                          setResumeNotice('Quality: Auto (Adaptive)');
                          setTimeout(() => setResumeNotice(''), 2500);
                        }}
                        style={{
                          background: selectedQualityIndex === -1 ? 'rgba(99, 102, 241, 0.16)' : 'none',
                          border: 'none',
                          color: selectedQualityIndex === -1 ? '#a5b4fc' : 'white',
                          cursor: 'pointer',
                          padding: '6px 8px',
                          fontSize: '0.76rem',
                          textAlign: 'left',
                          borderRadius: '5px',
                          fontWeight: selectedQualityIndex === -1 ? 600 : 400,
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center'
                        }}
                      >
                        <span>Auto {currentAutoQualityLabel ? `(${currentAutoQualityLabel})` : ''}</span>
                        {selectedQualityIndex === -1 && <Check size={13} />}
                      </button>
                      {qualityLevels.map((lvl) => (
                        <button
                          key={lvl.index}
                          onClick={() => {
                            setSelectedQualityIndex(lvl.index);
                            if (hlsRef.current) hlsRef.current.currentLevel = lvl.index;
                            if (dashPlayerRef.current) {
                              dashPlayerRef.current.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false } } } });
                              dashPlayerRef.current.setRepresentationForTypeByIndex('video', lvl.index, true);
                            }
                            setShowQualityMenu(false);
                            setResumeNotice(`Quality: ${lvl.label}`);
                            setTimeout(() => setResumeNotice(''), 2500);
                          }}
                          style={{
                            background: selectedQualityIndex === lvl.index ? 'rgba(99, 102, 241, 0.16)' : 'none',
                            border: 'none',
                            color: selectedQualityIndex === lvl.index ? '#a5b4fc' : 'white',
                            cursor: 'pointer',
                            padding: '6px 8px',
                            fontSize: '0.76rem',
                            textAlign: 'left',
                            borderRadius: '5px',
                            fontWeight: selectedQualityIndex === lvl.index ? 600 : 400,
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center'
                          }}
                        >
                          <span>{lvl.label}</span>
                          {selectedQualityIndex === lvl.index && <Check size={13} />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Playback speed trigger */}
              <div style={{ position: 'relative' }}>
                <button
                  className="player-menu-trigger vp-pill-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowAudioMenu(false);
                    setShowCastMenu(false);
                    setShowQualityMenu(false);
                    setShowSubtitleMenu(false);
                    setShowSpeedMenu(!showSpeedMenu);
                  }}
                  title="Playback Speed"
                  style={{
                    color: playbackRate !== 1 ? '#a5b4fc' : 'rgba(255,255,255,0.9)',
                    background: playbackRate !== 1 ? 'rgba(99, 102, 241, 0.2)' : 'rgba(255, 255, 255, 0.06)',
                    border: playbackRate !== 1 ? '1px solid rgba(99, 102, 241, 0.45)' : '1px solid rgba(255, 255, 255, 0.08)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    fontSize: '0.76rem',
                    fontWeight: 600,
                    padding: '0 9px'
                  }}
                >
                  <Settings size={14} />
                  <span>{Number(playbackRate.toFixed(2))}x</span>
                </button>

                {/* YouTube-Style Custom Playback Speed Popover */}
                {showSpeedMenu && (
                  <div
                    className="player-menu-popover vp-popover"
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      position: 'absolute',
                      bottom: '84px',
                      right: 0,
                      backgroundColor: 'rgba(10, 12, 18, 0.44)',
                      border: '1px solid rgba(255, 255, 255, 0.14)',
                      borderRadius: '14px',
                      width: '280px',
                      zIndex: 35,
                      boxShadow: '0 8px 28px rgba(0, 0, 0, 0.35)',
                      backdropFilter: 'blur(12px)',
                      WebkitBackdropFilter: 'blur(12px)',
                      overflow: 'hidden',
                      animation: 'fadeIn 0.15s ease-out'
                    }}
                  >
                    {/* Header Row */}
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '8px 12px',
                      borderBottom: '1px solid rgba(255, 255, 255, 0.14)'
                    }}>
                      <button
                        onClick={() => setShowSpeedMenu(false)}
                        title="Close playback speed"
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#ffffff',
                          cursor: 'pointer',
                          padding: '2px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: '6px'
                        }}
                      >
                        <ChevronLeft size={16} />
                      </button>
                      <span style={{
                        fontSize: '0.82rem',
                        fontWeight: 600,
                        color: '#ffffff',
                        letterSpacing: '-0.01em',
                        textShadow: '0 1px 4px rgba(0, 0, 0, 0.75)'
                      }}>
                        Playback speed
                      </span>
                    </div>

                    {/* Body */}
                    <div style={{
                      padding: '10px 14px 11px 14px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px'
                    }}>
                      {/* Centered Live Speed Value */}
                      <div style={{
                        textAlign: 'center',
                        fontSize: '1.14rem',
                        fontWeight: 700,
                        color: '#ffffff',
                        fontVariantNumeric: 'tabular-nums',
                        letterSpacing: '-0.01em',
                        textShadow: '0 1px 6px rgba(0, 0, 0, 0.8)'
                      }}>
                        {playbackRate.toFixed(2)}x
                      </div>

                      {/* Minus / Slider / Plus Row */}
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px'
                      }}>
                        <button
                          onClick={() => changeSpeed(playbackRate - 0.05)}
                          disabled={playbackRate <= 0.25}
                          title="Decrease speed by 0.05x"
                          style={{
                            width: '32px',
                            height: '32px',
                            borderRadius: '50%',
                            background: 'rgba(255, 255, 255, 0.14)',
                            border: '1px solid rgba(255, 255, 255, 0.12)',
                            color: '#ffffff',
                            cursor: playbackRate <= 0.25 ? 'not-allowed' : 'pointer',
                            opacity: playbackRate <= 0.25 ? 0.4 : 1,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                            transition: 'background 0.15s ease'
                          }}
                          onMouseEnter={(e) => {
                            if (playbackRate > 0.25) e.currentTarget.style.background = 'rgba(255, 255, 255, 0.24)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.background = 'rgba(255, 255, 255, 0.14)';
                          }}
                        >
                          <Minus size={14} strokeWidth={2.5} />
                        </button>

                        <input
                          className="vp-speed-slider"
                          type="range"
                          aria-label="Playback speed"
                          min={0.25}
                          max={4}
                          step={0.05}
                          value={playbackRate}
                          onChange={(e) => changeSpeed(parseFloat(e.target.value))}
                          style={{
                            flex: 1,
                            border: 'none',
                            boxShadow: 'none',
                            background: `linear-gradient(to right, #ffffff ${((playbackRate - 0.25) / (4 - 0.25)) * 100}%, rgba(255, 255, 255, 0.32) ${((playbackRate - 0.25) / (4 - 0.25)) * 100}%)`
                          }}
                        />

                        <button
                          onClick={() => changeSpeed(playbackRate + 0.05)}
                          disabled={playbackRate >= 4}
                          title="Increase speed by 0.05x"
                          style={{
                            width: '32px',
                            height: '32px',
                            borderRadius: '50%',
                            background: 'rgba(255, 255, 255, 0.14)',
                            border: '1px solid rgba(255, 255, 255, 0.12)',
                            color: '#ffffff',
                            cursor: playbackRate >= 4 ? 'not-allowed' : 'pointer',
                            opacity: playbackRate >= 4 ? 0.4 : 1,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                            transition: 'background 0.15s ease'
                          }}
                          onMouseEnter={(e) => {
                            if (playbackRate < 4) e.currentTarget.style.background = 'rgba(255, 255, 255, 0.24)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.background = 'rgba(255, 255, 255, 0.14)';
                          }}
                        >
                          <Plus size={14} strokeWidth={2.5} />
                        </button>
                      </div>

                      {/* Quick Preset Pill Row */}
                      <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(5, 1fr)',
                        gap: '6px',
                        alignItems: 'start',
                        marginTop: '2px'
                      }}>
                        {speeds.map((rate) => {
                          const isSelected = Math.abs(playbackRate - rate) < 0.001;
                          return (
                            <div
                              key={rate}
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                alignItems: 'center',
                                gap: '3px'
                              }}
                            >
                              <button
                                onClick={() => changeSpeed(rate)}
                                style={{
                                  width: '100%',
                                  padding: '6px 0',
                                  borderRadius: '999px',
                                  background: isSelected ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.12)',
                                  border: isSelected ? '1px solid rgba(255, 255, 255, 0.6)' : '1px solid rgba(255, 255, 255, 0.12)',
                                  color: '#ffffff',
                                  fontSize: '0.75rem',
                                  fontWeight: isSelected ? 700 : 600,
                                  cursor: 'pointer',
                                  transition: 'all 0.15s ease',
                                  fontVariantNumeric: 'tabular-nums',
                                  textShadow: '0 1px 3px rgba(0, 0, 0, 0.75)'
                                }}
                                onMouseEnter={(e) => {
                                  if (!isSelected) e.currentTarget.style.background = 'rgba(255, 255, 255, 0.2)';
                                }}
                                onMouseLeave={(e) => {
                                  if (!isSelected) e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)';
                                }}
                              >
                                {rate === 1 || rate === 2 || rate === 3 ? rate.toFixed(1) : rate}
                              </button>
                              {rate === 1 && (
                                <span style={{
                                  fontSize: '0.66rem',
                                  color: 'rgba(255, 255, 255, 0.85)',
                                  fontWeight: 500,
                                  textShadow: '0 1px 3px rgba(0, 0, 0, 0.8)'
                                }}>
                                  Normal
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Cast / Screencast / Second-Screen / PiP Menu */}
              <div style={{ position: 'relative' }}>
                <button
                  className="player-menu-trigger vp-pill-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowAudioMenu(false);
                    setShowSpeedMenu(false);
                    setShowSubtitleMenu(false);
                    setShowQualityMenu(false);
                    setShowCastMenu(prev => !prev);
                  }}
                  title="Cast to TV / Second Screen / Picture-in-Picture (P)"
                  style={{
                    background: (isInPiP || isSecondScreenOpen) ? 'rgba(6, 182, 212, 0.2)' : 'rgba(255, 255, 255, 0.06)',
                    border: (isInPiP || isSecondScreenOpen) ? '1px solid rgba(6, 182, 212, 0.45)' : '1px solid rgba(255, 255, 255, 0.08)',
                    color: (isInPiP || isSecondScreenOpen) ? '#67e8f9' : 'rgba(255,255,255,0.9)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontSize: '0.76rem',
                    fontWeight: 600,
                    padding: '0 9px'
                  }}
                >
                  <Cast size={14} />
                  <span className="vp-btn-text">Cast</span>
                </button>

                {showCastMenu && (
                  <div
                    className="player-menu-popover vp-popover"
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      position: 'absolute',
                      bottom: '84px',
                      right: 0,
                      backgroundColor: 'rgba(18, 19, 28, 0.97)',
                      border: '1px solid rgba(255,255,255,0.14)',
                      borderRadius: '10px',
                      padding: '8px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      width: '260px',
                      zIndex: 35,
                      boxShadow: '0 10px 30px rgba(0,0,0,0.65)',
                      backdropFilter: 'blur(14px)'
                    }}
                  >
                    <div style={{ fontSize: '0.7rem', fontWeight: 700, padding: '4px 8px 6px', color: 'rgba(255,255,255,0.55)', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <Cast size={12} color="#22d3ee" />
                      <span>Cast & Screencast Display</span>
                    </div>

                    <button
                      onClick={handleWirelessCast}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: '#ffffff',
                        cursor: 'pointer',
                        padding: '8px 10px',
                        borderRadius: '6px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        textAlign: 'left',
                        transition: 'background 0.15s'
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.08)'}
                      onMouseLeave={(e) => e.currentTarget.style.backgroundColor = 'transparent'}
                    >
                      <Tv size={16} color="#22d3ee" style={{ flexShrink: 0 }} />
                      <div>
                        <div style={{ fontSize: '0.78rem', fontWeight: 600 }}>Cast to TV / Chromecast / AirPlay</div>
                        <div style={{ fontSize: '0.66rem', color: 'rgba(255,255,255,0.55)' }}>Wireless Smart TV & Cast devices</div>
                      </div>
                    </button>

                    <button
                      onClick={handleToggleSecondScreen}
                      style={{
                        background: isSecondScreenOpen ? 'rgba(6, 182, 212, 0.14)' : 'none',
                        border: 'none',
                        color: isSecondScreenOpen ? '#67e8f9' : '#ffffff',
                        cursor: 'pointer',
                        padding: '8px 10px',
                        borderRadius: '6px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        textAlign: 'left',
                        transition: 'background 0.15s'
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.08)'}
                      onMouseLeave={(e) => e.currentTarget.style.backgroundColor = isSecondScreenOpen ? 'rgba(6, 182, 212, 0.14)' : 'transparent'}
                    >
                      <MonitorUp size={16} color="#818cf8" style={{ flexShrink: 0 }} />
                      <div>
                        <div style={{ fontSize: '0.78rem', fontWeight: 600 }}>
                          {isSecondScreenOpen ? 'Close Second-Screen Window' : 'Second-Screen TV / Projector'}
                        </div>
                        <div style={{ fontSize: '0.66rem', color: 'rgba(255,255,255,0.55)' }}>Cinema pop-out for HDMI / Miracast / Local MKV</div>
                      </div>
                    </button>

                    <button
                      onClick={handleTogglePiP}
                      style={{
                        background: isInPiP ? 'rgba(99, 102, 241, 0.16)' : 'none',
                        border: 'none',
                        color: isInPiP ? '#a5b4fc' : '#ffffff',
                        cursor: 'pointer',
                        padding: '8px 10px',
                        borderRadius: '6px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        textAlign: 'left',
                        transition: 'background 0.15s'
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.08)'}
                      onMouseLeave={(e) => e.currentTarget.style.backgroundColor = isInPiP ? 'rgba(99, 102, 241, 0.16)' : 'transparent'}
                    >
                      <PictureInPicture2 size={16} color="#a78bfa" style={{ flexShrink: 0 }} />
                      <div>
                        <div style={{ fontSize: '0.78rem', fontWeight: 600 }}>
                          {isInPiP ? 'Exit Picture-in-Picture' : 'Picture-in-Picture (P)'}
                        </div>
                        <div style={{ fontSize: '0.66rem', color: 'rgba(255,255,255,0.55)' }}>Float video over any app or monitor</div>
                      </div>
                    </button>
                  </div>
                )}
              </div>

              {/* VLC-Style Codec Information Button */}
              <button
                className="vp-pill-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowAudioMenu(false);
                  setShowSpeedMenu(false);
                  setShowSubtitleMenu(false);
                  setShowCastMenu(false);
                  setShowCodecInfoModal(true);
                }}
                title="Media & Codec Information (I) — Switch Codec Engine"
                style={{
                  background: activeEngine !== 'native' ? 'rgba(99, 102, 241, 0.2)' : 'rgba(255, 255, 255, 0.06)',
                  border: activeEngine !== 'native' ? '1px solid rgba(99, 102, 241, 0.45)' : '1px solid rgba(255, 255, 255, 0.08)',
                  color: activeEngine !== 'native' ? '#a5b4fc' : 'rgba(255,255,255,0.9)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '0.76rem',
                  fontWeight: 600,
                  padding: '0 9px'
                }}
              >
                <Info size={14} />
                <span className="vp-btn-text">Codec</span>
              </button>

              {/* Fullscreen Button */}
              <button 
                className="vp-pill-btn"
                onClick={toggleFullscreen}
                title={isFullscreen ? 'Exit Fullscreen (F)' : 'Fullscreen (F)'}
                style={{
                  color: 'white',
                  cursor: 'pointer',
                  width: '32px',
                  padding: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
