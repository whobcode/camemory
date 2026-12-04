# camemory

Your Mac's webcam, viewable from anywhere at **https://camemory.hwmnbn.me**.

- **Studio** (`/studio`, on any device with a camera, for approved members and the owner): your own box, plus a strip of everyone else who's live (tap 🔇 on one to hear them, or tap the picture to watch it on Live). Take photos, record, go live, timelapse, live effects (lenses, avatars, auto-framing, portrait blur, filters, reactions). Settings are tucked behind a row of buttons under your box (Effects, Camera, Sound & talk, Night, Stream, Timelapse), each showing what's on; a button opens its panel beside your box (under it on a phone). Status (live, viewers, sound) sits in a line under your box, never on it; tap your box's name there to rename it. Everyone who goes live gets their own box (up to 8).
- **Live** (`/`, from any device, no account needed): watch every live camera in a grid or one at a time, listen, **talk back** (your voice plays on that camera's speakers), send reactions, and as owner, trigger a photo or start/stop a recording remotely. The buttons sit under the picture; in fullscreen the picture fills the screen and the buttons float over it, tuck away after a few seconds, and come back with a tap (or a mouse move).
- **Videos** (`/videos`, from any device, no account needed): everything people have posted, by category (`/c/<slug>`), by person (`/u/<name>`) or by search (titles, names, `#tags`). Each post (`/v/<id>`) has likes, threaded comments and more to watch. Category pages also show recent videos from around the web.
- **Library** (`/library`, members and the owner): every photo and recording, with playback, download and delete. **Upload** adds photos and videos from the device; **Post** (in the viewer) puts an item on Videos. **Select** picks items, whole days (tap a day heading) or everything in the current filter, and deletes them in one go.
- **Editor** (`/edit/<id>`, owner only): open any photo or video from Studio's *Recent* strip or the Library's **Edit** button. Edits save as a new copy; the original is never changed.

## Who can do what

| Who | How | Can do |
| --- | --- | --- |
| Visitors | nothing to sign in to | watch every live box, listen, talk back, send reactions; watch everything on **Videos** |
| Waiting for approval | sign up | all of that, plus comment and like on Videos |
| Members | sign up, then you approve them on **People** | all of that, plus their own box in **Studio** (effects, night mode, sound), saving photos and recordings, edited copies, the **Library** (browse, upload, download), and posting to Videos (any Library item, or a video from another site). They can edit or take down their own posts and comments. Can't delete Library items. |
| Owner | `OWNER_PASSWORD` (sign in with the name left empty) | everything, including deleting, taking down anyone's post or comment, remote control of any camera, and approving or removing people |

Sign-ups wait on **People** (a red count shows how many) until you approve them; their Studio opens
by itself within half a minute. Removing someone signs them out and takes their box off the air;
what they saved stays in the library, and their posts and comments stay on Videos. Account passwords are stored as PBKDF2-SHA256 hashes. The old
shared `VIEWER_PASSWORD` no longer signs anyone in. Each Studio has *Let people talk to me* and
*Let people send reactions* switches, for anyone who'd rather not hear from visitors.

`.dev.vars` (git-ignored) holds the owner password for local development (and a test viewer password,
no longer used). Production uses the Worker secret. Changing the owner password signs everyone out
within seconds, including anyone watching live (the Worker uses the `immediate` Durable Object update
strategy so open connections don't linger on the old version). Stop any recording first: its
remaining parts can't upload while signed out.

```bash
npx wrangler secret put OWNER_PASSWORD
```

Sign-ins and sign-ups are each rate-limited to 10 attempts per minute per IP, and at most 100 sign-ups can wait for approval at once. For stronger protection, you can also put
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/)
in front of `camemory.hwmnbn.me` (email one-time codes, free for up to 50 users).

## How it works

```
Mac browser (Studio)                     Cloudflare (Worker "camemory")                   Any browser (Live / Library)
 getUserMedia ─┬─ live frames + sound (one WebSocket) ────► LiveRoom Durable Object ─► frames (+ sound) to each viewer
               ├─ photos (POST /api/captures) ───────────► R2 bucket camemory-media ◄── /api/media/:id/file (range requests)
               └─ recordings (MediaRecorder, 8 MiB parts  ─► R2 multipart upload
                  uploaded *while* recording)               Library Durable Object (SQLite index of everything)
                                                            D1 camemory-social (posts, comments, likes) ◄── /videos, /v/:id
```

- **Live** sends 8 to 15 still frames per second (quality is set in Studio). Each viewer acknowledges a frame before it gets the next one, so a slow phone connection drops frames instead of falling behind.
- **Live sound**: Studio encodes the microphone on the audio thread ([`mic-worklet.js`](public/js/mic-worklet.js)) as 60 ms IMA ADPCM packets (24 kHz mono, about 100 kbps; 16 kHz on Low quality) and sends them on the same WebSocket. Browsers don't play sound until you tap, so viewers press **Sound off** to turn it on; the choice is remembered. Only viewers with sound on receive it. Playback keeps about 0.2 s of buffer and grows it automatically on a shaky connection. Turn it off for everyone with *Include sound* in Studio.
- **No echo**: a Live page in the same browser as a live Studio shows *Muted here* and plays nothing, so the Mac doesn't feed its own speakers back into its mic.
- **Several cameras**: each Studio that goes live gets its own spot (up to 8), named after its webcam unless you name it in Studio. The same device and webcam reconnecting (a reload, or a second tab) takes back its spot. Viewers see a camera switcher and a grid; sound, talk-back and remote control go to the camera they've picked. Frames carry a camera number (`[2, slot, ...image]`); pages loaded before this change get the first camera only and a "reload" hint.
- **Talk back**: **Talk** on the Live page (tap, or hold Space) sends the viewer's mic as 16 kHz ADPCM to the server, which passes it to that camera's Studio (played on its speakers at the *Talk-back volume*) and to everyone else listening to that camera. While a viewer's voice plays, Studio turns its own mic down so the voice isn't sent back out, and the talking viewer hears the camera quieter. Studio can switch talk-back and reactions off (*Live stream* section).
- **Live effects** ([`live-fx.js`](public/js/live-fx.js)): lenses and avatars follow faces found by MediaPipe's face landmarker ([`face.js`](public/js/face.js), 478 points per face plus expressions), warp lenses and face swap run on the GPU ([`face-gl.js`](public/js/face-gl.js)), and the drawing is Canvas 2D ([`lenses.js`](public/js/lenses.js)). Auto-frame zooms in on the faces and eases after them when they move. Everything Studio sends or saves uses the picture with effects, and effects (and night mode) can change mid-recording because recordings are made from that picture. On a slow computer the effects drop frames rather than slowing the live stream.
- **Recordings** are MP4 in Chrome and Safari (WebM in Firefox). They upload in 8 MiB parts as you record, so length isn't limited by memory or upload size. A part that fails is retried until it gets through (later parts wait behind it, so there are never gaps), and Studio says so while it's retrying. If the Studio tab dies mid-recording, the server finishes the file from the parts it already has after 10 minutes. Studio warns if the camera stops sending pictures during a recording.
- **Playback index** ([`src/mp4.ts`](src/mp4.ts)): browsers record "fragmented" MP4 with no index, so a player has to read the whole file before it can start or jump ahead (minutes for a long recording). The first time a recording is played (or right after it's saved), the server reads it once and stores a header with the total length plus a per-track segment index (`sidx`); `/api/media/:id/file?v=2` then serves the original bytes with those inserted, so even hour-long recordings start and seek in under a second. It also corrects the stored length to what's actually in the file.
- **Remote control**: the owner's Live page can tell the Studio tab to take a photo, start/stop a recording, or turn night mode on/off. This only works while Studio is live.
- **Night mode** ([`night.js`](public/js/night.js), WebGL 2): averages frames over time to cut grain (following movement quickly so it doesn't smear), brightens up to 24x with automatic exposure, smooths leftover grain in flat areas without blurring edges, and can render black and white or night-vision green. Everything Studio produces uses the processed picture: preview, live stream, photos, timelapse and recordings. It helps in a dim room but can't see in total darkness; for that, plug in a USB webcam with infrared LEDs and pick it in Studio.

### Videos

The public side, merged in from mevid (mevid.hwmnbn.me). Posts, categories, tags, comments and likes
live in the D1 database `camemory-social` ([`migrations/`](migrations)); accounts and media stay in
the Library Durable Object, so a post keeps a copy of its author's name.

- **Posting a Library item** makes its file and thumbnail public (`/api/media/<id>/file` answers anyone
  while it's posted); taking the post down makes them private again. Recordings play through the same
  playback index as the Library, so long ones start and seek at once. Deleting the item from the
  Library takes its post down too. A media post's id is the item's id (`/v/<item id>`).
- **Other sites' videos**, by link (YouTube, Vimeo, Dailymotion, Twitch, Streamable, Rumble, Internet
  Archive; title and thumbnail come from the site's oEmbed) or by pasting embed code. Only a player URL
  on an allowed host is kept and the page builds the iframe itself ([`src/embeds.ts`](src/embeds.ts)).
  The allowed hosts are repeated in `frame-src` and `fullscreen` in [`public/_headers`](public/_headers):
  change both together.
- **Legal+** (18+): its posts are left out of every list, search and channel, and its posts and
  category page ask "Are you 18 or older?" first. Saying yes sets a signed `cm_age` cookie for a year
  (no account needed). Changing the owner password resets it.
- **Who sees it**: *Everyone*, or *Only people with the link* (unlisted: not in lists or search; it shows
  on its author's own channel, for them and the owner).
- **From around the web** ([`src/feeds.ts`](src/feeds.ts)): category pages show recent videos from
  Dailymotion, PeerTube and Odysee (no keys needed), plus YouTube and Twitch clips once their keys are
  set (`npx wrangler secret put YOUTUBE_API_KEY`, `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`). Add RSS
  feeds or simple scrapers in `RSS_FEEDS` / `SCRAPER_SITES`. Results are cached for 4 hours and never
  stored as posts. Players we can't frame (most PeerTube instances) open on their own site. Legal+ has
  no feed.
- **Uploads** from the Library accept JPEG, PNG, WebP, MP4, WebM and MOV, sent in 8 MiB parts like
  recordings. A MOV (or an HEVC MP4) plays only in browsers that can decode it.
- Comments are limited to 20 a minute per account (`COMMENT_LIMIT`).

### Editor

| Tab | What it does |
| --- | --- |
| Adjust | Auto enhance; exposure, brightness, contrast, highlights, shadows, whites, blacks; saturation, vibrance, warmth, tint, hue; sharpness, clarity, noise reduction; fade, vignette, grain |
| Filters | 15 looks (Vivid, Warm, Cool, Dramatic, Cinematic, Pop, Dusk, Lagoon, Vintage, Faded, Mono, Silver, Noir, Sepia, Night vision) with a strength slider |
| Crop | Free or fixed aspect ratios, rotate 90°, flip, straighten |
| Portrait | Finds the person automatically: portrait blur, studio light, color pop, background color |
| Lenses | Face lenses (puppy, kitty, bunny, crown, flowers, shades, heart eyes, devil, halo, top hat, clown), face warps (big eyes, bulge, slim, alien), face swap between two people, and avatars (fox, panda, robot, alien, cat, monster) that copy blinks, smiles and an open mouth; *Avatar only* hides the background |
| Effects | Animated hearts, balloons, confetti, fireworks, lasers, rain, snow, thumbs up (on videos they start at the playhead) |
| Text | Caption, bold, outline, neon, label and typewriter styles; any color; drag, resize, rotate |
| Stickers | Emoji, time and date stickers |
| Draw | Pen, marker, neon, and a blur brush that pixelates anything you paint over |
| Erase (photos) | Paint over something and it's filled in from its surroundings (multi-scale PatchMatch content-aware fill in a worker, [`erase-worker.js`](public/js/erase-worker.js)); each erase is a step you can undo |
| Video | Trim (yellow handles), speed 0.25×–4×, volume up to 200% or mute |
| Music (videos) | Six built-in tracks composed and synthesized in the browser ([`music.js`](public/js/music.js), nothing to license), or your own audio file; music volume, video's own sound, start point, fade out |

Undo/redo (⌘Z / ⇧⌘Z), hold **Compare** to see the original, Delete removes the item. Rendering is WebGL 2 ([`edit-gl.js`](public/js/edit-gl.js)) with Canvas 2D overlays ([`edit-overlays.js`](public/js/edit-overlays.js)). Saving a video plays the trimmed clip through once while recording the result, so it takes about as long as the new clip; keep the tab open. Portrait effects use MediaPipe's selfie segmenter, served from this site (`public/vendor/mediapipe`, refreshed with `npm run vendor` after updating `@mediapipe/tasks-vision`).

### Keep in mind

- Studio has to stay open in a browser tab on the Mac, and the Mac must not sleep. *Keep the screen awake* in Studio holds a screen wake lock while you're live, recording or running a timelapse. For 24/7 use, also set macOS to never sleep on power.
- Up to 8 cameras can be live at once, one per device and webcam. Going live from a second tab on the same device with the same webcam takes over that camera's spot.
- Talk-back plays through the camera computer's speakers. Without headphones there, the browser's echo cancellation and Studio turning its mic down keep echo low, but may not remove it entirely.

## Develop

```bash
npm install
```

```bash
npm run dev
```

That serves http://localhost:8787 with local R2, D1 and Durable Objects, using the passwords in `.dev.vars`.
Create the local Videos tables once (and after adding a migration):

```bash
npx wrangler d1 migrations apply camemory-social --local
```

```bash
npm run check
```

Before the first deploy with Videos, and after adding a migration:

```bash
npx wrangler d1 migrations apply camemory-social --remote
```

```bash
npm run deploy
```

After changing `wrangler.jsonc`, run `npm run types` to regenerate `worker-configuration.d.ts`.

## Layout

```
src/index.ts      Worker: auth, API routes, R2 range streaming
src/social.ts     Videos: posts, categories, tags, comments, likes, the 18+ check (D1 camemory-social)
src/embeds.ts     other sites' players: link → player, embed code → player, the allowed hosts
src/feeds.ts      "From around the web" on category pages
src/http.ts       small shared helpers (JSON responses, ids)
src/auth.ts       password check + HMAC-signed session cookie
src/live.ts       LiveRoom Durable Object: several cameras, frame + sound + talk-back relay, viewer counts, remote commands, reactions
src/library.ts    Library Durable Object: SQLite media index, multipart finalize + auto-recovery, playback plans
src/mp4.ts        reads a fragmented MP4 once and builds its playback index (header with duration + sidx)
public/           static app (no build step): index.html, styles.css, js/{app,studio,live,library,util}.js,
                  js/{mic-worklet,audio-net,night,upload}.js, effects: js/{live-fx,face,face-gl,lenses}.js,
                  editor: js/{editor,edit-gl,edit-overlays,segment,music,erase-worker}.js,
                  videos: js/{videos,watch,post,posts}.js
public/vendor/    MediaPipe vision bundle, WebAssembly, the selfie segmentation and face landmarker models
public/_headers   CSP and security headers
migrations/       D1 schema for Videos
```
