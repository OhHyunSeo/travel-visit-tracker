# Android React Native pack recovery fixture

This separate APK exercises the product recovery function from a fixed Git commit.
It starts a fresh Expo SQLite operation and creates a MapLibre pack through the
installed React Native module. The test saves the operation before creating the
pack and leaves the returned SDK ID unsaved. Recovery must bind that exact ID
and report completion. The synthetic loopback HTTPS style offers the single
zoom-eight tile for the selected fixture region.

Use Node 24.21.0, JDK 17, Gradle 9.3.1 and the installed Android 36 build tools
and Expo-selected NDK. Stage with `bash stage.sh PRODUCT_SHA CERT_DER PORT`
from this directory. The product commit must contain `savedBackgroundMap.native.ts`
and the Android offline maps package template. The output directory contains a copy of the locked
dependencies, the archived product source, and its own Android user and Gradle
directories. Build `:app:assembleDebug` with `--project-dir STAGE/android`,
`--gradle-user-home STAGE/gradle-home`, `ANDROID_USER_HOME=STAGE/android-user`,
`EXPO_OFFLINE=1`, and `EXPO_NO_DOTENV=1`. The signed debug APK is under
`STAGE/android/app/build/outputs/apk/debug/`. It includes the JS bundle and
uses no Metro server at runtime.

Run the following command from the repository root. It takes the signed APK
hash, pinned two-connection relay JAR, matching synthetic HTTPS identity and a
new evidence directory. The 10 GiB disposable volume requires 15 GiB of free
host space, including the 5 GiB headroom.

```sh
python3 -B qa/map-transport/android/avd_boot_component.py \
  --sdk-root "$ANDROID_HOME" --probe-adb \
  --fixture-apk "$FIXTURE_APK" --fixture-apk-sha256 "$FIXTURE_APK_SHA" \
  --rn-recovery "$RELAY_JAR" "$JAVA_BINARY" "$FIXTURE_P12" "$CAPTURE_DIR"
```

The runner checks the signed APK, API level, arm64 ABI and certificate before
provisioning the disposable emulator. Inside the emulator it stages the relay,
installs only the QA package and captures the recovery result. It verifies the
same SDK ID in the process log, Expo SQLite operation and MapLibre SQLite
metadata. It also checks the linked style and tile rows, two synthetic server
responses and the native request journal. Replay an existing capture using
`python3 -B qa/map-transport/android/rn_recovery.py CAPTURE --port PORT --pid PID`.

With an APK built from the fixture that supports the relaunch, add `--rn-reopen`
to the boot command. The runner stops the server, checks that its port refuses
connections and restarts the same installation. It requires a new process, the
same completed pack and SQLite content, and zero new transport calls or journal
reservations. Add `--reopened-pid PID` when replaying that capture.

Add `--rn-product-map` together with `--rn-reopen` to exercise the product
`RegionMap` component. The fixture uses the product Android offline maps package
and loads the stored style via `getSavedBackgroundMap`. The runner taps the QA
background switch and captures saved, disabled and restored frames in the same
app process. It compares tile and region samples, the style bytes, SQLite pack
identity and the transport and reservation evidence. Add `--product-map` when
replaying that capture.

`--rn-product-tab` selects the actual product `app/(tabs)/index.tsx` route
in a minimal Expo Router layout. The runner verifies the initial boundary map
and presses the screen's own saved-map and boundary-map buttons. It retains
the four frames and corresponding UI layouts. Use `--product-tab` for replay.

With `--rn-source-bounds`, the runner also reads the active native MapView's
loaded source at all four tab phases. It compares the source bounds with the
saved operation and checks that the original tile URLs and zoom range remain.
Boundary-only frames must have no saved raster source. Bounds comparisons use
an absolute tolerance of 0.00001 degrees for native coordinate serialization.
Add `--source-bounds` to replay this evidence.

`--rn-zoom 9` selects the independent zoom-nine synthetic pack. The default
selects zoom eight. Both use the same region, one style and one tile per fresh
installation, with a distinct tile color per zoom. Replay the zoom-nine capture
with `--zoom 9`. These trials verify separate fixed-zoom packs.

