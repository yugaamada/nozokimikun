// --- 設定値と状態 ---
let videoEl, canvasEl, ctx;
let model = null;
let stream = null;

let running = false;
let ownerBox = null;           // 自分の顔の矩形（校正後に使用）
let consecOtherFace = 0;       // 「自分以外の顔」が連続で映ったフレーム数
let framesThreshold = 3;      // これ以上で警告
let lastDetectTime = 0;
const DETECT_INTERVAL_MS = 45; // 検出間隔（負荷対策）
let drawBoxes = true;

let ownerVel = { vx: 0, vy: 0, vw: 0, vh: 0 };   // 位置・サイズの速度
let ownerConf = 0;                          // 0..1 で自分トラッキングの確信度
let lostFrames = 0;
const REACQUIRE_GRACE = 6;                  // 再取得時の警告抑制フレーム数
let graceCount = 0;

let openOnAlert = false;         // 検知時にタブを開くか
let alertOpenUrl = "";           // 開くURL

let ownerRegistered = false;

let lastActionAt = 0;                  // 直近で「キャプチャ or タブオープン」を実行した時刻(ms)
const ACTION_COOLDOWN_MS = 10_000;     // 10秒

let flModel = null; 

function inCooldown(){
  return (Date.now() - lastActionAt) < ACTION_COOLDOWN_MS;
}
function remainingCooldownMs(){
  const left = ACTION_COOLDOWN_MS - (Date.now() - lastActionAt);
  return Math.max(0, left);
}

let lastIntruderBox = null;

const logEvents = [];

const COOKIE_SECURE = (location.protocol === 'https:' || location.hostname === 'localhost');

