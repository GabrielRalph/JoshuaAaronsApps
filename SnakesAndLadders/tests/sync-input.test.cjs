const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const adapter = fs.readFileSync(path.join(__dirname, "..", "squidly-game.js"), "utf8");
const bundle = fs.readFileSync(path.join(__dirname, "..", "dist", "bundle.js"), "utf8");
const bindings = bundle.slice(
  bundle.indexOf("    Button.prototype.onUp = function"),
  bundle.indexOf("    Button.prototype.onOver = function")
);

function transport() {
  const values = new Map();
  const listeners = new Map();
  const jobs = [];
  return {
    api(user) {
      return {
        addSessionInfoListener(callback) { callback({ user }); },
        firebaseOnValue(key, callback) {
          const callbacks = listeners.get(key) || [];
          callbacks.push(callback);
          listeners.set(key, callbacks);
          jobs.push(() => callback(values.get(key) ?? null));
        },
        firebaseSet(key, value) {
          values.set(key, value);
          for (const callback of listeners.get(key) || []) {
            jobs.push(() => callback(value));
          }
        }
      };
    },
    deliver() {
      while (jobs.length) jobs.shift()();
    },
    seed(log) {
      const key = "snakes-and-ladders/actions";
      const value = JSON.stringify({ version: 1, log, ack: "", seen: "" });
      values.set(key, value);
      for (const callback of listeners.get(key) || []) jobs.push(() => callback(value));
    },
    value() {
      return JSON.parse(values.get("snakes-and-ladders/actions"));
    }
  };
}

function client(api) {
  function element() {
    return {
      style: {}, hidden: false, textContent: "",
      children: [],
      setAttribute() {}, appendChild(child) { this.children.push(child); }, remove() {},
      events: {},
      addEventListener(name, callback) { this.events[name] = callback; }
    };
  }
  const elements = { "access-controls": element(), "sync-status": element() };
  const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }) };
  const scene = { sys: { isActive: () => true }, game: { canvas, config: { width: 800, height: 600 } } };
  let frame;
  const timers = [];
  const context = vm.createContext({
    window: { SquidlyAPI: api },
    document: { getElementById: id => elements[id], createElement: element },
    customElements: { get: () => true },
    TextEncoder, console,
    setTimeout(callback, delay) { timers.push({ callback, delay }); },
    requestAnimationFrame(callback) { frame = callback; }
  });
  vm.runInContext(adapter, context);
  vm.runInContext("function Button() {};\n" + bindings, context);
  class SelectOpponentLayer {
    onAIDown() { this.mode = "bot"; this.calls++; }
    onPlayerDown() { this.mode = "friend"; this.calls++; }
  }
  const layer = new SelectOpponentLayer();
  layer.mode = "friend";
  layer.calls = 0;
  const buttons = {};
  for (const [name, method, binding, event] of [
    ["bot", "onAIDown", "onDown", "pointerdown"],
    ["friend", "onPlayerDown", "onUp", "pointerup"]
  ]) {
    const button = new context.Button();
    Object.assign(button, {
      scene, active: true, visible: true, alpha: 1, input: { enabled: true },
      scaleX: 1, scaleY: 1,
      getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      on(type, callback, receiver) { this[type] = () => callback.call(receiver); }
    });
    button[binding](layer[method], layer);
    buttons[name] = () => button[event]();
  }
  return { layer, buttons, context, scene, elements, timers, tick: () => frame() };
}

test("native opponent buttons wait for shared state and update both peers exactly once", () => {
  const shared = transport();
  const host = client(shared.api("host"));
  const participant = client(shared.api("participant"));
  shared.deliver();

  participant.buttons.bot();
  assert.equal(participant.layer.calls, 0, "native input must not mutate locally");
  assert.equal(host.layer.calls, 0);
  shared.deliver();
  host.tick();
  participant.tick();
  assert.equal(host.layer.mode, "bot");
  assert.equal(participant.layer.mode, "bot");
  assert.equal(host.layer.calls, 1);
  assert.equal(participant.layer.calls, 1);

  host.buttons.friend();
  assert.equal(host.layer.mode, "bot", "pointerup must also wait for shared state");
  shared.deliver();
  host.tick();
  participant.tick();
  assert.equal(host.layer.mode, "friend");
  assert.equal(participant.layer.mode, "friend");
  assert.equal(host.layer.calls, 2);
  assert.equal(participant.layer.calls, 2);
});