`--rn-multi-zoom --rn-reopen --rn-product-tab --rn-source-bounds` uses one
pack with the zoom-eight and zoom-nine tiles. Use the pinned three-connection
relay built from `sdk-smoke/FixtureLoopbackRelay.java`. The current build
forwards up to three TLS connections independently within one 30-second
deadline, so an open connection cannot block acceptance of the next tile.
When one connection fails, the other accepted connections can finish within
that deadline. The full relay result still fails and emits no completion line.
An Android `ENOTCONN` from shutting down the client output after forwarding
response bytes and reading upstream EOF is treated as a finished half-close.
Read resets and write errors still fail. The runner still validates the
application result, all server responses, the stored payloads and the journal.
The earlier pinned relay remains available for repeatability of old fixtures.
The download must link
both distinct tile coordinates to the same region and report three resources,
two tiles and three request reservations. After stopping the server, the runner
reopens the same installation, drives the product buttons, then moves the
restored native MapView camera to zoom eight and nine. It captures each color
and requires the same view identity and source bounds, unchanged SQLite content
and request journal, and zero new transport calls. Replay with `--multi-zoom`
together with `--product-tab --source-bounds --reopened-pid PID`.

For the separate airplane-mode run, use `--rn-airplane-mode` together with
`--rn-reopen --rn-product-tab --rn-source-bounds --rn-row-tiles` and the
pinned row APK. The download, both MapLibre tile links and the request journal
must pass before toggling radios. With the relay finished and the host HTTPS
port closed, the owned guest enables airplane mode and disables Wi-Fi and
mobile data. The runner records the settings, Wi-Fi service status and lack of
a default network before launching the product map tab and after the map
observations. The map phase still checks both tile colors, pack identity,
unchanged journal and zero new requests. Use `--airplane-mode` with the
corresponding product-tab flags to replay this evidence.

For P3-04 visit and photo coverage, stage the same pinned product's source,
map tab and region detail with the fixture's `index.js`, `map-route-layout.js`,
`offline-visit-photo.js` and picker Metro configuration. Run the row airplane
test with `--rn-offline-visit-photo`. The standard map-only phase still proves
that visit storage is absent. The continuation then runs seven synthetic
observations through the product location service over five minutes in the
same owned guest and opens the product region detail. The test first attempts
Android's picker with the sole synthetic MediaStore image. If the system
picker cannot select it, the QA-only resolver supplies the same synthetic
image to the product attachment path. The evidence records which picker
was used. After process restart the host compares the visit, photo, backup
queue, photo bytes, both map tiles, and request journal.

To diagnose row-pack preparation with the existing APK, supply the pinned
traced three-connection relay from the current `FixtureLoopbackRelay.java`
build with `--rn-row-tiles`. The runner saves the app's PID-filtered transport
log, relay connection stages, and allowlisted HTTPS paths separately from the
normal acceptance logs. It also saves an Android-to-Mac clock sample. Use
`python3 -B qa/map-transport/android/pack_preparation_trace.py CAPTURE` to read
the combined timeline and its clock-sampling uncertainty. Generic app calls
keep their original labels. Paths appear where emitted by the app or observed
by the TLS server, so overlapping calls do not acquire inferred paths by order.
The newest relay trace adds guest-side sequence numbers and monotonic times for
read EOF, errors, and relay-initiated cleanup. `firstRelayReadEnd` reports the
first observed read-side termination per connection and whether it preceded
relay cleanup. The server's exchange-close markers describe the HTTP handler
lifecycle. The host clock calibration is still approximate.

`--rn-adjacent-tiles --rn-reopen --rn-product-tab --rn-source-bounds` selects
the pinned boundary dataset's Yangyang fixture region. Its bounds cross tiles
`9/438/197` and `9/439/197` at the fixed zoom nine. The left tile is orange and
the right tile blue. This mode reuses the three-connection relay and requires
both tiles in the same region, three resources/reservations, and both colors
in saved/restored frames in left-to-right order. Both colors must disappear on
the boundary-only map. The runner compares each tile's restored location and
stored bytes after an offline app restart. Use `--adjacent-tiles` for replay
with `--product-tab --source-bounds --reopened-pid PID`. This mode is separate
from `--rn-multi-zoom` and `--rn-zoom 9`.

`--rn-row-tiles --rn-reopen --rn-product-tab --rn-source-bounds` uses the
pinned dataset's northern Goseong fixture region, crossing `9/438/196` and
`9/438/197`. The northern tile is orange and the southern tile blue. It reuses
the same three-connection relay and checks both linked tiles, both colors in
one saved/restored frame, top-to-bottom order and unchanged restored locations.
Replay with `--row-tiles --product-tab --source-bounds --reopened-pid PID`.
The row mode excludes the other tile/zoom modes and reports its samples under
`rowTiles`; the previous left/right trial remains under `adjacentTiles`.

