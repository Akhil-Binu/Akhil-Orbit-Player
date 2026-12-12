/**
 * Multi-Protocol Screencasting, Wireless Casting, PiP, and Screen Recording Utilities
 * 100% client-side using native browser APIs:
 *  - W3C Remote Playback API (Chromecast / Google Cast / Android TV / Miracast)
 *  - Apple AirPlay (webkitShowPlaybackTargetPicker on Safari)
 *  - Picture-in-Picture API
 *  - Second-Screen / TV / Projector Cinema Window (MediaStream captureStream)
 *  - Display Media Screencast Recorder (getDisplayMedia + AudioContext mixer + MediaRecorder)
 */

export interface CastCapabilities {
  remotePlayback: boolean;
  airPlay: boolean;
  pictureInPicture: boolean;
  secondScreen: boolean;
  screenCapture: boolean;
}

export function detectCastCapabilities(videoEl?: HTMLVideoElement | null): CastCapabilities {
  const v = videoEl as any;
  const hasRemote = Boolean(v && 'remote' in v && v.remote && typeof v.remote.prompt === 'function');
  const hasAirPlay = Boolean(v && typeof v.webkitShowPlaybackTargetPicker === 'function');
  const hasPiP = typeof document !== 'undefined' && 'pictureInPictureEnabled' in document && Boolean(document.pictureInPictureEnabled);
  const hasCaptureStream = Boolean(v && (typeof v.captureStream === 'function' || typeof v.mozCaptureStream === 'function'));
  const hasScreenCapture = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');

  return {
    remotePlayback: hasRemote,
    airPlay: hasAirPlay,
    pictureInPicture: hasPiP,
    secondScreen: hasCaptureStream && typeof window !== 'undefined',
    screenCapture: hasScreenCapture,
  };
}

/**
 * Triggers native browser Cast to TV / Chromecast / AirPlay device picker.
 */
export async function promptWirelessCast(videoEl: HTMLVideoElement): Promise<{ ok: boolean; method: 'airplay' | 'remote' | 'unsupported'; message: string }> {
  const v = videoEl as any;

  // 1. Safari / macOS / iOS Apple AirPlay
  if (typeof v.webkitShowPlaybackTargetPicker === 'function') {
    try {
      v.webkitShowPlaybackTargetPicker();
      return { ok: true, method: 'airplay', message: 'Opened Apple AirPlay device picker' };
    } catch (err: any) {
      return { ok: false, method: 'airplay', message: err?.message || 'AirPlay picker cancelled' };
    }
  }

  // 2. W3C Remote Playback API (Chrome / Edge Chromecast & Wireless TVs)
  if (v.remote && typeof v.remote.prompt === 'function') {
    try {
      // Ensure remote playback is not disabled on the element
      if ('disableRemotePlayback' in v) {
        v.disableRemotePlayback = false;
      }
      await v.remote.prompt();
      return { ok: true, method: 'remote', message: 'Connected to Remote Cast device' };
    } catch (err: any) {
      const name = err?.name || '';
      if (name === 'NotFoundError') {
        return {
          ok: false,
          method: 'remote',
          message: 'No Cast/TV devices found on Wi-Fi (or use Browser Menu → Cast Tab for local files).'
        };
      }
      if (name === 'NotAllowedError' || name === 'AbortError') {
        return { ok: false, method: 'remote', message: 'Cast device selection cancelled.' };
      }
      if (name === 'InvalidStateError') {
        return {
          ok: false,
          method: 'remote',
          message: 'Local blob media cannot be sent directly via Remote Playback URL — use Second-Screen Cinema Window or Browser → Cast Tab.'
        };
      }
      return { ok: false, method: 'remote', message: err?.message || 'Unable to connect to Cast device.' };
    }
  }

  return {
    ok: false,
    method: 'unsupported',
    message: 'Direct Cast API is unavailable in this browser — use Second-Screen Cinema Window or Browser → Cast.'
  };
}

/**
 * Toggles Picture-in-Picture mode cleanly on the target video element.
 */
export async function toggleVideoPiP(videoEl: HTMLVideoElement): Promise<boolean> {
  if (!document.pictureInPictureEnabled) {
    throw new Error('Picture-in-Picture is not supported in this browser.');
  }
  if (document.pictureInPictureElement === videoEl) {
    await document.exitPictureInPicture();
    return false;
  } else {
    if ('disablePictureInPicture' in videoEl) {
      (videoEl as any).disablePictureInPicture = false;
    }
    await videoEl.requestPictureInPicture();
    return true;
  }
}