test("native opponent input retains standalone gameplay", () => {
  const local = client(undefined);
  local.buttons.bot();
  assert.equal(local.layer.mode, "bot");
  local.buttons.friend();
  assert.equal(local.layer.mode, "friend");
  assert.equal(local.layer.calls, 2);
});

function attachBoard(peer) {
  const constantsStart = bundle.indexOf("var GameConstants = ");
  vm.runInContext(
    bundle.slice(constantsStart, bundle.indexOf("exports.GameConstants = ", constantsStart))
      + "\nvar GameConstants_1 = { GameConstants }; var BoardManager = {};\n"
      + bundle.slice(bundle.indexOf("    BoardManager.getLandingCell = "), bundle.indexOf("    return BoardManager;")),
    peer.context
  );
  const constants = peer.context.GameConstants;
  const manager = peer.context.BoardManager;
  let restored;
  const vars = {};
  manager.rollDice = () => {
    manager.rollReady = false;
    manager.rolls = (manager.rolls || 0) + 1;
  };
  const scene = {
    ...peer.scene,
    restoreSharedState(state) {
      restored = JSON.parse(JSON.stringify(state));
      Object.assign(vars, {
        mode: state.mode, currentTurn: state.turn, matchOver: state.winner !== null
      });
      manager.rollReady = state.turn !== null && state.winner === null;
    }
  };
  peer.context.window.SquidlySnakes.boardReady(scene, manager, vars, constants);
  return { manager, vars, scene, state: () => restored };
}

test("refresh restores positions, sixes, snakes and the next turn without replaying callbacks", () => {
  const shared = transport();
  shared.seed("PAO41426531");
  const peer = client(shared.api("participant"));
  const board = attachBoard(peer);
  shared.deliver();
  peer.tick();
  assert.deepEqual(board.state(), {
    mode: "vs ai", turn: "bot", turns: 8, moves: 8,
    player: 30, bot: 6, die: 1, roller: "player", winner: null, modal: null
  });
  assert.equal(peer.layer.calls, 0, "history must not invoke live control callbacks");
  assert.equal(board.manager.rolls || 0, 0);
  assert.equal(peer.elements["sync-status"].textContent, "");
});

test("refresh uses the latest state received while the board is loading", () => {
  const shared = transport();
  shared.seed("PFO4");
  const peer = client(shared.api("participant"));
  shared.deliver();
  shared.seed("PFO41S");
  shared.deliver();
  const board = attachBoard(peer);
  peer.tick();
  assert.equal(board.state().player, 14);
  assert.equal(board.state().bot, 1);
  assert.equal(board.state().turns, 2);
  assert.equal(board.state().modal, "settings");
});

test("refresh discards completed games before restart and restores opponent selection", () => {
  const shared = transport();
  shared.seed("PAO41426531RA");
  const peer = client(shared.api("participant"));
  const board = attachBoard(peer);
  shared.deliver();
  peer.tick();
  assert.equal(board.state().turn, null);
  assert.equal(board.state().turns, 0);
  assert.equal(board.state().mode, "vs ai");
  assert.equal(board.state().player, 0);
  assert.equal(board.state().bot, 0);
});

test("refresh preserves bounce-back and a real computer win", () => {
  for (const [log, position, winner] of [
    ["PAQ" + "6".repeat(13) + "5", 96, null],
    ["PAQ" + "6".repeat(13) + "1", 100, "bot"]
  ]) {
    const shared = transport();
    shared.seed(log);
    const peer = client(shared.api("participant"));
    const board = attachBoard(peer);
    shared.deliver();
    peer.tick();
    assert.equal(board.state().bot, position);
    assert.equal(board.state().winner, winner);
    assert.equal(board.state().turns, 14);
  }
});

test("live computer rolls wait until the peer has finished its current animation", () => {
  const shared = transport();
  shared.seed("PAQ");
  const peer = client(shared.api("participant"));
  const board = attachBoard(peer);
  shared.deliver();
  peer.tick();
  board.manager.rollReady = false;
  shared.seed("PAQ1");
  shared.deliver();
  peer.tick();
  assert.equal(board.manager.rolls || 0, 0);
  board.manager.rollReady = true;
  peer.tick();
  assert.equal(board.manager.rolls, 1);
  peer.tick();
  assert.equal(board.manager.rolls, 1, "one log entry must execute only once");
});