`--rn-row-pan` adds two bounded vertical gestures after the row-map buttons.
It reuses the existing row APK and its `zoom9` source inspector; each generated
inspector file is removed before collecting a fresh observation. The host keeps
separate `pan-south`/`pan-north` screenshots and source snapshots. The observer
requires the same process, MapView, source and zoom, opposite latitude changes,
at least 300 southern raster samples and four times the baseline, then a northern
view with fewer southern samples. Replay with `--row-pan --row-tiles` and the
usual product-tab/source-bounds arguments. This observation is not accepted if
only the camera moves or the wider-tile criterion fails. The first native attempt
in the November 22 progress record did not meet that criterion.

The November 23 host observer keeps the same gestures and raster acceptance.
After the initial 0.75-second wait it collects at most six source/frame pairs,
separated by at least 0.5 seconds, and selects only the first three consecutive
pairs with an identical sampled RGB grid and centers within 1e-7 degrees of the
first pair. Every pair must retain the baseline process, MapView, source and zoom.
Raw observations live under `pan-*/observations/NN`; `settling.json` records the
bounded selection. Replay verifies those files and the final selected pair.
The reused native inspector reasserts zoom 9 with `moveCamera`, so this establishes
stability under that inspection procedure, not the natural end time of inertia.

`row-pan-observations.json` separates bare raster counts from the expected
unvisited-region overlay colors, using the existing grid and RGB tolerance.
Overlay counts are diagnostic and never satisfy the 300/four-times raster gate.
A settled view can still fail that gate. Historical captures without a settling
report remain readable; they do not establish consecutive-frame stability.

The next prospective plan, `coastal-start-v1`, prepares an eastern start with
a 500ms horizontal swipe from (63%,45%) to (38%,45%) before the same vertical
gestures. The source camera must move 0.08–0.16 degrees east and retain its
latitude within 1e-5 degrees, source, process and zoom. It collects three stable
pairs at `pan-start` and uses that prepared frame as the four-times baseline.
The threshold remains max(300, four times that baseline), with the same grid,
color tolerance and northern-view conditions. The plan is written before input
to `row-pan-plan.json` and checked during replay. Original `restored` frames and
previous 73→195 failures stay separate; old captures without a plan still replay
against their original restored baseline.

The plan was chosen from a host-only Web Mercator projection of the bundled
2020 synthetic fixture at 720×1280, zoom 9 and density 2: the estimated start
longitude is 128.5278, bare blue samples about 248, and a conservative southern
latitude of 38.31 yields about 1,463. Attribution, antialiasing and actual gesture
motion require device verification; these estimates are not native results.

`post-map-checks.json` now records visual and persistence results independently.
Even if visual capture/acceptance fails, the runner attempts the final request
journal, app/MapLibre stores, server-closed probe and stored-style/source checks.
The visit-storage audit and map log are attempted before stopping the app.
Either failed branch keeps the overall command failed; collecting final stores
does not convert a failed visual gate to a pass.

The next plan `coastal-return-v1` reuses the same eastern preparation and
southern swipe, then returns to the prepared center instead of going farther
north. Before the run it fixes a per-axis camera tolerance of 2 physical pixels
in the zoom-9/density-2 Mercator world (524,288 pixels), and at least 80% overlap
of max(start,returned) bare orange and blue sample sets. The southern frame must
still satisfy the existing max(300, four-times-start) gate first.

The existing APK cannot set a target center directly. A bounded controller
computes the inverse drag from each observed center, adds 12 pixels for touch
slop, and makes at most four 500ms gestures of at most 200 pixels. All endpoints
must stay in the declared map area. It stops at the first observation within
tolerance; every gesture and three-frame settled observation is retained under
`pan-return/attempts/NN`, and `return-report.json` records the result. Replay
recomputes each command and camera error, then compares the two sample sets.
These prospective tolerances are not adjusted to the native outcome. Previous
`coastal-start-v1` north/south trials and earlier failures retain their original
replay rules. Final stores and request journal remain a separate check.

