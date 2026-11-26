import { firebaseConfig } from "./firebase-config.js";

const FIREBASE_VERSION = "10.12.2";
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const CODE_CHARS = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const $ = (id) => document.getElementById(id);

let fb = null;              // { db, uid, ref, onValue, runTransaction, get }
let ready = false, online = false;
let mode = null;            // "online" | "local"
let code = null, gameRef = null, unsub = null, loadTimer = null;
let game = null, prevBoard = null, prevKey = null;
let busy = false, joinTried = null;

/* ---------- game model ---------- */
// Stored shape: board "X-O------", winner/line "-" when none, o missing until someone joins.
const emptyBoard = () => ["", "", "", "", "", "", "", "", ""];
const other = (s) => (s === "X" ? "O" : "X");
const boardToStr = (b) => b.map((v) => v || "-").join("");

function clean(d) {
  if (!d || typeof d !== "object") return null;
  const n = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const s = d.score && typeof d.score === "object" ? d.score : {};
  const b = typeof d.board === "string" && /^[-XO]{9}$/.test(d.board) ? d.board : "---------";
  return {
    board: [...b].map((c) => (c === "-" ? "" : c)),
    turn: d.turn === "O" ? "O" : "X",
    starter: d.starter === "O" ? "O" : "X",
    winner: d.winner === "X" || d.winner === "O" || d.winner === "draw" ? d.winner : "",
    line: typeof d.line === "string" && /^[0-8]{3}$/.test(d.line) ? [...d.line].map(Number) : [],
    x: typeof d.x === "string" ? d.x : null,
    o: typeof d.o === "string" ? d.o : null,
    score: { X: n(s.X), O: n(s.O), draw: n(s.draw) },
    round: n(d.round),
  };
}

function toDoc(g) {
  const doc = {
    x: g.x,
    board: boardToStr(g.board),
    turn: g.turn,
    starter: g.starter,
    winner: g.winner || "-",
    line: g.line.length === 3 ? g.line.join("") : "-",
    score: { X: g.score.X, O: g.score.O, draw: g.score.draw },
    round: g.round,
    updatedAt: Date.now(),
  };
  if (g.o) doc.o = g.o;
  return doc;
}

function newGame(x, starter = "X") {
  return { x, o: null, board: emptyBoard(), turn: starter, starter, winner: "", line: [], score: { X: 0, O: 0, draw: 0 }, round: 0 };
}

function outcome(b) {
  for (const l of LINES) {
    const [a, c, e] = l;
    if (b[a] && b[a] === b[c] && b[a] === b[e]) return { winner: b[a], line: l };
  }
  return { winner: b.every(Boolean) ? "draw" : "", line: [] };
}

// Pure: apply a move, or return null if it isn't allowed.
function applyMove(g, i, seat) {
  if (!g || g.winner || g.board[i] || seat !== g.turn) return null;
  const board = g.board.slice();
  board[i] = seat;
  const r = outcome(board);
  const score = { ...g.score };
  if (r.winner) score[r.winner === "draw" ? "draw" : r.winner] += 1;
  return { ...g, board, turn: other(seat), winner: r.winner, line: r.line, score };
}

function nextRound(g) {
  const starter = other(g.starter);
  return { ...g, board: emptyBoard(), turn: starter, starter, winner: "", line: [], round: g.round + 1 };
}

function genCode() {
  const r = new Uint32Array(4);
  crypto.getRandomValues(r);
  return Array.from(r, (v) => CODE_CHARS[v % CODE_CHARS.length]).join("");
}

