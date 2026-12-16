# r3

**radare2, in three dimensions.** Pick a binary that's already on the host, jack in, and fly through it, on the
desktop or in a headset: r3 also has a [VR / MR mode](#headset-webxr) (WebXR, tested on Meta Quest 3).

> r3 is a work in progress, made to have some fun. There are still a few glitches. Contributions are welcome.

r3 is an artistic front end for [radare2](https://github.com/radareorg/radare2): a real r2 session drives a
WebGL world. Functions become a neon city, calls become arcs of light, entropy becomes a ring around the city,
strings drift overhead, and imports orbit as relays. The soundtrack is generated live and seeded by the binary.

Under the art is real analysis. The call graph is exact down to each call instruction. You can orbit the city or fly
it as a drone, focus a function's callers and callees in place, re-centre a call-graph constellation, walk a
function's control flow block by block, and read disassembly, pseudo-C and xrefs in an Inspector that stays in
sync with the 3D view.

![r3 rendering /usr/bin/bash: the entropy halo, import relays and the synthwave horizon](docs/img/hero.jpg)

| | |
|---|---|
| ![Focus mode: a function's callers and callees lit up with per-call-site arcs, its strings threaded to the instructions that load them, and the Inspector docked on the right](docs/img/focus.jpg) | ![Constellation: the call graph re-centred on one function, callers above, callees and imports below](docs/img/constellation.jpg) |
| *Focus: exact call-site arcs, the data column of referenced strings, the synced Inspector* | *Constellation: callers above, callees and imports below; click to re-centre* |
| ![Control-flow core: basic blocks as glass panels, laid out with dagre and routed edges](docs/img/core.jpg) | ![Walking the control flow: the current block up close with the Inspector following the seek](docs/img/core-walk.jpg) |
| *Core: the CFG with r2's edge colours (green taken, red fall-through)* | *Flow-walk with the arrow keys; the Inspector follows the seek* |
| ![Pseudo-C from r2's pdc in the Inspector](docs/img/pseudo-c.jpg) | ![Command palette fuzzy-searching functions, imports and strings](docs/img/palette.jpg) |
| *Pseudo-C (`pdc`) next to the graph* | *`Ctrl K`: search functions, imports, strings, sections, addresses* |
| ![bash's call graph as a dome of arcs over the city](docs/img/callgraph-dome.jpg) | ![Drone flight at street level through the entropy halo](docs/img/drone.jpg) |
| *bash: 19k call sites arcing from caller (cyan) to callee (magenta)* | *Drone mode: fly the streets* |

## Requirements

- radare2 (`r2`) in `PATH`. To build it from source: `git clone https://github.com/radareorg/radare2 && radare2/sys/install.sh`
- Node 22. `install-deps.sh` installs it via nvm if it's missing.

## Install & run

```sh
./install-deps.sh      # checks for r2, installs node (nvm) and npm packages
npm run dev            # server on :3133, vite on :5173 → open http://localhost:5173
```

Production build:

```sh
npm run build
npm start              # serves dist/ + API on http://localhost:3133
```

The server binds to `127.0.0.1`. Set `R3_HOST` / `R3_PORT` to change that. The server browses the host
filesystem, so don't expose it to the internet.

## Native macOS app

```sh
make -C app/mac        # builds app/mac/build/r3.app and app/mac/build/r3.dmg
make notary-setup     # one-time Keychain setup for distribution
make distdmg          # builds app/mac/build/r3-release.dmg with notarization
```

The app bundles this WebGL UI and the latest official radare2 WASM command API.
WASM analysis works offline without an installed r2, Node, or a webserver.
The Backend menu also offers an optional local r2pipe process.
Open or drop binaries, choose analysis depth, and keep independent sessions in
native tabs. Cmd+L connects another tab to an existing r2 HTTP server using
`POST /cmd/`. See [app/mac/README.md](app/mac/README.md) for build requirements,
shortcuts, updating WASM, and integration checks.

## The world

| What | r2 source | How it's drawn |
|---|---|---|
| Functions | `aflj` | Holographic towers laid out on a Hilbert curve by address. Height is size, width is basic blocks, colour is cyclomatic complexity. **A tower's vertical axis is its address range: the roof is the entry point, and later code sits further down.** |
| Call graph | `axlj` + `afbj @@F` | Exact call sites, attributed to functions through their real basic blocks (checked against r2's `axtj`/`afxj` by `scripts/graphcheck.ts`). Arcs leave the caller at the floor of the call instruction and land on the callee's roof, pulsing cyan → magenta (amber for imports). |
| Entry point | `iej` | A pillar of light |
| Entropy & sections | `p=ej`, `iSj` | The entropy halo: a ring of bars around the city, coloured by section permissions |
| Strings | `izj` | A drifting text nebula above the skyline |
| Imports | `iij` | An orbital ring of relays, tethered to the ground |
| Function CFG | `agfj` | Glass panels of disassembly, laid out with Sugiyama/dagre in a Web Worker, with routed edges (green taken, red fall-through, cyan unconditional, yellow switch case). Distant panels render as instruction "barcodes"; crisp text is rasterised only for the ~90 panels largest on screen, so 900-block functions stay smooth. |

## Inspecting a binary

**City focus.** Click a tower (or search for it with `Ctrl K`) to select it:

- The city dims, and callers (cyan ▲) and callees (magenta ▼) light up.
- Every call site gets its own arc, starting from a ring on the tower at the exact floor of the `bl`/`call`.
- The strings the function references stand in a column beside it, threaded to the instructions that load them.
- `1` `2` `3` set the focus depth in hops.

**Constellation (`C`).** The call graph re-centred on the selection:

- Callers orbit above, callees below, imports sit on their own amber ring, and second-hop neighbours go further out.
- Click a node to re-centre (nodes that persist glide to their new place).
- Double-click a node to dive into its core.

**Core (`V` / double-click).** The function's control-flow graph:

- Flow-walk: `↓` follows the fall-through, `→` the taken branch (repeat to cycle through cases), `↑` goes to a predecessor and `←` steps back.
- `J`/`K` step one instruction at a time.
- Double-click a `call` to follow it into the callee.
- Press `Enter` on a selected block to visit its room on foot.

**Buildings (`G` for Walk).** The camera descends near the selected tower or the binary's entry point and stops a few steps back from the entrance. Walk captures the mouse so you can look around. `Esc` frees it and a click captures it again. Moving the free cursor doesn't turn the camera. Footsteps follow your movement, and the camera sways gently as you walk. The system's reduced-motion setting turns off the sway. Every street entrance has a function nameplate. The falling hex pairs on the entry room walls are visible through the arch from the street. Walk straight through to continue on the same floor. Look up to see `pdsf` strings written across nearby building facades.

- Each room is a basic block. Green doors take the true branch, red doors take the false branch, and a blue door follows a single successor. Floor numbers count the fewest edges from the entry block. Doors for jumps to lower addresses use sliding elevators. Switch cases show their decimal value and any printable ASCII character. In spherical rooms they use circular openings.
- Solid room and corridor walls leave the sightline open through doorways. Street and return doors have rounded arches, and the entry arch looks out onto the live street. Before entering a branch corridor, you can see its floor, walls and rails beside a glowing `pdsb` excerpt from the destination block.
- The camera follows corridor bends while you walk. Long corridors pick up speed after the doorway. Floor arrows point from source to destination in either direction of travel, and the desktop jump key is disabled inside. In VR, the arc follows the corridor floor. Use `S` to back up, or turn around with the mouse and keep walking forward.
- Walk through doors and passages under your own control. Blocks with more than two exits are zero-gravity spheres with a grid of doors. Look toward a door and move forward, or use `Space` and `Q` to rise and descend.
- The central orb turns green or red when the available ESIL establishes the branch outcome and amber when it remains unknown. Read the full block disassembly on the left wall.
- The block's `pdsb` summary floats overhead. Calls glow pink. `Tab` cycles through the calls and then clears the selection. Aim at a call or select it with `Tab`, then press `Space` to teleport to its function or import relay. With no call target, press `Space` to jump.
- The sidebar uses the full graph's layout and marks your current room. Press `M` from a room or corridor to open the full-screen map. Select a block and press `M` or `Enter` to visit it, or press `Esc` to resume from where you opened the map.
- The **BACK** arch retraces your route and brings you in through the doorway you used before. `Backspace` returns quickly, including across jumps between functions.

**Inspector (`I`).** A docked panel that stays in sync with the 3D view:

- **Disasm:** virtualised, with jump-arrow lanes, xref annotations, string and comment hints, and clickable operands (functions, jump targets, symbols resolved by r2 itself).
- **Pseudo-C:** r2's built-in `pdc`.
- **Xrefs:** callers and callees grouped by function with every call site, plus referenced strings.
- **Info:** the function summary and its variables.

Hovering a line highlights the same instruction in the CFG, or its call arc in the city.

**Getting around:**

- **Palette (`Ctrl K` or `/`):** fuzzy search over functions, imports, strings ("used by N fns"), sections, symbols, `0xaddresses` and commands. Prefixes `f:` `s:` `i:` `>` narrow the search.
- **Drone (`F`):** free flight with `WASD`, `Q`/`E`, `Shift` to boost and the wheel for speed. Like a spectator in a shooter, the drone captures the cursor and the mouse looks around; a crosshair marks the centre and a click selects whatever it's on. `Esc` frees the cursor and a click captures it again. You collide with buildings and the ground.
- **Radar:** the minimap shows the city footprint, the focus neighbourhood and your camera cone. Click it to travel.
- **History:** `Alt ←` / `Alt →`, mouse back/forward or `Backspace`, plus a breadcrumb trail.

## Controls

The switcher at the bottom shows the current view and lets you jump directly to City, Walk, Call graph, or Core. Call graph and Core use the current function. In Walk, a nearby entrance takes priority. The Room map button becomes available inside a building. If you request another view during a transition, the latest destination opens when the transition finishes.

| Input | Action |
|---|---|
| drag / wheel / right-drag | orbit / zoom to cursor / pan |
| `WASD` `Q` `E`, `Shift` | City and graphs: glide the view, down / up, faster. Speed follows your distance to what you orbit |
| click tower · relay | select → focus call graph + Inspector |
| `O` | return to City orbit |
| `G` | walk the city near the current function or leave a building for the street |
| `C` | open the call-graph constellation |
| `V` | open the control-flow core |
| double-click / `Enter` | City or Call graph: open Core. In Core, `Enter` visits the selected block’s room |
| `1` `2` `3` | focus depth |
| `↓ → ↑ ←`, `J` `K` | core: walk the control flow / step instructions |
| `Ctrl K`, `/` | search everything |
| `F` | toggle drone flight in City or either graph. From a building or the room map, fly out to City |
| click / `Esc` | Walk and Drone: capture the cursor to look around / free it again |
| `WASD` or `↑ ↓`, `Shift` + `WASD` or arrows, `Space` | walk, sprint, jump |
| `E` or `Enter` on foot | enter a nearby building or take the room exit you face. `← →` selects a room exit |
| `Tab` / `Shift Tab` | City or street: switch to the next or previous open binary |
| `Tab` / `Shift Tab`, `Space` | room: cycle calls, clear selection, and follow the selected function |
| `M`, `Backspace`, `X` | open or close the building map, go back a room, exit to the street |
| `[` / `]` | page through a long block summary |
| `I` | Inspector |
| `:`, `~` or `` ` `` | open the drop-down r2 console |
| `Alt ←` / `Alt →`, `Backspace` | history back / forward. In a building, `Backspace` retraces your route |
| `T` · `H` | cinematic tour · overview |
| `?` · `F1` | summon or dismiss r2clippy · show controls |
| `!` | open or close the Ask Clippy prompt |
| `Esc` | close a panel or return to the previous view mode. Function selections within a view are skipped. In Walk and Drone, the first press only frees the cursor |

### The shell

In the city view, `Tab` checks for open binaries and selects the next city. `Shift Tab` goes the other way. Press `H` for the hexagonal overview. In walking mode (`G`), cross another city's border to enter that binary while keeping your heading. r3 shows the binary's name and loads its function buildings and street signs. The first visit runs analysis if needed. Later switches reuse that analysis until a shell command changes the session. With one binary open, `Tab` refreshes its metadata and flags.

r3 enables `bin.aslr` for additional opens. With an updated radare2 backend, `o <file>` adds a nearby city at a separate address and `o <file> <base>` forces a specific base. Cities without attributable functions display their mapped regions.

Press `:` to open the console across the top half of the screen. Type a command and press `Enter` to see
its output from the live r2 session in colour. Press `Esc` to return to the current 3D view. Some commands
also move the world:

- `s <addr|flag>` flies there: to the tower floor in the city, or to the block in the core
- `pdf`, `agf`, `VV` dive into the core
- `agc` opens the constellation
- `axt` / `axf` focus the function and open the Inspector's xrefs
- `afl` sends a radar sweep across the city
- `iz` / `ii` / `iS` / `p=e` light up the strings, the import relays and the entropy halo

Meta commands: `:tour`, `:home`, `:drone`, `:open`, `:music on|off|vol N`, `:fx low|med|high|auto`, `:help`.

The 3D shell intercepts quit commands, direct shell escapes and terminal visual modes.

### r2clippy

Press `?` to summon a flying paperclip and press it again to dismiss it. Clippy stays in view as you move through scenes and glides between corners above the HUD during idle moments. When summoned and idle, it fetches a fortune with `fo` up to once every 24 seconds, even with r2ai installed. It uses built-in fortunes when radare2 supplies none.

If the session lists the native r2ai plugin, open the console with `:` and send `r2ai <question>`. The session's r2ai settings determine how console prompts and tool requests are handled. Use `r2ai -a <question>` to explicitly request tool use. While summoned, Clippy polls `r2ai -sj` for replies and errors and displays them when the console closes. On macOS, choose **r2pipe (spawn local r2)** when opening a binary to use your installed r2ai plugin. The app remembers your local backend choice. The bundled WebAssembly backend supports fortunes.

With native r2ai active, press `!` to open the prompt or close it again. With **Voice** on, the prompt starts listening and focuses **Stop listening**. With **Voice** off, it focuses the text field. You can also open the prompt with **Ask Clippy**. **Send after dictation** is checked by default and submits the transcript when listening ends. Uncheck it to review the text before sending. Browser speech recognition needs HTTPS or localhost and uses the browser’s microphone and speech service. If your phone or computer routes input from paired Ray-Ban Meta glasses, Clippy can use that mic. You can also use the device’s dictation, including the on-glasses text composer on Meta Ray-Ban Display.

Ask Clippy queues the question as an r2ai background task. r3 offers the model its own tools alongside r2ai's `r2cmd`, so Clippy can answer about the binary and move the view:

- **Read:** `get_state` reports the open binary, its counts of functions, imports, strings, sections and symbols, and the current view, selection and seek. `search` searches like the palette. `function_info` gives one function's size, blocks, complexity, callers, callees and strings. `list_functions` ranks functions by size, callers, callees, complexity or blocks.
- **Act:** `navigate` goes to a function, symbol, string or address, optionally in City, Call graph or Core. `open_view` switches views. Clippy also has `highlight`, `history`, `inspector` and `start_tour`.
- **radare2:** each `r2cmd` call is approved automatically, except commands the 3D shell also blocks (`q`, `V`, `!`, `=!`, `#!`). If the model moves r2's seek this way, r3 follows it.

While Clippy works, the bubble shows its last steps, such as `navigate › main · callgraph` or `r2 › pdf @ main`. A follow-up question continues the conversation, so "and who calls it?" knows what "it" is. Opening or switching binaries starts a new conversation, and so does **New Clippy conversation** in the palette. Replies come in the language of the question.

Clippy uses whichever provider and model r2ai is configured with: `r2ai.api`, `r2ai.model` and `r2ai.baseurl`, with keys in `~/.config/r2ai/apikeys.txt` or an environment variable such as `ANTHROPIC_API_KEY`. r2ai builds without async tasks get a plain question with the current view and function name, without tools. `npx tsx scripts/clippytest.ts` checks the tools and, unless `R3_CLIPPY_LLM=0`, asks the configured model a few questions.

**Audio** toggles the soundtrack and sound effects. **Voice** toggles Clippy’s speech and dictation. Clippy leans in and reads new messages aloud, then flies back when it finishes. It reads each reply in the reply's language and prefers natural, premium, or enhanced voices available on the device. Use the play or stop button in the bubble to control a reply. Bubbles fade after a pause. Click Clippy or choose **Clippy reply history** in the palette to reopen a reply. Scroll inside long replies and use the arrows to browse the current session's history.

## Headset (WebXR)

r3 runs in a VR headset's browser (built and tested against the Meta Quest 3 browser's WebXR). Two buttons sit above
the radar when the browser supports WebXR:

- **ENTER VR**: you're in the city at life size, at the desktop camera's position.
- **ENTER XR (MR)** shows the scene in your room using passthrough. It opens at tabletop scale
  unless you are on foot, where it keeps your walking position and life-size scale.

Enter VR or XR from the start screen to choose a binary in **FILES** on WristOS. You can also use **JACK IN**
in the browser first. If you switch modes with the picker open, you keep the current folder and filter.
Open **TERM** on WristOS to run commands in the same radare2 session. The Inspector is available on the desktop.

WebXR needs a secure context, so the headset has to open r3 either on `localhost` or over HTTPS:

- **USB (recommended).** Start `npm run dev:live`, enable developer mode on the headset, plug it in and run `adb reverse tcp:5173 tcp:5173`
  on the machine it's plugged into. Then open `http://localhost:5173` in the headset browser. Nothing is exposed
  to the network.
- **Wi-Fi.** `npm run dev:vr` serves r3 over HTTPS on port 5173 with a self-signed certificate. Open
  `https://<host-LAN-IP>:5173` in the headset and accept the certificate warning. **This exposes the API, which browses
  the host filesystem, to everyone on the network.**

| Controller | Action |
|---|---|
| trigger (either hand) | select what the ray points at; press twice quickly to dive into the core / follow a call |
| A · B | open Core or visit the selected block's room · return to the previous view (like `Enter` · `Esc`) |
| X · Y | call-graph constellation · world scale: life size → giant ×12 → tabletop |
| left stick (+ grip to boost) | fly where your right hand points |
| right stick | turn smoothly left or right · rise / sink when flying |
| right grip + right-stick flick | core: walk the control flow (↓ fall-through, → taken, ↑ predecessor, ← back) |
| right grip + A | walk the streets (like `G`), and back to orbit from the street |
| left stick on foot (+ grip to run) | walk or strafe relative to the direction you face |
| right stick on foot | push forward or pull back to walk, move sideways to turn. In zero gravity, up and down control height |
| on foot: A · B | enter the door in front or take the room exit you face · return to the previous view |
| left stick click · right stick click in flight | focus depth 1/2/3 · overview |
| hold right stick click on foot | aim the jump arc with the controller and release to land on the ring |
| left grip + X / Y | previous / next WristOS tab |
| both grips + paired strokes | swim |

With controllers, each laser selects along the controller's pointing ray, as in the Quest system, and is drawn
from the lens on the glove's index knuckle to where that ray lands. The controller aimed at something to select
takes the bright laser and the dot when the other one is aimed at nothing. Within about 15 cm of WristOS the
laser gives way to the glove's fingertip: tap the panel, or pull the trigger to press the control highlighted
under the finger.

With headset hand tracking enabled, put down the controllers to use your hands. Both gloves follow all five
fingers independently. Only the hands are drawn, without arms. With controllers,
the index follows the trigger, the middle, ring and little fingers follow the grip, and the thumb follows the
face buttons.

Each hand's laser works like the Quest system pointer. It aims from your shoulder through a spot between the
index knuckle and the base of the thumb, so you aim by moving your arm. As with controllers, it is drawn from
the lens on the glove's index knuckle to where it lands. The shoulder is
estimated from the headset and stays put when you look down, sitting or standing. Curling the finger into a pinch
does not move the laser. As soon as the thumb and index finger start to close, the laser holds its direction, so
the pinch selects what you pointed at before your fingers moved. It follows your hand again once you release the
pinch, open your fingers or point somewhere else. Turn a palm toward your face to hide that hand's laser.
Within about 15 cm of WristOS a hand drops its laser: tap the panel, or pinch your thumb and index finger
on a control to press it. Either hand can point at WristOS from farther away; the one on the panel gets the
bright laser and the dot.

| Hand movement | Action |
|---|---|
| Point with your hand, then pinch the index finger to the thumb | Select along that hand's laser. Pinch twice quickly to open the focused detail. |
| Hold your right thumb against the side of your index finger | Move the whole hand forward, back or sideways to travel. Return to the centre of the pad or release to stop. |
| Hold the thumb still until the wrist says **Release to jump** | Aim the arc with your wrist and lift your thumb to jump. |
| Tap the same spot briefly | Cast a curved jump arc. Aim with your wrist and tap again to jump to the ring. |
| Swipe your right thumb left or right along the side of your index finger | Turn smoothly in that direction. Keep the thumb displaced to continue turning. |
| Pinch both index fingers to their thumbs | Move both hands together to pan. Twist the pair to turn. Spread them apart to zoom in or bring them together to zoom out. |
| Hold both hands open and shoulder-width in front of your chest, then lower both together | Enter street mode. You can also tap **Walk the streets** on WristOS. |
| Sweep both open hands outward and back, then reach forward again | Swim where you look. The forward reach recovers the stroke. |
| Make two loose fists or pinch each thumb to its middle finger, then pull back or push forward | Swim forward or backward. |
| Push both hands down or sweep both up | Rise or sink. Push down firmly to lift off from the floor. |
| Sweep both hands together to either side | On foot, rotate the scene in place. In flight, swim sideways with both hands closed. |
| On foot, pull one arm back as the other reaches forward | Crawl toward the door you face. Keep alternating to follow the corridor. |
| On foot, pinch one index finger to its thumb and pull toward your chest | Pull yourself forward. Open the hand, reach ahead and repeat with the other hand. |
| In flight, pull one closed hand back while the other reaches forward | Turn toward the hand you pull back. |
| On foot, pinch and push away, then release and repeat with the other hand | Crawl backward without turning. With open hands, pause first, push both hands away together, then alternate. Rest for a second to resume forward travel. |
| Walk or swim through a lit arch, touch it, or point and pinch at it from nearby | Enter the building or take the room exit. |
| Touch the city floor, or point at it and pinch | Descend to street level near the spot you picked. |
| Point at open sky from the street and pinch | Return to the city overview. |
| Touch a building, wall or Clippy | Get a visual and audio response. Touch Clippy to talk or send the question. |

For precise movement, keep both hands closed through the stroke. Open either hand to reset for the next stroke without
swimming back. You can lift off in streets and rooms, pass over roofs in the city, and sink back to the floor.
Room ceilings cap your rise, and corridors keep you on the passage floor. On foot, **STATUS** offers a way
back to the street or city overview.

For the right-hand thumbstick, close WristOS and touch the side of the index finger between the knuckles.
Hold until a small pad appears under your wrist. Move about 3 cm from centre to start and 11 cm for full speed.
The curved arc replaces the selection lasers. For a jump, keep the wrist still until **Release to jump** appears,
then lift your thumb. You can also tap once to aim without holding contact. Tilt your whole hand to
move the landing ring. Tap again to jump, or tap with no ring to cancel. A red arc means you cannot land there.
Releasing after a walk or turn never confirms a jump.

Approach **TRUE**, **FALSE** or **BACK** anywhere inside the lit opening. Keep moving forward to follow the
corridor around bends. You can alternate pulls with relaxed hands, or pinch and pull with one hand at a time.
Moving the thumbstick hand backward retraces your steps. The jump ring follows the slope inside a corridor. You can also point and pinch at a door to skip the walk.

With two index pinches, frame the target between your hands. Move both hands together to drag the scene.
In flight or on a tabletop, spreading your hands from 40 to 60 cm gives roughly 1.5× magnification.
In flight you move toward the target. On a tabletop the model grows in place.
On foot, a 20 cm pull moves you about a metre. Crawling and dragging the ground with two pinches
use the same pace in both directions. Spread to step closer. Sweep both hands sideways about 30 cm
for a quarter turn. With open hands, return to centre and pause briefly before another sweep.
With two pinches, slide or twist to turn, then release before reaching back. To strafe, use the
left controller stick or move the right-hand thumbstick sideways.

### WristOS

Touch your left forearm with your right hand to open **WristOS** in front of you. Lift away and touch it
again to hide the panel. Pinch the title bar with either hand to move it within your play space, then
release to leave it in place. Close the panel to resume swimming and scene gestures.
With controllers, hold the left grip and click the left stick to open or close it.

- **VIEWS**: switch among City, Street walk, Call graph, Basic block graph, block rooms, and the room map.
- **XR** shows the current environment. Tap **Exit VR** or **Exit XR** to return to the browser.
  Tap **Enter XR** for passthrough or **Enter VR** for the virtual world. If the browser needs
  another tap, use the highlighted button above the radar. Unavailable modes are dimmed.
- **FILES** manages the cities in your radare2 session. Choose **Add file** or run `:open` in **TERM**
  to open another file alongside the current one. Tap a file under **Open cities** to switch to it.
  **Close current file** takes you to the next city or returns to the picker when you close the last one.
  In the picker, tap a folder to browse the host computer or a file to open it. Use **Filter / path**
  to narrow the list by name, or tap **Path** on the keyboard to enter a path and press **Open**.
- **STATUS**: view, file, selection, seek, scale and street navigation.
- **SELECT**: the selection's callers, callees and strings. Open one to go there.
- **NAV**: your navigation history, newest first.
- **HELP**: headset gestures and controls.
- **TERM**: run radare2 commands and read up to 24 lines of 65 columns at a time. Use the angled keyboard below
  the display to recall commands, scroll output, or run the command with **Return** on the right. With a
  paired keyboard, Enter runs a command, Up and Down recall commands, and Page Up and Page Down scroll.
  Touch the output with either index finger. Drag down for older lines or up for newer ones. Lift to stop.
- **CLIPPY** (experimental): summon or dismiss r2clippy, talk to him, turn **Voice** on or off, start a new
  conversation and reopen earlier replies.

Tap tabs and buttons with either index finger. Type with any finger or thumb on either hand. Both lasers
disappear as your hands approach the keyboard. Keys highlight under your fingertips and flash when pressed.
Lift your finger to repeat a key. Pull both hands back to aim a laser and pinch, or use a controller trigger.
**Shift** enters capital letters and **Symbols** opens punctuation. **HEX**
opens a keypad for 0–9 and A–F, with a dedicated **0x** key. **TEXT** returns to QWERTY.

### r2clippy in the headset (experimental)

Summon Clippy from the **CLIPPY** wrist tab (or with `?` before entering VR). He floats at arm's length,
front left and a little low, and turns to face you. He stays put while you look around and catches up once you
have looked well away. He keeps his size at every world scale. Touch him, or point at him and pinch or pull
the trigger to talk. A magenta ring pulses while he listens, and his bubble shows what he hears. He sends the
question when you stop speaking or activate him again. His steps, replies and fortunes appear in the bubble
over his head and are read aloud as on the desktop. Point at a long reply and pull the trigger to turn the page;
pages also turn by themselves. Questions go through the same r2ai tools as on the desktop, so "take me to main"
flies you there in the headset.

To move Clippy, reach for him with either hand and pinch your thumb and index finger together beside him.
Move your hand while holding the pinch, then open your fingers to leave him there. Dismiss and summon him
again to bring him back beside you.

Talking needs browser speech recognition over HTTPS or localhost (see above), with microphone permission for
the site. If the headset browser has no speech recognition, the CLIPPY tab and his bubble say so.

The Quest browser has no speech synthesis, so there, and in any browser that can't speak (no voices), Clippy's
replies are read by r3's server instead: [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) through
`kokoro-js`, in English with a natural female voice (`af_heart`), on the server's CPU (about a second per
sentence). The page asks for a sentence or two at a time and plays them through Web Audio, which works in the
headset. The first time a headset needs the voice, the server downloads the model (~325 MB) into
`~/.cache/r3/models` (or `R3_MODELS`). Browsers with their own voices never use it. The CLIPPY tab shows which
voice is in use and how the last attempt went, and **Test voice** says a line.

Camera flights move you with them: a short blink re-aims you towards the subject, and a
vignette narrows your peripheral view while you move. In tabletop mode, flights don't move you; the miniature
re-centres when the view changes.

The bloom, CRT pass and ground reflection are desktop-only. They'd cost too much per eye, and the post-processing
chain can't render into the XR framebuffer. Materials apply the same ACES tone mapping instead.

## Audio

Everything is synthesised with Web Audio; there are no samples. The layers are detuned saw pads through a
resonant filter, a sub bass with side-chain pumping, a ping-pong-delayed arpeggiator, soft drums, a rain bed,
FM data chirps and a generated convolution reverb.

The key, mode, progression and tempo are derived from the binary's sha256, so every binary has its own track.
The filter follows the entropy at the current seek, and the function view is darker and more rhythmic.

## Layout

```
install-deps.sh
server/       express + ws; r2pipe over stdio (one r2 per connection), fs browser
src/model.ts  exact call graph / string refs, shared by every view
src/scene/    engine, camera rig (orbit/drone), city, call web, focus layer, constellation,
              CFG core (+ dagre worker), ribbons (screen-space lines), halo, relays, world
src/audio/    procedural score + sfx
src/ui/       boot, picker, HUD, Inspector, palette, minimap, xterm shell
src/xr/       WebXR: headset rig, controllers, comfort, in-headset text cards, r2clippy in the headset
src/xr/hands/ the data gloves: GLBs built by scripts/blender/hands (npm run hands), rigid skinning,
              button-driven poses (IWER hand poses, MIT), per-joint glow
src/xr/wrist/  WristOS: tabs, screen, keypad labels and fingertip pokes
scripts/      snap.ts (headless screenshots), wstest.ts (protocol smoke test),
              graphcheck.ts (call graph vs r2 axtj/afxj), navtest.ts (navigation e2e),
              xrtest.ts + xrmock.js (WebXR e2e against a mocked headset),
              xrclippytest.ts (r2clippy in the mocked headset, with a scripted microphone)
```

## Dev helpers

`npm run dev:live` on localhost and `npm run dev:vr` on Wi-Fi let you edit the world while a headset is presenting.
Save `src/world/facade.world.ts` or replace `src/world/facade.png` to update building surfaces in place.
Edit `sky.world.ts`, `ground.world.ts`, `motes.world.ts`, or `rain.world.ts` in the same directory to change the environment.
Edit `city.world.ts` to change the tower layout, spacing, dimensions, and roof shape even from inside a room.
Use the `towers` field to resize an individual building by function name or hexadecimal address.
Edit `rooms.world.ts` for room dimensions, corridor profiles, and finishes. Use `control-flow.world.ts`
and `constellation.world.ts` for the graph materials.
Add a `<name>.world.ts` file that exports a function returning a `PropsRecipe` to add instanced props. Delete the file to remove them.
Each batch can use a primitive or custom vertex buffers, an imported texture, and an instanced GLSL material.
Use `scope: 'room'` for coordinates relative to the occupied room, with an optional `block` address.
Export `analysis = true` to receive a read-only `WorldAnalysis` snapshot in the world script's default function.
The build process publishes a revision that the current scene applies without reloading the page or reopening the binary.
Build errors leave the last working appearance visible. See the [live editing plan](docs/live-world-reload.md) for the architecture and verification targets.

In VR or MR, open **DEV** on WristOS to inspect revisions, pause or apply builds, roll back, or edit world source.
For Wi-Fi, enter the pairing code printed by the server before opening source. The editor supports the wrist keys
or a paired physical keyboard. Save to run the same compiler as a host-editor save. If the file changed on the host,
WristOS reports the conflict so you can reopen the latest source.

```sh
npm run typecheck
npx tsx scripts/citycheck.ts                        # open, switch and close files with local r2
npm run test:live                                   # live editing in mocked VR/MR with real r2
R3_LIVE_STRESS=100 npm run test:live                 # repeat swaps and check renderer resource counts
npx tsx scripts/wstest.ts /usr/bin/grep              # needs the server running
npx tsx scripts/graphcheck.ts /usr/bin/ssh fcn.00062ee0   # call graph == r2's axtj/afxj
npx tsx scripts/navtest.ts /usr/bin/ssh              # end-to-end navigation test (needs `npm run dev`)
npx tsx scripts/xrtest.ts /usr/bin/ssh shots/xr     # WebXR e2e with a mocked headset; saves stereo frames
npx tsx scripts/xrclippytest.ts /tmp/r3-navigation-fixture   # r2clippy in the headset; needs r2ai and a model
npx playwright install chromium                      # once
npm run hands                                        # rebuild the glove GLBs (needs Blender 4.2+)
FN=fcn.00062ee0 npm run snap -- /usr/bin/ssh shots  # needs `npm run dev`; writes shots/*.png
```