`--rn-small-pan` (with row tiles, product tab, source bounds and reopen) is a
separate observation mode and excludes `--rn-row-pan`. Replay uses `--small-pan`
with the usual row-tile/product-tab/source-bounds arguments. It reuses the same
APK and eastern preparation, then freezes `small-pan-observers-v1`: one no-input
control followed by up/down 10, up/down 12 and up/down 16 physical pixels, each
500ms. The steps are cumulative; no camera correction is fitted to their result.

Each step stores `before-passive`, `after-passive` and `after-zoom9` separately.
Passive inspection uses the existing native `saved` phase without a camera-zoom
extra; the APK requires zoom=-1 for that phase and does not call `moveCamera`.
The active phase reasserts zoom 9 as before. Each view needs three identical
sampled grids with stable centers, at most six attempts, the same process,
MapView, offline source/zoom, dimensions and both visible cached tiles. Only the
generated private inspector file is removed before each fresh snapshot; earlier
host copies, including the original saved-map evidence, remain intact.

`small-pan-observations.json` reports the Mercator screen displacement from
passive-before to passive-after, then separately from passive-after to zoom-9
reassertion. Screenshots and all source observations remain in local-only
evidence. Zero response is a measurement, not a failed collection. These are
settled endpoint observations, not raw touch events or natural inertia timing;
elapsed time between inspections can also matter. A valid diagnostic collection
does not pass the existing 2px/80% return gate. Final request journal and stores
are still checked independently, including when collection fails.

For the longer small-input sequence, the runner requests an 8MiB main log ring
inside the disposable guest before reopening the app and stores its reported
capacity. It validates a startup log checkpoint before the small inputs and
still requires the complete original startup/order/zero-transport log gate in
the final log. It does not concatenate missing startup records into that log.
The first small-input capture lacked `MAP_OFFLINE` in its final log and remains
an overall failed capture even though its observer pairs and final stores were
collected. The larger ring is a collection fix, not a relaxed acceptance gate.

The next return plan, `coastal-measured-return-v1`, freezes the response profile
from `rn-small-pan-log.uutG7wMo`: 10/12/16px input magnitudes correspond to mean
vertical screen movements of 1.675/3.695/7.551px. Above 10px residual error it
uses the original coarse return; at 2–10px it chooses the input whose observed
movement is nearest to that error, breaking ties toward the smaller input.
It is vertical-only and rejects horizontal error over 2px instead of applying
unmeasured horizontal calibration. The 2px-per-axis/80%-per-tile gate, four
gesture limit, 500ms duration, 200px bound and map-area bounds are unchanged.

`--rn-row-pan` now collects this prospectively fixed plan. Replay still
recognizes the original fixed-12px `coastal-return-v1`, so its 3.47px failure
cannot become a success through a new controller. The measured plan requires
the 8MiB capacity record and startup checkpoint before row gestures; the final
complete log and independent final stores/journal remain mandatory. It retains
the existing zoom-9 settled observer, for which the small-input trial showed
no extra displacement at the selected settled endpoints. This is one new trial,
not a claim that the response profile generalizes to other devices or motions.

Add `--rn-midpoint-return` to `--rn-row-pan` for the predeclared second start
condition. The earlier plan, `coastal-midpoint-shorter-prep-v1`, uses a 168px
leftward swipe from (453,576) to (285,576) over 500ms. The three prior 180px
inputs settled 127.80, 163.62 and 158.04px east. Adding their median input-to-motion
difference (21.96px) to the 145.71px target gives this trial input. The range of
prior responses makes the actual start an open measurement.
Require longitude 128.50427174022053° within four physical pixels at zoom 9,
on the 720×1280 fixture. This window lies
between the two saved start observations. A missed start preserves its capture
and proceeds to persistence checks without sending a south or return swipe.
The midpoint case only sends coarse and fine return inputs within the observed
error and input ranges recorded in `row-pan-plan.json`. The existing 2px and 80%
acceptance checks still apply. Replay with `--row-pan --midpoint-return` to
require a midpoint plan and recheck both bounds. The shorter plan also checks
`pan-start/gesture.json` against its frozen input. The prior 180px midpoint plan
remains independently replayable with its original start result.

The current midpoint capture, `coastal-midpoint-single-correction-v1`, uses the
same 168px preparation and records its settled position in `pan-preparation/`.
It records at most one correction selected by the observed signed east/west
error and the independently measured 12px and 16px response ranges. It picks the
shortest applicable input. If preparation already meets ±4px, it observes again
without a correction. If no candidate applies, it stops at the preparation
gate. The `pan-start/` observation after a correction must independently meet
the existing start checks before south or return gestures. Replay reselects the
correction from the saved first center and compares that decision to the record.