function attachAudio(peer, initialMuted) {
  vm.runInContext(
    "var AudioButton = function AudioButton() {};\n"
      + bundle.slice(bundle.indexOf("    AudioButton.prototype.onClickAudioButton = "),
        bundle.indexOf("    return AudioButton;")),
    peer.context
  );
  const data = { muted: initialMuted };
  peer.context.GameVars_1 = { GameVars: { gameData: data } };
  peer.context.AudioManager_1 = {
    AudioManager: {
      setAudioState(muted) { data.muted = muted; },
      playSound() {}
    }
  };
  const audio = new peer.context.AudioButton();
  audio.scene = peer.scene;
  for (const name of ["audioOnButton", "audioOffButton"]) {
    const button = new peer.context.Button();
    Object.assign(button, {
      scene: peer.scene, active: true, visible: true, alpha: 1,
      input: { enabled: true }, scaleX: 1, scaleY: 1,
      getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      on(type, callback, receiver) { this[type] = () => callback.call(receiver); }
    });
    button.onDown(audio.onClickAudioButton, audio);
    audio[name] = button;
  }
  audio.setMuted(initialMuted);
  return {
    muted: () => data.muted,
    click: () => (data.muted ? audio.audioOffButton : audio.audioOnButton).pointerdown(),
    audio
  };
}

function attachPause(peer, board) {
  peer.scene.sys = { isActive: () => false };
  board.scene.sys = { isActive: () => true };
  const controls = [];
  function button(callback, receiver, parentContainer) {
    const control = new peer.context.Button();
    Object.assign(control, {
      scene: board.scene, active: true, visible: true, alpha: 1, parentContainer,
      input: { enabled: true }, scaleX: 1, scaleY: 1,
      getBounds: () => ({ x: 0, y: 0, width: 63, height: 64 }),
      on(type, handler, context) { this[type] = () => handler.call(context); }
    });
    control.onDown(callback, receiver);
    return control;
  }
  class GUI {
    onClickPauseButton() { board.scene.pauseSharedGame(); }
    onClickDiceButton() { board.manager.rollDice(); }
    setPauseButtonAvailable(host) { this.pause.visible = host; }
    disableButtons() { controls.forEach(control => { control.input.enabled = false; }); }
    enableButtons() { controls.forEach(control => { control.input.enabled = true; }); }
  }
  class InstructionsLayer {
    constructor(scene) {
      Object.assign(this, { scene, active: true, visible: true, alpha: 1 });
      if (peer.context.window.SquidlySnakes.isHost()) {
        this.resume = button(this.onResumeDown, this, this);
      }
    }
    onResumeDown() { board.scene.resumeSharedGame(); }
    destroy() { this.active = false; }
  }
  const gui = board.scene.gui = new GUI();
  gui.pause = button(gui.onClickPauseButton, gui);
  gui.dice = button(gui.onClickDiceButton, gui);
  controls.push(gui.pause, gui.dice);
  Object.assign(peer.context, {
    GameVars_1: { GameVars: board.vars },
    InstructionsLayer_1: { InstructionsLayer }
  });
  vm.runInContext("var BoardScene = function() {};\n" +
    bundle.slice(bundle.indexOf("    BoardScene.prototype.pauseSharedGame = "),
      bundle.indexOf("    BoardScene.prototype.hideSelectOpponentLayer = ")), peer.context);
  Object.assign(board.scene, {
    time: { paused: false },
    tweens: { paused: false, pauseAll() { this.paused = true; }, resumeAll() { this.paused = false; } },
    anims: { paused: false, pauseAll() { this.paused = true; }, resumeAll() { this.paused = false; } },
    add: { existing() {} },
    pauseSharedGame: peer.context.BoardScene.prototype.pauseSharedGame,
    resumeSharedGame: peer.context.BoardScene.prototype.resumeSharedGame
  });
  const restore = board.scene.restoreSharedState;
  board.scene.restoreSharedState = state => {
    restore(state);
    if (state.modal === "pause") board.scene.pauseSharedGame();
  };
  return gui;
}