/* ---------- connection ---------- */
async function connect() {
  try {
    if (!firebaseConfig.databaseURL) throw new Error("databaseURL is not set in firebase-config.js");
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/`;
    const [appMod, authMod, dbMod] = await Promise.all([
      import(base + "firebase-app.js"),
      import(base + "firebase-auth.js"),
      import(base + "firebase-database.js"),
    ]);
    const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(firebaseConfig);
    const auth = authMod.getAuth(app);
    const cred = await authMod.signInAnonymously(auth);
    fb = {
      db: dbMod.getDatabase(app),
      uid: cred.user.uid,
      ref: dbMod.ref,
      onValue: dbMod.onValue,
      runTransaction: dbMod.runTransaction,
      get: dbMod.get,
    };
    online = true;
  } catch (e) {
    console.warn("Online play unavailable:", e);
    online = false;
  }
  ready = true;
  setOnline();
  if (mode !== "local") route();
}

/* ---------- views ---------- */
function showLobby() { $("lobby").hidden = false; $("play").hidden = true; }
function showPlay() { $("lobby").hidden = true; $("play").hidden = false; }

function setStatus(text, sub) {
  const el = $("status");
  el.textContent = text;
  if (sub) { const s = document.createElement("small"); s.textContent = sub; el.appendChild(s); }
}
function setLobbyNote(text, isErr) {
  const el = $("onlineNote");
  el.textContent = text;
  el.classList.toggle("err", !!isErr);
}
function setOnline() {
  $("newBtn").disabled = !online;
  $("joinBtn").disabled = !online;
  if (!ready) setLobbyNote("Connecting…");
  else if (online) setLobbyNote("You're connected. Start a game or join one with a code.");
  else if (!navigator.onLine) setLobbyNote("You're offline. You can still play on this device.", true);
  else setLobbyNote("Online play isn't available right now. You can still play on this device.", true);
}

/* ---------- routing ---------- */
function hashCode() {
  const m = /^#game-([A-Z0-9]{4})$/.exec(location.hash);
  return m ? m[1] : null;
}
function route() {
  const c = hashCode();
  if (!c) {
    if (mode === "online") closeGame();
    if (mode !== "local") showLobby();
    return;
  }
  if (!ready) { closeGame(); showPlay(); clearBoard(); setStatus("Connecting…"); return; }
  if (!online) {
    closeGame(); showLobby();
    setLobbyNote(`Can't open game ${c} without a connection. You can still play on this device.`, true);
    return;
  }
  openGame(c);
}
window.addEventListener("hashchange", route);

/* ---------- online game ---------- */
function closeGame() {
  if (unsub) { unsub(); unsub = null; }
  clearTimeout(loadTimer);
  mode = null; code = null; gameRef = null; game = null; joinTried = null; busy = false;
  $("playNote").textContent = "";
}

function openGame(c) {
  if (mode === "online" && code === c && unsub) return;
  closeGame();
  mode = "online"; code = c;
  const r = fb.ref(fb.db, "games/" + c);
  gameRef = r;
  showPlay(); clearBoard();
  $("codeChip").hidden = false;
  $("codeText").textContent = c;
  setStatus(`Loading game ${c}…`);
  loadTimer = setTimeout(() => {
    if (!game) setStatus("Can't reach the game yet.", "Check your connection. It will load as soon as it connects.");
  }, 10000);
  unsub = fb.onValue(r, (snap) => {
    if (gameRef !== r) return;
    clearTimeout(loadTimer);
    if (!snap.exists()) {
      game = null; clearBoard();
      setStatus(`No game with code ${c}.`, "Check the code with your friend, or go back and start a new game.");
      return;
    }
    game = clean(snap.val());
    maybeJoin();
    render();
  }, () => {
    clearTimeout(loadTimer);
    setStatus("Can't open this game.", "Go back and try again, or start a new game.");
  });
}

function maybeJoin() {
  if (!game || mode !== "online" || joinTried === code) return;
  if (game.x === fb.uid || game.o === fb.uid || game.o) return;
  joinTried = code;
  const r = gameRef;
  fb.runTransaction(r, (cur) => {
    const g = clean(cur);
    if (!g || g.o || g.x === fb.uid) return; // abort: nothing to claim
    return toDoc({ ...g, o: fb.uid });
  }).catch((e) => { if (gameRef === r) writeError(e); });
}

function writeError(e) {
  console.warn(e);
  const msg = /permission/i.test(String(e && (e.code || e.message)))
    ? "That move wasn't allowed. The game may have changed; check the board."
    : "Couldn't save that. Check your connection and try again.";
  $("playNote").textContent = msg;
}

async function createGame() {
  if (!online) return;
  $("newBtn").disabled = true;
  setLobbyNote("Creating a game…");
  try {
    for (let tries = 0; tries < 6; tries++) {
      const c = genCode();
      const res = await fb.runTransaction(fb.ref(fb.db, "games/" + c), (cur) => (cur ? undefined : toDoc(newGame(fb.uid))));
      if (res.committed) { location.hash = "game-" + c; setOnline(); return; }
    }
    throw new Error("Couldn't find a free game code");
  } catch (e) {
    console.warn(e);
    $("newBtn").disabled = false;
    setLobbyNote("Couldn't create a game. Check your connection and try again.", true);
  }
}

/* ---------- local game ---------- */
function startLocal() {
  closeGame();
  if (hashCode()) history.replaceState(null, "", location.pathname + location.search);
  mode = "local";
  game = newGame(null);
  prevBoard = null;
  $("codeChip").hidden = true;
  showPlay();
  render();
}

