# SplatScout — AR capture coach for Gaussian splats

SplatScout is a phone app (a web app you install from Chrome, with no app store) that helps you capture
building interiors well enough to make **clean Gaussian splats**. While you scan, it:

- **Guides you around the space in AR**: you mark the scan area by tapping its corners on the floor, then
  each pass draws a path on the floor and an arrow under the centre cross gives one instruction at a time:
  walk to the path, turn or tilt the phone ("Turn right 40°", "Tilt up 20°"), then sidestep along it. It only
  ever points ahead (no shuffling back and forth in corners), takes the photo when you stand on a spot, and
  skips spots that can't be reached. The last pass sends you to the spots that still need angles, sweeping
  along in one direction at the height you hold the phone, and says it's done at 93% (2.3). A skipped spot
  never comes back.
- **Survives losing tracking (2.7, Dec 2026)**: when AR's position jumps, or is gone for a moment, the app carries on
  right through it. After a longer loss it finds its place by itself: it compares the view with the map and the
  photos so far, and carries on 1–3 seconds after something you scanned comes into view. It doesn't take the
  phone's word for where it is, since ARCore often comes back at its last position, however far you've walked.
  Meanwhile the screen shows the last photos to point the phone back at, asks you to tilt down when only the
  ceiling is in view, and asks for the floor when nothing else tells how high you hold the phone. Where two spots look
  the same, it waits for a view that tells them apart. When nothing matches for 12 seconds, a new part of the scan
  starts by itself; if the place is likely, your map, scan area and arrow stay on screen. A new part starts with a
  few photos of what you scanned just before (the app shows them and counts to 8), and SplatStation joins the parts
  from those photos into one splat.
  The app goes on looking for your earlier scan in the background and lines the map up again when it recognises the
  place, or you tap *Show me on the map* and say where you are (for the map on the phone only: the export keeps
  each part in its own AR coordinates). *Continue in AR* on another day works the same way. The search that holds
  photos (2.1, 2.2) is still there as the **Align** tool.
- **Notices when AR slides off (Dec 2026)**: every few seconds the view is compared with the map as it was a while ago.
  An offset that shows clearly, from two views, is taken out, and what was mapped out of place meanwhile moves with it.
  Across a big room one view can't tell a few decimetres: when it looks a bit out there, or after a loss that ended
  there, several spots together decide.
- **Scan bounds (2.0, 2.2)**: only what's inside the outline counts (half a hallway, one end of a lobby), and
  you can tap Skip to leave out spots you can't capture well, like windows and mirrors. SplatStation crops the
  finished splat to the same outline. A rough rectangle is enough: the path keeps clear of the walls the
  phone finds, so corners can sit inside a wall (around a hallway's door recesses, say) and spots behind a
  wall drop out. The outline stays on the floor (Dec 2026): the floor is found in the depth map, not taken from AR's
  first flat surface, which can be a bench, and when AR's heights shift after the marking, the outline follows. The
  laps' heights are measured from it.
- **Paints coverage onto the real surfaces in AR**: red = captured from 1 angle, amber = 2, green = 3+.
  Dots sit on the actual surfaces and hide behind furniture and walls; depth noise floating in mid-air is
  filtered out and carved away.
- **Takes the photos for you, while you walk.** It keeps the sharpest frame of each stretch once you've
  moved far enough for good overlap, without making you stop, and skips blurry, dark and duplicate frames.
  In AR mode it reads from the full-size picture how far each photo is smeared by motion (Dec 2026): out of a
  shaky stretch it takes the calm moment, photos that are smeared all the same are marked (*Blurry* in the
  gallery), and when that keeps happening it says "Photos are smearing: go slower".
- **Coaches you live**, one instruction at a time: slow down, you're turning in place, too close, blank
  wall, window blowing out, tracking lost, only ceiling in view, gap in overlap, wrong height for this pass… Optional
  voice coaching.
  In front of a plain wall it asks for slower turns, and it warns "Tracking is slipping" (and holds photos)
  before tracking is lost (2.3). From the AR camera image it says "Plain wall: get the corner or the floor in
  view" when too little detail is in view (or it's bunched in one corner of the frame), and "Plain wall: turn
  slowly" when you turn fast in front of one; the gap pass looks at long walls at an angle rather than head-on
  (2.7). The capture guide has a page on temporary markers for long blank walls.
- **Walks you through a capture plan** for the type of space (room, hallway, large hall, stairwell,
  object, freestyle), pass by pass (eye level, overhead, low, cross, details), with progress for each pass.
  The overhead and low passes are about height (2.8.1): a photo counts for them only with the phone above your
  head (1.72 m or higher) or at your waist (1.2 m or lower), tilted within 18° of the way the pass asks; the
  arrow in the middle says *Raise the phone above your head* / *Lower the phone to waist height*, and photos
  wait until it's there (the shutter button still takes one). A path that ends with under 60% of it counted, or
  a minute spent going back for missed spots, ends the pass as partly done and says so, rather than sending you
  round again. The grade's *Capture plan* part replays every photo through the same rule, so a scan without its
  overhead or low lap says which and can't be an A.
- **Notices surfaces photographed only from the side.** Three slanted angles fill the coverage map, but the splat then
  comes apart from the front, blurry and see-through, shiny surfaces most of all: a polished kitchen island did, in a
  scan graded 98. Walls and panels with no photo within 50° of straight on stay red, the "Fill the gaps" pass puts you
  in front of them, and the grade's list says how many m² are left (from 0.5 m²; the score itself doesn't change).
  Floors, ceilings and anything over 2.5 m up are left out (`app/js/core/facing.js`).
- **Points you at what's missing** with an AR beacon and the centre arrow, and shows a live floor-plan map
  with the scan area and the path.
- **Grades the capture (A–F) before you leave the room**, with concrete fixes ("23% of surfaces were seen
  from one angle — walk the red areas"; "4 photos are soft — remove them").
- **Exports a ZIP** of sharp, well-spaced photos for your splat pipeline, and you choose what goes in it
  (leave out blurry photos, a pass, or a separate AR map). AR mode also includes the camera poses
  (Nerfstudio `transforms.json` and a COLMAP text model) and a coloured depth point cloud.

Two capture engines:

| | **AR mode** (Android + Chrome, e.g. Pixel) | **Camera mode** (iPhone, any phone) |
|---|---|---|
| Tracking | Full 3D position (ARCore via WebXR) | Orientation only (motion sensors) |
| Coverage | Real surfaces via ARCore depth, from how many angles | View directions around you, from how many spots |
| Parallax check | Exact (metres moved) | Estimated from image motion vs. gyro |
| Photo size | AR camera stream (usually ~1920 px long side) | Full camera stream (up to 4K) |
| Extras in export | Camera poses + depth point cloud | — |

**iPhone:** Safari on iOS still has no WebXR AR, and every iPhone browser has to use Safari's engine, so no web
app can reach ARKit's tracking; AR mode would need a native iOS app (built on a Mac with Xcode and an Apple
developer account). Camera mode works on iPhones today, and SplatStation can merge an iPhone's camera-mode
photos with a Pixel's AR capture of the same place, which gives them the Pixel's positions, size and level.

There's also a **Practice room**: a virtual classroom that runs the full pipeline on a laptop or phone,
so club members can learn the technique before scanning a real building.

The repo also contains **SplatStation** ([`station/`](station/)), the PC side. It turns SplatScout exports
(or plain phone videos and 360° videos) into finished Gaussian splats on your NVIDIA GPU, with no Python and no cloud.
See [SplatStation](#splatstation-turn-captures-into-splats-on-your-pc) below.

---

## 1. Put it on your phone

**Live app: https://regentscroll909.github.io/splatscout/**. Open it in Chrome on your phone, then use
Chrome menu → *Add to Home screen / Install app*. Every push to `main` redeploys it automatically
(see [`.github/workflows/pages.yml`](.github/workflows/pages.yml)).

The app is plain static files in [`app/`](app/), with no build step. Cameras and AR need **HTTPS**, so if you want
your own copy, host it somewhere that serves HTTPS:

**Option A: Netlify Drop (2 minutes, no account setup beyond sign-in)**
1. Go to app.netlify.com/drop and drag the **`app` folder** onto the page.
2. Open the `https://….netlify.app` link on your Pixel in **Chrome**.

**Option B: GitHub Pages (best for the club)**
1. Create a GitHub repo and upload the *contents* of `app/` to its root (`index.html` at the top level).
2. Repo → Settings → Pages → *Deploy from a branch* → `main` / root.
3. Share `https://<you>.github.io/<repo>/` with the club.

Then, on the phone: Chrome menu → **Add to Home screen / Install app**. It works offline afterwards
(handy in basements). When you publish an update, bump `CACHE` in [`app/sw.js`](app/sw.js) so phones refresh.

**Option C: test straight from this PC over USB** (no hosting needed)
```bash
npm start
```
```bash
adb reverse tcp:8080 tcp:8080
```
Then open `http://localhost:8080` in Chrome on the phone. Over USB it counts as `localhost`, which the
browser treats as secure.

**Phone requirements for AR mode:** Chrome on Android with *Google Play Services for AR* installed (preinstalled
on Pixels). The first time, allow the camera and the AR prompt. If AR isn't available, the app switches to Camera
mode automatically.

## 2. Capture

1. **New capture** → building, room, type of space → AR tracked → tick the pre-flight checklist.
2. **Start AR capture**, then **mark the scan area**: aim the centre cross at the floor in each corner and tap
   **Corner** (or tap the spot on screen), then **Done**. *Skip* scans without an outline. A rough rectangle
   is fine: in a hallway, mark it out to the back of the door recesses; the path keeps clear of the walls.
3. **Follow the arrow** under the centre cross at a slow, steady walk. Photos are automatic and you don't need
   to stop. Each pass moves on to the next by itself.
4. **Fill the gaps**: the last pass puts a ring on the floor where to stand and a ring on the surface to aim at.
   The capture is complete at about **Area 85%**. Use **Skip** (left) for windows, mirrors or unreachable corners.
5. **Close-ups** for signs, room numbers and plaques you want readable in the splat. Do it in any pass: aim the
   centre cross at the sign and tap **Close-up** (left). Three markers appear about 60 cm in front of it: straight on
   and 28° to either side. Walk to each; when the arrow says **Closer**, bring the phone in; then aim and hold.
   Each photo is taken by itself, and the pass carries on where it was. Tap Close-up again to stop: the photos
   it took are kept. Why it's needed: from 2–4 m a pixel of the AR camera covers 2–3 mm of wall, so small print
   isn't legible even in the photos (see "How the splats are drawn"). Why three views: a sign seen from one spot
   trains a flat decal that floats when seen from anywhere else. Which things matter is your call: the app can't
   tell a room number from a brick wall, so it doesn't guess (`app/js/core/closeup.js`).
6. If tracking is lost, hold still for a second. If photos still wait, point the phone back at what you scanned last
   (the screen shows those photos), with a wall or furniture in view: photos carry on by themselves. If nothing
   matches for 12 seconds a new part starts by itself (or tap **New part now**): step back to where tracking was lost,
   photograph what you scanned just before (the panel counts to 8), then carry on. SplatStation joins the parts. To
   continue another time: **Capture more → Continue in AR** (a new part too: start near one of the photos shown).
7. **Done** grades the capture on the spot: *Keep capturing* or *Finish & review*.
8. In Review: check the fixes, then **Export**, choose what to include, and **Save ZIP**. Or **Upload** it to
   the club database (below).

The in-app **Capture guide** is the full field manual: golden rules, technique for each type of space,
lighting, tricky surfaces, and a "splat symptom → capture fix" table.

### The club (beta): full scans from many people

Anyone invited can add scans to one shared map of campus, filed by building, floor and room. The club takes **full
scans only**: one member scanning one space in one go, so its splat has one lighting and one arrangement of the
furniture. (Single photos from many people and times were tried and retired: their mixed light and moved
furniture make blotchy, ghosted splats, and photos taken here and there rarely cover a space well.) It is a
**closed beta**: you join with an invite code, a handle (shown on the leaderboard) and by agreeing to the rules,
and the club database accepts nothing from anyone else. **[crowd/ADVISOR-BRIEF.md](crowd/ADVISOR-BRIEF.md)**
explains what it does, the safeguards, and what is still open (permission, consent wording, faces); it also has a
five-minute demo script.

- **Club** (home screen): join, your points and rank, **Start a scan**, missions (each with *Scan here*), the
  leaderboard (this week / all time) and **My scans**: each scan you sent, waiting for the club, being built and
  reviewed, approved (with its points) or not approved (with the reason). *Leave the club* deletes everything you
  sent.
- **Sending a scan:** on its review screen, **Upload to the club** is there once the capture coach grades the scan
  **B or better** (the database refuses anything lower too); below that, the screen says to fix what's listed with
  *Capture more* first. It uploads as your handle, one photo at a time, so a dropped connection resumes with
  **Resume upload**; *Remove from club database* deletes your upload again. Photos carry no GPS or camera metadata
  (they come from the canvas); the GPS reading is stored with the scan's details instead.
  Each file must be under the club's 20 MB limit: the club copy of `points3D.txt` keeps only its header (on a big
  scan the depth points outgrow it, and SplatStation triangulates its own; they are in `poses/points.ply`).
