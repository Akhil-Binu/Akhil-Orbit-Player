/**
 * Network Streaming & IPTV Playlist Utilities (VLC "Open Network Stream" Parity)
 * Supports HLS (.m3u8), MPEG-DASH (.mpd), HTTP-FLV (.flv), HTTP-TS (.ts/.m2ts),
 * Direct HTTP/HTTPS media streams, and M3U/M3U8 IPTV Channel Playlists.
 */

import type { CourseData, CourseFile, CourseFolder } from './fileSystem';

export type StreamProtocol = 'hls' | 'dash' | 'flv' | 'mpegts' | 'direct';

export interface RecentStreamItem {
  url: string;
  title: string;
  protocol: StreamProtocol;
  addedAt: number;
}

export interface DemoStreamPreset {
  title: string;
  url: string;
  protocol: StreamProtocol;
  badge: string;
  description: string;
}

export const DEMO_STREAMS: DemoStreamPreset[] = [
  {
    title: 'Big Buck Bunny (Adaptive HLS 1080p)',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    protocol: 'hls',
    badge: 'HLS • Adaptive',
    description: 'Multi-bitrate HLS (.m3u8) with quality switching & instant seek'
  },
  {
    title: 'Sintel (Multi-Track HLS)',
    url: 'https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8',
    protocol: 'hls',
    badge: 'HLS • Multi-Audio/Sub',
    description: 'Adaptive HLS stream with multiple audio & subtitle tracks'
  },
  {
    title: 'Big Buck Bunny (MPEG-DASH 1080p)',
    url: 'https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd',
    protocol: 'dash',
    badge: 'MPEG-DASH',
    description: 'Dynamic Adaptive Streaming (.mpd) via dash.js'
  }
];

/**
 * Detects the best streaming protocol for a given HTTP(S) URL.
 */
export function isSafeStreamUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function detectStreamProtocol(rawUrl: string): StreamProtocol {
  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();

  let pathname = lower;
  try {
    const parsed = new URL(trimmed);
    pathname = parsed.pathname.toLowerCase();
  } catch {
    // keep raw lowercase string
  }

  if (
    pathname.endsWith('.m3u8') ||
    lower.includes('.m3u8?') ||
    lower.includes('format=m3u8') ||
    lower.includes('manifest(format=m3u8')
  ) {
    return 'hls';
  }
  if (
    pathname.endsWith('.mpd') ||
    lower.includes('.mpd?') ||
    lower.includes('format=mpd') ||
    lower.includes('manifest(format=mpd')
  ) {
    return 'dash';
  }
  if (pathname.endsWith('.flv') || lower.includes('.flv?')) {
    return 'flv';
  }
  if (
    pathname.endsWith('.ts') ||
    pathname.endsWith('.m2ts') ||
    pathname.endsWith('.mts') ||
    lower.includes('.ts?')
  ) {
    return 'mpegts';
  }
  return 'direct';
}

/**
 * Derives a readable title from a network stream URL.
 */
export function deriveStreamTitle(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    const segments = u.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last && !/^index\.m3u8|master\.m3u8|playlist\.m3u8|manifest\.mpd$/i.test(last)) {
      return decodeURIComponent(last).replace(/\.(m3u8|mpd|mp4|webm|flv|ts|mkv)$/i, '');
    }
    if (segments.length >= 2) {
      return decodeURIComponent(segments[segments.length - 2]);
    }
    return u.hostname;
  } catch {
    return 'Network Stream';
  }
}

/**
 * Determines whether an M3U/M3U8 text file is an IPTV channel playlist
 * vs an HLS segment manifest.
 */
export function isIptvChannelPlaylist(text: string): boolean {
  const upper = text.toUpperCase();
  // HLS media/master manifests contain #EXT-X-TARGETDURATION or #EXT-X-STREAM-INF
  if (upper.includes('#EXT-X-TARGETDURATION') || upper.includes('#EXT-X-STREAM-INF')) {
    return false;
  }
  // IPTV playlists contain #EXTM3U and/or #EXTINF:-1 followed by http(s):// stream URLs
  return /#EXTINF\s*:/i.test(text) && /https?:\/\//i.test(text);
}

/**
 * Parses an M3U / M3U8 IPTV playlist into a CourseData folder hierarchy grouped by `group-title`.
 */