/* ---------- moves ---------- */
function mySeat() {
  if (!game) return null;
  if (mode === "local") return game.turn;
  if (game.x === fb.uid) return "X";
  if (game.o === fb.uid) return "O";
  return null;
}
function canMove() {
  if (!game || game.winner || busy) return false;
  if (mode === "local") return true;
  return !!game.x && !!game.o && mySeat() === game.turn;
}

async function move(i) {
  if (!canMove() || game.board[i]) return;
  if (mode === "local") { game = applyMove(game, i, game.turn) || game; render(); return; }
  const seat = mySeat();
  const r = gameRef;
  busy = true; render();
  try {
    await fb.runTransaction(r, (cur) => {
      const g = clean(cur);
      if (!g || !g.o) return;
      const s = g.x === fb.uid ? "X" : g.o === fb.uid ? "O" : null;
      if (s !== seat) return;
      const next = applyMove(g, i, s);
      return next ? toDoc(next) : undefined;
    });
    $("playNote").textContent = "";
  } catch (e) { if (gameRef === r) writeError(e); }
  finally { if (gameRef === r) { busy = false; render(); } }
}

async function playAgain() {
  if (!game || !game.winner) return;
  if (mode === "local") { game = nextRound(game); render(); return; }
  if (!mySeat() || busy) return;
  const r = gameRef;
  busy = true;
  try {
    await fb.runTransaction(r, (cur) => {
      const g = clean(cur);
      if (!g || !g.winner) return;
      return toDoc(nextRound(g));
    });
  } catch (e) { if (gameRef === r) writeError(e); }
  finally { if (gameRef === r) { busy = false; render(); } }
}

/* ---------- rendering ---------- */
const X_SVG = '<svg viewBox="0 0 100 100" aria-hidden="true"><path class="m x" pathLength="1" d="M24 24 L76 76"/><path class="m x x2" pathLength="1" d="M76 24 L24 76"/></svg>';
const O_SVG = '<svg viewBox="0 0 100 100" aria-hidden="true"><circle class="m o" pathLength="1" cx="50" cy="50" r="27" transform="rotate(-90 50 50)"/></svg>';

function clearBoard() {
  $("board").innerHTML = "";
  $("winline").innerHTML = "";
  $("againBtn").hidden = true;
  $("pX").classList.remove("active"); $("pO").classList.remove("active");
  $("nameX").textContent = "Player X"; $("nameO").textContent = "Player O";
  $("winsX").textContent = "0 wins"; $("winsO").textContent = "0 wins";
  $("draws").textContent = ""; $("draws").append("0", document.createElement("br"), "draws");
  prevBoard = null; prevKey = null;
}

function label(seat) {
  if (mode === "local") return "Player " + seat;
  const id = seat === "X" ? game.x : game.o;
  if (!id) return "Waiting…";
  if (id === fb.uid) return "You";
  return seat === "X" ? "Player X" : "Player O";
}

function renderPlayers() {
  $("nameX").textContent = label("X");
  $("nameO").textContent = label("O");
  const w = (n) => n + (n === 1 ? " win" : " wins");
  $("winsX").textContent = w(game.score.X);
  $("winsO").textContent = w(game.score.O);
  $("draws").textContent = "";
  $("draws").append(String(game.score.draw), document.createElement("br"), game.score.draw === 1 ? "draw" : "draws");
  const live = !game.winner && (mode === "local" || (game.x && game.o));
  $("pX").classList.toggle("active", !!live && game.turn === "X");
  $("pO").classList.toggle("active", !!live && game.turn === "O");
}

function renderStatus() {
  const seat = mySeat();
  if (mode === "local") {
    if (game.winner === "draw") return setStatus("Draw.", "Nobody got three in a row.");
    if (game.winner) return setStatus(game.winner + " wins!", "Player " + other(game.starter) + " starts the next round.");
    return setStatus(game.turn + " to move", game.board.every((v) => !v) ? "Tap a square to place your mark." : "");
  }
  const watching = "You're watching. Both seats are taken.";
  if (!seat && game.x && game.o) {
    if (game.winner === "draw") return setStatus("Draw.", watching);
    if (game.winner) return setStatus(game.winner + " wins.", watching);
    return setStatus(game.turn + " to move", watching);
  }
  if (!seat) return setStatus(`Joining game ${code}…`);
  if (!game.x || !game.o) return setStatus("Waiting for your friend to join", `Tap Invite to send them a link, or tell them the code ${code}.`);
  if (game.winner === "draw") return setStatus("Draw.", "Press Play again for another round.");
  if (game.winner) return game.winner === seat
    ? setStatus("You win!", "Press Play again for another round.")
    : setStatus("Your friend wins.", "Press Play again for a rematch.");
  return game.turn === seat
    ? setStatus("Your move", `You're ${seat}.`)
    : setStatus("Waiting for your friend…", `You're ${seat}.`);
}