- **Which building:** *Find my building* uses GPS to pick from ASU's buildings (outlines from OpenStreetMap, all
  four campuses). It only picks by itself when the fix is good to 40 m and inside one building; indoors GPS is
  often off by 10–50 m, so it offers the nearby buildings to tap instead. Typed names are matched to the same
  list ("Schwada Building" → Schwada Classroom Office Building), so everyone's scans of a building land together.
  Floor and room come from you (the sign by the door).
- **Off limits:** residence halls and housing, health, police and courts, and children's centers can't be picked,
  and the club database refuses scans of them (the list is from OpenStreetMap's building types, and SplatStation's
  Club page can add or remove any building).
- **Points** (decided on SplatStation when the club approves the splat built from your scan): 30 for a scan graded
  A, 20 for B, +1 for every 10 m² of floor it adds to the campus map (up to 30), and a mission's bonus. A new scan
  of a space the map already has as Good earns 5, unless a mission asks for one. A scan the club doesn't approve
  earns nothing, and you see why.
- **Missions:** the club asks for a scan of a space ("Scan the Hayden reading room, +15"), in one kind of light if
  it likes; *Scan here* opens the scan setup with the building, floor and room filled in.
- **Campus map** (Club → *Campus map*): ASU's buildings coloured by how much of their floor area the club's
  approved splats cover (one blue, darker = less done; dark grey = off limits), with you on it when location is
  allowed. Under the map: the buildings *near you*, and the spaces on the map that aren't Good yet. Tap a building
  for its spaces: each has its quality band (or *In review*), where it stands ("On the map, but fair: a new scan
  graded A or B would make it better") and **Scan here**. The list of buildings under the map has the same
  information without the map. The numbers come from SplatStation's Campus page, which publishes them for members
  (counts and sizes only, no names or GPS points); the phone keeps the last copy for places with no signal.
- **Where it goes:** a Supabase project (free plan: about 1 GB of files; a 267-photo scan took 82 MB there and
  a 1,026-photo one 504 MB). A scan's files stay in the cloud after SplatStation imports it: nothing is removed
  by itself. SplatStation's Club page shows how full the storage is, and once a scan is reviewed, **Free cloud
  copy** there deletes its files and keeps its row, so the member keeps their points and the scan stays in
  *My scans*. Scans land in the private `captures` bucket under
  `<building>/<floor-room>/<scan id>/`, with one row per scan. Each phone signs in anonymously and the database
  rules let it add, finish and delete only its own uploads, never see anyone else's, and never set its own points
  or review note.
- **Set up** (once, in the Supabase SQL Editor, each in a *new* query): turn on anonymous sign-ins, run
  [`crowd/supabase-setup.sql`](crowd/supabase-setup.sql), then [`crowd/supabase-beta.sql`](crowd/supabase-beta.sql),
  then [`crowd/supabase-campus.sql`](crowd/supabase-campus.sql) (the Campus map's summary: members read it, only
  SplatStation writes it), [`crowd/supabase-campus-2.sql`](crowd/supabase-campus-2.sql) (each space's floor area
  and the floor counts the club sets; without it phones use typical sizes) and
  [`crowd/supabase-scans-only.sql`](crowd/supabase-scans-only.sql) (full scans only: no new single photos, scans
  graded A or B, the review note members read, and a leaderboard and missions that count approved scans).
  `crowd/supabase-snap-pose.sql` belonged to the retired single photos and isn't needed. Each ends with a one-row
  result saying it was installed; "Success. No rows returned" means an older saved query ran instead. The project
  URL and publishable key are in `app/js/data/crowd.js`; make invite codes on SplatStation's Club page.

## 3. Use the export in your pipeline

```
Building_Room_YYYYMMDD/
  images/0001.jpg …            ← point your splat pipeline here
  splatscout.json              per-photo metrics, flags, poses, capture metadata, scan area ("bounds")
  poses/transforms.json        AR camera poses (Nerfstudio / Instant-NGP, OpenGL convention)
  poses/colmap/sparse/0/       same poses as a COLMAP text model (cameras/images/points3D + rigs/frames)
  poses/parts/<k>/colmap/sparse/0/  a scan in parts: each other part's poses, in its own AR coordinates
  poses/points.ply             coloured AR depth points on confirmed surfaces inside the scan area
  coverage.png, README.txt
```

- **A scan in parts** (tracking was lost and it carried on as a new part): `splatscout.json` lists the `parts`
  (part number, AR coordinate space, segments, photos, where its poses are, its own scan outline) and gives
  every photo its `part` and `segment`. The main part (the most photos) is the one in `transforms.json` and
  `colmap/sparse/0`, and top-level `bounds` is its own outline; each part starts with photos overlapping the one
  before. `phoneLink` is how the phone lined a part up for its coverage map: approximate, not used for poses.
- `alignLog` lists each time the app put its position right: after a loss (`lost`: how far off it was, `took` seconds,
  the photo match), over a jump (`carried`), or a slide (`drift`, with how clearly it showed: `sure`).
  `capture.device.depthRough` is how rough the phone's depth turned out to be: its error in metres at 1 m, growing
  with the square of the distance.

- Keep the `poses/` and `images/` folders together when using `poses/transforms.json`. Its photo paths start
  with `../images/`, relative to the JSON file. The paths in `splatscout.json` start at the capture folder.
- The photos are already sharp, well-spaced keyframes, so skip any "extract frames from video" step. Treat them as a
  single camera (`--ImageReader.single_camera 1` in COLMAP).
- If your pipeline only takes video:
  ```bash
  ffmpeg -framerate 4 -i images/%04d.jpg -c:v libx264 -crf 14 -pix_fmt yuv420p capture.mp4
  ```
- `bounds` in `splatscout.json` is the scan area in the pose coordinates: a floor polygon `[[x, z], …]` at
  `floorY` (y up, metres). Crop your trained splat to it to drop floaters outside the area.
- The AR poses are optional. They are phone tracking (centimetre-level drift), useful to seed or check
  reconstruction of plain-walled rooms where SfM struggles. The COLMAP model loads directly in COLMAP 4.x
  (`model_analyzer`, `point_triangulator`, …).

## SplatStation: turn captures into splats on your PC

SplatStation runs on the PC with the GPU. It collects your captures, and turns the ones you choose into
finished Gaussian splats:

```
SplatScout ZIP  ─┐                        ┌─ COLMAP 4 (GPU SIFT + matching)
phone/360 video ─┼─► inbox / upload / USB ─┤   • cameras solved from the photos (global SfM)
                 │                        │   • a scan's AR poses give size and level, and check every photo's place
                 │                        └─ Brush (trains the splat on the GPU) ─► library/<Building>/<Room>/<date>/scene.ply
```

With a SplatScout 2.0 capture that has a scan area, the finished splat is **cropped to that outline** (plus 0.5 m),
which removes small floaters seen through windows or past the area. Big, faint splats stay wherever they are:
seen only from inside a room, a plain wall can be painted by large blobs metres behind it, and cropping those
away left walls dark and see-through. What the crop removes is kept beside the splat (`scene.outside.ply`).
Turn cropping off on the dashboard (*Crop splats to the scan area*), or change it afterwards in the viewer:
**⬚ Crop** (it says *Crop: on* or *Crop: off* once opened) shows the splat from above with the outline on it, and
says at the top whether the crop is on and how many splats it leaves out. Switch it with **Crop on / Crop off**,
drag the outline's corners or change the margin, then press Apply, whose label says what it will do (*Apply: turn
the crop off*, *Apply the new outline*; *Applied* when nothing has changed). It takes a few seconds, nothing is
trained again, and the camera stays where it was. What's removed is mostly faint specks beyond the walls, so from inside the room a crop can look like
it did nothing: zoom out, or press *Show only what's removed* to see exactly what it took out.

**✨ Clear specks** in the viewer clears the faint dark hairlines and smudges that hang in the air; press it again to put
them back. They come from the phone's exposure drifting between photos: Brush can only make one photo darker than the
next by hanging black sheets of 3–6% opacity in front of the cameras, like tinted glass, and from anywhere else those
are seen edge-on. A splat goes only when it's faint, black and paper-thin (or a thread), at least 20 of COLMAP's sight
lines from photos to the points they saw (10 for a thread) pass through where it is, and none of those points is near
it (`station/lib/specks.mjs`). Nothing is trained again, and what's cleared is kept beside the splat
(`scene.specks.ply`). It needs a scan with AR positions whose job is still on this PC. On the kitchen scan of December
2026 it cleared 2,798 of 1.36 million splats in about 6 s. Compared with 12 of its photos the picture is a little
brighter and its structure the same within 0.3% (contrast and edges, 0.666 against 0.669).

**Start it:** double-click **`start-station.cmd`** (or run `node station/station.mjs`), then open
**http://localhost:8787**. The dashboard shows captures ready to process, the queue, a progress bar for each stage,
live GPU load and VRAM, a library of finished splats, and a 3D viewer.

**You decide what runs.** New captures land in *Ready to process* with their photo count, grade and scan area.
Pick the quality, whether to use the phone's AR positions and whether to crop, then press **Process**. Queued jobs
can be held or moved to the front, and *Pause after the current job* stops the queue. To have everything start by
itself instead, tick *Process new captures by themselves* under Defaults.

**Get captures in, any of these ways:**
- **USB (easiest with your Pixel):** plug the phone in. The SplatScout exports in the phone's *Download* folder are
  listed under *Phone over USB*; tick the ones you want and press **Import** (needs USB debugging on; uses `adb`).
  *Copy new exports from the phone by themselves* under Defaults brings back automatic import.