test("only host pause/resume actions synchronize and block other native and access inputs", () => {
  const shared = transport();
  shared.seed("PFO");
  const host = client(shared.api("host")), participant = client(shared.api("participant"));
  const hostBoard = attachBoard(host), participantBoard = attachBoard(participant);
  const hostGUI = attachPause(host, hostBoard), participantGUI = attachPause(participant, participantBoard);
  shared.deliver(); host.tick(); participant.tick();
  assert.equal(hostGUI.pause.visible, true);
  assert.equal(participantGUI.pause.visible, false);
  participantGUI.pause.pointerdown();
  shared.deliver();
  assert.equal(shared.value().log, "PFO");

  hostGUI.pause.pointerdown();
  assert.equal(hostBoard.vars.paused, undefined, "pause must wait for shared acknowledgment");
  shared.deliver(); host.tick(); participant.tick();
  assert.equal(shared.value().log, "PFOB");
  for (const board of [hostBoard, participantBoard]) {
    assert.equal(board.vars.paused, true);
    assert.equal(board.scene.time.paused, true);
    assert.equal(board.scene.tweens.paused, true);
    assert.equal(board.scene.anims.paused, true);
  }
  assert.equal(participantBoard.scene.pauseLayer.resume, undefined);
  hostGUI.dice.pointerdown();
  participantGUI.dice.pointerdown();
  const visible = participant.elements["access-controls"].children.filter(element => !element.hidden);
  assert.equal(visible.length, 0, "participant must have no selectable controls while paused");
  const resume = host.elements["access-controls"].children.find(element => !element.hidden);
  resume.events["access-click"]();
  shared.deliver(); host.tick(); participant.tick();
  assert.equal(shared.value().log, "PFOBU");
  for (const board of [hostBoard, participantBoard]) {
    assert.equal(board.vars.paused, false);
    assert.equal(board.scene.time.paused, false);
    assert.equal(board.scene.tweens.paused, false);
    assert.equal(board.scene.anims.paused, false);
    assert.equal(board.scene.pauseLayer.active, false);
  }
});

test("host rejects forged participant pause, resume and gameplay requests while paused", () => {
  const shared = transport();
  shared.seed("PFO");
  const host = client(shared.api("host")), board = attachBoard(host);
  const gui = attachPause(host, board);
  shared.deliver(); host.tick();
  const request = (code, id) => {
    const before = shared.value().log;
    shared.api("participant").firebaseSet("snakes-and-ladders/participant-request", JSON.stringify({ id, code }));
    shared.deliver(); host.tick();
    assert.equal(shared.value().rejected, true);
    assert.equal(shared.value().log, before);
  };
  request("B", "forged-pause");
  gui.pause.pointerdown(); shared.deliver(); host.tick();
  request("U", "forged-resume");
  request("D", "paused-roll");
  request("M", "paused-mute");
  request("S", "paused-settings");
  request("C", "paused-dismissal");
  assert.equal(board.scene.time.paused, true);
});

test("paused AI refresh restores immediately and host resume starts exactly one shared roll", () => {
  for (const role of ["host", "participant"]) {
    const shared = transport();
    shared.seed("PAQB");
    const peer = client(shared.api(role)), board = attachBoard(peer);
    attachPause(peer, board);
    shared.deliver(); peer.tick();
    assert.equal(board.state().modal, "pause");
    assert.equal(board.manager.rolls || 0, 0);
    assert.equal(board.scene.time.paused, true);
    assert.equal(Boolean(board.scene.pauseLayer.resume), role === "host");
    if (role === "host") {
      board.scene.pauseLayer.resume.pointerdown();
      shared.deliver(); peer.tick(); shared.deliver(); peer.tick(); peer.tick();
      assert.match(shared.value().log, /^PAQBU[1-6]$/);
      assert.equal(board.manager.rolls, 1);
    }
  }
});

test("mute is absolute shared state even with opposite saved preferences and peer refresh", () => {
  const shared = transport();
  const host = client(shared.api("host"));
  const participant = client(shared.api("participant"));
  const hostAudio = attachAudio(host, true);
  const participantAudio = attachAudio(participant, false);
  shared.deliver();
  host.tick();
  participant.tick();
  assert.equal(hostAudio.muted(), false);
  assert.equal(participantAudio.muted(), false);

  participantAudio.click();
  shared.deliver();
  host.tick();
  participant.tick();
  assert.equal(shared.value().muted, true);
  assert.equal(hostAudio.muted(), true);
  assert.equal(participantAudio.muted(), true);
  assert.equal(hostAudio.audio.audioOffButton.visible, true);

  const refreshed = client(shared.api("participant"));
  const refreshedAudio = attachAudio(refreshed, false);
  shared.deliver();
  refreshed.tick();
  assert.equal(refreshedAudio.muted(), true, "refresh must restore shared mute");

  hostAudio.click();
  shared.deliver();
  host.tick();
  participant.tick();
  refreshed.tick();
  assert.equal(shared.value().muted, false);
  assert.equal(hostAudio.muted(), false);
  assert.equal(refreshedAudio.muted(), false);
});