function renderBoard() {
  const key = mode === "online" ? code : "local";
  const same = prevKey === key && prevBoard;
  const enabled = canMove();
  const ghost = mode === "local" ? game.turn : mySeat();
  const boardEl = $("board");
  boardEl.innerHTML = "";
  game.board.forEach((v, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cell";
    b.setAttribute("role", "gridcell");
    b.setAttribute("aria-label", `Row ${Math.floor(i / 3) + 1}, column ${(i % 3) + 1}, ${v || "empty"}`);
    if (v) {
      b.innerHTML = v === "X" ? X_SVG : O_SVG;
      b.disabled = true;
      if (same && !prevBoard[i]) b.classList.add("fresh");
      b.firstChild.style.transform = `rotate(${((i * 37) % 9) - 4}deg)`;
    } else {
      b.disabled = !enabled;
      if (enabled && ghost) b.innerHTML = `<span class="hint-mark">${ghost === "X" ? X_SVG : O_SVG}</span>`;
      b.addEventListener("click", () => move(i));
    }
    boardEl.appendChild(b);
  });

  const wl = $("winline");
  wl.innerHTML = "";
  if (game.line.length === 3) {
    const ctr = (k) => [50 + (k % 3) * 100, 50 + Math.floor(k / 3) * 100];
    const [ax, ay] = ctr(game.line[0]);
    const [bx, by] = ctr(game.line[2]);
    const ex = (bx - ax) * 0.18, ey = (by - ay) * 0.18;
    const ln = document.createElementNS("http://www.w3.org/2000/svg", "line");
    ln.setAttribute("x1", ax - ex); ln.setAttribute("y1", ay - ey);
    ln.setAttribute("x2", bx + ex); ln.setAttribute("y2", by + ey);
    ln.setAttribute("pathLength", "1");
    if (same && outcome(prevBoard).winner) ln.classList.add("still");
    wl.appendChild(ln);
  }
  prevBoard = game.board.slice();
  prevKey = key;
}

function render() {
  if (!game) return;
  renderPlayers();
  renderStatus();
  renderBoard();
  $("againBtn").hidden = !(game.winner && (mode === "local" || mySeat()));
}

/* ---------- invite & install ---------- */
async function invite() {
  const url = location.origin + location.pathname + "#game-" + code;
  const btn = $("shareBtn");
  const flash = (t) => { btn.textContent = t; setTimeout(() => (btn.textContent = "Invite"), 1800); };
  if (navigator.share) {
    try { await navigator.share({ title: "Tic Tac Toe", text: `Play tic tac toe with me! Game code ${code}`, url }); return; }
    catch (e) { if (e && e.name === "AbortError") return; }
  }
  try { await navigator.clipboard.writeText(url); flash("Link copied"); }
  catch (e) {
    const sel = window.getSelection(), rng = document.createRange();
    rng.selectNodeContents($("codeText")); sel.removeAllRanges(); sel.addRange(rng);
    flash("Code selected");
  }
}

let installEvent = null;
const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
function setupInstall() {
  if (standalone) return;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (ios) {
    $("installRow").hidden = false;
    $("installNote").textContent = "Install on iPhone: tap the Share button in Safari, then Add to Home Screen.";
  }
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installEvent = e;
    $("installRow").hidden = false;
    $("installBtn").hidden = false;
    $("installNote").textContent = "Adds Tic Tac Toe to your home screen.";
  });
  $("installBtn").addEventListener("click", async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice.catch(() => null);
    installEvent = null;
    $("installRow").hidden = true;
  });
  window.addEventListener("appinstalled", () => { $("installRow").hidden = true; });
}

/* ---------- wiring ---------- */
$("newBtn").addEventListener("click", createGame);
$("localBtn").addEventListener("click", startLocal);
$("againBtn").addEventListener("click", playAgain);
$("shareBtn").addEventListener("click", invite);
$("leaveBtn").addEventListener("click", () => {
  closeGame();
  if (hashCode()) location.hash = "";
  showLobby();
  setOnline();
});
$("joinCode").addEventListener("input", (e) => {
  e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
});
$("joinForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const c = $("joinCode").value;
  if (c.length !== 4) { setLobbyNote("Game codes are 4 letters or numbers, like K7QM.", true); return; }
  if (hashCode() === c) route(); else location.hash = "game-" + c;
});
window.addEventListener("online", () => { if (!online && ready) { ready = false; setOnline(); connect(); } });

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch((e) => console.warn(e)));
}

setupInstall();
route();
connect();
