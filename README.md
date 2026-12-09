# Supermosh Studio

A redesigned, timeline-based fork of [Supermosh](https://github.com/supermosh/supermosh.github.io), the browser datamoshing editor originally created by [Nino Filiu](https://ninofiliu.com).

**[Open the live editor](https://siasl.github.io/supermosh/)** | [Original Supermosh](https://supermosh.github.io/) | [Original tutorial video](https://youtu.be/M1OCjF-aJyo) | [Report an issue](https://github.com/siasl/supermosh/issues)

Everything runs locally in your browser. Your clips are never uploaded to a server.

## What this is vs. original Supermosh

Original Supermosh proved you can strip H.264 keyframes and repeat delta frames directly in a browser without installing desktop tools like Avidemux or FFmpeg. Its V3 editor uses a vertical list of clip rows and rebuilds an MP4 in memory to preview changes.

This fork keeps the core datamoshing idea and turns it into a horizontal non-linear video editor (NLE) built around WebCodecs workers. The untouched original V3 interface is still included at [`/v3-classic`](https://siasl.github.io/supermosh/v3-classic) if you want to compare the two side by side.

| Area | Original Supermosh (V3) | This fork (Supermosh Studio) |
| --- | --- | --- |
| Workspace | Vertical list of clip rows | Three-panel NLE: Media Bin, Program/Source Monitor, Inspector, and horizontal V1 + H.264 packet timeline |
| Trimming | Numeric frame inputs | Draggable left/right trim handles with live frame preview while dragging (like Final Cut Pro), plus numeric inputs |
| Preview playback | Rebuilds a full MP4 blob before playback | Direct WebCodecs canvas decoding with an LRU frame cache for instant scrubbing and playback |
| Video ingest | Main-thread conversion, fixed resolution | Parallel Web Worker ingest with lazy FFmpeg.wasm fallback for `.mov`, `.mkv`, `.avi`, and 10-bit/HDR clips |
| Aspect ratios | All clips must share one resolution | Landscape, vertical (`9:16`, `4:5`), and square (`1:1`) presets; auto-detects vertical clips; per-clip Fit/Fill toggle for mixed ratios |
| Bloom transitions | Manual frame picking on a glide clip | One-click `+BLOOM` seam button that picks a high-motion delta frame automatically, plus Real-Time sync so the next clip does not jump back in time |
| Artifacting duration | Bleeds until the next clip starts at frame 0 | Limit artifacting to any frame count, reset cleanly at any split point, or smoothly fade the glitch back into clean video |
| Autosave | Lost on refresh or tab discard | Automatic IndexedDB autosave (project state + encoded packet slabs) that restores immediately on reload |
| Export | Raw remux or single-path re-encode | Raw H.264 MP4 remux in a worker, or baked compatible MP4 (AVC, HEVC, VP9, AV1) including smooth fades and mid-clip resets |

## Key improvements

### Timeline and editing workflow
- Horizontal V1 video track with filmstrip thumbnails, zoom controls, drag-and-drop reordering, and an H.264 packet ribbon underneath showing kept and stripped keyframes.
- Live trim preview: dragging a clip's start or end handle shows the exact frame under the handle in the monitor, then returns to the playhead when you release.
- Source and Program monitor tabs so you can inspect an imported clip, mark In/Out points, and drop just that section onto the timeline.
- 50-step undo/redo history and automatic local persistence in IndexedDB.

### Datamoshing controls
- Seam toggles (`MOSH`, `CUT`, `FADE`) directly on clip boundaries, plus a `+BLOOM` button between clips to insert a motion-vector bloom transition in one click.
- Real-Time Bloom sync (`Sync: Real-Time`): automatically advances the following clip's start frame by the Bloom's length so the video keeps moving forward in real time instead of repeating frames after the bloom ends.
- Exact glitch duration and smooth fade-out: press `C` (or click **Clear Here**) at any point inside a moshed clip to stop the artifacting there, either with a hard snap or a configurable smooth fade back to clean video. Splitting a clip (`S`) and switching the second half to **Clean Cut** also resets cleanly mid-clip.
- Mixed aspect ratios: drop square, vertical, and landscape clips into the same timeline. Toggle any clip between **Fit** (letterbox/pillarbox) and **Fill** (crop to fill) in the Media Bin.

### Video engine and export
- Clips ingest in parallel inside Web Workers using single-reference Baseline H.264 (`1` keyframe at frame `0`) so blooms and stripped cuts do not break on multi-reference B-frame dependencies.
- Incompatible containers or codecs (such as QuickTime `.mov`, ProRes, 10-bit iPhone HDR, `.mkv`, or `.avi`) fall back automatically to an on-demand FFmpeg.wasm worker.
- Hardware-accelerated WebCodecs decoding with automatic fallback tiers (`prefer-hardware` -> `prefer-software` -> `no-preference`) to avoid decoder stalls across macOS, Windows, and Linux browsers.
- Two export options in the Export dialog: **Raw Moshed Bitstream (.mp4)** for instant packet remuxing, and **Baked Standard Video (.mp4)** in AVC, HEVC, VP9, or AV1 for reliable playback in Premiere, DaVinci Resolve, YouTube, and Instagram.

## How to use it

1. **Import clips**: Drag video files anywhere onto the window or click **Import** in the Media Bin. The timeline automatically matches vertical or landscape orientation based on your first clip. You can change presets (`720p 16:9`, `1080p 9:16`, `4:5 Portrait`, `1:1 Square`, and more) in the top bar at any time.
2. **Add clips to the timeline**: Click `+` on a clip in the Media Bin (or drag it onto track V1). Click a clip's thumbnail first if you want to preview it in the Source monitor and mark In/Out points before adding it.
3. **Create a datamosh cut**: Clips added after the first clip default to **MOSH** (I-frames stripped). When playback crosses from Clip 1 into Clip 2, Clip 2's motion vectors drag Clip 1's pixels across the screen. Click the `MOSH` badge at the seam to switch it to `CUT` if you want a clean cut instead.
4. **Add a Bloom (pixel melt)**: Click `+BLOOM` on any seam between two clips, or place the playhead where you want the melt to start and press `B` (or click **Bloom Here**). Drag the yellow Bloom clip's edges or adjust **Bloom duration (frames)** in the Inspector to control how far it stretches.
5. **Control how long the artifacting lasts**: Scrub inside a moshed clip to the frame where you want the glitch to clear and press `C` (or click **Clear Here**). In the Inspector, adjust **Keep glitch for (frames)**, choose **Smooth fade** or **Hard snap**, and set **Fade length (frames)**. You can also split a clip with `S` and set the second half to **Clean Cut** (with either a hard snap or smooth fade).
6. **Export your video**: Click **Export** in the top-right bar.
   - Choose **Baked Standard Video (.mp4)** (recommended, and required if you used smooth glitch fades or mid-clip clean resets) to render a universally playable file.
   - Choose **Raw Moshed Bitstream (.mp4)** if you want an instant remux of the raw H.264 packets without re-encoding.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Space` | Play or pause the active monitor |
| `Left` / `Right` | Step playhead by 1 frame |
| `Shift` + `Left` / `Right` | Jump playhead by 10 frames |
| `Home` / `End` | Jump to start or end of sequence |
| `S` | Split clip at playhead |
| `B` | Insert a 60-frame Bloom at the playhead |
| `C` | Clear artifacting starting at the playhead |
| `Backspace` / `Delete` | Delete selected clip |
| `Cmd/Ctrl` + `Z` | Undo |
| `Cmd/Ctrl` + `Shift` + `Z` or `Ctrl` + `Y` | Redo |
| `Escape` | Close open dialog |

## Browser support

Supermosh Studio relies on the WebCodecs API (`VideoDecoder` and `VideoEncoder`). It works best in current versions of Chrome, Edge, Brave, Arc, and Safari on desktop. Mobile browsers can view and edit smaller clips, though desktop is recommended for faster encoding and multi-clip timelines.

## Branches

- `nle-redesign` (default, deployed to GitHub Pages): full NLE redesign plus WebCodecs worker engine, autosave, mixed aspect ratios, and glitch fade-outs.
- `ui-only`: snapshot of the NLE interface before the WebCodecs performance rewrite, kept closer to upstream's original video pipeline.
- `main`: automated mirror of `supermosh/supermosh.github.io`.

## Run locally

```bash
git clone https://github.com/siasl/supermosh.git
cd supermosh
npm install
npm run dev
```

The dev server starts at `http://localhost:5273`.

To build the production bundle into `docs/`:

```bash
npm run build
```

## Credits and license

Built on [Supermosh](https://github.com/supermosh/supermosh.github.io) by [Nino Filiu](https://ninofiliu.com), licensed under the [GNU General Public License v3.0](./LICENSE).