For the separate 189px diagnostic, use `--rn-observe-coarse-return` with
`--rn-row-pan` and omit `--rn-midpoint-return`. Replay with `--row-pan
--observe-coarse-return`. The midpoint start, stable source and southern tile
checks still apply. A stable passive snapshot must be within 4 vertical pixels
of the saved −176.639647px error, within 2 horizontal pixels of the prepared
start, and within 0.25px per axis of the preceding southern snapshot. The
runner then sends one 500ms swipe from `(360, 614)` to `(360, 803)` and measures
the passive response before reasserting zoom. It records the residual and tile
overlaps. With a 0.25px margin, a response can suggest a future direct trial
within the existing 2px/80% thresholds or a trial reaching the existing fine
stage. This observation never sends the fine gesture or changes the original
190–192px gate. The usual final storage and request checks run independently.

`--rn-observe-coarse-return south-preparation` selects a separate plan that
stops after measuring the existing 192px south swipe. It first checks a
passive no-input snapshot, sends the fixed 500ms swipe, and settles a `saved`
snapshot before the first `zoom9` reassertion. It reports movement due to the
gesture separately from the difference after zoom reassertion. Replay with
`--row-pan --observe-coarse-return south-preparation`. This mode leaves the
189px observation and the return gates unchanged.

Use `--rn-observe-coarse-return south-prepared-coarse` to keep that passive-
first order and send the fixed 189px swipe once when the existing coarse
entry checks pass. The final `zoom9` center and screen must meet the existing
2px per-axis and 80% per-tile overlap criteria. A failed final check stays in
`coarse-return-observation/response.json`, with storage and request checks
reported separately. Replay with `--row-pan --observe-coarse-return
south-prepared-coarse`.

`--rn-observe-coarse-return south-early-coarse` adds one read-only screen
capture immediately after the existing south swipe command returns. A capture
finished within 0.75 seconds can be compared with the settled passive frame.
The report uses exposed shared columns where the two raster colors are adjacent
on the four-pixel sample grid. It leaves all existing return and storage gates
unchanged. Replay with `--row-pan --observe-coarse-return south-early-coarse`.

`--rn-small-pan --rn-horizontal-small-pan` selects a separate observation plan
on the same 720×1280 zoom-9 fixture. Replay with `--small-pan --horizontal-small-pan`.
After the 168px preparation swipe, run a no-input control, the left/right 12px
and 16px swipes for 500ms, a repeat in reverse order, then a second no-input
control. Each step records its input, three settled `saved` observations before
and after it, and three settled `zoom9` observations after zoom reassertion.
The original vertical plan and its records are unchanged.

The diagnostic only considers correction candidates when the no-input and
zoom-reassertion drift stay within 0.25px per axis. Each direction and distance
needs two responses with the intended sign, at least 0.5px of movement, and no
more than 2px spread. The reported range combines both readings and the drift
allowance to estimate which initial errors could land within ±4px. It is a
candidate range for a new trial. The start, return and tile overlap checks still
need to pass on a fresh execution, with persistence checked separately.

## Candidate removal with a closed fixture server

Use a stopped `--rn-row-tiles` capture as the seed. The prep command validates
the old SDK and app databases, clones the region with a separate UUID and tile
version, and gives it links to the same two synthetic tiles. It writes a new
directory and reads the original capture through a temporary copy.

```sh
python3 -B qa/map-transport/android/candidate_removal_trial.py prepare CAPTURE SEED PORT
```

Stage the product `travel_visit_tracker/src` at a fixed commit as `src/` in a
temporary Expo project with the locked dependencies. Copy
`candidate-removal-index.js` to `index.js`, `candidate-removal-route.js` to
`app/index.js`, and `SEED/candidate-seed.json` to the project root. Export the
Android Hermes bundle in Expo offline mode with `index.js` as `main`. Reuse the
signed row fixture as the base, with its original QA signing key:

```sh
python3 -B qa/map-transport/android/rn-recovery/repack-candidate-apk.py \
  ROW_APK HERMES_BUNDLE PRODUCT_SHA BUILD_TOOLS QA_KEYSTORE CANDIDATE_APK
python3 -B qa/map-transport/android/candidate_removal_trial.py run \
  SDK CANDIDATE_APK APK_SHA256 SEED EVIDENCE
```