test("legacy mute logs migrate deterministically and standalone sound still toggles locally", () => {
  const shared = transport();
  shared.seed("MMM");
  const peer = client(shared.api("participant"));
  const sound = attachAudio(peer, false);
  shared.deliver();
  peer.tick();
  assert.equal(sound.muted(), true);
  const local = client(undefined);
  const localSound = attachAudio(local, true);
  localSound.click();
  assert.equal(localSound.muted(), false);
  localSound.click();
  assert.equal(localSound.muted(), true);
});

test("near-limit history restores within a frame budget without historical callbacks", () => {
  const samples = [];
  for (let i = 0; i < 50; i++) {
    const shared = transport();
    shared.seed("PFO" + "M".repeat(4800));
    assert.ok(Buffer.byteLength(JSON.stringify(shared.value())) < 5000);
    const peer = client(shared.api("participant"));
    const board = attachBoard(peer);
    const start = performance.now();
    shared.deliver();
    peer.tick();
    samples.push(performance.now() - start);
    assert.equal(board.state().turns, 0);
    assert.equal(peer.layer.calls, 0);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.floor(samples.length * 0.95)];
  assert.ok(p95 < 16.7, `p95 restore time ${p95.toFixed(2)} ms exceeds one 60 Hz frame`);
  console.log(`Near-limit restore p95: ${p95.toFixed(2)} ms (50 samples)`);
});

test("window blur and focus do not mute or unmute the game", () => {
  const changes = [];
  const base = function () {};
  base.prototype.onBlur = function () {};
  base.prototype.onFocus = function () {};
  const context = vm.createContext({
    Phaser: { Game: base },
    __extends: (d, b) => { Object.setPrototypeOf(d, b); d.prototype = Object.create(b.prototype); d.prototype.constructor = d; },
    AudioManager_1: { AudioManager: { howl: { mute: value => changes.push(value) } } }
  });
  const start = bundle.indexOf("var Game = /** @class */");
  vm.runInContext(bundle.slice(start, bundle.indexOf("}(Phaser.Game));", start) + 16) + "\nthis.Game = Game;", context);
  const game = new context.Game({});
  game.onBlur();
  game.onFocus();
  assert.deepEqual(changes, []);
});

test("participant roll is accepted while the host's ready dice button is fading in", () => {
  const shared = transport();
  shared.seed("PFO");
  const host = client(shared.api("host"));
  const board = attachBoard(host);
  shared.deliver();
  host.tick();
  class GUI {
    onClickDiceButton() { board.manager.rollDice(); }
  }
  const gui = new GUI();
  const button = new host.context.Button();
  Object.assign(button, {
    scene: host.scene, active: true, visible: true, alpha: 0,
    input: { enabled: true }, scaleX: 1, scaleY: 1,
    getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    on(type, callback, receiver) { this[type] = () => callback.call(receiver); }
  });
  button.onDown(gui.onClickDiceButton, gui);
  board.vars.diceBlocked = false;
  shared.api("participant").firebaseSet("snakes-and-ladders/participant-request",
    JSON.stringify({ id: "remote-roll", code: "D" }));
  shared.deliver();
  assert.equal(shared.value().rejected, false);
  assert.match(shared.value().log, /^PFO[1-6]$/);
  host.tick();
  assert.equal(board.manager.rolls || 0, 0, "animation still waits for visible dice control");
  button.alpha = 1;
  host.tick();
  assert.equal(board.manager.rolls, 1);
});

test("reconnecting controls remain hidden until their history has been restored", () => {
  const shared = transport();
  shared.seed("MMM");
  const peer = client(shared.api("participant"));
  assert.ok(peer.elements["access-controls"].children.every(element => element.hidden));
  shared.deliver();
  assert.ok(peer.elements["access-controls"].children.every(element => element.hidden));
  peer.tick();
  assert.ok(peer.elements["access-controls"].children.some(element => !element.hidden));
});