/**
 * Opens a dedicated borderless Second-Screen / TV / Projector Cinema Window
 * streaming live video (and optional bridged audio) from the main VideoPlayer
 * so you can drag it onto an HDMI TV, Miracast, or AirPlay extended display
 * while keeping controls, notes, and bookmarks on your main screen.
 */
export function openSecondScreenCastWindow(
  videoEl: HTMLVideoElement,
  title: string,
  onClosed?: () => void
): Window | null {
  const v = videoEl as any;
  const captureFn = v.captureStream || v.mozCaptureStream;
  if (typeof captureFn !== 'function') {
    return null;
  }

  const popup = window.open(
    '',
    'orbit_second_screen_cast',
    'popup=yes,width=1280,height=720,menubar=no,toolbar=no,location=no,status=no'
  );
  if (!popup) {
    return null;
  }

  const stream: MediaStream = captureFn.call(videoEl);

  popup.document.title = `Casting: ${title} — Akhil Orbit Player`;
  popup.document.body.style.margin = '0';
  popup.document.body.style.padding = '0';
  popup.document.body.style.background = '#000000';
  popup.document.body.style.overflow = 'hidden';
  popup.document.body.style.display = 'flex';
  popup.document.body.style.alignItems = 'center';
  popup.document.body.style.justifyContent = 'center';
  popup.document.body.style.width = '100vw';
  popup.document.body.style.height = '100vh';
  popup.document.body.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  popup.document.body.textContent = '';

  const castVideo = popup.document.createElement('video');
  castVideo.autoplay = true;
  castVideo.playsInline = true;
  // Mute the pop-out by default so audio plays cleanly once from the main player without echo!
  castVideo.muted = true;
  castVideo.style.width = '100%';
  castVideo.style.height = '100%';
  castVideo.style.objectFit = 'contain';
  castVideo.style.background = '#000';
  castVideo.srcObject = stream;
  popup.document.body.appendChild(castVideo);

  // Clean subtitle overlay for Second-Screen / TV casting
  const subtitleOverlay = popup.document.createElement('div');
  subtitleOverlay.id = 'orbit-cast-subtitle-overlay';
  subtitleOverlay.style.cssText =
    'position:fixed;left:50%;bottom:42px;transform:translateX(-50%);max-width:86vw;display:none;flex-direction:column;align-items:center;gap:6px;pointer-events:none;z-index:8;text-align:center;';
  popup.document.body.appendChild(subtitleOverlay);

  // Subtle floating fullscreen hint bar (auto-fades on idle)
  const overlay = popup.document.createElement('div');
  overlay.style.cssText =
    'position:fixed;top:16px;right:16px;display:flex;gap:8px;z-index:10;transition:opacity 0.3s ease;';
  const fsBtn = popup.document.createElement('button');
  fsBtn.textContent = '⛶ Fullscreen on TV';
  fsBtn.style.cssText =
    'background:rgba(15,17,26,0.85);color:#fff;border:1px solid rgba(255,255,255,0.22);border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;backdrop-filter:blur(8px);';
  const togglePopupFullscreen = () => {
    if (!popup.document.fullscreenElement) {
      popup.document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      popup.document.exitFullscreen?.().catch(() => {});
    }
  };
  fsBtn.onclick = togglePopupFullscreen;
  overlay.appendChild(fsBtn);
  popup.document.body.appendChild(overlay);

  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const bumpOverlay = () => {
    overlay.style.opacity = '1';
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      overlay.style.opacity = '0';
    }, 3000);
  };
  popup.addEventListener('mousemove', bumpOverlay);
  castVideo.ondblclick = togglePopupFullscreen;
  bumpOverlay();

  castVideo.play().catch(() => {});

  const checkClosed = setInterval(() => {
    if (popup.closed) {
      clearInterval(checkClosed);
      onClosed?.();
    }
  }, 500);

  popup.addEventListener('beforeunload', () => {
    clearInterval(checkClosed);
    onClosed?.();
  });

  return popup;
}

/**
 * Mirrors active subtitle cue lines onto an open Second-Screen / TV Cast window.
 */
