# Squidly integration

The original game, including its friend and computer modes, menus and animations,
is controlled through Squidly access buttons placed over the canvas controls.
Either person can operate the game; the Squidly host coordinates shared actions.
The host must be connected for participant actions to be accepted.
Native Phaser button input and access-button activation use the same shared
action coordinator; neither executes a local-only gameplay callback in Squidly.
Settings-background dismissal also submits a shared action. A peer's temporary
button fade does not invalidate an otherwise available action from the other peer.

The shared action log includes the starting player and dice results. Reconnecting
clients calculate the current board directly from those results and restore
positions, turns, opponent selection and open menus without replaying past
animations. Live actions still use the original animations; each peer waits for
its current roll to finish before animating the next one, including computer turns.
The log is limited to Squidly's 5 KB per value; if that limit is
reached, synchronization stops with an error instead of losing actions.
Mute/unmute is an explicit shared state in Squidly, including after refresh and
restart. New sessions start with sound enabled; standalone play retains the
original locally saved sound preference.

On desktop Squidly, Howler keeps its initial audio context open during startup
so it cannot interrupt the platform's pending audio-output selection. The
original mobile and standalone audio-context workaround remains unchanged.

During an active match, only the Squidly host sees the Atlas 5 Pause button beside
Settings. It opens the existing-style pause panel on both screens, freezing game
timers, tweens and animations and blocking every other control, including sound.
Only the host can select Resume; participant pause/resume requests are rejected.
Refreshing either peer preserves the paused state without replaying history.
A roll interrupted by pause continues on existing peers when resumed; a refreshed
peer restores its recorded result directly. Computer turns also wait for Resume.
The pause control is not shown in standalone play.

For local development, serve the project root over HTTP so that both this
directory and `utilities/squidly-utils.js` are available. Outside Squidly the
game runs locally without shared state. The browser also needs access to the
utility module's CDN imports when Squidly has not already supplied the access
button element. `info.json` contains the app metadata required by Squidly; the
app and its assets must be hosted at a reachable URL for platform registration.

The workspace Live Server settings use port 5502 and enable CORS, matching the
provided configuration. The Squidly API quick start instead uses port 5501.
The workspace root entry point loads this game for Squidly's Local 5502 app;
the game remains available directly at `game/snakes-n-ladders/index.html`.

## Testing

From this game directory, run `node --test tests\sync-input.test.cjs` for regression
tests and the near-limit history restoration benchmark (p95 below 16.7 ms).

With Live Server running, open
`http://127.0.0.1:5502/game/snakes-n-ladders/tests/browser-suite.html`.
The browser suite runs the real game in two iframes using an asynchronous,
primitive-value-only test transport. It covers both wheel outcomes, actual audio
mute state, access and keyboard activation, gameplay, menus, refresh, computer
turns, replay, host-only pause/resume, blocked input, paused refresh, actual engine
freeze/resume and adapter frame performance. Test sound preferences are isolated
from saved preferences; no real Squidly session data is read or written.

These tests do not replace host/participant testing in a real Squidly session.
