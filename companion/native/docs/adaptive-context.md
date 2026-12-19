# Adaptive context panels in the existing Companion

This consumer integration uses the shared ExoUI API from
[ExoUI #39](https://github.com/Garyu-tt/ExoUI/pull/39), pinned by both the gitlink
and `EXOUI.lock.json`. The approved five-section shell, typography, icons,
palette and page structure stay in the existing application. No independent
renderer or animation engine is added.

## Product behavior

The context column uses `computeAdaptiveShellLayout` and `PanelMotion`.
Section changes, width changes and interrupted open/close transitions continue
from the current width, reveal and workspace reservation. Direct splitter
dragging tracks the pointer immediately; it begins with the current visible
width, including a width constrained by available space.

New profiles use automatic width. Preferences are deliberately modest:

| Content | Preferred width, DIP | Minimum workspace, DIP |
|---|---:|---:|
| Devices | 266 | 400 |
| Device details | 240 | 500 |
| Topology / network overview | 240 | 600 |
| Other network pages | 266 | 420 |
| Organization | 286 | 440 |
| Settings | 266 | 440 |

These are route preferences, not measured text widths. The current public ExoUI
API has no content-measurement query, so `contentWidth` remains unset. A manual
width overrides route preferences; ExoUI alone resolves bounds and available
space. Home and topology fullscreen retain their existing full-workspace view.

The existing General settings page contains Automatic/Manual width, Pin and
Auto-collapse controls. Pin keeps an expandable panel available when it cannot
dock; the shared resolver uses a bounded overlay. Manual close still wins.
Automatic collapse preserves user width and expansion intent, then reopens
through the shared hysteresis margin when space returns. Explicit Open permits
temporary use even while the automatic policy would collapse it. Navigation
clears that temporary request; persistent Pin remains.

The existing close/open buttons and Back path update the same intent. This also
works for a capacity-triggered overlay above the old 850-DIP narrow threshold.
`Alt+C` explicitly toggles context, including reversing an unfinished close.
Holding it does not repeatedly toggle. IME composition and Ctrl+Alt/AltGr text
input are left to the host. Hover and focus never invoke the command.

Closing controls stop accepting input immediately. The existing focus scope
and graph-input exclusion remain while an overlay is visible, preventing
click-through. When it disappears, focus returns to its opener or available
navigation. Opening can restore focus to the existing context search field.
When a window resize changes an overlay into a docked panel, ExoUI's
`PanelMotion::frame().layout.contextOverlay` retains draw and input ownership
until the moving workspace reservation clears the current clipped rectangle.
Companion consumes this shared flag directly. Reversing that resize or closing
midway preserves the same rule; the product does not calculate its own overlap
policy.

## Preference migration

`ContextPanelPreferences` contains product intent and has no graphics or OS
dependency. `Settings` retains its existing field names through this base.

The settings file remains format 1 with three strict boolean additions:
`contextWidthAutomatic`, `contextPinned`, `contextAutoCollapse`. A legacy file
with `contextWidth` and no width-mode key keeps its saved width as manual and
its old nonautomatic-collapse behavior. Loading does not rewrite the file; the
next explicit save records the mode. A new profile defaults to automatic width
and automatic collapse, with Pin off. Interpolated widths, the automatically
collapsed bit and temporary explicit-open requests are never persisted.

## Scheduling and rendering

The application retains its existing MotionTimer. `PanelMotion::active()` is
part of the existing activity predicate; settled/reduced-motion states stop
the timer. Rebuild retargets the shared object, and an unchanged target does
not restart its duration. The actual clip and offset are used for both drawing
and hit testing. The former fade/scrim uses the current reveal-to-width ratio;
it is not another animation timeline.

These source properties do not establish an idle CPU percentage. Actual idle
performance remains separately measured and all prior outliers are retained.

## Qualification

Portable `EmergMeshLayoutTests` adds product-policy integration checks: section
preferences, manual override preservation, narrow explicit open, capacity
hysteresis, wide pinned-overlay close/reopen, interrupted route retargeting,
overlay-to-dock reservation overlap and its reversal/close at five DPI scales,
and reduced-motion geometry. Shared rectangle/easing/input tests remain owned
by ExoUI.

`EmergMeshPlatformTests.exe` adds actual settings roundtrip, nonmutating legacy
migration and strict rejection of malformed panel booleans. The existing
application `--self-test` adds actual HWND/Surface checks for expansion intent,
focus restoration, closing input exclusion, splitter routing from constrained
width, actual window resize through overlay/dock/reverse/close, fast retargets,
held-shortcut suppression, IME preservation, five renderer DPI values and removal
of the motion timer at settlement. Resize checks verify that context retains its
focus scope and blocks navigation/graph input until the current overlap ends.

The source includes these Windows tests; it does not claim they passed until
the exact built EXE has actually run. Physical keyboard, touchscreen, gamepad
and assistive-technology qualification remain distinct from injected events.

## Real interaction recording

The existing explicit `--visual-capture` run now also writes
`Interaction-context-070/recording.json` and at most 60 PNGs. The recording lasts
about five seconds, with a six-second acceptance ceiling; all actions must run
and at least one width retarget and one close/open reversal must interrupt an
active transition. Its 21 scheduled actions include resizing an opening overlay
into a dock, reversing that resize and docking again. At least one captured frame
must show the still-overlapping panel retaining shared draw/input ownership while
the target layout is docked. It uses the application's real message loop and
existing MotionTimer. No synthetic delta is used during the recorded interval.

The scheduled inputs invoke real Surface navigation controls and post an
owned-HWND `WM_SYSKEYDOWN` with the normal ALT context bit for `Alt+C`. Window
resize uses the existing HWND path. There is no global input injection, hook or
capture of the desktop/another application's window. The data model is the
explicit isolated Demo fixture; the recording does not demonstrate production
infrastructure or remote desktop transport.

Each PNG must come from a fresh successful hardware Present. Frames have unique
ordinals and renderer frame numbers, their actual physical dimensions and DPI,
monotonic `observed_ms` and `captured_ms`. `observed_ms` is the time that the
recorder observed the retained frame, not a GPU timestamp. Capture sampling is
limited to one frame per 80 ms; `presentation_gap`, total presentations and
uncaptured presentations retain the omissions. This is interaction evidence,
not a latency or rendering-performance baseline.

The manifest includes scheduled and actual action times, interruption counts,
current overlap/ownership, target overlay mode, idle settlement and failure
details. Failed captures and partial manifests
remain on disk. Encoding can use these real timestamps afterward; do not label
the PNG sequence a delivered video until an actual video has been encoded and
reviewed. The first/last frame can be held to cover the manifest duration.

Only explicit visual QA retains GPU capture frames; ordinary application startup
and idle scheduling gain no recording loop or extra timer.
