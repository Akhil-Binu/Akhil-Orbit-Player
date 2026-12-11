import React, { useState, useRef, useEffect } from 'react';
import {
  Monitor, Mic, MicOff, Volume2, VolumeX, Circle, Square,
  Pause, Play, Download, X, Video, Sparkles
} from 'lucide-react';
import { startScreencastCapture, type ScreencastSession } from '../utils/screencast';

interface ScreencastModalProps {
  isOpen: boolean;
  onClose: () => void;
  onPlayRecordedFile: (file: File) => void;
}

export const ScreencastModal: React.FC<ScreencastModalProps> = ({
  isOpen,
  onClose,
  onPlayRecordedFile,
}) => {
  const [includeSystemAudio, setIncludeSystemAudio] = useState(true);
  const [includeMicrophone, setIncludeMicrophone] = useState(true);
  const [qualityPreset, setQualityPreset] = useState<'native' | '1080p' | '720p'>('1080p');
  const [state, setState] = useState<'idle' | 'recording' | 'paused' | 'ready'>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');
  const [recordedFile, setRecordedFile] = useState<File | null>(null);
  const [recordedPreviewUrl, setRecordedPreviewUrl] = useState<string | null>(null);

  const sessionRef = useRef<ScreencastSession | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement>(null);

  // Elapsed timer while recording
  useEffect(() => {
    if (state !== 'recording') return;
    const timer = setInterval(() => setElapsedSec(prev => prev + 1), 1000);
    return () => clearInterval(timer);
  }, [state]);

  // Cleanup preview blob URL on unmount or reset
  useEffect(() => {
    return () => {
      if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl);
    };
  }, [recordedPreviewUrl]);

  // Attach live stream to preview video element
  useEffect(() => {
    const v = previewVideoRef.current;
    if (!v) return;
    if ((state === 'recording' || state === 'paused') && sessionRef.current) {
      v.srcObject = sessionRef.current.previewStream;
      v.play().catch(() => {});
    } else {
      v.srcObject = null;
    }
  }, [state]);

  if (!isOpen) return null;

  const formatTimer = (sec: number) => {
    const m = Math.floor(sec / 60).toString().padStart(2, '0');
    const s = (sec % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  const handleStart = async () => {
    setErrorMsg('');
    if (recordedPreviewUrl) {
      URL.revokeObjectURL(recordedPreviewUrl);
      setRecordedPreviewUrl(null);
    }
    setRecordedFile(null);
    setElapsedSec(0);

    try {
      const maxHeight = qualityPreset === '1080p' ? 1080 : qualityPreset === '720p' ? 720 : undefined;
      const session = await startScreencastCapture({
        includeSystemAudio,
        includeMicrophone,
        maxHeight,
        onTrackEnded: () => {
          handleStop();
        },
      });
      sessionRef.current = session;
      setState('recording');
    } catch (err: any) {
      if (err?.name === 'NotAllowedError') {
        setErrorMsg('Screen sharing permission was cancelled.');
      } else {
        setErrorMsg(err?.message || 'Could not start screen capture.');
      }
      setState('idle');
    }
  };

  const handleStop = async () => {
    const session = sessionRef.current;
    if (!session) return;
    sessionRef.current = null;
    try {
      const blob = await session.stop();
      const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const file = new File([blob], `Screencast_${stamp}.${ext}`, { type: blob.type || 'video/webm' });
      const url = URL.createObjectURL(blob);
      setRecordedFile(file);
      setRecordedPreviewUrl(url);
      setState('ready');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error finalizing screencast.');
      setState('idle');
    }
  };

  const handleTogglePause = () => {
    if (!sessionRef.current) return;
    if (state === 'recording') {
      sessionRef.current.pause();
      setState('paused');
    } else if (state === 'paused') {
      sessionRef.current.resume();
      setState('recording');
    }
  };

  const handleDownload = () => {
    if (!recordedFile || !recordedPreviewUrl) return;
    const a = document.createElement('a');
    a.href = recordedPreviewUrl;
    a.download = recordedFile.name;
    a.click();
  };

  const handlePlayNow = () => {
    if (!recordedFile) return;
    onPlayRecordedFile(recordedFile);
    onClose();
  };

  const handleCloseModal = () => {
    if (sessionRef.current) {
      sessionRef.current.cleanup();
      sessionRef.current = null;
    }
    setState('idle');
    onClose();
  };

  return (
    <div
      className="modal-backdrop"
      onClick={handleCloseModal}
      style={{
        zIndex: 110,
      }}
    >
      <div
        className="glass-panel modal-dialog"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '620px',
          padding: '24px',
          background: 'rgba(16, 17, 25, 0.98)',
          border: '1px solid rgba(236, 72, 153, 0.35)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.75)',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
        }}
      >
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid rgba(255,255,255,0.08)', paddingBottom: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{
              width: '36px',
              height: '36px',
              borderRadius: '10px',
              background: 'linear-gradient(135deg, rgba(236, 72, 153, 0.25), rgba(99, 102, 241, 0.25))',
              border: '1px solid rgba(236, 72, 153, 0.45)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}>
              <Monitor size={18} color="#f472b6" />
            </div>
            <div>
              <h2 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#ffffff', display: 'flex', alignItems: 'center', gap: '8px' }}>
                Screencast Studio
                {(state === 'recording' || state === 'paused') && (
                  <span style={{
                    fontSize: '0.7rem',
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: '999px',
                    background: state === 'recording' ? 'rgba(239, 68, 68, 0.25)' : 'rgba(245, 158, 11, 0.25)',
                    color: state === 'recording' ? '#fca5a5' : '#fcd34d',
                    border: state === 'recording' ? '1px solid rgba(239, 68, 68, 0.5)' : '1px solid rgba(245, 158, 11, 0.5)',
                  }}>
                    {state === 'recording' ? `● REC ${formatTimer(elapsedSec)}` : `⏸ PAUSED ${formatTimer(elapsedSec)}`}
                  </span>
                )}
              </h2>
              <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                Record Screen, Window, or Tab • 100% Local In-Browser Capture
              </p>
            </div>
          </div>
          <button
            onClick={handleCloseModal}
            style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: '6px' }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Live Preview or Recorded Preview */}
        {(state === 'recording' || state === 'paused') && (
          <div style={{ borderRadius: '10px', overflow: 'hidden', background: '#000', border: '1px solid rgba(255,255,255,0.12)', aspectRatio: '16 / 9' }}>
            <video
              ref={previewVideoRef}
              autoPlay
              muted
              playsInline
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
          </div>
        )}

        {state === 'ready' && recordedPreviewUrl && (
          <div style={{ borderRadius: '10px', overflow: 'hidden', background: '#000', border: '1px solid rgba(16, 185, 129, 0.35)', aspectRatio: '16 / 9' }}>
            <video
              src={recordedPreviewUrl}
              controls
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
          </div>
        )}

        {/* Capture Configuration (Idle) */}
        {state === 'idle' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="sc-toggle-grid">
              <button
                onClick={() => setIncludeSystemAudio(v => !v)}
                style={{
                  padding: '12px',
                  borderRadius: '10px',
                  background: includeSystemAudio ? 'rgba(99, 102, 241, 0.14)' : 'rgba(255,255,255,0.03)',
                  border: includeSystemAudio ? '1px solid rgba(99, 102, 241, 0.45)' : '1px solid rgba(255,255,255,0.1)',
                  color: includeSystemAudio ? '#c7d2fe' : 'var(--text-secondary)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  textAlign: 'left',
                }}
              >
                {includeSystemAudio ? <Volume2 size={18} /> : <VolumeX size={18} />}
                <div>
                  <div style={{ fontSize: '0.82rem', fontWeight: 600 }}>System / Tab Audio</div>
                  <div style={{ fontSize: '0.7rem', opacity: 0.75 }}>{includeSystemAudio ? 'Enabled' : 'Muted'}</div>
                </div>
              </button>

              <button
                onClick={() => setIncludeMicrophone(v => !v)}
                style={{
                  padding: '12px',
                  borderRadius: '10px',
                  background: includeMicrophone ? 'rgba(236, 72, 153, 0.14)' : 'rgba(255,255,255,0.03)',
                  border: includeMicrophone ? '1px solid rgba(236, 72, 153, 0.45)' : '1px solid rgba(255,255,255,0.1)',
                  color: includeMicrophone ? '#fbcfe8' : 'var(--text-secondary)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  textAlign: 'left',
                }}
              >
                {includeMicrophone ? <Mic size={18} /> : <MicOff size={18} />}
                <div>
                  <div style={{ fontSize: '0.82rem', fontWeight: 600 }}>Microphone Narration</div>
                  <div style={{ fontSize: '0.7rem', opacity: 0.75 }}>{includeMicrophone ? 'Enabled' : 'Muted'}</div>
                </div>
              </button>
            </div>

            <div>
              <div style={{ fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>
                Capture Resolution
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                {(['native', '1080p', '720p'] as const).map((preset) => (
                  <button
                    key={preset}
                    onClick={() => setQualityPreset(preset)}
                    style={{
                      flex: 1,
                      padding: '8px 12px',
                      borderRadius: '8px',
                      background: qualityPreset === preset ? 'rgba(99, 102, 241, 0.2)' : 'rgba(255,255,255,0.03)',
                      border: qualityPreset === preset ? '1px solid rgba(99, 102, 241, 0.5)' : '1px solid rgba(255,255,255,0.08)',
                      color: qualityPreset === preset ? '#ffffff' : 'var(--text-secondary)',
                      fontSize: '0.8rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {preset === 'native' ? 'Native Display' : preset}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {errorMsg && (
          <div style={{
            padding: '9px 12px',
            borderRadius: '8px',
            background: 'rgba(239, 68, 68, 0.14)',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            color: '#fca5a5',
            fontSize: '0.78rem',
          }}>
            {errorMsg}
          </div>
        )}

        {/* Action Controls */}
        <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', flexWrap: 'wrap', paddingTop: '4px' }}>
          {state === 'idle' && (
            <button
              onClick={handleStart}
              style={{
                width: '100%',
                padding: '12px 20px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #ec4899 0%, #6366f1 100%)',
                border: 'none',
                color: '#ffffff',
                fontSize: '0.92rem',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                boxShadow: '0 8px 24px rgba(236, 72, 153, 0.28)',
              }}
            >
              <Circle size={14} fill="white" />
              Start Screencast Capture
            </button>
          )}

          {(state === 'recording' || state === 'paused') && (
            <>
              <button
                onClick={handleTogglePause}
                style={{
                  padding: '10px 18px',
                  borderRadius: '8px',
                  background: 'rgba(255,255,255,0.08)',
                  border: '1px solid rgba(255,255,255,0.16)',
                  color: '#ffffff',
                  fontSize: '0.84rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                {state === 'recording' ? <Pause size={15} /> : <Play size={15} />}
                {state === 'recording' ? 'Pause' : 'Resume'}
              </button>
              <button
                onClick={handleStop}
                style={{
                  padding: '10px 20px',
                  borderRadius: '8px',
                  background: '#ef4444',
                  border: 'none',
                  color: '#ffffff',
                  fontSize: '0.84rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <Square size={14} fill="white" />
                Stop Recording
              </button>
            </>
          )}

          {state === 'ready' && recordedFile && (
            <>
              <button
                onClick={() => {
                  setState('idle');
                  setRecordedFile(null);
                  if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl);
                  setRecordedPreviewUrl(null);
                }}
                style={{
                  padding: '9px 14px',
                  borderRadius: '8px',
                  background: 'rgba(255,255,255,0.06)',
                  border: '1px solid rgba(255,255,255,0.12)',
                  color: 'var(--text-secondary)',
                  fontSize: '0.8rem',
                  cursor: 'pointer',
                }}
              >
                Record Again
              </button>
              <button
                onClick={handleDownload}
                style={{
                  padding: '9px 16px',
                  borderRadius: '8px',
                  background: 'rgba(255,255,255,0.1)',
                  border: '1px solid rgba(255,255,255,0.18)',
                  color: '#ffffff',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <Download size={14} />
                Save ({(recordedFile.size / (1024 * 1024)).toFixed(1)} MB)
              </button>
              <button
                onClick={handlePlayNow}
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
                  gap: '6px',
                }}
              >
                <Video size={14} />
                Open in Orbit Player
              </button>
            </>
          )}
        </div>

        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px', borderTop: '1px solid rgba(255,255,255,0.06)', paddingTop: '10px' }}>
          <Sparkles size={12} color="#818cf8" />
          <span>Tip: To cast a video to a TV/Chromecast/AirPlay or second monitor, click the <strong>Cast</strong> icon inside the video player bar.</span>
        </div>
      </div>
    </div>
  );
};