- **Drag and drop** a ZIP or video onto the dashboard (tick *Start processing as soon as they arrive* to skip the
  Process step).
- **From the phone over Wi-Fi:** open the "From a phone on the same Wi-Fi" address shown on the dashboard and
  upload. Put that address in SplatScout → Settings → *SplatStation address* to get an "Open SplatStation" button
  after each export. Campus Wi-Fi often blocks phone-to-PC traffic; use USB there.
- **Copy files** into `%USERPROFILE%\SplatStation\inbox`.
- **Club scans:** put the Supabase project's secret key in `%USERPROFILE%\SplatStation\crowd.json`
  (`{"url": "https://….supabase.co", "secretKey": "sb_secret_…"}`; it never leaves this PC, and the club tools only
  answer requests from this PC, not from the Wi-Fi). *Club scans* on the dashboard then lists the scans members
  sent, by building. **Import** downloads one into *Ready to process* as a normal SplatScout ZIP filed under the
  shared building name (no points yet: they come with your approval); **Delete** removes it from the club database
  for good, its row too. An approved scan's row is the member's points, so to make room use *Free cloud copy* on
  the Club page instead (next).
- **Review scans & members** (that section's button, or `/club.html`): the **Scans** queue, in tabs: *Splats to
  review*, *Not on this PC yet* (**Import and build**), *Being built*, *Approved* and *Not approved*. Once a scan's
  splat is built, **View the splat** opens it in the viewer and **Place it in the building** opens it among the
  building's other splats (below). **Approve** puts it on the campus map and gives the member their points (the
  button says how many; hover it for why: grade, new floor area, mission); **Don't approve** asks for a reason the
  member reads in the app (people in view, too blurry or patchy, not a public area, a screen or document, the wrong
  place). The splat stays on this PC either way. The page also makes **missions** (scan a space; a bonus when a scan
  of it is approved), **invite codes** (who can join and how many times), pauses, renames or removes members
  (removing deletes everything they sent), and edits the list of off-limits buildings.

  **Cloud storage** (in the page's Overview): how much the members' scans take in the club's cloud storage against
  the free plan's 1 GB or so, counted from the files themselves (each scan's folder is listed once while
  SplatStation runs; *Measure again* lists them afresh). Importing a scan doesn't remove it from the cloud, so the
  storage fills up with scans you've already dealt with. On a scan under *Approved* or *Not approved*, **Free cloud
  copy** deletes its files there and keeps its row: the member keeps their points, their place on the leaderboard
  and the scan in *My scans* (with the reason, if it wasn't approved), and can still remove it themselves. It asks
  first and says what stays: the row, the splat, and this PC's ZIP of the scan, with where it is: the scan archive
  (`C:\splats`, below), which keeps it for good, or else its job's folder while the job is in History (it says so
  when this PC has no ZIP, because then the photos are gone for good). What stops working is *Import again*,
  which then says the cloud copy was freed; to process a freed scan again, drop the archive's ZIP into the inbox. Nothing is ever freed by itself, and a scan that isn't
  reviewed yet can't be freed. *Delete from the club database* is the other thing entirely: the files and the row.
- **Campus map** (dashboard header, or `/campus.html`, this PC only): every ASU building on a map, coloured by
  how much of its floor area is covered, with the GPS points where scans were made. Click a building for its floors
  and spaces (each room or area a scan was tagged with), and a space for its quality, how that number was reached,
  its size, the splats built from it (on the map, or waiting for your review) with a link to the viewer, and what
  would make it better; *Ask members for a scan* turns that into a mission. Above the map: the spaces Good or
  better, the campus floor area covered, buildings started, splats on the map, what's waiting for you, and members.
  Below it, each with a table view: **How good a splat to expect** (the rule of thumb for rooms, hallways and large
  spaces against the photos in a scan, with the club's splats on it), **Buildings by floor area covered**, **Light
  coverage** (scans per building in each kind of light) and **Scans sent per day**, then a sortable table of every
  building and *How the numbers work*.

  A space is on the map once a splat of it is: a member's after you approve it on the Club page, or one made on this
  PC from your own scan. Its quality is its best splat's: measured, or what its scan's grade promised less for photos
  COLMAP couldn't place, a high reprojection error or quick training (the page says which). A building's completion
  is the share of its floor area (footprint from OpenStreetMap × floors) that its spaces cover: each space counts for
  its own floor area, in proportion to how close it is to Good. A space's area is measured when its splat was lined
  up with the phone's AR tracking (so is in metres): from its scan's outline, or else from the floor the splat shows
  where the photos were taken (the walk map's floor reachable from the phone's path, and the furniture it surrounds;
  through an open door it runs on up to 3 m); otherwise it's typical for its size (small room 20 m², room 60, big
  room 120, hallway 150, lobby 400, very large space 1,000), guessed from its name until you pick one on the space's
  panel. Floors come from OpenStreetMap, or 2 until you set them on the building's panel. So one small room in a
  four-floor library is a fraction of a percent, and the building's panel shows each floor's share. Offices and rooms
  the club can't enter count too, so a building whose public spaces are all done still shows well under 100%. Scans
  waiting for your review show on the map and in their space, but count only once approved; **Live** checks for new
  scans every 15 seconds and rings each new point on the map. **Start fresh** counts only what arrives from then on,
  to show a building fill up scan by scan; nothing is deleted, and *Count everything again* switches back. Your
  existing splats are filed under their building by name ("Schwada Building" counts for Schwada Classroom Office
  Building).

  **Publish to members** (top of the page) sends the phones' Campus map a summary: each space's quality and floor
  area, how many splats of it are on the map and how many of its scans wait for review, plus the floor counts you
  set, worked out with the same rules (so the phone and this page agree). No member names, no GPS points, nothing in
  off-limits buildings. It also publishes by itself a few seconds after you review a scan, change a size or a floor
  count, or start fresh, and within a minute of a new scan arriving while SplatStation runs. Needs
  `crowd/supabase-campus.sql` run once in the Supabase SQL editor, and `crowd/supabase-campus-2.sql` for sizes and
  floor counts (until then it publishes without them).

  **Where photos were taken (beta).** Every splat built on this PC knows where each of its photos was taken: its
  COLMAP model holds the camera positions, the way each photo looked and the points it reconstructed. A building's
  panel draws them on its OpenStreetMap footprint, one floor at a time: a dot where each photo was taken with a
  faint cone the way it looked, the scan's outline, and the points (walls show as lines; plain white walls give few,
  so the cameras are the main sign). The parts of a floor without dots are the gaps. Under the plan: how much of
  that floor was photographed (the footprint within 1.5 m of a photo, or inside a scan's outline).

  **Open in 3D** (or `/building.html?code=<building code>`) shows the footprint extruded by the building's floors
  (4 m apart, as many as the Campus page counts), each capture's points in its own colour, a small frustum where
  each photo was taken, and a floor picker; *Photo colours* shows the points as the photos saw them, *Plan* the
  floor from above. A phone's AR session doesn't know which way north is, so each capture is placed on the
  footprint once: its **Place** button opens the plan, where you drag it, turn it (Shift + drag, the turn buttons,
  or `[` and `]`), pick its floor, or **Line up two points**: click a point of the room you can also find on the
  outline (a corner, the end of an outside wall), then where it is on the outline, then the same for a second point.
  Captures lined up with the phone's AR tracking are in metres, so only their turn and position change; a
  COLMAP-only solve also takes its scale from the two points (or type it). Until a capture is placed it is drawn
  dashed at a guess and doesn't count: at its GPS fix (captures from SplatScout 2.4 on), moved inside the outline,
  else spread along the building, turned so its walls run with the building's (which quarter turn is up to you).
  Placements are saved in `campus.json` under `placements`, by library folder. The first time a building is opened,
  SplatStation reads each splat's model from its job folder and keeps what it needs beside the splat
  (`scene.cameras.json` and `scene.points.bin`, up to about 1 MB); it also does that when a job finishes and before
  a job is deleted, so camera positions outlive the job folder. A splat whose job was deleted before this existed
  shows its own points but no cameras (process its ZIP again to get them back). A cropped splat is shown cropped:
  its points, floor plan and lighter splats outside its scan outline (plus the crop's margin), below its floor or
  above its top are left out, big splats too (the crop itself keeps those so plain walls look solid from inside), so
  it doesn't spill into its neighbours. Snapping still uses every point, since what's seen through a doorway is where
  two captures overlap, and turning the crop off in the viewer shows everything again.

  **Reviewing a new splat in place (beta):** `/building.html?code=<building>&review=<library path>` opens the
  building with that splat, and the placed splats nearest it, shown as real splats (lighter copies made once and kept
  beside each splat: `scene.lod-near-<tag>.splat`, up to 800,000 splats, for the one under review, and
  `scene.lod-far-<tag>.splat`, 250,000, for its neighbours; the tag follows the crop, so a new crop makes new ones).
  Move it like a jigsaw piece (Shift + drag in 3D, drag on the plan, arrow keys, the turn
  buttons), then **Snap to neighbours**: it turns, shifts and rises it (never tilts or scales) until its points sit on
  its placed neighbours' where they overlap, a shared doorway or wall (point-to-plane ICP). A box says how well it fits
  (how far apart, over what share of its points), before and after; **Undo** (Ctrl + Z) steps back. **Approve** saves
  where it sits and approves the member's scan, as on the Club page (its points, and the splat on the campus map);
  Reject asks for a reason, which the member reads in the app (`station/web/review.js`).

**Quality presets** (choose on the dashboard; you can re-train any finished job with a different preset):

| Preset | Steps | Training resolution | Use it for |
|---|---|---|---|
| Quick preview | 7,000 | 1280 px | Checking a capture right after you scan it |
| Standard | 30,000 | 1920 px | Normal archive quality |
| High | 50,000 | 2560 px | Showcase scenes, 4K camera-mode captures |

On the RTX 5080, the practice room (309 photos) took **2 min 19 s end to end on Quick**: about 80 s for the camera
solve and 58 s of training. Training time grows roughly with the step count; the dashboard shows a live estimate.

Every preset trains with Brush's opacity regularisation at 10 times its default (`--opac-loss-weight 1e-8`,
`OPACITY_LOSS` in `station/lib/trainer.mjs`). This makes leaner splats of the same quality. It was measured on two
club scans in December 2026:
- **H Wing *Elevator entrance*:** 25.9 dB against 26.0 on its 82 held-back photos (the same, within noise), with
  1.08 million splats instead of 1.45 million, training in 538 s instead of 676 s.
- **Schwada *Snall*:** 2.18 million splats down to 1.52 million, a little closer to its photos.

Smaller splats load faster, and more of them fit on the club site. The setting doesn't clear the haze on plain
ceilings, though: a real low lap during the scan is what helps there.

**Processing again, and jobs that stop part way.** What a night of processing one 1,026-photo scan five times
taught SplatStation:

- **The camera solve is kept.** *Process again* (another preset, a crop, *Measure quality*, or a retry after the
  PC stopped) starts at training when the capture file, *AR positions*, COLMAP and the solve's own code are what
  they were: the solve took 15 of that scan's 31 minutes each time. Tick **Solve cameras again** to redo it.
  Videos are always solved again (their frames are picked afresh). The note is `colmap/solve.json` in the job folder,
  and the model is read back and compared before it's trusted.
- **Photos with a gap in tracking can still train the splat.** For large scans where Station picks pairs
  from AR poses, a photo without a position gets matches to nearby photos in capture order and to the
  closest tracked photos before and after the gap. COLMAP can then place it if the views overlap.
- **The PC stays awake while there's work.** Windows goes to sleep on its idle timer whatever the PC is doing (it
  did, 12 minutes into a job, and the job stood still until someone came back). SplatStation now asks Windows to
  stay awake while a job runs or waits in the queue, and lets go when the queue is empty or SplatStation is
  closed (`station/lib/awake.mjs`). The screen may still turn off.
