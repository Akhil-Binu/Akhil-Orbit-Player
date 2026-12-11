# 🪐 Akhil Orbit Player

[![Live Demo](https://img.shields.io/badge/Live%20Demo-https%3A%2F%2Fakhil--orbit--player.vercel.app%2F-6366f1?style=for-the-badge&logo=vercel&logoColor=white)](https://akhil-orbit-player.vercel.app/)
[![Release](https://img.shields.io/badge/Release-v1.2.0-8b5cf6?style=for-the-badge&logo=github&logoColor=white)](https://github.com/Akhil-Binu/teachable/releases)
[![CI Status](https://img.shields.io/github/actions/workflow/status/Akhil-Binu/teachable/ci.yml?branch=main&style=for-the-badge&logo=github&logoColor=white)](https://github.com/Akhil-Binu/teachable/actions)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19.2-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![Vite](https://img.shields.io/badge/Vite-8.0-646CFF?style=for-the-badge&logo=vite&logoColor=white)](https://vite.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-emerald?style=for-the-badge)](https://opensource.org/licenses/MIT)

**Akhil Orbit Player** is an ultra-fast, VLC-grade, 100% private client-side course player, universal media center, and document workstation designed to play, stream, cast, record, and organize courses, movies, live streams, and documents directly inside your browser.

All media decoding, FFmpeg WebAssembly audio transcoding, screencast recording, document rendering, archive decompression, `.orbit` encryption/decryption, note taking, and progress tracking execute **entirely on your device**—**zero local files are ever uploaded to any external server.**

🌐 **Live Web Application**: [https://akhil-orbit-player.vercel.app/](https://akhil-orbit-player.vercel.app/)

---

## 🔄 System Architecture & Application Workflow

```mermaid
flowchart TD
    subgraph ClientDevice["💻 User's Local Machine (100% Client-Side)"]
        Folder[("📁 Course Folder / Single Media / .orbit / .zip")]
        NetStream[("📡 Network Stream URL / IPTV .m3u")]
        ScreenCap[("🎥 Screencast Studio (Screen + Mic + System Audio)")]

        subgraph Ingestion["1. Ingestion & Indexing"]
            FSA["File System Access API (showDirectoryPicker)"]
            Fallback["Directory & Single-File Picker / Drag & Drop"]
            StreamParser["HLS / DASH / MPEG-TS & M3U Parser"]
            Folder --> FSA
            Folder --> Fallback
            NetStream --> StreamParser
            ScreenCap -->|"Open in Orbit Player"| Fallback
            FSA --> Parser["Course Tree, Subtitles & Audio Matcher"]
            Fallback --> Parser
            StreamParser --> Parser
        end

        subgraph Engines["2. Media, Streaming, Casting & Document Engines"]
            Parser --> Router{"Media & File Router"}

            Router -->|"MKV / MP4 / AVI / TS / Streams"| Video["Universal Video Engine (HTML5 + hls.js + dash.js + mpegts.js)"]
            Video -->|"E-AC-3 / AC-3 / DTS / TrueHD"| FFmpeg["FFmpeg WASM Chunked MSE Audio Bridge"]
            Video -->|"YouTube-Style Scrubber"| Preview["Canvas-Buffered Hover Frame Preview Cache"]
            Video -->|"TV / Monitor Output"| Cast["Wireless Cast (Chromecast/AirPlay), Second-Screen Window & PiP"]

            Router -->|"*.pdf"| PDF["PDF.js High-DPI Canvas Renderer"]
            Router -->|"*.pptx, *.ppt"| PPTX["16:9 Coordinate Slide Canvas Player"]
            Router -->|"*.docx, *.doc"| DOCX["Word Document & OLE2 Text Extractor"]
            Router -->|"*.xlsx, *.csv"| XLSX["SheetJS Multi-Tab Paged Grid"]
            Router -->|"*.zip, *.jar"| ZIP["JSZip Archive Tree & In-Zip Inspector"]
            Router -->|"*.md, *.txt"| Notes["Markdown Editor & Code Viewer"]
            Router -->|"*.html, *.url"| Quiz["Sandboxed Interactive Quizzes & Links"]

            ZIP -.->|"In-Zip Document Preview"| Router
        end

        subgraph Storage["3. Private Local Persistence"]
            Video & PDF & PPTX & DOCX & XLSX & Notes --> LocalStorage[("🔒 Browser LocalStorage")]
            LocalStorage --- Key1["Notes Database (*.md Export)"]
            LocalStorage --- Key2["Video Timestamp Bookmarks"]
            LocalStorage --- Key3["Course Completion & Recent Streams"]
        end
    end
```

---

## 🔄 CI / CD & Deployment Workflow

```mermaid
sequenceDiagram
    autonumber
    actor Developer
    participant GitHub as GitHub Repository (main)
    participant Actions as GitHub Actions (CI)
    participant Vercel as Vercel Edge Network
    actor User as Student / Learner

    Developer->>GitHub: Push Code / Merge PR
    activate GitHub
    GitHub->>Actions: Trigger CI Workflow (ci.yml)
    activate Actions
    Actions->>Actions: Install Dependencies (npm ci)
    Actions->>Actions: Run TypeScript Validation (tsc -b)
    Actions->>Actions: Bundle Production Assets (vite build)
    Actions->>Actions: Verify Course Generator (generate_mock_course.cjs)
    Actions-->>GitHub: Report CI Status (Pass / Fail)
    deactivate Actions

    GitHub->>Vercel: Trigger Webhook Deploy
    activate Vercel
    Vercel->>Vercel: Build & Deploy Static Client Bundle
    Vercel-->>Developer: Live Deployment Ready
    deactivate Vercel
    deactivate GitHub

    User->>Vercel: Access Web Application
    Vercel-->>User: Serve 100% Client-Side Single Page App
    Note over User: All courses, videos, recordings, and documents run locally on-device!
```

---

## 🌟 Supported Media, Streaming & Document Formats

| Category | File Extensions / Protocols | Capabilities & Features |
| :--- | :--- | :--- |
| **Universal Video (VLC-Grade)** | `.mp4`, `.mkv`, `.webm`, `.mov`, `.m4v`, `.avi`, `.flv`, `.ts`, `.m2ts`, `.mts`, `.wmv`, `.vob`, `.mpg`, `.mpeg`, `.3gp`, `.ogv`, `.f4v`, `.asf`, `.divx`, `.mxf` | Hardware-accelerated playback, real-time FFmpeg WASM **Streaming Audio Bridge** for **Dolby Digital Plus (E-AC-3 / DDP 5.1)**, **AC-3**, **DTS**, & **TrueHD**, YouTube-style hover frame preview, VLC Codec Inspector (`I`), 0.5x–3.0x speed, audio sync delay, bookmarks, and auto-resume. |
| **Universal Audio** | `.mp3`, `.wav`, `.flac`, `.aac`, `.m4a`, `.ogg`, `.opus`, `.wma`, `.ac3`, `.eac3`, `.dts`, `.alac`, `.aiff`, `.ape`, `.wv`, `.mka` | Native playback plus automatic client-side FFmpeg WASM transcoding for lossless & surround audio codecs not natively decoded by browsers. |
| **Network Streams & IPTV** | HLS (`.m3u8`), MPEG-DASH (`.mpd`), MPEG-TS / HTTP-FLV, IPTV Playlists (`.m3u`, `.strm`), Direct HTTP(S) URLs | Adaptive bitrate quality selector (`Auto` + resolution/bitrate levels), `● LIVE` badge with jump-to-live edge, multi-channel IPTV sidebar parsing, recent stream history, and built-in demo streams. |
| **Subtitles & Captions** | `.vtt`, `.srt`, `.ass`, `.ssa`, `.sub` | Automatic filename matching, on-the-fly conversion to WebVTT, custom external subtitle loader, and standalone `.vtt` HTML transcript rendering. |
| **Screencasting & Casting** | Chromecast, Apple AirPlay, Second-Screen Cinema Window, Picture-in-Picture, WebM/MP4 Screen Capture | Cast to TVs/AirPlay, pop out a borderless fullscreen Second-Screen window (`captureStream()`), toggle PiP (`P`), and record screen/window/tab with mixed System Audio + Microphone narration. |
| **Encrypted Courses** | `.orbit` | **AES-256-GCM** authenticated encrypted course container. Protected against VLC, media players, and 7-Zip/WinRAR; streams directly in browser RAM with zero disk leakage. |
| **PDF Documents** | `.pdf` | High-DPI native canvas rendering via PDF.js. Single page & continuous scroll modes, zoom (50%–200%), page jumper, and 90° page rotation. |
| **PowerPoint Presentations** | `.pptx`, `.ppt`, `.ppsx`, `.odp` | 16:9 coordinate-based canvas layout with text runs, shapes, tables, embedded slide media, thumbnail outline strip, and full-screen **Present** mode. |
| **Word Documents** | `.docx`, `.doc`, `.dotx`, `.odt`, `.rtf` | High-fidelity rendering with heading styles, bullet points, font sizing, zoom controls, and **Light / Dark Paper** theme toggles. |
| **Excel & Spreadsheets** | `.xlsx`, `.xls`, `.csv`, `.tsv`, `.ods` | Multi-sheet tab workbook browser with sticky row numbers, column letters (`A`, `B`, `C`...), search filtering, 100-row pagination, and CSV export. |
| **Compressed Archives** | `.zip`, `.jar`, `.tar`, `.gz` | In-browser file tree browser, search, single-file extraction, and **embedded in-zip document viewing** without unzipping to disk. |
| **Notes, Code & Quizzes** | `.md`, `.txt`, `.js`, `.ts`, `.py`, `.json`, `.html`, `.url` | Markdown editor with localStorage autosave & `.md` export, syntax-highlighted code viewer with one-click copy, and sandboxed interactive HTML quizzes. |

---

## 🚀 Key Feature Highlights

### 1. 🎬 Universal VLC-Grade Codec Engine & Real-Time Dolby/DTS Audio Bridge
* **Instant Playback for Unsupported Audio Codecs (`E-AC-3` / `DDP 5.1`, `AC-3`, `DTS`, `TrueHD`)**: Standard browsers play `.mkv` video tracks silently when the audio stream is Dolby Digital Plus (`E-AC-3 / A/52 B`) or DTS. Akhil Orbit Player automatically inspects the container's Matroska EBML / MP4 atoms and launches a **chunked Media Source Extensions (`StreamingAudioBridge`)** powered by `@ffmpeg/ffmpeg` WebAssembly—decoding progressive audio chunks in real time so even **4 GB+ 1080p/4K `.mkv` movies start playing with full synchronized sound in ~2 seconds** and support instant seeking!
* **Embedded Multi-Track Audio (VLC Parity)**: Inspects MP4/MOV atoms (`moov` -> `trak` -> `mdhd` / `stsd`) and Matroska EBML headers directly in-browser to detect every embedded stream, language, and codec.
* **Client-Side Demuxing & Companion Tracks**: Extracts raw AAC chunks with ADTS headers when native browser audio-track switching is disabled, pairs companion language audio files (e.g., `lesson.es.mp3`), and supports custom local audio loading plus `±0.1s` audio sync delay adjustment (`A` shortcut to cycle tracks).
* **VLC-Style Codec Information Modal (`I`)**: Press `I` or click **Codec** in the control bar to inspect active container format, video/audio stream codecs, resolution, channel layout, sample rate, and active playback engine.

### 2. ⚡ YouTube-Style Hover Video Preview & Precise Seeking
* **Instant Thumbnail Scrubber**: Hover anywhere along the progress bar to preview the exact video frame with a smooth **"Pull up for precise seeking"** scrub strip.
* **Zero-Lag Local File Previewing**: Uses a dedicated canvas frame buffer, in-memory frame cache, `preload="metadata"`, and a 500ms seek watchdog to keep hover scrubbing instant even on massive local multi-GB video files.

### 3. 📡 Universal Network Streaming & IPTV Player
* **Live & VOD Streaming Protocols**: Stream **HLS (`.m3u8`)** via `hls.js`, **MPEG-DASH (`.mpd`)** via `dashjs`, **MPEG-TS / HTTP-FLV** via `mpegts.js`, and direct HTTP/HTTPS video streams.
* **IPTV Playlist Support**: Load remote or local `.m3u` / `.m3u8` / `.strm` playlists—channels are automatically parsed and organized into the course sidebar for one-click switching.
* **Adaptive Quality & Live Edge Controls**: Switch video resolutions/bitrates (`Auto` or manual quality levels), monitor live broadcasts with a **`● LIVE`** badge, jump back to live edge, access recent stream history, or test instantly with built-in demo streams.

### 4. 📺 Screencasting, Wireless Cast to TV & Screencast Studio
* **Cast to TV / Chromecast / Apple AirPlay**: Click **Cast** in the video player controls to cast directly via the W3C Remote Playback API (Chromecast / Android TV) or Safari's AirPlay picker.
* **Second-Screen / TV Cinema Window**: Pop the video into a clean, borderless fullscreen window (`video.captureStream()`) designed for HDMI, Miracast, or AirPlay extended displays—works for local `.mkv`/`.mp4`/`.orbit` files where URL-based casting cannot access local blobs, while routing audio once from the main player with zero echo.
* **Picture-in-Picture (PiP)**: Pop videos into an always-on-top floating mini-player via the Cast menu or the `P` shortcut.
* **Built-In Screencast Studio (Screen / Window / Tab Recorder)**: Launch from the landing screen (**Record Screencast**) or the top player bar (**Screencast**) to record any display, window, or browser tab locally:
  * Real-time **System Audio + Microphone Narration** mixing via Web Audio API (`AudioContext`).
  * `Native`, `1080p`, and `720p` quality presets with live preview and `● REC` / `⏸ PAUSED` timer.
  * **Pause / Resume / Stop**, save directly to disk, or click **"Open in Orbit Player"** to review and bookmark your recording immediately.

### 5. 📂 Flexible Local Media & Course Loading
* **True Local Folder Loading**: Uses the modern **File System Access API** (`showDirectoryPicker`) for on-demand streaming from disk, plus a universal **Directory Upload Fallback** (`webkitdirectory`).
* **Open Single Video / Media File**: Quickly open any standalone movie, lecture, or audio file without needing a course folder.
* **Drag & Drop**: Drop any folder, video, playlist, or `.orbit` file directly onto the landing page.

### 6. 🔒 Encrypted Course Containers (`.orbit`)
* **AES-256-GCM Protection**: Package an entire multi-GB course folder (videos, multi-language audio tracks, PDFs, Office docs, and notes) into a single `.orbit` container protected with **AES-256-GCM** and **PBKDF2** (100,000 iterations).
* **VLC & Extractor Immunity**: Media players and archive tools (7-Zip, WinRAR) cannot read or extract `.orbit` packages.
* **In-Memory Streaming (Zero Disk Leakage)**: Decryption happens exclusively in browser RAM via `crypto.subtle`; decrypted files are never written to disk.

### 7. 🗄️ In-Zip Document Inspector & 📓 Markdown Notes
* **In-Zip Viewing**: Browse `.zip` trees and preview embedded `.pdf`, `.docx`, `.pptx`, `.xlsx`, `.csv`, and code files without extracting to disk.
* **Markdown Notes & Timestamp Bookmarks**: Take autosaved Markdown notes per lesson (exportable to `.md`) and save clickable video timestamp bookmarks in `localStorage`.

---

## 🛠️ Technology Stack

* **Frontend Framework**: [React 19](https://react.dev/) with [TypeScript 6](https://www.typescriptlang.org/)
* **Build System**: [Vite 8](https://vite.dev/)
* **Universal Media, Codec & Streaming Engines**:
  * **FFmpeg WebAssembly** (`@ffmpeg/ffmpeg`, `@ffmpeg/util`): Client-side progressive audio/video transcoding (`E-AC-3`, `AC-3`, `DTS`, `TrueHD`, lossless audio).
  * **hls.js**: Adaptive HTTP Live Streaming (`.m3u8`) engine.
  * **dashjs**: Adaptive MPEG-DASH (`.mpd`) streaming engine.
  * **mpegts.js**: Low-latency MPEG-TS & HTTP-FLV live/VOD remuxer.
  * **Web Platform Casting & Capture APIs**: Remote Playback API, Safari AirPlay, `captureStream()`, Picture-in-Picture, `getDisplayMedia()`, `MediaRecorder`, and Web Audio API (`AudioContext`).
* **Document & Archive Engines**:
  * **PDF.js** (`pdfjs-dist`): High-DPI vector PDF canvas renderer with bundled worker.
  * **JSZip**: Archive extraction and OOXML slide/document parsing.
  * **SheetJS** (`xlsx`): Excel and tabular spreadsheet parser.
  * **docx-preview**: Microsoft Word OOXML styling engine.
* **Iconography & UI**: [Lucide React](https://lucide.dev/) + obsidian dark glassmorphism CSS design system.

---

## 💻 Local Development Setup

### 1. Prerequisites
Ensure you have [Node.js](https://nodejs.org/) installed (**v20.0.0 or higher** recommended, matching `package.json` `engines.node`).

### 2. Installation
```bash
# Clone the repository
git clone https://github.com/Akhil-Binu/teachable.git

# Navigate into the project folder
cd teachable

# Install dependencies
npm install
```

### 3. Start Development Server
```bash
npm run dev
```
Open **[http://localhost:5173/](http://localhost:5173/)** in your browser.

### 4. Generate Mock Offline Course Outline
Generate a sample multi-topic course outline with PDF, Word, PowerPoint, Excel, CSV, ZIP, HTML quiz, and video files:
```bash
node generate_mock_course.cjs
```
Open the web app, click **Select Course Folder** (or **Upload Directory Fallback**), and select the generated `mock_course/` folder to explore!

### 5. Generate Encrypted Test Package (`.orbit`)
Generate an AES-256-GCM encrypted `.orbit` course package from `mock_course` to test in-memory decryption and container playback:
```bash
node generate_mock_orbit_course.cjs
```
Drag and drop `mock_course.orbit` directly onto Orbit Player to test instant decryption!

### 6. Standalone Desktop Packager (`OrbitPackager.exe`)
For packaging large real-world courses (10 GB, 50 GB, 100 GB+) without memory constraints, use the standalone Windows executable:
* **Download**: [OrbitPackager-Windows-x64.zip](https://github.com/Akhil-Binu/teachable/releases/latest/download/OrbitPackager-Windows-x64.zip) from [GitHub Releases](https://github.com/Akhil-Binu/teachable/releases/tag/v1.2.0).
* **Usage**:
  * **Drag & Drop**: Drag and drop any course folder onto `OrbitPackager.exe`.
  * **GUI Folder Picker**: Double-click `OrbitPackager.exe` to open the Windows folder picker dialog.
  * **Command Line**:
    ```bash
    .\OrbitPackager.exe "D:\My Courses\Full Stack BootCamp" "D:\My Courses\Bootcamp.orbit"
    ```
* **V2 Streaming Engine**: Streams files in 4 MB buffer chunks directly through AES-256-GCM ciphers with zero OpenSSL buffer limits. The web app decrypts the footer manifest in `< 0.1s` and decrypts lessons on-demand in browser RAM only when played.

### 7. Build for Production
```bash
npm run build
```

To build `OrbitPackager.exe` from source:
```bash
npm run build:exe
```

---

## 🤝 How to Contribute (Detailed Guide & Commands)

We welcome contributions from the community! Whether you are fixing a defect, improving document rendering, or adding support for new container codecs or streaming formats, follow these step-by-step commands to get started:

### Step 1: Fork and Clone the Repository
1. Click the **Fork** button at the top-right of [https://github.com/Akhil-Binu/teachable](https://github.com/Akhil-Binu/teachable) to create your personal copy.
2. Clone your fork locally and configure the `upstream` remote:
```bash
# Clone your personal fork
git clone https://github.com/<your-username>/teachable.git
cd teachable

# Add upstream repository to stay in sync with latest releases
git remote add upstream https://github.com/Akhil-Binu/teachable.git
git fetch upstream
```

### Step 2: Install Project Dependencies
Verify that you are using Node.js version 20 or higher:
```bash
# Check Node and npm versions
node -v   # Should output v20.0.0 or higher
npm -v

# Install exact dependencies
npm install
```

### Step 3: Create a Dedicated Feature Branch
Always develop inside a dedicated topic branch rather than `main`:
```bash
# Ensure your local main is up to date
git checkout main
git pull upstream main

# Create and switch to a descriptive feature or bugfix branch
git checkout -b feat/your-feature-name
# Or for bug fixes:
git checkout -b fix/issue-description
```

### Step 4: Run the Development Server
```bash
npm run dev
```
Open **[http://localhost:5173/](http://localhost:5173/)** in your browser. Vite provides instant Hot Module Replacement (HMR) as you edit files in `src/`.

### Step 5: Generate Test Media & Encrypted Courses
Use the built-in generator scripts to populate synthetic test courses:
```bash
# Generate full mock course with multi-track audio, videos, PDFs, docx, pptx, xlsx, zip:
node generate_mock_course.cjs

# Generate encrypted .orbit container to test decryption & memory streaming:
node generate_mock_orbit_course.cjs
```

### Step 6: Code Quality, Linting & Type-Checking
Before committing, ensure your code compiles with zero TypeScript errors and passes all ESLint rules:
```bash
# Run ESLint to verify syntax and React hooks rules
npm run lint

# Type-check TypeScript codebase without outputting files
npx tsc --noEmit

# Full production build verification (TypeScript compile + Vite production bundling)
npm run build

# Preview the production build locally
npm run preview
```

### Step 7: Commit Your Changes
Follow [Conventional Commits](https://www.conventionalcommits.org/) format with clear, imperative messages:
```bash
# Stage your modified files
git add src/components/YourComponent.tsx

# Commit with a structured prefix
git commit -m "feat: add support for custom subtitle font scaling"
# Other prefixes: fix:, docs:, style:, refactor:, perf:, test:, chore:
```

### Step 8: Push and Open a Pull Request
```bash
# Push your branch to your GitHub fork
git push origin feat/your-feature-name
```
Then navigate to [https://github.com/Akhil-Binu/teachable](https://github.com/Akhil-Binu/teachable) in your browser:
1. Click **Compare & pull request**.
2. Complete the pull request description detailing your changes, reproduction steps, and testing evidence.
3. Verify that the automated GitHub Actions CI pipeline passes all build checks.

For more details on our architectural conventions, see [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md).

---

## ⌨️ Video Player Keyboard Shortcuts

| Shortcut | Action | Description |
| :--- | :--- | :--- |
| <kbd>[</kbd> | **Toggle Course Sidebar** | Expand or collapse left course navigation tree |
| <kbd>]</kbd> | **Toggle Notes & Bookmarks** | Expand or collapse right Notes & Bookmarks panel to maximize viewer width |
| <kbd>Space</kbd> / <kbd>K</kbd> | **Play / Pause** | Toggle video playback |
| <kbd>J</kbd> / <kbd>L</kbd> | **Seek ±10s** | Jump backward or forward by 10 seconds |
| <kbd>←</kbd> / <kbd>→</kbd> | **Seek ±5s** | Step backward or forward by 5 seconds |
| <kbd>A</kbd> | **Cycle Audio Track** | Switch between embedded audio streams, companion language tracks, and custom files |
| <kbd>C</kbd> | **Toggle Captions** | Toggle `.vtt` / `.srt` / `.ass` closed captions on/off |
| <kbd>I</kbd> | **Codec Information** | Open or close the VLC-style Codec & Stream Info modal |
| <kbd>P</kbd> | **Picture-in-Picture** | Pop video into or out of floating Picture-in-Picture mini-player |
| <kbd>M</kbd> | **Mute / Unmute** | Toggle audio volume mute |
| <kbd>F</kbd> | **Fullscreen** | Enter or exit immersive full-screen mode |
| <kbd>R</kbd> | **Replay** | Restart video from timestamp 00:00 |

---

## 📄 License
This project is open-source and licensed under the [MIT License](LICENSE).