export function updateSecondScreenSubtitle(win: Window | null, lines: string[]): void {
  if (!win || win.closed) return;
  try {
    const container = win.document.getElementById('orbit-cast-subtitle-overlay');
    if (!container) return;
    container.textContent = '';
    if (!lines || lines.length === 0) {
      container.style.display = 'none';
      return;
    }
    container.style.display = 'flex';
    for (const line of lines) {
      const clean = line.replace(/<\/?(?:i|b|u)>/gi, '').trim();
      if (!clean) continue;
      const pill = win.document.createElement('div');
      pill.textContent = clean;
      pill.style.cssText =
        'background:rgba(8,10,16,0.82);color:#ffffff;padding:6px 14px;border-radius:6px;font-size:clamp(18px,2.4vw,32px);line-height:1.4;font-weight:500;text-shadow:0 2px 4px rgba(0,0,0,0.95);white-space:pre-wrap;box-shadow:0 4px 16px rgba(0,0,0,0.45);';
      container.appendChild(pill);
    }
  } catch {
    // ignore cross-window cleanup races
  }
}

/**
 * Selects the best browser-supported MediaRecorder MIME type for screencast recording.
 */
export function pickBestRecordingMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'video/webm';
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=h264,opus',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/webm',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return 'video/webm';
}

export interface ScreencastSession {
  previewStream: MediaStream;
  recorder: MediaRecorder;
  mimeType: string;
  stop: () => Promise<Blob>;
  pause: () => void;
  resume: () => void;
  cleanup: () => void;
}

/**
 * Starts a 100% client-side screen / window / tab capture session with optional
 * system audio and microphone audio mixed seamlessly via Web Audio API.
 */
export async function startScreencastCapture(options: {
  includeSystemAudio: boolean;
  includeMicrophone: boolean;
  maxHeight?: number;
  onTrackEnded?: () => void;
}): Promise<ScreencastSession> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    throw new Error('Screen capture (getDisplayMedia) is not supported in this browser.');
  }

  const videoConstraints: MediaTrackConstraints = options.maxHeight
    ? { height: { ideal: options.maxHeight }, frameRate: { ideal: 30, max: 60 } }
    : { frameRate: { ideal: 30, max: 60 } };

  const displayStream = await navigator.mediaDevices.getDisplayMedia({
    video: videoConstraints,
    audio: options.includeSystemAudio,
  });

  let micStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let combinedStream: MediaStream = displayStream;

  try {
    const displayAudioTracks = displayStream.getAudioTracks();
    if (options.includeMicrophone) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
      } catch (micErr) {
        console.warn('[Screencast] Microphone unavailable, continuing without mic:', micErr);
      }
    }

    const micAudioTracks = micStream ? micStream.getAudioTracks() : [];

    if (displayAudioTracks.length > 0 && micAudioTracks.length > 0) {
      // Mix system audio + microphone seamlessly into a single audio track
      audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      const sysSrc = audioCtx.createMediaStreamSource(new MediaStream(displayAudioTracks));
      const micSrc = audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks));
      sysSrc.connect(dest);
      micSrc.connect(dest);
      combinedStream = new MediaStream([
        ...displayStream.getVideoTracks(),
        ...dest.stream.getAudioTracks(),
      ]);
    } else if (micAudioTracks.length > 0) {
      combinedStream = new MediaStream([
        ...displayStream.getVideoTracks(),
        ...micAudioTracks,
      ]);
    }
  } catch (err) {
    console.warn('[Screencast] Audio mixing warning:', err);
  }

  const mimeType = pickBestRecordingMimeType();
  const chunks: BlobPart[] = [];
  const recorder = new MediaRecorder(combinedStream, {
    mimeType,
    videoBitsPerSecond: options.maxHeight && options.maxHeight <= 720 ? 3_500_000 : 6_000_000,
  });

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  let stopResolve: ((blob: Blob) => void) | null = null;
  const stopPromise = new Promise<Blob>((resolve) => {
    stopResolve = resolve;
  });

  recorder.onstop = () => {
    const blob = new Blob(chunks, { type: mimeType.split(';')[0] || 'video/webm' });
    stopResolve?.(blob);
  };

  const cleanup = () => {
    displayStream.getTracks().forEach(t => t.stop());
    if (micStream) micStream.getTracks().forEach(t => t.stop());
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  };

  const primaryVideoTrack = displayStream.getVideoTracks()[0];
  if (primaryVideoTrack) {
    primaryVideoTrack.onended = () => {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
      options.onTrackEnded?.();
    };
  }

  recorder.start(500);

  return {
    previewStream: displayStream,
    recorder,
    mimeType,
    stop: async () => {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
      const blob = await stopPromise;
      cleanup();
      return blob;
    },
    pause: () => {
      if (recorder.state === 'recording') recorder.pause();
    },
    resume: () => {
      if (recorder.state === 'paused') recorder.resume();
    },
    cleanup,
  };
}
