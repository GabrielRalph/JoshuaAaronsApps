(function () {
  "use strict";

  const controls = document.getElementById("access-controls");
  const status = document.getElementById("sync-status");
  const closeSettings = document.createElement("access-button");
  closeSettings.setAttribute("role", "button");
  closeSettings.setAttribute("aria-label", "Close settings");
  closeSettings.setAttribute("access-group", "game");
  closeSettings.tabIndex = 0;
  closeSettings.hidden = true;
  controls.appendChild(closeSettings);
  const buttons = [];
  const names = {
    "SplashScene.onPlayDown": ["P", "Play"],
    "AudioButton.onClickAudioButton": ["M", "Toggle sound"],
    "GUI.onClickPauseButton": ["B", "Pause game"],
    "GUI.onClickSettings": ["S", "Settings"],
    "GUI.onClickDiceButton": ["D", "Roll dice"],
    "SelectOpponentLayer.onPlayerDown": ["F", "Play with a friend"],
    "SelectOpponentLayer.onAIDown": ["A", "Play against the computer"],
    "SelectOpponentLayer.onOkDown": ["O", "Start game"],
    "InstructionsLayer.onOkDown": ["I", "Close instructions"],
    "InstructionsLayer.onResumeDown": ["U", "Resume game"],
    "SettingsLayer.onClickHowToPlay": ["T", "How to play"],
    "SettingsLayer.onClickRestart": ["R", "Restart"],
    "OutcomeLayer.onClickReplay": ["Y", "Play again"]
  };
  const api = window.SquidlyAPI;
  const online = !!api;
  const statePath = "snakes-and-ladders/actions";
  const requestPath = "snakes-and-ladders/participant-request";
  let role = null, shared = null, current = 0, pending = null, failed = false;
  let board, manager, vars, constants, applying = false, die = 0, first = null;
  let queued = [], writing = false, inFlight = null, remoteRequest = null, initialized = false;
  let restoring = false, startingBoard = false;

  function fail(message, error) {
    failed = true;
    status.textContent = message;
    console.error(message, error);
  }

  function write(path, value) {
    try {
      const result = api.firebaseSet(path, value);
      if (result && typeof result.then === "function") {
        result.catch(error => fail("Game synchronization failed. Reload to reconnect.", error));
      }
    } catch (error) {
      fail("Game synchronization failed. Reload to reconnect.", error);
    }
  }

  function submit(code) {
    if (failed || restoring || pending || !shared || current !== shared.log.length) return;
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    pending = id;
    status.textContent = "";
    setTimeout(() => {
      if (pending === id) fail("Synchronization timed out. Reload to reconnect.", new Error("Action was not acknowledged"));
    }, 15000);
    if (role === "host") {
      queued.push({ id, code, participant: false });
      flush();
    } else if (role === "participant") {
      write(requestPath, JSON.stringify({ id, code }));
    } else {
      fail("Unable to identify your Squidly role.", new Error("Expected host or participant"));
    }
  }

  function flush() {
    if (failed || restoring || role !== "host" || writing || !shared || !queued.length ||
        current !== shared.log.length) return;
    const request = queued.shift();
    const code = request.code === "D" ? String(Math.floor(Math.random() * 6) + 1) :
      request.code === "O" ? (Math.random() > 0.5 ? "O" : "Q") : request.code;
    const allowed = !(request.participant && (request.code === "B" || request.code === "U")) &&
      canExecute(request.code);
    const next = {
      version: 1, log: shared.log + (allowed ? code : ""), ack: request.id,
      rejected: !allowed,
      seen: request.participant ? request.id : shared.seen,
      muted: allowed && code === "M" ? !shared.muted : shared.muted
    };
    const value = JSON.stringify(next);
    if (new TextEncoder().encode(value).length > 5000) {
      fail("This game has reached Squidly's synchronization limit.", new Error("Shared state exceeds 5 KB"));
      return;
    }
    writing = true;
    inFlight = request.id;
    write(statePath, value);
  }

  function maybeRequest() {
    if (!remoteRequest || !shared || role !== "host") return;
    if (remoteRequest.id !== shared.seen && remoteRequest.id !== inFlight &&
        !queued.some(item => item.id === remoteRequest.id)) {
      queued.push({ id: remoteRequest.id, code: remoteRequest.code, participant: true });
    }
    remoteRequest = null;
    flush();
  }

  function receive(value) {
    if (value == null) {
      initialized = true;
      if (role === "host" && !shared && !writing) {
        writing = true;
        write(statePath, JSON.stringify({ version: 1, log: "", ack: "", seen: "", muted: false }));
      }
      return;
    }
    try {
      const next = JSON.parse(value);
      if (next.version !== 1 || typeof next.log !== "string" ||
          !/^[PMSFAOQITRYCBU1-6]*$/.test(next.log) ||
          typeof next.ack !== "string" || typeof next.seen !== "string" ||
          (next.muted !== undefined && typeof next.muted !== "boolean") ||
          (shared && !next.log.startsWith(shared.log))) {
        throw new Error("Invalid or conflicting action log");
      }
      if (next.muted === undefined) {
        next.muted = [...next.log].filter(code => code === "M").length % 2 === 1;
      }
      if (!shared && next.log.length) restoring = true;
      shared = next;
      initialized = true;
      writing = false;
      inFlight = null;
      const rejected = pending === next.ack && next.rejected === true;
      if (pending === next.ack) pending = null;
      maybeRequest();
      flush();
      if (!pending) status.textContent = restoring ? "Restoring shared game..." :
        rejected ? "That action is no longer available." : "";
    } catch (error) {
      fail("Unable to read the shared game. Reload to reconnect.", error);
    }
  }

  function activeModal(scene) {
    if (!scene || !scene.sys || !scene.sys.isActive()) return null;
    for (const key of ["outcomeLayer", "pauseLayer", "tutorialLayer", "settingsLayer", "roulette", "selectOpponentLayer"]) {
      const layer = scene[key];
      if (layer && layer.scene && layer.active) return layer;
    }
    return null;
  }

  function isAvailable(item, includeFading = false) {
    const button = item.button;
    const scene = button.scene;
    if ((item.code === "B" || item.code === "U") && role !== "host") return false;
    if (!scene || !scene.sys.isActive() || !button.active || !button.input || !button.input.enabled) return false;
    if (item.code === "D" && vars && (vars.diceBlocked || vars.matchOver)) return false;
    let node = button;
    const modal = activeModal(scene);
    let inModal = !modal;
    while (node) {
      if (!node.visible || (!includeFading && node.alpha < 0.1) || !node.active) return false;
      if (node === modal) inModal = true;
      node = node.parentContainer;
    }
    return inModal;
  }

  function run(item) {
    item.callback.call(item.context);
  }

  function canExecute(code) {
    if (code === "B") return role === "host" && !!board && !!vars.currentTurn &&
      !vars.matchOver && !activeModal(board);
    if (code === "U") return role === "host" && !!board &&
      activeModal(board) === board.pauseLayer;
    if (code === "C") return !!board && activeModal(board) === board.settingsLayer;
    if (code === "D") {
      if (!board || !manager.rollReady || !vars.currentTurn || vars.matchOver || activeModal(board)) return false;
      return !vars.diceBlocked || (vars.mode === constants.VS_AI && vars.currentTurn === constants.BOT);
    }
    return buttons.some(item => item.code === code && isAvailable(item, true));
  }

  function restoreGame() {
    const log = shared.log;
    const start = Math.max(log.lastIndexOf("P"), log.lastIndexOf("R"), log.lastIndexOf("Y"));
    if (start < 0) {
      current = log.length;
      restoring = false;
      status.textContent = "";
      return;
    }
    if (!board || !board.sys.isActive()) {
      const splash = buttons.find(item => item.code === "P" && item.button.scene &&
        item.button.scene.sys.isActive());
      if (splash && !startingBoard) {
        startingBoard = true;
        splash.button.scene.scene.start("BoardScene");
      }
      return;
    }
    // Reduce recorded results without invoking animations or gameplay callbacks.
    const state = {
      mode: constants.VS_PLAYER, turn: null, turns: 0, moves: 0,
      player: 0, bot: 0, die: 0, roller: null, winner: null, modal: null
    };
    for (const code of log.slice(start + 1)) {
      if (code === "A") state.mode = constants.VS_AI;
      else if (code === "F") state.mode = constants.VS_PLAYER;
      else if (code === "B" && state.turn !== null && state.winner === null) state.modal = "pause";
      else if (code === "U" && state.modal === "pause") state.modal = null;
      else if (code === "O" || code === "Q") {
        state.turn = code === "O" ? constants.PLAYER : constants.BOT;
      } else if (code === "S") state.modal = "settings";
      else if (code === "T") state.modal = "instructions";
      else if (code === "C" || code === "I") state.modal = null;
      else if (code >= "1" && code <= "6") {
        if (!state.turn || state.winner) throw new Error("Roll outside an active match");
        state.die = Number(code);
        state.roller = state.turn;
        const chip = state.turn === constants.PLAYER ? "player" : "bot";
        const landing = manager.getLandingCell(state[chip], state.die);
        const element = manager.getBoardElement(landing);
        state[chip] = landing === 100 || !element ? landing : element.out;
        state.turns++;
        if (state.die !== 6 || state.moves !== 0) state.moves++;
        if (landing === 100) state.winner = state.turn;
        else if (state.die !== 6) {
          state.turn = state.turn === constants.PLAYER ? constants.BOT : constants.PLAYER;
        }
      }
    }
    board.restoreSharedState(state);
    current = log.length;
    restoring = false;
    status.textContent = "";
    if (state.turn === constants.BOT && state.mode === constants.VS_AI && !state.winner && state.modal !== "pause") {
      window.SquidlySnakes.interceptRoll();
    }
  }

  function replay() {
    if (!online || failed || !shared || current >= shared.log.length) return;
    if (restoring) {
      try {
        restoreGame();
      } catch (error) {
        fail("Unable to restore the shared game. Reload to reconnect.", error);
      }
      return;
    }
    const code = shared.log[current];
    const action = code === "Q" ? "O" : code;
    if (code === "C") {
      if (!board || activeModal(board) !== board.settingsLayer) return;
      current++;
      board.hideSettingsLayer();
      return;
    }
    if (code === "B") {
      if (!board || !board.sys.isActive() || !vars.currentTurn || vars.matchOver || activeModal(board)) return;
      current++;
      applying = true;
      board.pauseSharedGame();
      applying = false;
      return;
    }
    if (code === "U") {
      if (!board || activeModal(board) !== board.pauseLayer) return;
      current++;
      applying = true;
      board.resumeSharedGame();
      applying = false;
      if (manager.rollReady && vars.mode === constants.VS_AI && vars.currentTurn === constants.BOT) {
        window.SquidlySnakes.interceptRoll();
      }
      return;
    }
    if (code >= "1" && code <= "6") {
      if (!board || !board.sys.isActive() || !manager.rollReady || !vars.currentTurn || vars.matchOver) return;
      const ai = vars.mode === constants.VS_AI && vars.currentTurn === constants.BOT;
      const diceButton = buttons.find(item => item.code === "D" && isAvailable(item));
      if (!ai && (!diceButton || vars.diceBlocked)) return;
      current++;
      applying = true;
      die = Number(code);
      if (ai) manager.rollDice();
      else run(diceButton);
      die = 0;
      applying = false;
      return;
    }
    const item = buttons.find(entry => entry.code === action && isAvailable(entry));
    if (!item) return;
    current++;
    applying = true;
    first = code === "O" ? true : code === "Q" ? false : null;
    run(item);
    first = null;
    applying = false;
  }

  function update() {
    replay();
    flush();
    if (board && board.gui && board.sys.isActive()) board.gui.setPauseButtonAvailable(role === "host");
    const canClose = board && activeModal(board) === board.settingsLayer &&
      !failed && !restoring && (!online || (!!shared && !pending && current === shared.log.length));
    closeSettings.hidden = !canClose;
    if (canClose) {
      const rect = board.game.canvas.getBoundingClientRect();
      closeSettings.style.left = rect.left + "px";
      closeSettings.style.top = rect.top + "px";
      closeSettings.style.width = rect.width * 0.15 + "px";
      closeSettings.style.height = rect.height + "px";
    }
    for (let i = buttons.length - 1; i >= 0; i--) {
      const item = buttons[i];
      if (!item.button.scene) {
        item.element.remove();
        buttons.splice(i, 1);
        continue;
      }
      if (online && shared && item.code === "M" && item.muted !== shared.muted &&
          item.button.scene.sys.isActive()) {
        item.context.setMuted(shared.muted);
        item.muted = shared.muted;
      }
      const available = isAvailable(item) && !failed && !restoring && (!online || (!!shared && !pending && current === shared.log.length));
      item.element.hidden = !available;
      if (!available) continue;
      const canvas = item.button.scene.game.canvas;
      const rect = canvas.getBoundingClientRect();
      const bounds = item.button.getBounds();
      const size = item.button.scene.game.config;
      const width = bounds.width / Math.abs(item.button.scaleX || 1) * rect.width / size.width;
      const height = bounds.height / Math.abs(item.button.scaleY || 1) * rect.height / size.height;
      item.element.style.left = Math.round(rect.left + (bounds.x + bounds.width / 2) * rect.width / size.width - width / 2) + "px";
      item.element.style.top = Math.round(rect.top + (bounds.y + bounds.height / 2) * rect.height / size.height - height / 2) + "px";
      item.element.style.width = Math.round(width) + "px";
      item.element.style.height = Math.round(height) + "px";
    }
    requestAnimationFrame(update);
  }

  function closeSettingsLayer() {
    if (!board || activeModal(board) !== board.settingsLayer || failed) return;
    if (online) submit("C");
    else board.hideSettingsLayer();
  }

  window.SquidlySnakes = {
    closeSettings: closeSettingsLayer,
    register(button, callback, context) {
      const method = Object.getOwnPropertyNames(Object.getPrototypeOf(context))
        .find(name => context[name] === callback);
      const entry = names[context.constructor.name + "." + method];
      if (!entry) {
        fail("An accessible game control could not be registered: " + context.constructor.name + "." + method, new Error("Unknown control"));
        return;
      }
      const element = document.createElement("access-button");
      element.setAttribute("access-group", "game");
      element.setAttribute("access-order", String(buttons.length + 1));
      element.setAttribute("role", "button");
      element.setAttribute("aria-label", entry[1]);
      element.tabIndex = 0;
      element.hidden = true;
      const item = { button, callback, context, element, code: entry[0] };
      const activate = () => {
        if (!isAvailable(item) || failed) return;
        if (online) submit(item.code);
        else run(item);
      };
      element.addEventListener("access-click", activate);
      element.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          element.click();
        }
      });
      controls.appendChild(element);
      buttons.push(item);
      return activate;
    },
    boardReady(scene, boardManager, gameVars, gameConstants) {
      board = scene;
      manager = boardManager;
      vars = gameVars;
      constants = gameConstants;
      if (board.gui) board.gui.setPauseButtonAvailable(role === "host");
    },
    isHost() { return role === "host"; },
    firstTurn() { return first; },
    diceResult() { return die; },
    mutedState() { return online && shared ? shared.muted : null; },
    interceptRoll() {
      if (!online || applying) return false;
      if (role === "host" && shared && current === shared.log.length && !pending) submit("D");
      return true;
    }
  };

  closeSettings.addEventListener("access-click", closeSettingsLayer);
  closeSettings.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      closeSettings.click();
    }
  });

  if (!customElements.get("access-button")) {
    import("../../utilities/squidly-utils.js").catch(error => {
      document.getElementById("content").style.pointerEvents = "auto";
      fail("Accessible controls could not be loaded.", error);
    });
  }
  if (online) {
    status.textContent = "Connecting to Squidly...";
    setTimeout(() => {
      if (!shared && !failed) fail("Unable to connect to the shared game. Reload to reconnect.", new Error("Initial state timed out"));
    }, 20000);
    try {
      api.addSessionInfoListener(info => {
        role = info && typeof info.user === "string" ? info.user.toLowerCase() : null;
        if (role !== "host" && role !== "participant") {
          fail("Unable to identify your Squidly role.", new Error("Expected host or participant"));
          return;
        }
        if (initialized && !shared && role === "host" && !writing) {
          writing = true;
          write(statePath, JSON.stringify({ version: 1, log: "", ack: "", seen: "", muted: false }));
        }
        maybeRequest();
      });
      api.firebaseOnValue(statePath, receive);
      api.firebaseOnValue(requestPath, value => {
        if (value == null) return;
        try {
          const request = JSON.parse(value);
          if (typeof request.id !== "string" || !/^[PMSFAOITRYDCBU]$/.test(request.code)) {
            throw new Error("Invalid action request");
          }
          remoteRequest = request;
          maybeRequest();
        } catch (error) {
          fail("Unable to read a shared action.", error);
        }
      });
    } catch (error) {
      fail("Unable to connect to Squidly.", error);
    }
  }
  requestAnimationFrame(update);
})();