The repacker checks the original APK digest, unchanged native entries, signing
certificate, loopback certificate validity and ZIP alignment. Use the pinned
certificate-renewed row APK if the original is expired. The runner owns its usual 10 GiB emulator
volume and requires the original synthetic server port to refuse connections.
It seeds the copied SDK database before launch. The React route saves the two
fixture bindings and one development visit to its own Expo databases. It uses
the product `BackgroundMapStatus` for the cancel action and reports fresh
MapLibre results before deletion, after deletion and after a process restart.
The runner captures the screen and checks the two app SQLite databases, SDK
links and tile hashes, and zero transport reservations.

## Held tile for an Android pause and resume trial

The optional row fixture mode `--rn-held-row-tile` withholds the first response
for `9/438/197` before sending the response headers. The style and the northern
tile `9/438/196` remain available. A duplicate southern request while the
response is held is logged and rejected with 503 and an empty body. The owning
host can send one `release` line over the fixture process's standard input after
the `HELD_SECOND_TILE` marker. A closed control pipe or the 20-second hold
deadline leads to an empty 503. The existing `--rn-row-tiles` mode retains its
regular response behavior.

```sh
python3 -B qa/map-transport/android/verify_second_tile_hold.py \
  JAVA FIXTURE_P12 FIXTURE_DER EVIDENCE
```

For the device trial, stage the fixed product source and locked dependencies as
above. Use `pause-resume-index.js` as `index.js`, copy
`pause-resume-fixture.js` and `pause-resume-settings-guard.js` to the stage
root, and create `pause-seed.json` from the earlier row fixture's synthetic
`metadata` and `styleJson`. The fixture
creates a fresh SDK region and saves its UUID. Export and sign the Hermes QA
bundle with the existing native row APK and fixture certificate.

```sh
python3 -B qa/map-transport/android/pause_resume_trial.py \
  SDK PAUSE_APK APK_SHA256 TRACED_ROW_RELAY JAVA FIXTURE_P12 EVIDENCE
```

The app prepares its saved operation and reports `ready` before downloading.
The host requires zero transport calls, waits for HTTPS and the three-connection
relay, and then sends the start signal. Pack creation waits for that signal.
App readiness and signaling have separate deadlines from the five-second
download check.

The host sends the pause signal to the owned app only after the HTTPS fixture
reports that it has withheld the southern tile. The app waits for one completed
tile and calls the real MapLibre Android pause method. The runner checks the
fresh inactive status and that the held connection starts closing from the app
side within five seconds of the earlier tile call. It also requires unchanged
request and journal counts during a 0.75-second quiet interval. The resume phase
uses the same process, pack, port and certificate with a separate relay that
accepts one connection. Only the southern tile may be requested. The runner
checks the previous journal prefix and northern tile, adds exactly one
reservation and reopens the completed pack with Android connectivity disabled.


For the settings trial, follow the same APK procedure with the settings product
commit. Stage `pause-resume-settings-index.js` as `index.js`,
`pause-resume-settings-route.js` as `app/index.js`,
`pause-resume-settings-metro.js` as `metro.config.js`, and
`pause-resume-settings-context.js` in the stage root. Use the minimal fixture
Expo config with the existing QA package. The settings Metro config supplies
the fixture guard only to the product recovery service in this QA bundle. It
allows resuming the exact synthetic pack through the APK's existing loopback
TLS and request budget. The normal Android app has no such guard.

Pass `--settings` to `pause_resume_trial.py` before the existing arguments.
The trial records and taps the product settings controls. It keeps the five
second pause limit, independently checks the same pack and journal, and checks
the completed message in settings after an offline process restart. When reusing a Settings APK, `--stop-layout FILE` takes the captured active
stop-button layout from the same APK and emulator dimensions. It removes the
accessibility dump from the five-second interval. The repeat run retains the
layout used for targeting and captures its own before-and-after screens. The
SDK trial without `--settings` keeps its control files and acceptance checks.


The settings run saves `settings-pause-timeline.json` with the readiness and
inactive app reports, the guest timestamps bracketing `input tap`, and the
relay's read and close events. The command interval bounds its execution and
does not indicate exactly when the app received the press. The HTTPS tile
timestamps use the initial host-to-guest clock sample with its half-window
reported separately. Without a clock sample, HTTPS events retain their host
timestamps without entering the guest timeline. The acceptance check still
measures inactivity and connection closure from the earlier tile call.