function setCookie(name, value, days = 180) {
  const d = new Date();
  d.setTime(d.getTime() + days * 24 * 60 * 60 * 1000);
  let cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value || '')}; expires=${d.toUTCString()}; path=/; samesite=lax`;
  if (COOKIE_SECURE) cookie += '; secure';
  document.cookie = cookie;
}
function getCookie(name) {
  const nameEQ = encodeURIComponent(name) + '=';
  const parts = document.cookie.split(';');
  for (let c of parts) {
    c = c.trim();
    if (c.indexOf(nameEQ) === 0) return decodeURIComponent(c.substring(nameEQ.length));
  }
  return null;
}

$(async function () {
  videoEl = document.getElementById('camera');
  canvasEl = document.getElementById('overlay');
  ctx = canvasEl.getContext('2d');

  // UIイベント
  $('#framesThreshold').on('input change', function () {
    framesThreshold = Number(this.value);
    $('#framesVal').text(framesThreshold);
  });
  $('#optBeep').on('change', () => { /* noop */ });
  $('#optFlash').on('change', () => { /* noop */ });
  $('#optBoxes').on('change', function () { drawBoxes = this.checked; if (!drawBoxes) ctx.clearRect(0, 0, canvasEl.width, canvasEl.height); });

  $('#btnStart').on('click', startAll);
  $('#btnStop').on('click', stopAll);
  $('#btnCalib').on('click', calibrateOwner);
  $('#btnExport').on('click', exportCSV);
  $('#btnClear').on('click', clearLog);

  // モデル先読み
  try {
    setStatus('モデル読込中…', 'yellow');
    model = await blazeface.load(); // 事前学習済み軽量顔検出
    setStatus('待機中', 'gray');

    ensureFLModel().catch(e => console.warn('landmarks preload failed', e));
  } catch (e) {
    console.error(e);
    setStatus('モデルの読み込みに失敗', 'red');
    alert('顔検出モデルの読み込みに失敗しました。ネットワークやCDNへのアクセス状況をご確認ください。');
  }

  // URL入力
  $('#alertOpenUrl').on('input', function () {
    alertOpenUrl = (this.value || '').trim();
    setCookie('ssg_alert_url', alertOpenUrl);
  });
  // チェックON/OFF
  $('#optOpenTab').on('change', function () {
    openOnAlert = this.checked;
    setCookie('ssg_open_on_alert', this.checked ? '1' : '0');
  });

  // ▼ 既存の UIイベント登録の後ろあたりに追記
  // 保存値の復元
  const savedAlertUrl = getCookie('ssg_alert_url');
  if (savedAlertUrl) {
    alertOpenUrl = savedAlertUrl;
    $('#alertOpenUrl').val(savedAlertUrl);
  }
  const savedOpen = getCookie('ssg_open_on_alert');
  if (savedOpen === '1') {
    openOnAlert = true;
    $('#optOpenTab').prop('checked', true);
  }

  // （任意）YouTube 入力も復元
  const savedYt = getCookie('ssg_yt_url');
  if (savedYt) {
    $('#ytUrl').val(savedYt); // 自動再生はせず、入力欄だけ復元
  }
});


function stopAll() {
  running = false;
  if (stream) {
    stream.getTracks().forEach(t => t.stop());
    videoEl.srcObject = null;
  }
  ctx && ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
  setStatus('停止中', 'gray');
  ownerRegistered = false;
}

function resizeCanvas() {
  const oldW = canvasEl.width || 1;
  const oldH = canvasEl.height || 1;

  const w = videoEl.clientWidth;
  const h = videoEl.clientHeight;

  // キャンバスサイズ変更前にオーナー枠をスケール変換
  if (ownerBox && oldW > 0 && oldH > 0) {
    const sx = w / oldW;
    const sy = h / oldH;
    ownerBox = {
      x: ownerBox.x * sx,
      y: ownerBox.y * sy,
      w: ownerBox.w * sx,
      h: ownerBox.h * sy
    };
  }

  canvasEl.width = w;
  canvasEl.height = h;
}


function setStatus(text, colorClass) {
  $('#status-text').text(text);
  $('#status-dot').removeClass('gray green red yellow').addClass(colorClass);
}

function loop(ts) {
  if (!running) return;

  // 負荷を抑えるため一定間隔で推論
  if (ts - lastDetectTime > DETECT_INTERVAL_MS) {
    lastDetectTime = ts;
    detectFaces().catch(console.error);
  }
  requestAnimationFrame(loop);
}

async function detectFaces() {
  if (!model || videoEl.readyState < 2) return;

  // dt を安定取得（前回検出時刻からの経過秒）
  const now = performance.now();
  const dt = lastDetectTime ? (now - lastDetectTime) / 1000 : 0.05;
  lastDetectTime = now;

  const predictions = await model.estimateFaces(videoEl, false);
  const faces = predictions.map(p => toBox(p)).filter(Boolean);

  // 描画初期化
  ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);

  let others = 0;

  // 前フレーム状態を保存（再取得判定に利用）
  const prevConf = ownerConf;
  const prevLost = lostFrames;

  if (ownerBox && faces.length > 0) {
    // --- 予測（等速） ---
    const pred = {
      x: ownerBox.x + ownerVel.vx * dt,
      y: ownerBox.y + ownerVel.vy * dt,
      w: Math.max(12, ownerBox.w + ownerVel.vw * dt),
      h: Math.max(12, ownerBox.h + ownerVel.vh * dt),
    };
    const search = inflateBox(pred, 0.45); // 広めに探索

    // --- 候補スコア（IoU + 中心距離） ---
    const diag = Math.hypot(search.w, search.h);
    let best = null, bestScore = -1;
    for (const b of faces) {
      const i = IoU(b, search);
      const d = dist(b, pred);
      const dn = 1 - Math.min(1, d / (0.6 * diag));   // 近いほど高得点
      const s = 0.7 * i + 0.3 * dn;
      if (s > bestScore) { bestScore = s; best = b; }
    }

    // --- 一致判定（ゲート） ---
    if (best && bestScore > 0.18) {
      // 適応スムージング：ズレが大きいほど α を上げる
      const iouNow = IoU(best, ownerBox);
      const alpha = clamp(0.25 + 0.55 * (1 - iouNow), 0.25, 0.8);

      // 速度更新（指数平均）
      const k = Math.max(0.001, dt);
      ownerVel.vx = 0.5 * ownerVel.vx + 0.5 * ((best.x - ownerBox.x) / k);
      ownerVel.vy = 0.5 * ownerVel.vy + 0.5 * ((best.y - ownerBox.y) / k);
      ownerVel.vw = 0.5 * ownerVel.vw + 0.5 * ((best.w - ownerBox.w) / k);
      ownerVel.vh = 0.5 * ownerVel.vh + 0.5 * ((best.h - ownerBox.h) / k);

      ownerBox = smoothBox(ownerBox, best, alpha);
      ownerConf = clamp(ownerConf + 0.20, 0, 1);

      // 「ロスト状態からの復帰」の時だけ猶予を与える（毎フレーム再セットしない！）
      const reacquired = (prevConf < 0.25 || prevLost > 0);
      if (reacquired) graceCount = REACQUIRE_GRACE;
      lostFrames = 0;

      // 非オーナーは best 以外
      const nonOwner = faces.filter(f => f !== best && IoU(f, best) <= 0.2);
      others = nonOwner.length;
      lastIntruderBox = nonOwner.length ? nonOwner.reduce((a,b)=> area(b)>area(a)?b:a, nonOwner[0]) : null;
      
      if (drawBoxes) {
        nonOwner.forEach(b => drawBox(b, '#6ea8fe')); // 青（他人）
        drawBox(ownerBox, '#62d38b', [], 3);          // 緑（自分）
      }
      

    } else {
      // 見失い：信頼度低下。予測領域から離れた顔は他人としてカウント
      ownerConf = clamp(ownerConf - 0.15, 0, 1);
      lostFrames++;

      const nonOwnerWhileLost = faces.filter(b => IoU(b, search) <= 0.15);
      others = nonOwnerWhileLost.length;
      lastIntruderBox = nonOwnerWhileLost.length ? nonOwnerWhileLost.reduce((a,b)=> area(b)>area(a)?b:a, nonOwnerWhileLost[0]) : null;

      if (drawBoxes) {
        // 参考表示：探索領域
        drawBox(search, 'rgba(255,255,255,.35)', [5, 4], 1.5);
        // 他人候補は青
        nonOwnerWhileLost.forEach(b => drawBox(b, '#6ea8fe'));
      }
    }

  } else if (!ownerBox) {
    // 未登録時：すべて青。最大顔を仮オーナー（白点線）に
    if (drawBoxes) {
      faces.forEach(b => drawBox(b, '#6ea8fe'));
      if (faces.length > 0) {
        const biggest = faces.reduce((a, b) => area(b) > area(a) ? b : a, faces[0]);
        drawBox(biggest, 'rgba(255,255,255,.6)', [6, 4], 1.5);
      }
    }
    others = faces.length >= 2 ? (faces.length - 1) : 0;

  } else {
    // ownerBox はあるが顔が一時的に 0 件
    ownerConf = clamp(ownerConf - 0.15, 0, 1);
    lostFrames++;
    // others は 0（フレーム自体に他人がいない）
  }

  // 再取得直後のみ、一定フレームは誤警告を抑える
  if (graceCount > 0) {
    others = 0;
    graceCount--;
  }

  // 連続フレーム閾値で最終判定
  if (others > 0) consecOtherFace++;
  else consecOtherFace = Math.max(0, consecOtherFace - 1);

  if (consecOtherFace >= framesThreshold && ownerConf >= 0.4) {
    triggerAlert(others, faces.length);
    consecOtherFace = 0;
  }
}




function toBox(pred) {
  if (!pred || !pred.topLeft || !pred.bottomRight) return null;
  // 正規化：video の実ピクセル→canvas の描画サイズに合わせる
  const vW = videoEl.videoWidth;
  const vH = videoEl.videoHeight;
  const cW = canvasEl.width;
  const cH = canvasEl.height;

  // object-fit: cover なので、両軸にスケール＋トリミングが入る
  const vidAspect = vW / vH;
  const canAspect = cW / cH;

  let scale, dx = 0, dy = 0;
  if (vidAspect > canAspect) {
    // 横が余る → 高さに合わせる
    scale = cH / vH;
    dx = (cW - vW * scale) / 2;
  } else {
    // 縦が余る → 幅に合わせる
    scale = cW / vW;
    dy = (cH - vH * scale) / 2;
  }

  const [x1, y1] = pred.topLeft;
  const [x2, y2] = pred.bottomRight;
  return {
    x: x1 * scale + dx,
    y: y1 * scale + dy,
    w: (x2 - x1) * scale,
    h: (y2 - y1) * scale
  };
}

function drawBox(b, color = '#6ea8fe', dash = [], width = 2) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(dash);
  ctx.strokeRect(b.x, b.y, b.w, b.h);
  ctx.restore();
}

function area(b) { return b.w * b.h; }

function IoU(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const w = Math.max(0, x2 - x1);
  const h = Math.max(0, y2 - y1);
  const inter = w * h;
  const union = area(a) + area(b) - inter;
  return union <= 0 ? 0 : inter / union;
}

function smoothBox(oldB, newB, alpha = 0.2) {
  if (!oldB) return newB;
  return {
    x: oldB.x + (newB.x - oldB.x) * alpha,
    y: oldB.y + (newB.y - oldB.y) * alpha,
    w: oldB.w + (newB.w - oldB.w) * alpha,
    h: oldB.h + (newB.h - oldB.h) * alpha
  };
}


function addLog(text) {
  const t = new Date();
  const stamp = t.toLocaleString();
  logEvents.push({ time: stamp, text });
  $('#logList').prepend($(`<li><b>${stamp}</b> — ${escapeHtml(text)}</li>`));
}

function clearLog() {
  logEvents.length = 0;
  $('#logList').empty();
}

function exportCSV() {
  if (logEvents.length === 0) { alert('ログがありません'); return; }
  const lines = ['time,text', ...logEvents.map(e => `"${e.time.replace(/"/g, '""')}","${e.text.replace(/"/g, '""')}"`)];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `shouldersurf_log_${Date.now()}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function escapeHtml(s) { return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// --- ビープ音（WebAudio） ---
function beep() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctxA = new AudioCtx();
  const o = ctxA.createOscillator();
  const g = ctxA.createGain();
  o.type = 'sine';
  o.frequency.value = 880;
  o.connect(g); g.connect(ctxA.destination);
  g.gain.setValueAtTime(0.0001, ctxA.currentTime);
  g.gain.exponentialRampToValueAtTime(0.35, ctxA.currentTime + 0.03);
  g.gain.exponentialRampToValueAtTime(0.0001, ctxA.currentTime + 0.28);
  o.start();
  o.stop(ctxA.currentTime + 0.3);
  o.onended = () => ctxA.close();
}

// --- 自分登録（最大の顔をオーナーに設定） ---
async function calibrateOwner() {
  if (!model || !running) { alert('カメラを開始してください'); return; }
  try {
    const preds = await model.estimateFaces(videoEl, false);
    const faces = preds.map(p => toBox(p)).filter(Boolean);
    if (faces.length === 0) { alert('顔が検出できません。明るさや角度を調整してください。'); return; }
    ownerBox = faces.reduce((a, b) => area(b) > area(a) ? b : a, faces[0]);
    ownerRegistered = true;
    addLog('自分の顔を登録しました');   // ← ここまで来れば例外なし
  } catch (e) {
    console.error(e);
    alert('登録に失敗しました');
  }
}



function center(b) { return { cx: b.x + b.w / 2, cy: b.y + b.h / 2 }; }
function dist(a, b) {
  const ca = center(a), cb = center(b);
  return Math.hypot(ca.cx - cb.cx, ca.cy - cb.cy);
}
function inflateBox(b, margin = 0.45) {
  return { x: b.x - b.w * margin, y: b.y - b.h * margin, w: b.w * (1 + 2 * margin), h: b.h * (1 + 2 * margin) };
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }


// =========================
// ▼▼▼ YouTube 連携 追記 ▼▼▼
// =========================
$(function () {
  // フォームの Enter でも読み込めるように
  $('#ytForm').on('submit', function () { $('#ytLoad').trigger('click'); });

  $('#ytLoad').on('click', function () {
    const raw = ($('#ytUrl').val() || '').trim();
    const id = extractYouTubeId(raw);
    if (!id) {
      alert('URLまたは動画IDを正しく入力してください。');
      return;
    }
    const src = `https://www.youtube.com/embed/${id}?rel=0`;
    $('#ytIframe').attr('src', src);

    setCookie('ssg_yt_url', raw);
  });

  function extractYouTubeId(input) {
    // すでに ID だけの可能性（11文字想定をざっくり判定）
    if (/^[\w-]{8,}$/.test(input) && !input.includes('http')) return input;

    try {
      const u = new URL(input);
      // https://www.youtube.com/watch?v=ID
      if (u.hostname.includes('youtube.com')) {
        const v = u.searchParams.get('v');
        if (v) return v;
        // /embed/ID
        const m1 = u.pathname.match(/\/embed\/([\w-]{8,})/);
        if (m1) return m1[1];
        // /shorts/ID
        const m2 = u.pathname.match(/\/shorts\/([\w-]{8,})/);
        if (m2) return m2[1];
      }
      // https://youtu.be/ID
      if (u.hostname.includes('youtu.be')) {
        const m = u.pathname.match(/^\/([\w-]{8,})/);
        if (m) return m[1];
      }
    } catch (_e) {
      // URL でなければ無視（ID 判定のみ生きる）
    }
    return null;
  }
});
// =========================
// ▲▲▲ YouTube 連携 追記 ▲▲▲
// =========================


async function startAll() {
  if (running) return;
  if (!model) { alert('モデルが読み込めていません。'); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    alert('このブラウザはカメラに対応していません。最新のChrome/Edge/Firefoxを利用してください。');
    return;
  }

  // 既存ストリームが残っていたらクリーンアップ
  try { if (stream) { stream.getTracks().forEach(t => t.stop()); } } catch (_e) { }

  setStatus('カメラ接続中…', 'yellow');

  // フォールバック付きで順に試す
  const candidates = [
    { video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }, audio: false },
    { video: true, audio: false }
  ];

  let got = null, lastErr = null;
  for (const c of candidates) {
    try { got = await navigator.mediaDevices.getUserMedia(c); break; }
    catch (e) { lastErr = e; }
  }
  if (!got) {
    console.error('getUserMedia failed:', lastErr);
    setStatus('カメラ許可が必要です', 'red');
    alert('カメラにアクセスできませんでした。権限設定とHTTPS(またはlocalhost)をご確認ください。');
    return;
  }

  stream = got;
  videoEl.srcObject = stream;

  // メタデータを待ってから再生＆キャンバス確定
  await new Promise(res => {
    if (videoEl.readyState >= 2) res();
    else videoEl.onloadedmetadata = res;
  });

  try { await videoEl.play(); } catch (e) { console.warn('video.play() failed:', e); }

  resizeCanvas();
  window.addEventListener('resize', resizeCanvas, { passive: true });

  running = true;
  consecOtherFace = 0;
  ownerBox = null;
  setStatus('監視中', 'green');


  requestAnimationFrame(loop);
  
}



function triggerAlert(othersCount, totalFaces) {
  const msg = ownerBox
    ? `自分以外の顔を検知（${othersCount}人、合計${totalFaces}）`
    : `複数人の顔を検知（合計${totalFaces}）`;
  addLog(msg);

  if ($('#optFlash').prop('checked')) {
    $('#flash').css('opacity', 0.32);
    setTimeout(() => $('#flash').css('opacity', 0), 260);
  }
  if ($('#optBeep').prop('checked')) { beep(); }

  const banner = $('#alert-banner');
  banner.addClass('show');
  setTimeout(() => banner.removeClass('show'), 1200);

  // ▼▼▼ ここからクールダウン制御 ▼▼▼
  if (inCooldown()) {
    const left = Math.ceil(remainingCooldownMs() / 1000);
    addLog(`クールダウン中のためキャプチャ/遷移をスキップ（残り${left}秒）`);
    return;
  }

  // 実行して何か1つでも成功したらクールダウン開始
  const didCap  = captureAndShowIntruder();   // true/false を返すよう変更（次項）
  const didOpen = maybeOpenTab();             // true/false を返すよう変更（次項）
  if (didCap || didOpen) {
    lastActionAt = Date.now();
  }
}


function maybeOpenTab(){
  if (!openOnAlert || !ownerRegistered || !ownerBox) return false;

  const url = normalizeUrl(alertOpenUrl);
  if (!url){
    console.warn('検知時URLが無効です');
    return false;
  }

  try{
    window.open(url, '_blank', 'noopener');
    return true; // ★ 開けた
  }catch(e){
    console.warn('window.open failed:', e);
    return false;
  }
}


function normalizeUrl(u) {
  try {
    if (!u) return null;
    // スキーム省略時は https を補う
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch (_e) {
    return null;
  }
}

function captureAndShowIntruder(){
  // 条件チェック
  if (!ownerRegistered || !ownerBox || !lastIntruderBox) return false;
  if (!videoEl || videoEl.readyState < 2) return false;

  // 1) 顔をクロップしてPNG化
  const pad = 0.18;
  const b = inflateBox(lastIntruderBox, pad);
  const src = canvasBoxToVideoBox(b);

  const vW = videoEl.videoWidth, vH = videoEl.videoHeight;
  let sx = Math.max(0, Math.floor(src.x));
  let sy = Math.max(0, Math.floor(src.y));
  let sw = Math.min(vW - sx, Math.floor(src.w));
  let sh = Math.min(vH - sy, Math.floor(src.h));
  if (sw <= 0 || sh <= 0) return false;

  const outW = 360;
  const outH = Math.round(outW * (sh / sw));

  const tmp = document.createElement('canvas');
  tmp.width = outW; tmp.height = outH;
  const tctx = tmp.getContext('2d');
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, outW, outH);

  const dataUrl = tmp.toDataURL('image/png');

  // 2) モーダルに反映（先に出す）
  $('#intruderImg').attr('src', dataUrl);
  const ts = new Date();
  const fname = `intruder_${ts.getFullYear()}${String(ts.getMonth()+1).padStart(2,'0')}${String(ts.getDate()).padStart(2,'0')}_${String(ts.getHours()).padStart(2,'0')}${String(ts.getMinutes()).padStart(2,'0')}${String(ts.getSeconds()).padStart(2,'0')}.png`;
  $('#intruderDownload').attr({ href: dataUrl, download: fname });

  $('#angerScore').text('解析中…');  // ★ 初期表示
  const $m = $('#intruder-modal');
  $m.addClass('show').attr('aria-hidden', 'false');
  $('#intruderClose').off('click').on('click', ()=> hideIntruderModal());
  $m.find('.modal-backdrop').off('click').on('click', ()=> hideIntruderModal());
  $(document).off('keydown.intruder').on('keydown.intruder', (e)=>{ if (e.key === 'Escape') hideIntruderModal(); });

  // 3) 怒り度推定（非同期でバッジ更新）
  estimateAngerFromCanvas(tmp)
    .then(pct => {
      $('#angerScore').text(`怒り度 ${Math.round(pct)}%`);
    })
    .catch(err => {
      console.warn('anger estimation failed:', err);
      $('#angerScore').text('怒り度 —');
    });

  return true;
}



function hideIntruderModal(){
  $('#intruder-modal').removeClass('show').attr('aria-hidden', 'true');
  $(document).off('keydown.intruder');
}

// canvas→video の座標変換（toBoxの逆）
function canvasBoxToVideoBox(cb){
  const vW = videoEl.videoWidth, vH = videoEl.videoHeight;
  const cW = canvasEl.width,  cH = canvasEl.height;

  const vidAspect = vW / vH;
  const canAspect = cW / cH;

  let scale, dx = 0, dy = 0;
  if (vidAspect > canAspect){
    // 高さ基準：左右トリミング
    scale = cH / vH;
    dx = (cW - vW * scale) / 2;
  } else {
    // 幅基準：上下トリミング
    scale = cW / vW;
    dy = (cH - vH * scale) / 2;
  }

  // 逆変換
  const x = (cb.x - dx) / scale;
  const y = (cb.y - dy) / scale;
  const w = cb.w / scale;
  const h = cb.h / scale;

  return { x, y, w, h };
}

async function ensureFLModel(){
  if (flModel) return flModel;
  try{
    flModel = await faceLandmarksDetection.load(
      faceLandmarksDetection.SupportedPackages.mediapipeFacemesh,
      {
        maxFaces: 1,
        shouldLoadIrisModel: false,
        runtime: 'mediapipe',
        solutionPath: 'https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4'
      }
    );
  }catch(e){
    console.error('face-landmarks-detection の読み込みに失敗:', e);
    flModel = null;
  }
  return flModel;
} 

async function estimateAngerFromCanvas(faceCanvas){
  const model = await ensureFLModel();
  if (!model) throw new Error('landmarks model not available');

  const preds = await model.estimateFaces({
    input: faceCanvas,
    returnTensors: false,
    flipHorizontal: false,
    predictIrises: false
  });
  if (!preds || !preds[0] || !preds[0].annotations) throw new Error('no landmarks');

  const A = preds[0].annotations;

  // ユーティリティ
  const dist = (p,q)=> Math.hypot(p[0]-q[0], p[1]-q[1]);
  const meanPt = arr => {
    let x=0,y=0; for (const p of arr){ x+=p[0]; y+=p[1]; }
    return [x/arr.length, y/arr.length];
  };
  const avgPairDist = (arr1, arr2) => {
    const n = Math.min(arr1.length, arr2.length);
    let s=0; for(let i=0;i<n;i++) s += dist(arr1[i], arr2[i]);
    return s / n;
  };

  // 目の中心・口角
  const leftEyeAll  = [...(A.leftEyeUpper0||[]), ...(A.leftEyeLower0||[])];
  const rightEyeAll = [...(A.rightEyeUpper0||[]), ...(A.rightEyeLower0||[])];
  const leftEyeC  = meanPt(leftEyeAll);
  const rightEyeC = meanPt(rightEyeAll);
  const interOcular = Math.max(1, dist(leftEyeC, rightEyeC)); // 正規化基準

  // まぶた開き（小さいほど“怒り”寄り）
  const leftOpen  = avgPairDist(A.leftEyeUpper0||[],  A.leftEyeLower0||[]);
  const rightOpen = avgPairDist(A.rightEyeUpper0||[], A.rightEyeLower0||[]);
  let eyeOpenNorm = ((leftOpen + rightOpen)/2) / interOcular;          // 一般的に ~0.05〜0.15
  eyeOpenNorm = clamp01((eyeOpenNorm - 0.04) / (0.14 - 0.04));         // 0→小さい,1→大きい
  const eyeAnger = 1 - eyeOpenNorm;                                    // 目が細いほど↑

  // 眉と目の距離（小さいほど“怒り”寄り）
  const browEyeLeft  = avgPairDist(A.leftEyebrowUpper||[],  A.leftEyeUpper0||[]);
  const browEyeRight = avgPairDist(A.rightEyebrowUpper||[], A.rightEyeUpper0||[]);
  let browDistNorm = ((browEyeLeft + browEyeRight)/2) / interOcular;   // ~0.12〜0.25
  browDistNorm = clamp01((browDistNorm - 0.10) / (0.24 - 0.10));
  const browAnger = 1 - browDistNorm;                                  // 眉が下がるほど↑

  // 口の開き（閉じすぎ or 開きすぎ を怒り寄りに）
  const lipsUpIn  = A.lipsUpperInner || [];
  const lipsLoIn  = A.lipsLowerInner || [];
  const mouthOpen = lipsUpIn.length && lipsLoIn.length ? avgPairDist(lipsUpIn, lipsLoIn) : 0;

  const lipAll = [...(A.lipsUpperOuter||[]), ...(A.lipsLowerOuter||[])];
  let minX=Infinity,maxX=-Infinity;
  for(const p of lipAll){ if(p[0]<minX)minX=p[0]; if(p[0]>maxX)maxX=p[0]; }
  const mouthWidth = Math.max(1, maxX - minX);
  let mouthOpenRatio = mouthOpen / mouthWidth;                          // ~0.05(閉)〜0.8(全開)

  // 三角関数っぽいスコア：閉じすぎ(<=0.12)→高, 中庸(~0.25)→低, 開きすぎ(>=0.45)→再び高
  let mouthAnger = 0;
  if (mouthOpenRatio <= 0.12) mouthAnger = 1;
  else if (mouthOpenRatio >= 0.45) mouthAnger = 1;
  else if (mouthOpenRatio < 0.25) mouthAnger = 1 - (mouthOpenRatio - 0.12)/(0.25-0.12);
  else mouthAnger = 1 - (0.45 - mouthOpenRatio)/(0.45-0.25);
  mouthAnger = clamp01(mouthAnger);

  // 重み付き合成（0..1）
  const anger01 = clamp01( 0.4*eyeAnger + 0.4*browAnger + 0.2*mouthAnger );
  return anger01 * 100;

  function clamp01(v){ return Math.max(0, Math.min(1, v)); }
}