test("participant Replay is accepted while the host's outcome panel is fading in", () => {
  const shared = transport();
  shared.seed("PAQ" + "6".repeat(13) + "1");
  const host = client(shared.api("host"));
  const board = attachBoard(host);
  shared.deliver();
  host.tick();
  let replayed = 0;
  class OutcomeLayer {
    onClickReplay() { replayed++; }
  }
  const outcome = new OutcomeLayer();
  Object.assign(outcome, { scene: board.scene, active: true, visible: true, alpha: 0 });
  board.scene.outcomeLayer = outcome;
  const button = new host.context.Button();
  Object.assign(button, {
    scene: board.scene, active: true, visible: true, alpha: 1, parentContainer: outcome,
    input: { enabled: true }, scaleX: 1, scaleY: 1,
    getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    on(type, callback, receiver) { this[type] = () => callback.call(receiver); }
  });
  button.onDown(outcome.onClickReplay, outcome);
  shared.api("participant").firebaseSet("snakes-and-ladders/participant-request",
    JSON.stringify({ id: "remote-replay", code: "Y" }));
  shared.deliver();
  assert.equal(shared.value().rejected, false);
  assert.ok(shared.value().log.endsWith("Y"));
  host.tick();
  assert.equal(replayed, 0);
  outcome.alpha = 1;
  host.tick();
  assert.equal(replayed, 1);
});

test("a host in a background tab still approves participant actions from the shared log", () => {
  const shared = transport();
  shared.seed("PFO");
  const host = client(shared.api("host"));
  attachBoard(host);
  host.context.document.hidden = true;
  const request = (id, code, at) => {
    shared.api("participant").firebaseSet("snakes-and-ladders/participant-request", JSON.stringify({ id, code, at }));
    shared.deliver();
  };
  shared.deliver();
  request("background-roll", "D", 3);
  assert.equal(shared.value().rejected, false);
  assert.match(shared.value().log, /^PFO[1-6]$/);
  request("stale-roll", "D", 3);
  assert.equal(shared.value().log.length, 4, "a request made before the last action must be ignored");
  assert.equal(shared.value().ack, "background-roll");
  request("background-pause", "B", 4);
  assert.equal(shared.value().rejected, true);
  assert.equal(shared.value().log.length, 4);
});

test("participant continues without the host and hands back control when the host acts", () => {
  const shared = transport();
  shared.seed("P");
  const participant = client(shared.api("participant"));
  attachBoard(participant);
  shared.deliver();
  participant.tick();
  participant.buttons.bot();
  shared.deliver();
  assert.equal(shared.value().log, "P", "the host is asked first");
  participant.timers.find(timer => timer.delay === 3000).callback();
  shared.deliver();
  participant.tick();
  assert.equal(shared.value().log, "PA");
  assert.equal(participant.layer.mode, "bot");
  participant.buttons.friend();
  shared.deliver();
  participant.tick();
  assert.equal(shared.value().log, "PAF", "later actions do not wait for an absent host");
  assert.equal(participant.elements["sync-status"].textContent, "");

  const host = client(shared.api("host"));
  attachBoard(host);
  shared.deliver();
  host.tick();
  host.buttons.bot();
  shared.deliver();
  host.tick();
  participant.tick();
  assert.equal(shared.value().log, "PAFA");
  participant.buttons.friend();
  assert.equal(shared.value().log, "PAFA", "a returned host approves actions again");
  shared.deliver();
  assert.equal(shared.value().log, "PAFAF");
  assert.equal(shared.value().by, "host");
});

test("participant triggers exactly one computer roll while the host is in the background", () => {
  const shared = transport();
  shared.seed("PAQ");
  const host = client(shared.api("host"));
  attachBoard(host);
  host.context.document.hidden = true;
  const participant = client(shared.api("participant"));
  const board = attachBoard(participant);
  shared.deliver();
  participant.tick();
  shared.deliver();
  assert.match(shared.value().log, /^PAQ[1-6]$/);
  participant.tick();
  participant.tick();
  shared.deliver();
  assert.equal(board.manager.rolls, 1);
  assert.equal(shared.value().log.length, 4);
});

test("a conflicting shared log is restored instead of stopping synchronization", () => {
  const shared = transport();
  shared.seed("PFO1");
  const peer = client(shared.api("participant"));
  const board = attachBoard(peer);
  let restarts = 0;
  Object.assign(board.scene, {
    time: { paused: true }, anims: { resumeAll() {} },
    scene: { restart() { restarts++; } }
  });
  shared.deliver();
  peer.tick();
  assert.equal(board.state().player, 1);
  shared.seed("PFO2");
  shared.deliver();
  assert.equal(restarts, 1);
  assert.equal(board.scene.time.paused, false);
  peer.context.window.SquidlySnakes.boardReady(board.scene, board.manager, board.vars, peer.context.GameConstants);
  peer.tick();
  assert.equal(board.state().player, 2);
  assert.doesNotMatch(peer.elements["sync-status"].textContent, /Reload/);
});