export function parseM3uPlaylist(text: string, playlistName: string = 'IPTV Stream Playlist'): CourseData {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim());
  const groups = new Map<string, CourseFile[]>();

  let pendingName = '';
  let pendingGroup = 'Channels';
  let channelCounter = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    if (line.startsWith('#EXTINF')) {
      const groupMatch = line.match(/group-title="([^"]*)"/i);
      pendingGroup = groupMatch && groupMatch[1].trim() ? groupMatch[1].trim() : 'Channels';

      const commaIdx = line.lastIndexOf(',');
      const rawTitle = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : '';
      const tvgMatch = line.match(/tvg-name="([^"]*)"/i);
      pendingName = rawTitle || (tvgMatch && tvgMatch[1].trim()) || '';
      continue;
    }

    if (line.startsWith('#EXTGRP:')) {
      const grp = line.slice(8).trim();
      if (grp) pendingGroup = grp;
      continue;
    }

    if (line.startsWith('#')) continue;

    if (isSafeStreamUrl(line)) {
      channelCounter++;
      const name = pendingName || deriveStreamTitle(line) || `Channel ${channelCounter}`;
      const fileEntry: CourseFile = {
        name,
        path: `stream://${pendingGroup}/${channelCounter}_${name}`,
        type: 'video',
        size: 0,
        streamUrl: line
      };

      const list = groups.get(pendingGroup) || [];
      list.push(fileEntry);
      groups.set(pendingGroup, list);

      pendingName = '';
      pendingGroup = 'Channels';
    }
  }

  const subfolders: CourseFolder[] = [];
  const flatLessons: CourseFile[] = [];

  if (groups.size === 1) {
    const onlyFiles = Array.from(groups.values())[0];
    flatLessons.push(...onlyFiles);
    return {
      title: playlistName.replace(/\.(m3u8?|txt)$/i, ''),
      structure: {
        name: playlistName,
        path: '',
        files: onlyFiles,
        subfolders: []
      },
      flatLessons
    };
  }

  groups.forEach((files, groupName) => {
    subfolders.push({
      name: groupName,
      path: groupName,
      files,
      subfolders: []
    });
    flatLessons.push(...files);
  });

  return {
    title: playlistName.replace(/\.(m3u8?|txt)$/i, ''),
    structure: {
      name: playlistName,
      path: '',
      files: [],
      subfolders
    },
    flatLessons
  };
}

/**
 * Wraps a single Network Stream URL as a playable CourseData session.
 */
export function createSingleStreamCourse(url: string, customTitle?: string): CourseData {
  const cleanUrl = url.trim();
  const title = (customTitle && customTitle.trim()) || deriveStreamTitle(cleanUrl);
  const protocol = detectStreamProtocol(cleanUrl);

  const lesson: CourseFile = {
    name: `${title} [${protocol.toUpperCase()}]`,
    path: `stream://${cleanUrl}`,
    type: 'video',
    size: 0,
    streamUrl: cleanUrl
  };

  return {
    title: `Network Stream — ${title}`,
    structure: {
      name: 'Network Stream',
      path: '',
      files: [lesson],
      subfolders: []
    },
    flatLessons: [lesson]
  };
}

const RECENT_STREAMS_KEY = 'orbit_recent_streams_v1';

export function getRecentStreams(): RecentStreamItem[] {
  try {
    const raw = localStorage.getItem(RECENT_STREAMS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RecentStreamItem =>
        Boolean(item && typeof item.url === 'string' && isSafeStreamUrl(item.url))
    );
  } catch {
    return [];
  }
}

export function saveRecentStream(url: string, title?: string): RecentStreamItem[] {
  const cleanUrl = url.trim();
  if (!cleanUrl || !isSafeStreamUrl(cleanUrl)) return getRecentStreams();
  const protocol = detectStreamProtocol(cleanUrl);
  const resolvedTitle = (title && title.trim()) || deriveStreamTitle(cleanUrl);

  const existing = getRecentStreams().filter(item => item.url !== cleanUrl);
  const updated: RecentStreamItem[] = [
    { url: cleanUrl, title: resolvedTitle, protocol, addedAt: Date.now() },
    ...existing
  ].slice(0, 12);

  try {
    localStorage.setItem(RECENT_STREAMS_KEY, JSON.stringify(updated));
  } catch {
    // ignore storage quota errors
  }
  return updated;
}

export function removeRecentStream(url: string): RecentStreamItem[] {
  const updated = getRecentStreams().filter(item => item.url !== url);
  try {
    localStorage.setItem(RECENT_STREAMS_KEY, JSON.stringify(updated));
  } catch {
    // ignore
  }
  return updated;
}