- **Training progress is Brush's own.** The bar follows the step Brush reports every few hundred steps, with the
  splat count beside it. Only the current run's snapshots count: a job processed again used to show 99% at once,
  from the last run's files, and a run with fewer steps could hand back the old run's bigger splat. When Brush
  goes quiet for three minutes the bar says so; after fifteen the run is ended with an error that says the GPU
  probably stopped responding, rather than sitting at "0 s left" all night. Once a run finishes, only its final
  snapshot is kept in the job folder (the others were up to 3 GB a job). Station checks that Brush wrote a
  new file at the requested final step and that it contains the declared vertices before replacing the library splat.
- **COLMAP's matcher is sent on when it stops by chance.** COLMAP 4.2 now and then ends on one of its own checks
  while verifying a pair (`Check failed: cam_rays1_with_jac.size() >= kMinNumSamples`); the same photos pass the
  next time. The pairs already matched are in its database and aren't matched again, so SplatStation tries up to
  three times and the job carries on.
- **A scan's cameras are solved from its photos, and checked against the phone.** AR tracking is good to a few
  centimetres over a few seconds, but it drifts between laps. Until Dec 2026 a scan's solve started from the AR
  positions and kept some of that drift: it could look perfect on its numbers (all photos placed, half a pixel of
  error) while each lap had its own copy of the room, and the splat showed them all at once, doubled and smeared
  ("Tezt7", Nov 2026). Now COLMAP's global mapper solves the cameras from the photos alone, and the phone is the
  witness (`solveScan` in `station/lib/colmap.mjs`, and `station/lib/solvecheck.mjs`):
  - Before the solve, matches between photos that, by the phone, can't have seen the same thing are left out. The two
    ends of "Lobby" look alike: over half of its matched pairs were false, and with them in, the solve folded the
    room onto itself and came out five times too big.
  - The solve is moved into the phone's coordinates (metres, level floor, the scan outline), and every photo is
    checked. Its matches have to fit within 1.5 px, and it has to be where the photos taken just before or just after
    it put it. Photos that landed in a wrong place are left out of the training.
  - Where the solve and the phone part ways (by over a metre, or 20°), the photos taken around that moment decide. If
    their matches fit together, the phone slid or leapt: matches ruled out on its word go back in, and the solve has
    to fit those too. If they don't, the solve is torn there: the matches are sorted more strictly, and the photos
    solved once more.
  - With fewer than 95% of its photos in place, a scan is also solved starting from the AR positions, as before (the
    better way when the photos don't hold together by themselves: plain walls, gaps in overlap). The solve with more
    photos in place is used.

  On the club's 16 scans of autumn 2026, 98–100% of the photos came out in place, and none needed the AR positions as
  a start. Started from them, it was 34% (Tezt7), 35% (TestfibL), 55% (Left wing low), 73% (Jfbbch), 86% (Shake
  smart), 89% (Lobby) and 90–100% for the rest. The solve took 1 to 7 minutes for up to 630 photos and 13 to 33 for
  980 to 1,400, with two or three running at once on this PC's CPU (alone, H Wing's 979 photos took 9 instead of 13).
  Starting from the AR positions was quicker (up to 5 minutes, and 3 to 14 for the big ones), but a solve that came
  apart then had to be done again from the photos (51 minutes more for "Outside stairs"). The job's messages say what
  was found, and `job.log` has the details ("Solve from the photos").

  It shows in the finished splat. "Lobby", trained both ways on Standard with the same 35 photos held back, scored
  28.6 dB with the new cameras against 26.6 started from the AR positions, with 13% fewer splats (28.7 against 27.2 on
  the 29 of those photos that were in place both ways, and closer to the photo's fine detail in all 29). Started from
  the AR positions, 46 of its 409 photos were out of place, 27 of them in one stretch by up to 64 cm, and the chairs,
  doors and signs there came out doubled or smeared. Of the scans whose cameras had stayed as started from the AR
  positions, it had the largest share of photos out of place: expect less from the others.
- **Old captures made of single club photos** still start from the AR positions. Their solve is held against COLMAP's
  own matches: of the matches between photos taken minutes apart that show the same things, how many became the same
  3-D point (`matchAgreement`). Below 0.3 times the rate for photos taken together, or 0.25 times it for one stretch of
  100 photos, the cameras are solved again from the photos. That solve is used if it places about as many photos and
  agrees with itself (at least 30 far-apart pairs, and a usable comparison with photos taken together).
- **If the PC itself stops** (it has, during training, right after Windows logged an NVIDIA driver error): the job
  shows as *interrupted* when SplatStation next starts, and a retry starts at training. Its `job.log` has a line
  every 15 s with the GPU's load, memory in use, temperature and power draw, so the log shows what the GPU was
  doing just before; the activity log gives the peak when a job finishes. The job list itself (`jobs.json`) is
  written so that a stop mid-write leaves the old list or the new one, never half of one.

**Output:** `%USERPROFILE%\SplatStation\library\<Building>\<Room>\<date>\` contains `scene.ply` (standard 3DGS
format, works in SuperSplat, Postshot, Unity/Unreal plugins and the web viewers), `info.json` (photos, camera-solve
quality, training stats, capture grade, measured quality) and `thumb.jpg`. Click **View** for the built-in viewer,
or **Edit in SuperSplat** to crop and clean floaters. If several jobs for one room arrive in the same minute,
Station numbers their folders (`-2`, `-3`, …). Processing a job again keeps its own folder and share link.
The viewer and walk map read the training model directly. Station only asks COLMAP for a separate text
copy if it cannot read the model for the start view.

**How the splats are drawn.** SplatStation's viewer, the building view and the club site's view page draw splats
with [Spark](https://sparkjs.dev) 2.4, World Labs' splat renderer for three.js, loaded from jsDelivr. Until November
2026 they used gaussian-splats-3d 0.4.7, which drew Brush's splats smeared, doubled and hazy: signs that are sharp in
the photos came out unreadable. Seen from exactly where one of its photos was taken, the H Wing *Elevator entrance*
splat scored about 13 dB with the old renderer (PSNR, as in *Measure quality* below). The first Spark viewer
scored 20–21 dB on those views. Brush's own evaluation covers a different set of views. Spark can draw
view-dependent colour from a `.ply`. The smaller SPZ copies keep a single colour per splat.

Even so, plain walls came out hazy and stained. Training compares pictures 35° high, and Spark, like Brush, flattens
each splat onto the screen, which is close enough inside such a frame. The viewers show 50°, and 70° when you walk.
There a big splat off to one side spreads over the middle as haze, or hits Spark's size limit and leaves a stain. So
the pages now change how Spark draws (`render.js`, December 2026; no splat needs processing again):

- **Each splat faces you.** It lies on a plane across the line of sight, so it covers the same part of the room
  wherever the camera points.
- **Drawn in order half of depth, half of distance.** Brush sorts by depth, but that's only right for a camera
  pointing the way the photo did, and the picture shifts with every turn. Distance stays the same as you turn. Half
  of each scored best on photos kept out of training, and stays calm.
- **Brush's blur, in the photos' pixels:** 0.3 px² on every splat, opacity left alone (classic 3DGS, not the
  anti-aliased kind). Where the view's pixels are coarser than the photos', each splat is also averaged over them.
- **Finer colours than the screen's.** Dozens of faint splats lie over every pixel of a plain wall. Added up in the
  screen's 8 bits, each of them is rounded and the wall comes out mottled. Computers add them up in half floats and
  phones in 10 bits, and the finished picture is copied to the screen. The building map draws straight to the screen.
- Every splat drawn, out to where Brush stops drawing it (3.33 standard deviations), with no level-of-detail
  thinning. A wide one is kept until its centre is well outside the picture (`clipXY` 3): it can still cover part of a
  wall you see.
- The input mesh keeps full-precision positions. On computers the single-scan viewers also keep extended precision in
  Spark's intermediate buffers. The building map saves memory here as it draws several scans.

Touch-first devices and devices reporting at most 4 GB of memory get the 10-bit picture and the compact buffers; the
rest is the same everywhere. For a computer that struggles, add `&render=fast` to a viewer link: compact buffers, drawn
straight to the screen. `&render=quality` gives a phone what computers get. The shared page's Full detail button
independently controls which copy it downloads.

Two of these change a line of Spark's own shaders, so the pages stay on Spark 2.4.0. If those lines aren't there, they
fall back to Spark's own shapes, or to sorting by distance, and say so in the browser's console: look at a splat before
moving to another Spark. Self-checks keep the two `render.js` files and the three pages in sync.

Measured on six scans: 60 photos, each compared with what the viewer shows from the same place, straight ahead and
turned up to 45° away (300 walking views, 240 orbit views). The score is PSNR in dB over the part of the view the photo
covers, after matching each colour's overall brightness, because the phone's exposure drifts from photo to photo.
*Before* is the viewer of November 2026. 466 of the 540 views score higher, and 520 are closer in structure (local
contrast and edges).

| Scan | Photos | Walking, before | Walking, now | Orbit, before | Orbit, now |
|---|---|---:|---:|---:|---:|
| H Wing, Elevator entrance | kept out of training | 24.30 | 25.64 | 24.51 | 25.58 |
| Next to stair exit | kept out of training | 25.57 | 26.64 | 25.70 | 26.41 |
| C42 | trained on | 24.20 | 25.76 | 24.74 | 25.88 |
| Fancy room | trained on | 26.67 | 28.62 | 27.35 | 28.54 |
| Shake smart | trained on | 26.40 | 27.36 | 26.60 | 27.20 |
| Tezt7 | trained on | 25.39 | 28.80 | 26.35 | 28.43 |
| All | | 25.42 | 27.14 | 25.88 | 27.01 |

Copying Brush's flattening and order exactly isn't better. On the photos kept out of training, walking, it scores 27.6 dB
straight ahead (26.4 facing the viewer) but 25.2 once the view turns (26.9). Tests against photos in their own narrow
frame, or against photos trained on, miss this.

Speed: on an RTX 5080 at 3840 × 1960 a frame takes about 7 ms (5 before). On the small AMD graphics in this PC's
processor, walking in the H Wing scan went from about 15 to 20 frames a second standing still, and from 13 to 15 while
turning. The Pixel hasn't been timed yet.

The SPZ writer also reduces rotation rounding errors by flipping pairs of local axes before compression.
That preserves each ellipsoid and keeps the quaternion component omitted by SPZ safely away from zero.
This affects future exports. Existing shared files benefit from the viewer changes when the site is deployed.

No renderer can add detail the photos never had. The phone's AR camera frames are 1920 × 860, so from 2–4 m a pixel
covers 2–3 mm of wall, and small print isn't legible even in the photos. For a sign that matters, use **Close-up** in
SplatScout (see "Capture"): photos from about 60 cm, from three sides. Their export lists them (`closeups` in
`splatscout.json`, and `closeup` on each of their photos). SplatStation matches each close-up photo with the photos
that saw the same spot from farther away (up to 15, nearest first), as well as with its own neighbours, so the sharp
detail lines up with the rest of the scan instead of floating beside it (`posePairs` in `station/lib/colmap.mjs`).

**The scan archive (`C:\splats`): every capture, kept to back up.** Every ZIP or video SplatStation receives,
however it came (USB, drag and drop, Wi-Fi, the inbox, a club import), is also kept in `C:\splats\<Building>\`
under its own name (`Unsorted` when it has no building), and SplatStation never deletes anything there: deleting a
job from History, processing it again or freeing a club scan's cloud copy leaves it as it is. On the jobs' own
drive it's a hard link to the job's file, so it takes no extra room while the job is there, and once the job is
deleted it's what's left. On another drive it's a copy, checked byte for byte before it counts. A different
capture with the same name goes in beside it, with `_2` on the end. Captures received before the archive existed
go in when SplatStation starts (the 13 on this PC, about 2 GB, when it was added). The dashboard's *Scans kept* line
gives the folder, how many captures it holds and their size; the Club page's *Free cloud copy* names the archive's
copy as this PC's copy of the scan. Back the folder up and the photos are safe whatever happens to this PC or the
club's cloud: copy it to Google Drive now and then, or have Google Drive for desktop keep it in step (in its
preferences, add `C:\splats` as a folder from this computer, synced with Google Drive). A synced folder can follow
deletions too, so remove nothing from `C:\splats` that isn't kept somewhere else. `archiveDir` in
`station.config.json` moves it; a SplatStation started on another work folder (`--dir=`) keeps its own inside that
folder (`station/lib/archive.mjs`).

**Share a splat (a link anyone can open).** In the viewer, **⤴ Share** puts a finished splat on the club's GitHub
Pages site: `https://regentscroll909.github.io/splatscout/view.html?s=<name>` opens it in any browser, phones
included, and `splats.html` lists everything shared. Give it a title and, if you like, a credit, then **Publish**.
SplatStation makes a lighter copy in `app/splats/<name>/` (up to 2.6 million splats, as an SPZ file of about 40 MB,
never over 50; for a splat of over a million splats, an 800,000-splat copy that phones load first, about 13 MB; its
thumbnail; its walk map, `walk.json`, a few kB; `splat.json` with the title and start view), lists it in
`app/splats/index.json`, commits just those files and pushes `main`; GitHub puts it live a minute or two later. The
copy keeps the splats that look biggest from where the photos were taken (from the cameras kept beside the splat, or
the job's), not the biggest ones: those are mostly blurry background, and with the biggest 1.3 million, Outside
stairs lost the lettering on its sign and bins. SPZ is Niantic's compressed format, which Spark reads: about 16 bytes
a splat against `.splat`'s 32, so twice as many fit (`station/lib/splatlod.mjs`). Splats shared before December 2026
stay `.splat` copies of the biggest splats until they're updated; the site reads both.
**Update** replaces the copy under the same link (after a new crop, say, or after the scan is processed again, which
keeps its link); **Unpublish** takes it off the site. On the
site, **🚶 Walk** works as it does in SplatStation's viewer: W A S D and the mouse, or on a phone the left thumb to
walk and the right to look; jump, ghost mode (G), barriers on the scan outline (B or 🚧) and the map you can tap to go somewhere. It's the same walk map and
the same code (`app/js/walk.js` is a copy of `station/web/walk.js`; the self-checks keep the two identical). The panel says how much the site
holds. GitHub's limits set the sizes: a file can't be over 100 MB (50 MB draws a warning) and a Pages site can be 1 GB,
so SplatStation keeps the shared splats under 800 MB, about 15 big ones. Everything pushed stays in the repository's
history even after it's unpublished (and the repository is public), so share the splats worth sharing, and check
first that they show no people, screens or papers. It won't push anything but the splat: it refuses while `main`
has other commits not on GitHub, or GitHub has commits this PC doesn't, or the folder isn't on `main`
(`station/lib/publish.mjs`). It pushes with this PC's git and its saved GitHub sign-in, running the git in
`C:\Program Files\Git` when the PATH SplatStation was started with has none: on the club PC, programs started from
the desktop get a PATH without Git's folder, and the first try said "git isn't installed". Shared copies have no view-dependent colour (one colour per splat: SPZ could hold
it, but all of it would take a 2.6 million-splat copy past GitHub's 50 MB warning), so shiny surfaces look a little
flatter than in SplatStation's viewer. The viewer page (`app/view.html`) draws
with Spark as SplatStation's viewer does (see "How the splats are drawn"); the app's offline cache leaves the splats
out. The page downloads the splat itself and hands Spark the bytes. It counts the percentage against the size in
`splat.json`, because GitHub Pages sends `.splat` files gzipped with the compressed size as their length, and it
checks that the file came whole (an SPZ copy is exactly that size, a `.splat` one a whole number of 32-byte splats). (The renderer before Spark sized its buffer from that length and failed on the first
shared splat with "Could not load file".)

**Measure quality (optional).** Everything else said about a splat's quality is a guess from its photos and its
camera solve. For a real number, tick *Measure quality (hold back every 12th photo)* under Defaults, or *Measure
quality* on a capture's card before pressing Process. Brush then keeps every 12th photo out of training, and when
training ends it renders the splat from exactly where each of those photos was taken and compares the two:
**PSNR** (in dB: how far the pixels are off) and **SSIM** (up to 1: whether edges and texture line up), averaged
over the held-back photos. Both show on the job's History card and its Library tile, are saved in `info.json` as
`training.eval` (`{"psnr": 21.7, "ssim": 0.7469, "views": 20, "step": 7000, "every": 12}`), and the Campus map
uses them in place of its estimate. The cost is that the splat trains on about 8% fewer photos (measuring takes
only seconds), so it's off by default: turn it on to compare captures or presets, or re-process a finished capture
with it ticked. SplatStation asks Brush to log (`RUST_LOG=error,brush_cli=info`) and reads the score from its
`Eval iter …: PSNR …, ssim …` line, which also lands in the job's `job.log`.

How to read the numbers, from the club's own captures, each trained on Quick and on Standard with every 12th
photo held back (on the RTX 5080, November 2026). *Score* is what the Campus map makes of the PSNR; *estimate
before* is what it said with no measurement:

| Capture | Photos (held back) | Scan grade | Estimate before | Quick: PSNR · SSIM → score | Standard: PSNR · SSIM → score |
|---|---|---|---|---|---|
| Hayden Library · TestfibL | 481 (41) | B | 80 Good | 27.4 dB · 0.880 → 82 Good | 28.7 dB · 0.886 → 88 Good |
| Schwada · Snall | 1052 (88) | A | 99 Excellent | 26.7 dB · 0.926 → 78 Good | 27.8 dB · 0.926 → 84 Good |
| Schwada · Jfbbch | 413 (35) | A | 88 Good | 25.0 dB · 0.949 → 67 Fair | 27.3 dB · 0.960 → 81 Good |
| Memorial Union · Lobby | 412 (35) | B | 85 Good | 24.7 dB · 0.880 → 64 Fair | 26.5 dB · 0.908 → 78 Good |
| Memorial Union · Ggg | 537 (45) | A | 88 Good | 23.8 dB · 0.902 → 56 Fair | 26.5 dB · 0.924 → 77 Good |
| Schwada · Dd | 233 (20) | C | 64 Fair | 21.8 dB · 0.752 → 40 Rough | 22.9 dB · 0.771 → 49 Rough |

Next to the held-back photos, the splats' renders of them look like this: at 28.7 dB (TestfibL) the two are hard
to tell apart; at 26.5–27.8 dB (Ggg, Lobby, Snall, Jfbbch) walls, furniture and signs are solid and only a little
soft, with some haze or blotches on plain white walls and a blurred TV whose picture changed between photos; at
22.9 dB (Dd) some views are clean, but the glass doors and the perforated stair panels smear and ghost. So the map
scores PSNR in straight lines between these stops: under 20 dB *Not enough yet*, 20 *Rough*, 23 *Fair*, 26
*Good*, 29 *Excellent* (`PSNR_STOPS` in `app/js/core/campusmodel.js`). Photos COLMAP couldn't place still count
against a measured splat. Without a measurement, the map's estimates for five of these six ran 7–15 points high.

What a measurement can't see: it scores the views the phone saw (each held-back photo sits between ones the splat
trained on), not places nobody photographed, so a scan that missed a corner can still score well. Plain walls
score higher than busy shelves (white haze on a white wall costs little), and anything that changed between
photos (a TV, people walking through, the phone's exposure) pulls it down. Quick preview scores 1–3 dB below
Standard on the same photos, so a Quick splat often lands a band lower: the measurement sees that it's softer.

**Walk through it.** In the viewer, press **🚶 Walk** to explore the splat in first person, at the height the phone
was held. Use W A S D (or ↑ ↓, with ← → to turn), click the scene and move the mouse to look around, hold Shift to
hurry, Space to jump, press G for ghost mode (fly through walls; G again lands you on the floor) and M to hide the
mini-map; click the mini-map to go somewhere. Press B (or **🚧 Barriers**) to see where the scan area ends: a low,
see-through orange wall on its outline, the one the splat is cropped to (the cyan line in **⬚ Crop**; it stands on
the outline itself, inside the crop's margin), so you can tell the scanned part from what the splat shows beyond it.
Walking stops there too. A capture merged from several phones gets one wall round all their outlines together; a
splat without an outline (from a video, say) gets it along the edge of the floor your body can reach instead. B
again hides it; the viewer remembers which you chose.
On a phone or tablet the left thumb walks, the right thumb looks and the ⤒ button jumps. Walls,
furniture and the edge of the scanned floor stop you, and you slide along them instead of sticking. SplatStation
works this out from the splat itself: it finds the floor below where the phone went, treats solid splats between
knee and head height as walls and furniture, and keeps you where it saw floor and inside the scan area. Plain
white walls are often too faint to block on their own, but the scanned floor stops at them, so they hold you in
too. The map is saved next to the splat (`scene.walk.json`) the first time it's needed. Splats from a video have
no real-world size, so their walking height assumes the phone was held 1.5 m up. If you remove a job from
History, Station can rebuild the walk map from the camera path saved beside the splat in `scene.cameras.json`.

**360° video: the quickest capture.** A 360 camera (Insta360, Ricoh Theta, GoPro Max and the like) films every
direction at once, so one slow walk through a room or down a hallway, a minute or two, can stand in for a guided
SplatScout session. Export the clip from the camera's app as an ordinary 360° MP4 (equirectangular; the raw
`.insv`/`.360` files aren't read) and drop it in like any video. SplatStation recognises it by its 2:1 frame or its
360 tag, takes the sharpest frame from every half second (up to 160), and cuts each one into eight normal views
around the horizon plus one straight up. None looks down, where you are. COLMAP then solves each frame's nine
views together as one camera rig, and Brush trains on them like photos. To film:
- Hold the camera on a stick above your head, so you're out of the side views.
- Walk slowly and steadily, and keep the horizon level (FlowState or horizon lock on).
- Walk a loop, or go there and back on the other side, so each wall is seen from several places.
- Keep people out of the shot as far as you can.

The catches, compared with SplatScout photos: each view has less detail (a 5.7K camera gives 1440-pixel views and
an 8K one 1920), and there are no AR positions, so there's no scan-area crop and the splat's size is a guess. Walk
mode assumes the camera was held 1.9 m up. Not yet tried with real 360 footage; see below.

**Merge captures from several phones.** Tick **Merge** on two or more captures of the same place (other
phones, other days, an iPhone in camera mode, a phone video) and press **Merge N into one splat**. Each keeps
its own lens; COLMAP matches photos within each capture and across them, solves everything together, and puts
the result in the AR coordinates of the capture with the most AR positions. So the splat has real size and a
level floor, every phone's scan area is used for cropping (moved into those coordinates), and walk mode works.
The original captures stay as they are. 360° videos can't be merged yet.

**Scans in parts (2.7).** A scan whose tracking was lost on the phone arrives in parts, each in its own AR
coordinates. The part with the most photos sets the coordinates (metres, level floor), as one capture would.
COLMAP matches photos within each part and across them (every photo against every other where one part ends and
the next begins, when the scan is too big to match everything), and solves the cameras of all parts together from the
photos. If that falls short, it starts from the AR positions and joins the parts one by one: once a few of another
part's photos are placed, they say where the whole part sits, so all its photos go in where its own AR poses put
them, plain walls included; a photo COLMAP had matched to a look-alike spot far from there goes back to its AR pose.
Rounds of registration and triangulation place the rest, then one adjustment refines it all. The crop uses the main
part's outline, and any outline marked in another part is moved in by where that part's photos ended up. The job
log says how much of each part was joined.

**What it needs:** an NVIDIA GPU, plus the following, all found automatically. Paths can be changed in
`%USERPROFILE%\SplatStation\station.config.json`.
- COLMAP 4.x with CUDA (`C:\Tools\COLMAP`).
- Brush v0.3 (`C:\Tools\Brush\brush_app.exe`, from github.com/ArthurBrussee/brush releases).
- ffmpeg (video and 360° video input only).
- adb (USB import only).
- Git for Windows (sharing splats only; `C:\Program Files\Git`, found there even when it's missing from PATH).

## 4. What was tested, and what still needs your Pixel

Tested on this PC:
- **Core checks** run with `npm run check`. When FFmpeg and FFprobe are available, the checks also cover
  video with gaps between frames. The main suite covers sensor/screen orientation maths, projection, angular
  velocity, sharpness and texture detection, image-motion tracking, coverage counting, free-space carving of
  depth noise, the flying-pixel depth filter, scan bounds, guide paths and pass completion, never sending you
  backwards, completing and skipping spots, re-alignment (any heading, rejecting look-alike rooms and plain
  walls, drift), hallway re-alignment (depth alone can't place you along it, the photos can), hallway paths
  kept off the walls when the outline is drawn around the door recesses, the gap pass (spots you can reach at
  the height you hold the phone, a skipped spot never coming back, everywhere you've walked counting as
  reachable), lined-up sessions sharing one map, photos while walking, coaching priority/hysteresis (slower
  turns at plain walls, slipping tracking first), losing tracking (jumps, losses with ARCore back at its
  last position, only a ceiling, a floor or a plain hallway in view, a phone held still, slides, depth as rough as a
  phone's, everything in view far away, the back of a cupboard next to its front, two sides of a room that look the
  same, a height that was only a guess, the search for the place taking no more than its share of a frame, and a whole
  capture session through a loss at the ceiling), scans in parts
  (a view that fits nowhere starts a new part by itself and the earlier map is found in the background; a slow
  sweep gathers views; a recorded scan with a simulated loss exports two parts, and SplatStation's pairs, part fit,
  look-alike rejection and outline move put them back together), plain-wall warnings and angled views of long walls, scoring, COLMAP/transforms export, ZIP validity,
  splat cropping (big background splats kept, a crop changed and undone without losing anything), and walk mode (floor, walls, a plain wall of big flat splats, a table, a doorway, floor holes,
  floaters, sliding along walls, barriers on the scan outline or where walking stops, an upside-down splat of unknown size, COLMAP text and
  binary camera files), and the
  360° camera rig (each cut view turned the way ffmpeg cuts it), and merging phones (pairs within and across
  captures; each phone's scan area moved into the main phone's coordinates), and the club (GPS picking a
  building only when sure, typed names matched to the ASU list, housing and health off limits; joining with an
  invite code; leaving deleting everything; a scan graded C or a single photo refused; scan uploads resuming
  without sending anything twice; SplatStation importing a scan without awarding points; the review list with what
  approving each splat would earn (grade, new floor area, a mission's bonus), approving once only, turning one
  down with a reason the member reads, members, invites, missions, and refusing requests from the Wi-Fi), and room
  in the club's cloud storage (how much the scans take there, counted from the files, sub-folders and more than
  one page of them, a scan still being sent included; freeing a reviewed scan's cloud copy with its row, points,
  leaderboard place and My scans left as they were, and never before its review; *Import again* then saying why;
  this PC's ZIP of a scan told from a look-alike; the member still able to remove the scan), and the
  campus view (quality from scans and finished builds; approved and your own splats on the map, members' scans and
  splats waiting for review shown but not counted; floor area covered, floor by floor, with sizes guessed, set or
  measured from a scan; a fresh start and back; scans, splats and queued captures of one room joined into one
  space; campus totals, map points and daily activity), and the phone's campus map (the published summary leaving
  out names, GPS and off-limits buildings; never publishing when the database couldn't be read; members only;
  building completion on the phone equal to the Campus page's, with or without supabase-campus-2.sql; stale rows
  removed on the next publish; the last copy kept offline), and COLMAP starting from AR poses for some photos
  only (a capture's photos numbered as COLMAP numbers the files, the AR model renumbered to COLMAP's database; the
  floor area measured on a walk map, a stray camera kilometres off changing nothing), and jobs that finish
  (training progress read from Brush's own lines, a job processed again showing and returning its own run and not
  the last run's snapshots, a silent run said and ended, COLMAP's matcher sent on after it stops by chance, the
  camera solve kept for the next run of the same capture and settings only, a job list that survives a stop
  mid-write, and the PC held awake while there's work), a scan's cameras solved from its photos and held against the
  phone (made-up hallway, stand-in for COLMAP: look-alike spots, a phone that slid or leapt, a torn or folded solve,
  the AR positions as the other way), an AR-pose solve whose laps, or one stretch of photos, came apart found from
  COLMAP's own matches, sharing a splat (an SPZ copy of the splats that look biggest from the
  nearest photo, committed alone and pushed, by the git in its install folder when PATH has none; refused when it
  would push other work or GitHub has moved on), and the scan archive (every capture kept by building, as a hard link
  or a checked copy, outliving its job, and named on the Club page as this PC's copy of the scan). The club checks
  run against an in-memory stand-in for Supabase
  (`tools/fake-supabase.mjs`; `tools/fake-supabase-server.mjs` serves it so the phone app and SplatStation can be
  tried together; `--demo` fills it with made-up members and scans to try the Campus and Club pages). The database rules themselves are tested on a real Postgres with `tools/sql-test.mjs`
  (needs `npm install --no-save @electric-sql/pglite`): who can add what, that points only come from
  SplatStation, members-only views, bans, leaving, the campus summary (members read it, strangers and the bare
  public key see nothing, only the secret key writes it), and scans only (no new single photos, scans graded A or
  B, points and missions from approved scans, the review note).
- **The overhead and low laps (2.8.1)**, from a real scan that graded 100 and made a soft, smeared splat (Memorial
  Union, "Left wing low", 629 photos). Its photos: eye-level lap 130 at 1.57 m tilted down 11°; "overhead" lap
  24 in 18 s at 1.70 m tilted down 16° (it ended at once: the eye-level photos counted for it); "low" lap 475 in
  8 minutes at 1.44 m tilted up 14°, round and round, the last of them aimed at the floor. The guide only counted
  low-lap photos under 1.35 m, its height reminder sat behind the guide's own message so it never showed, and at the
  end of the path it sent the scanner back to each missed spot in turn, skipping each after 15 s. The cross-the-room
  pass was never reached. Every club scan with a scan area, replayed through the new rule, was photographed from
  1.25–1.80 m only: none ever did a real overhead or low lap, though the old rule gave the overhead lap 44–91%.
  Tried in the practice room: on the low lap with the phone raised to 1.4 m the arrow reads *Lower the phone to
  waist height · 1.4 m now* and no photos are taken; lowered, the path cue comes back and photos resume. Also in
  the self-checks (the real scan's heights and tilts, a whole lap at the wrong height ending as partly done, a minute
  of going back for missed spots, the grade). Not tried: a real Pixel on the new laps. The same splat, viewed from
  where one of its photos was taken, was sharp nearby and broken past the outline: the crop. In an open concourse
  the crop removes most of what you see; *Crop* → off in the viewer shows it (see "Cropping").
- **Jobs that finish** (after 2.7.1), found in the job log, the job list and Windows' event log of the night a
  1,026-photo scan was processed five times: one run ended on COLMAP's matcher check, the last one's bar read
  "step ~49,750 / 50,000 · ~0 s left" while Brush was at step 9,601 (an earlier run's snapshots were still in
  the folder), the PC slept for four minutes in the middle of one (*Sleep Reason: System Idle*), and two ended
  with the whole PC stopping during training, once right after an `nvlddmkm` error. Each run solved the cameras
  again, about 15 minutes.
  Tried on a scratch SplatStation with a real capture (the 34-photo practice room, Quick): processed, it took
  1 min 10 s; processed again, it said it was using the last run's solve and started at training; with *Solve
  cameras again* ticked it solved from scratch; stopped mid-training and started again, it showed the job as
  interrupted with a note that its solve was kept, and the retry started at training with the bar at 0% although
  the earlier run's finished snapshot was still in the folder (the old code read 99% there). Afterwards the folder
  held only the finished snapshot. Brush's real log of the big scan, replayed through the progress code, gave
  1 min 17 s left with 1 min 22 s really to go, and flagged the run whose GPU stopped three minutes after its
  last line. COLMAP's matcher run again over an already matched database (267 photos) took 0.3 s instead of
  72 s, which is why a retry carries on rather than starting over. The stay-awake request shows in Windows' own
  power state while a job runs and is gone when SplatStation stops. Not tried: a GPU that really stops under
  the new code (the stall is simulated in the checks), and a retry of the 1,026-photo scan itself.
- **The guide loop (2.3)**, with a simulated person following every pass of the Practice hallway and room
  (walking, turning, taking the photos the app asks for, pressing Skip when it offers). Before: the last pass
  never ended (in the hallway, still going after 15 minutes with 83 turn reversals and 96 trips back), and since
  2.2 it could even crash on reaching that pass, leaving the guide silent. In some runs it also gave up at once
  with the room 54–75% covered, because a gap in the depth map cut the user's spot off from the rest of the
  floor. After: 40–110 s in the room, 3–3½ minutes in the hallway, both ending at 93%, over 7 runs each.
- **Measured quality (2.6)**: the Schwada "Dd" capture processed end to end with *Measure quality* on (PSNR
  21.7 dB and SSIM 0.747 on its 20 held-back photos, saved in `info.json` and shown on the History card, the
  Library tile and the Campus map), then six of the club's captures trained on Quick and Standard with every 12th
  photo held back. The renders of the held-back views were checked by eye against the photos to set the PSNR
  thresholds: see the table under *Measure quality*. Brush prints nothing to a pipe unless `RUST_LOG` is set.
- **Track position on SplatStation** (single photos are retired since; the COLMAP side, several AR sessions solved
  into one model in metres, stays for joining a scan's parts), with the real Schwada "Dd" scan's 233 photos
  (860×1920) made into club photos: 120 from one AR session (their real AR poses), 80 from a second session in other coordinates (turned 70°
  and moved 6 m) and 33 ordinary photos (smaller, no pose), built by *Build a capture*'s code and processed by the
  usual pipeline (Quick, *Measure quality* on). The AR-pose solve placed 232 of 233 photos at 0.41 px and in
  metres (distances between photos 0.98 of the AR tracking's), the second session's photos a median 10 cm and the
  ordinary ones 9 cm from where AR tracking had them, and the walk map measured 32 m² of floor. The job took 427 s
  against 542 s for the same photos without usable poses (COLMAP's own solve, then lined up with the AR coordinates).
  The splat's held-back PSNR was 20.7–22.4 dB over four runs against 23.1 dB for the one run without poses: here the
  poses bought metres and speed, not a sharper splat, so real club rooms with *Measure quality* on should decide.
  It took four fixes, each now in the self-checks: COLMAP 4.2 refuses a pose model numbered other than its database,
  or with another kind of camera; `image_registrator` never triangulates, so one pass placed only 207 photos; each
  of the second session's photos started from COLMAP's default lens guess (2,304 px for 1,374) and one settled 9 m
  off; and adjusting one outing's poses freely let a weakly linked stretch slide (18 photos over a metre in one run).
- **Building view (beta)** on Schwada Classroom Office Building's four splats: Snall's model (1,052 photos and
  420,640 points) read from COLMAP's binary files in a quarter of a second and thinned to 54,554 points, its photo
  positions identical to COLMAP's own text export; all four read in 0.6 s the first time and 20 ms after that; drawn
  in 3D on the footprint and on the floor plans; one placed by dragging and by lining up two points, saved and read
  back. The guesses turned Snall's and Dd's walls square to the building's. "Hehd dueh" lost its job folder before
  this existed, so it shows the splat's own points and no cameras. The self-checks cover the model reader (text and
  binary, two lenses, a photo's 1,500 2-D points skipped), thinning, the placement maths (never mirrored, two pairs
  fit exactly, the scale kept for AR captures, guesses inside the outline, floors, how much of a floor was
  photographed) and the whole building view on a made-up library, cameras outliving their job folder.
- **Cropping** on the Schwada "Snall" splat (2.2 million splats), whose plain white walls came out dark and
  see-through. The walls sat right on the outline and the crop removed only 0.1% of the solid splats at wall
  height, but cropping at 0.5, 1 or 2 m all left them dark: 73,000 large faint splats 7–28 m away outweighed
  everything inside the room about 300 to 1 and were painting the walls. Keeping splats 25 cm and bigger
  brought the walls back, bright and sharp, still cropping 84,000 small ones. Re-cropping took about 2 s; keep
  everything, a moved corner with a 1 m margin and back to the phone's outline gave exactly the first result.
- **Merging (2.3)** on the real Ggg capture split into pretend phones (odd photos with AR; even photos
  either with AR in a frame turned 70° and moved 6 m, or with no AR like an iPhone in camera mode). Both merges
  placed 535–536 of 537 photos at 0.8 px error in about 5 minutes on Quick. The camera-mode photos landed a
  median 8.5 cm (90% within 13 cm) from the AR positions they really had, about the AR session's own drift over
  the hallway; the other phone's scan outline landed within 1 mm of the first one's, with the same floor height.
- **360° video** on a rendered 62-second walk down the Practice hallway and back (1600×800, camera 1.9 m up):
  125 frames picked, cut into 1,125 views in 3 s; COLMAP placed all 1,125 as a 9-view rig at 0.76 px error; the
  Quick splat trained in 39 s, 3 min 10 s end to end. In the viewer it's an upright, recognisable hallway, and
  walk mode found the floor 1.9 m down with walls and door recesses in place. This run also exposed two problems,
  both fixed: Brush 0.3 can't load JPEGs under 16 KB (plain cut views can be that small, so they're padded), and
  walk mode's floor finder used to count splats, so a band of detailed posters outweighed a plain floor (it now
  weighs level surface area). Not yet tried with real 360 footage, which will be noisier, with people and
  exposure changes.
- **Walk mode** on three real hallway splats from the library (Memorial Union lobby and Ggg, Hayden Library):
  the maps built in 0.1–0.3 s; walking straight out from the start in 36 directions never left the scanned
  floor; following the phone's own path got blocked on 7 of 411 legs in the lobby (where the phone was held
  out close to a wall) and on none in the other two. In the viewer: walking, mouse and touch look, the touch
  stick, ghost mode and landing, jumping from the mini-map, and back to orbiting. Only checked at a few frames
  per second in a preview window, not yet at full speed on the RTX 5080.
- **Spark in place of gaussian-splats-3d** (Nov 2026), on the H Wing *Elevator entrance* splat (1.45 million
  splats). Each renderer drew the splat from exactly where two of its photos were taken (photo 0049 was held back
  from training, 0050 was not), and the result was compared with each photo:

  | Renderer | Whole view | Signs |
  |---|---|---|
  | gaussian-splats-3d | 12.6–12.7 dB | 13.2–13.4 dB |
  | Spark | 19.8–21.1 dB | 21.4–23.4 dB |
  | A plain CPU renderer drawing it as Brush does | | 25.6 dB on 0050 |

  Spark's detail (gradient energy) is 88–98% of the photos'; gaussian-splats-3d's was 21–49%. The 343 MB `.ply`
  loads in about 2 s from the PC.

  Then, in the browser, on a scratch SplatStation:
  - SplatStation's viewer: orbit, Flip up and Start view (neither loads the splat again), walk mode, cropping on
    (it re-crops, reloads where you are and goes back to walking), and "Show only what's removed".
  - The building view in review mode: the splat loads, turns with its capture and hides with *Splats*.
  - The club site's page, served gzipped the way GitHub Pages serves it: the full copy and the phones' copy, and
    walk mode.

  Not yet tried: a phone, the real SplatStation, or the live site.
- **Losing tracking (Dec 2026)**: the app's own capture code in a simulated room and hallway, with a simulated person
  who follows the guide, and depth about as rough as I'd expect from a phone (2 cm off at 2 m, 8 cm at 4 m, in
  patches). 50 scans of 75–95 seconds, each with one piece of trouble after about 40: tracking gone for 3 seconds
  (standing still or moving on, with ARCore's coordinates kept, shifted, or back at its last position), gone for 7
  seconds while walking or turning away, a jump, several jumps in a row, or a loss while looking at the ceiling. The
  version before started a new part in 47 of them and left the map off the screen for 29 seconds (median; 40 at most).
  Now none of them starts a new part, the map stays on the screen throughout, and photos carry on after 2 seconds
  (median; 15 at most). At the end the map sits a median 2 cm off, 19 cm at most.
  - Ten real scans: tracking lost at 251 moments, each with three ways ARCore can come back (coordinates kept,
    shifted by about 40 cm and 8°, or back at its last position). The view afterwards is photos taken later in that
    scan; the depth comes from the solved scan's points, so it has more gaps than a phone's. Of these 753 losses the
    version before carried on by itself after 115, 12 of them in a wrong place (up to 2.6 m off). Now it's 524, none in
    a wrong place: a median 2.5 cm off, 20 cm at most. The rest start a new part. With 906 losses at other moments, 664
    carried on, 3 of them 30–48 cm and 7–8° off.
  - 704 single losses in the simulation, the phone held almost still afterwards at a random spot: when the app carried
    on, it was never more than 17 cm off. Of 384 with the phone pointing at the floor or ceiling, it carried on once, at
    the right place. Of 576 harder ones, up to 3 m on and turned right round, it found the place in 406: a median 2 cm
    off, 36 cm at most.
  - Slides within a second (22–31 cm): 88 of 96 were put right, to within 18 cm; 8 were still 22–75 cm off after 16
    seconds. A slow one (20 cm over 12 seconds) mostly stays: 15 of 32 were still 17–28 cm off.
  - A slow phone (the simulation slowed down 3 and 6 times, plus 8 ms of other work per frame; 12 losses each): a look for
    the place used to stop the picture for up to 0.9 and 1.9 seconds, 41 % and 77 % of the time until photos carried on.
    That work is now cut into pieces of a millisecond or so and gets 20 ms of a frame, 36 where frames come late anyway:
    while the app looks, the picture never stops for more than 0.09 seconds. The first photo comes after 5.5 and 8.3
    seconds, not 3 and 7.
  - A height that was only a guess (the place was found with no floor in view), in the room, in the hallway and next to a
    table that wasn't scanned: of 576 wrong ones, the version before put 162 right and now it's 527, a median 1.6 seconds
    after the floor comes into view. Of 576 right ones it moved one, by 1.1 m; now none. In the ten real scans, with the
    height put 50 cm wrong on purpose, 38 of 42 were put right where the floor came into view (30 before), and 70 of 174
    where it didn't (71 before).
  - 24 scans without any trouble: nothing was "corrected". With depth three times that rough, 1 of 12 was, by 19 cm.
  - In the Practice room, in a real browser: lost at the ceiling, it asks to tilt down, shows the last photos and carries
    on within 2 cm; lined up by *Show me on the map* after a new part, the two parts come out within 7 cm.

  The first version did all of this with exact depth and failed with rough depth, so the checks now use both.
  Not yet tried: the Pixel (see below).
- **Close-ups (2.9)** in the Practice room with its autopilot, using the 3-D view in a preview window at about
  1.5 frames a second. A checkered poster 1.3 m away was marked. The guide sent the phone to its three views
  ("walk to the marker", "Closer", "Hold steady"), and the capture kept one close-up with all 3 views done and
  6 photos taken 0.54–0.63 m from it, each recorded as pass `closeup`. The export listed them as
  `images/0028.jpg`… under `closeups`. Tapping Close-up again stopped one part way, and a spot of blank wall
  marked by mistake got no photo: blank frames are refused, as everywhere. The planner, the counting and the
  station's pairing have self-checks. Not yet tried: a real sign on the Pixel, and a real splat trained from
  close-ups.
- **Hallway re-alignment (2.2)** in the new Practice hallway (18 m, door recesses both sides, posters and
  numbered doors, planked floor and tiled ceiling) and the Practice room, with photo-taking paused so a bad
  result couldn't spoil the next. Continuing a scan in a new, turned and shifted session locked in 2–4 s
  within 1–3 cm. Per scene, 24 events: tracking lost for 2 s with ARCore keeping its coordinates (resumed at
  once), lost with its coordinates shifted 0.6 m and 8°, and 0.6 m / 25° jumps. All came back within 6 cm,
  4.4 s (room) and 5.4 s (hallway) on average, none stuck. Tapping a spot 36 cm off on the map locked in 2 s
  within 7 cm. Earlier rounds of this test exposed wrong locks: from repeated floor and ceiling patterns
  (photo matching now uses walls, doors and signs only), from middling photo matches (now "not sure"), and
  from the quick post-loss check correcting over a narrow view (it now only confirms an unchanged position;
  anything else gets the full search).
- **Scans in parts (2.7)**, end to end with COLMAP 4.2 and Brush on the RTX 5080: the real Schwada "Jfbbch" scan
  (414 photos, plain walls) split as if tracking had been lost after 55%, part 2 in AR coordinates turned 70° and
  moved 3.6 m, exported by the app's own export code and built by the usual pipeline (Quick, *Measure quality* on).
  411 of 414 photos in one model at 0.76 px; lined up with the original one-part solve on part 1's photos, part 2's
  sit a median 9 cm from where that solve put them. Held-back photos: PSNR 23.9 dB, SSIM 0.930, against 22.9 dB
  and 0.917 for the same scan unsplit through the same pipeline. 2 minutes, training included. With the
  part-aware pairs used above 700 photos instead of matching everything: 414 of 414 at 0.73 px, part 2 a median
  8.5 cm from the one-part solve, matching in 10 s instead of 33. The first run
  exposed COLMAP placing a run of 23 plain-wall photos 1–4 m off on hundreds of points each, where their AR
  poses were right: those now go back to their AR poses. In the Practice room: a 2 s loss with a 1.6 m / 45° jump
  offered the new part at once, its 8 overlap photos were counted, the background search found the earlier map
  within seconds (45.3°, 1.63 m), the scan area came back, and the export had both parts with the outline in
  part 1's entry.
- **Re-alignment in the Practice room**, which now starts every later session in shifted, turned coordinates
  like a real AR session: resuming a capture found its place within 2 cm about 10 s after starting; a simulated
  60 cm / 12° tracking jump and a 2 s tracking loss were both put back within 6 cm; lining up by hand from 9 cm
  and 4° off snapped to within 1 cm.
- **Full guided captures** in the Practice room, simulated with the Pixel's AR camera geometry (860×1920,
  35° wide in portrait), driven frame by frame through the real pipeline with an autopilot that follows the
  guide at walking pace: marking the scan area, all five passes advancing by themselves, gap filling,
  coverage, saving, grading, review and export. The 51 m² room reaches "scan area complete" (85%) after about
  7.5 minutes and 92% after 9.
- **Tuned on your first real Pixel captures**: in v1, photos came every 2.2 s (median) because a photo was only
  attempted once the phone was nearly still. 2.0 evaluates frames while you move and uses a blur model
  calibrated to the AR camera's real focal length.
- **Smeared photos (December 2026)**, on 9,848 photos of 15 real scans. How smeared each one really is shows in the
  same spots of the building seen by the scan's other photos: 17 % were smeared by 3 px or more, and the app had marked
  74 photos as blurry in all. It judged a copy a third the size, where 3 px are one. In AR mode it now looks at how steep
  the edges are in the full-size picture, along and across, at how fast the picture moved at that moment, and at how
  steep the edges were in the last second and a half.
  - The sharper one of two neighbouring photos: found in 91 % of 1,997 pairs (71 % before).
  - Choosing between moments, simulated with the app's own code on real photos (a hand as in the real scans, turns of 2
    to 30° a second, changing light): photos smeared by 3 px or more go from 13 % to 8 %, by 6 px or more from 4 % to
    2 %, with 5 % fewer photos. The app's whole capture session in a hand that shakes a lot (72 walks): 4 px or more go
    from 13 % to 8 % of the photos, better in 27 walks and worse in none. What's left is turning too fast, where every
    moment is smeared.
  - Marked as blurry: 6 % of the photos. 76 % of those are smeared by 3 px or more and 94 % by 2 or more. The mark
    finds two in five photos smeared by 4 px or more (3 % before), so an unmarked photo can still be soft.
  - "Photos are smearing: go slower" would have come up 87 times in 154 minutes of scanning, never in two of the scans
    and 21 times in the worst. 84 % of the time the last four photos really were smeared (2.5 px or more on average,
    true of 24 % of all runs of four).
  - A look costs 3 to 5 ms on a processor 4 to 6 times slower than this PC's.
  - In a real browser, with a pretend AR phone that hands over real photos: no marks at 6° a second; at 26°, every photo
    dragged by 5 px, it read 2.4 to 6 px and marked 13 of 31, the hint came within 2 seconds and was gone 2 seconds after
    slowing down.

  The practice room and camera mode have no full-size pixels at hand and work as before. Not yet tried: the Pixel.
- **The floor (December 2026)**. An outline that ended up above the floor made the overhead lap ask for the phone at
  arm's length: heights are measured from the outline, which was put on AR's first flat surface when the corners were
  marked, and stayed there. In 14 real scans it was within 9 cm of the floor. But in one of them AR's heights
  shifted by 45 cm during the first minute and a half, and in another by 10 cm.
  - Found in the depth the phone measured itself: within 7 cm of the finished splat's floor in all 14, and of the first
    1 to 2.5 m² seen, 95 % are within 15 cm.
  - The same depth filled in along the way each scan was walked, with the outline put 45 or 75 cm too high: back on the
    floor in all 14, half of them within 12 to 20 seconds. Where it was right, it stayed in 13; in the other it moved
    twice and ended 7 cm off.
  - The app's own capture session in models of those 14 places, with a simulated person marking the corners and walking the
    way the scan went. AR taking a bench or a table for the floor: marked within 8 cm (45 and 74 cm off before). Heights
    sinking by 45 cm after the marking: on the floor in all 14, half of them within 35 seconds; the version before was up
    to 47 cm off at the end, and more than 15 cm in 7 of them. Shifts by 25 cm take longer: after 4 minutes of walking, 26
    of 28 outlines were within 10 cm of the floor, the other two still 17 cm below it. With steady heights, 84 walks of 3
    minutes ended within 12 cm.
  - In the Practice room, in a real browser, with the outline put 45 cm up on purpose: on the floor after 8 seconds.

  Not yet tried: the Pixel (see below).
- **Pose export checked with COLMAP 4.2**: the exported model loads directly. Triangulating with the app's poses
  held fixed gives 0.65 px mean reprojection error. COLMAP's own SfM agrees with the exported camera positions
  to a median of 1.5 mm.
- **The AR code path** (WebXR session, GPU camera readback, ARCore depth sampling, overlay, session-ended
  handling) runs against a simulated WebXR device, and saved photos come out upright.

Not yet tested, because it needs real hardware: a live ARCore session on your Pixel. Things to look at on the first run:
- The camera resolution Chrome provides (shown in Settings → *Show live debug numbers*, `cam` line).
- If AR photos ever come out **upside down**, turn off Settings → *AR frame orientation fix*.
- Coaching thresholds (speed, blur) may want small tweaks once real indoor footage is in. Settings →
  *Photo pace* gives three presets.
- Smeared photos (Dec 2026): every AR photo now records its smear and what it was judged by (`smear`, `viewSpeed`, `edgeX`,
  `edgeY` and `edgeDrop` under `metrics` in the export), so the next scan can show whether the numbers hold. If "Photos are smearing"
  comes up while the photos look sharp, the limits in `app/js/core/motion.js` (`SMEAR`) are what to change.
- Marking corners waits until the floor is in the depth map (8 seconds at most, then AR's own floor plane will do): point
  the phone at the floor and move it slowly until the cursor appears. The export's `alignLog` has how many cm AR's own
  plane was above the outline (`outline`) and each time the outline was moved to the floor later (`floor`).
- Photo matching (2.2) was tuned on rendered scenes. Real hallways have exposure changes, motion blur and
  identical doors. If re-aligning in a real hallway still struggles, the capture's `alignLog` in the export
  records each lock with its photo score, which says whether the threshold needs moving.
- **Splats on the phone since December 2026**: the club site's page now blends in 10 bits and draws every splat facing
  you. Emulated phone sizes on a PC look right; on the Pixel, see whether walking is as smooth as before. If it
  isn't, add `&render=fast` to the link and compare.
- **Losing tracking on the Pixel (Dec 2026)**: cover the camera for a few seconds, take two steps and uncover it with
  something you scanned in view: the last photos should come up, and photos carry on within a few seconds. Then do the
  same facing the ceiling (it should ask you to tilt down) and a plain wall (after 12 seconds a new part starts by
  itself; take the overlap photos, and check that SplatStation's log says both parts were joined). Walk one long
  hallway without covering anything as well: nothing should jump. The picture should stay smooth while the app
  looks for its place, which gets at most 20 ms of each frame; see how long that takes. The export's `alignLog` says
  what the app did and `capture.device.depthRough` how rough the phone's depth is; the simulated one was 0.004–0.008.
  Also how often "Plain wall: get the corner or the floor in view" shows in a plain hallway: its thresholds come from
  saved photos, not from live tracking losses, so they may need moving.
- **Scans only (2.7)** was tried against the stand-in database, not yet with a real member's scan: send one from a
  phone (graded B or better), import and build it on SplatStation, then approve it on the Club page and check the
  points on the leaderboard and the space on both campus maps.

## 5. For developers

```
app/js/core/      platform-independent logic (analysis, coverage, depth filter, scan bounds, guide, walkable floor
                  plan, re-alignment + photo matching, keyframes, coaching, plans, scoring, export formats,
                  clubrules: the club's rules and points for an approved scan, campusmodel: splat quality and
                  building completion)
app/js/sources/   xrSource (WebXR/ARCore), cameraSource (getUserMedia + orientation), demoSource/demoScene (practice room, hallway)
app/js/capture/   session engine, 3D overlay (+ guide geometry), minimap, audio
app/js/data/      IndexedDB storage, settings, ZIP export, campus (ASU buildings + GPS), crowd (club uploads),
                  club (membership, your scans and what the club made of them, leaderboard, missions),
                  campusmap (the published campus summary, kept offline; completion by campusmodel's rules)
app/js/ui/        screens
app/data/         asu-buildings.json (from OpenStreetMap: node tools/asu-buildings.mjs refreshes it)
app/view.html     a shared splat (?s=<name>), drawn with Spark, walk mode included (js/walk.js, a copy of station/web/walk.js);
                  app/splats.html lists them; app/splats/ holds them (SplatStation's Share)
crowd/            supabase-setup.sql + supabase-beta.sql (the club database: tables, private buckets, rules, views),
                  supabase-campus.sql + supabase-campus-2.sql (the summary behind the phone's Campus map),
                  supabase-scans-only.sql (full scans only, points and missions from approved scans),
                  supabase-snap-pose.sql (positions for the retired single photos; not needed),
                  ADVISOR-BRIEF.md
tools/            serve.mjs (dev server), check.mjs (self-checks), make-icons.mjs, asu-buildings.mjs,
                  fake-supabase.mjs / fake-supabase-server.mjs (stand-in database), sql-test.mjs (database rules on Postgres)
station/          SplatStation: station.mjs (server, queue, inbox, merges), lib/ (zip, COLMAP, Brush, crop, walk maps, video, adb,
                  crowd + club + clubapi: the club, campus: the campus view's data, colmapmodel: COLMAP models read
                  as text or binary, placement: the building view's data and placements, awake: keeping the PC
                  awake while there's work, files: the job list written so a stop can't spoil it, publish: sharing
                  a splat on the GitHub Pages site, archive: every capture kept in C:\splats for good),
                  web/ (dashboard, viewer (splats drawn with Spark), walk.js: walk-mode collision shared with the self-checks, club, campus,
                  building: the building view, place.js: placing captures on a footprint (shared with the
                  self-checks), plan.js: floor plans of where photos were taken)
```

- `npm start`: local server on http://localhost:8080
- `npm run check`: core self-checks (Node 20+)
- `npm run icons`: regenerate the PNG icons

No dependencies, no build step. Photos are stored on the phone in IndexedDB until you delete them.
Building outlines © OpenStreetMap contributors, available under the Open Database License.
