/* ==========================================================================
   트레저 헌터 — Firebase Modular SDK 보안 강화 에디션
   - 참가자: Firebase 익명 로그인 (선택적 Google 계정 연결로 기기 이어하기 지원)
   - 관리자: Google OAuth 로그인 + /superAdmins & /admins 허용 이메일 검증
   - 보안: 퀴즈 정답·확인코드(/rooms_secrets) 및 은신처 힌트(/rooms_hints) 서버 규칙 검증
   - 점수: 클라이언트 쓰기 금지, 서버 검증 완료된 /claims 기록에서 실시간 자동 계산
   ========================================================================== */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js';
import {
  getAuth,
  signInAnonymously,
  GoogleAuthProvider,
  signInWithPopup,
  linkWithPopup,
  signOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js';
import {
  getDatabase,
  ref,
  get,
  set,
  update,
  push,
  remove,
  onValue
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-database.js';

const firebaseConfig = {
  apiKey: 'AIzaSyAUE_uvdLMEaNTpUnH8hzGY5GU312SUxtU',
  authDomain: 'treasure-hunt-e306b.firebaseapp.com',
  databaseURL: 'https://treasure-hunt-e306b-default-rtdb.firebaseio.com',
  projectId: 'treasure-hunt-e306b',
  storageBucket: 'treasure-hunt-e306b.firebasestorage.app',
  messagingSenderId: '473129506665',
  appId: '1:473129506665:web:ca43d933a60531f93b0ff8'
};

const firebaseApp = initializeApp(firebaseConfig);
const auth = getAuth(firebaseApp);
const db = getDatabase(firebaseApp);
const googleProvider = new GoogleAuthProvider();

let deferredInstallPrompt = null;

const state = {
  mode: 'IDLE', // 'IDLE' | 'LIVE' | 'DEMO'
  user: null,
  isSuperAdmin: false,
  isOperator: false,
  isAdmin: false,

  roomCode: null,
  nickname: null,
  roomData: null,
  publicRoomsMap: {},
  unlockedHints: {}, // { [treasureId]: hintText }
  activeRoomUnsubs: [],
  liveRoomCache: null,
  roomsListUnsub: null,

  soundEnabled: true,
  sonarTimer: null,

  // 센서 & 가상 시뮬레이션 위치 상태
  sensorsConnected: false,
  geoWatchId: null,
  userLat: null,
  userLng: null,
  deviceHeading: 0,
  simulatedDistance: 120,
  simulatedAngleOffset: 36,

  // 상자 타격 액션 상태
  chestHitsRemaining: 3,
  pendingCelebration: null,

  // AR 카메라 스트림
  arStream: null,
  arScanInterval: null
};

/* ==================== 0. 유틸리티 & 정규화 함수 ==================== */
function encodeEmailKey(email) {
  return String(email || '').trim().toLowerCase().replace(/\./g, ',');
}

function decodeEmailKey(key) {
  return String(key || '').replace(/,/g, '.');
}

function normalizeAnswerKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[.#$\[\]\/]/g, '_')
    .toLowerCase();
}

function generateCryptoCode(length = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const arr = new Uint8Array(length);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < length; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[arr[i] % chars.length];
  }
  return out;
}

function showToast(msg) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'toast-msg';
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* ==================== 1. 점수 자동 계산 & 뷰 모델 빌더 ==================== */
function buildPlayerRoomView(roomCode, publicRoom, uid) {
  const meta = publicRoom?.meta || {};
  const treasuresMap = publicRoom?.treasures || {};
  const treasuresList = Object.entries(treasuresMap).map(([id, t]) => ({ id, ...t }));
  const claimsMap = publicRoom?.claims || {};
  const participantsMap = publicRoom?.participants || {};
  const feedMap = publicRoom?.feed || {};

  const totalCount = treasuresList.length;
  const unclaimed = treasuresList.filter(t => !claimsMap[t.id]);
  const claimed = treasuresList.filter(t => !!claimsMap[t.id]);

  // 서버 검증을 통과한 claims 기록과 관리자 전용 배점(treasures[tId].points)에서 점수 자동 합산!
  const scoreByUid = {};
  const countByUid = {};
  const leaderMap = {};

  Object.entries(participantsMap).forEach(([pUid, p]) => {
    if (!p) return;
    leaderMap[pUid] = {
      uid: pUid,
      nickname: p.nickname || '탐험가',
      score: 0,
      foundCount: 0,
      lastActive: p.lastActive || ''
    };
  });

  Object.entries(claimsMap).forEach(([tId, claim]) => {
    const cUid = claim?.uid;
    if (!cUid) return;
    const pts = Number(treasuresMap[tId]?.points) || 300;
    scoreByUid[cUid] = (scoreByUid[cUid] || 0) + pts;
    countByUid[cUid] = (countByUid[cUid] || 0) + 1;
    if (!leaderMap[cUid]) {
      leaderMap[cUid] = {
        uid: cUid,
        nickname: claim.nickname || '탐험가',
        score: 0,
        foundCount: 0,
        lastActive: claim.claimedAt || ''
      };
    } else if (claim.nickname && leaderMap[cUid].nickname === '탐험가') {
      leaderMap[cUid].nickname = claim.nickname;
    }
  });

  Object.keys(leaderMap).forEach(pUid => {
    leaderMap[pUid].score = scoreByUid[pUid] || 0;
    leaderMap[pUid].foundCount = countByUid[pUid] || 0;
  });

  const playerNode = uid && participantsMap[uid] ? participantsMap[uid] : null;
  let activeTreasure = null;

  if (playerNode && playerNode.targetTreasureId) {
    const tId = playerNode.targetTreasureId;
    const t = treasuresMap[tId];
    const claim = claimsMap[tId];
    if (t && !claim) {
      const solvedNode = playerNode.solved && playerNode.solved[tId];
      activeTreasure = {
        id: tId,
        name: t.name,
        points: Number(t.points) || 300,
        rarity: t.rarity || 'LEGENDARY',
        icon: t.icon || '💎',
        lat: t.lat,
        lng: t.lng,
        hint: solvedNode ? (state.unlockedHints[tId] || '은신처 힌트를 불러오는 중...') : null,
        quiz: {
          question: t.quizQuestion || '',
          hint: t.quizHint || ''
        },
        quizSolved: !!solvedNode
      };
    } else if (t && claim && claim.uid !== uid) {
      activeTreasure = {
        id: tId,
        name: t.name,
        stolenBy: claim.nickname || '다른 탐험가',
        stolenAt: claim.claimedAt
      };
    }
  }

  const leaderboard = Object.values(leaderMap).sort(
    (a, b) => b.score - a.score || b.foundCount - a.foundCount
  );

  const myTreasures = claimed
    .filter(t => claimsMap[t.id]?.uid === uid)
    .map(t => ({
      id: t.id,
      name: t.name,
      points: Number(t.points) || 300,
      rarity: t.rarity || 'LEGENDARY',
      icon: t.icon || '💎',
      claimedAt: claimsMap[t.id]?.claimedAt
    }));

  const feedList = Object.entries(feedMap)
    .map(([id, f]) => ({ id, ...f }))
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
    .slice(0, 15);

  return {
    code: roomCode,
    title: meta.title || roomCode,
    subtitle: meta.subtitle || '',
    theme: meta.theme || 'deungbul',
    totalCount,
    remainingCount: unclaimed.length,
    claimedCount: claimed.length,
    allComplete: totalCount > 0 && unclaimed.length === 0,
    player: playerNode
      ? {
          uid,
          nickname: playerNode.nickname,
          score: scoreByUid[uid] || 0,
          foundCount: myTreasures.length,
          targetTreasureId: playerNode.targetTreasureId || null
        }
      : null,
    activeTreasure,
    myTreasures,
    leaderboard: leaderboard.slice(0, 15),
    feed: feedList
  };
}

function pickRandomUnclaimedTreasureId(publicRoom, excludeId = null) {
  const treasuresMap = publicRoom?.treasures || {};
  const claimsMap = publicRoom?.claims || {};
  let unclaimedIds = Object.keys(treasuresMap).filter(id => !claimsMap[id]);
  if (unclaimedIds.length === 0) return null;
  if (excludeId && unclaimedIds.length > 1) {
    unclaimedIds = unclaimedIds.filter(id => id !== excludeId);
  }
  return unclaimedIds[Math.floor(Math.random() * unclaimedIds.length)];
}

async function fetchUnlockedHintIfNeeded(roomCode, treasureId) {
  if (!roomCode || !treasureId) return;
  if (state.unlockedHints[treasureId]) return;
  try {
    const snap = await get(ref(db, `rooms_hints/${roomCode}/${treasureId}`));
    if (snap.exists()) {
      state.unlockedHints[treasureId] = snap.val();
      renderSidebarAndMetaOnly();
    }
  } catch (_) {}
}

/* ==================== 2. Firebase 인증 초기화 (익명 + 관리자 Google) ==================== */
async function checkAdminPermissions(user) {
  state.isSuperAdmin = false;
  state.isOperator = false;
  state.isAdmin = false;

  if (!user || user.isAnonymous || !user.email || !user.emailVerified) {
    updateAdminAuthUI();
    return;
  }

  const emailKey = encodeEmailKey(user.email);
  try {
    const superSnap = await get(ref(db, `superAdmins/${emailKey}`));
    if (superSnap.exists() && superSnap.val() === true) {
      state.isSuperAdmin = true;
    }
  } catch (_) {}

  try {
    const opSnap = await get(ref(db, `admins/${emailKey}`));
    if (opSnap.exists() && opSnap.val() === true) {
      state.isOperator = true;
    }
  } catch (_) {}

  state.isAdmin = state.isSuperAdmin || state.isOperator;
  updateAdminAuthUI();
}

function updateAdminAuthUI() {
  const loginBox = document.getElementById('admin-login-box');
  const dashboard = document.getElementById('admin-dashboard');
  const statusErr = document.getElementById('admin-auth-status');
  const roleBadge = document.getElementById('admin-role-badge');
  const emailDisplay = document.getElementById('admin-email-display');
  const opPanel = document.getElementById('superadmin-operators-panel');

  // 참가자 이어하기 UI 상태도 동기화
  const contStatus = document.getElementById('player-continuity-status');
  const linkBtn = document.getElementById('btn-link-player-google');
  if (state.user && !state.user.isAnonymous && state.user.email) {
    if (contStatus) {
      contStatus.textContent = `✅ Google 계정(${state.user.email})에 연결됨 — 다른 기기에서도 이 계정으로 이어할 수 있습니다.`;
    }
    if (linkBtn) {
      linkBtn.textContent = '✅ Google 계정 연결 완료';
      linkBtn.disabled = true;
    }
  } else {
    if (contStatus) {
      contStatus.textContent = '같은 스마트폰·브라우저에서는 기록이 자동 유지됩니다. 다른 기기로 옮겨 이어하려면 Google 계정을 연결해 두세요.';
    }
    if (linkBtn) {
      linkBtn.textContent = '🔗 Google 계정 연결하기';
      linkBtn.disabled = false;
    }
  }

  if (state.isAdmin) {
    loginBox.classList.add('hidden');
    dashboard.classList.remove('hidden');
    if (statusErr) statusErr.classList.add('hidden');
    if (roleBadge) {
      roleBadge.textContent = state.isSuperAdmin ? '👑 최종권한자 (Super Admin)' : '⚙️ 운영자 (Operator)';
    }
    if (emailDisplay) {
      emailDisplay.textContent = state.user.email;
    }
    if (opPanel) {
      opPanel.classList.toggle('hidden', !state.isSuperAdmin);
    }
    subscribeToAdminRoomsList();
    if (state.isSuperAdmin) loadOperatorsList();
  } else {
    if (state.roomsListUnsub) {
      state.roomsListUnsub();
      state.roomsListUnsub = null;
    }
    state.publicRoomsMap = {};
    renderQuickRoomsList();
    loginBox.classList.add('hidden');
    loginBox.classList.remove('hidden');
    dashboard.classList.add('hidden');
    if (state.user && !state.user.isAnonymous && state.user.email) {
      if (statusErr) {
        statusErr.textContent = `⚠️ [${state.user.email}] 계정은 등록된 관리자가 아닙니다. 최종권한자에게 운영자 추가를 요청해 주세요.`;
        statusErr.classList.remove('hidden');
      }
    } else if (statusErr) {
      statusErr.classList.add('hidden');
    }
  }
}

function subscribeToAdminRoomsList() {
  if (state.roomsListUnsub) state.roomsListUnsub();
  state.roomsListUnsub = onValue(
    ref(db, 'rooms_public'),
    snap => {
      state.publicRoomsMap = snap.exists() ? snap.val() : {};
      renderQuickRoomsList();
      if (state.isAdmin) renderAdminRoomsList();
    },
    err => {
      console.warn('rooms_public 구독 오류:', err.message);
    }
  );
}

/* ==================== 3. 웹 오디오 신디사이저 & 진동 피드백 ==================== */
let audioCtx = null;

function getAudioCtx() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) audioCtx = new AudioContextClass();
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function triggerVibration(pattern) {
  if (navigator.vibrate) {
    try { navigator.vibrate(pattern); } catch (_) {}
  }
}

function playSonarPing(distance = 100) {
  if (!state.soundEnabled) return;
  const ctx = getAudioCtx();
  if (!ctx) return;

  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const clamped = Math.max(5, Math.min(200, distance));
  const freq = 520 + (1 - clamped / 200) * 680;

  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, now);
  osc.frequency.exponentialRampToValueAtTime(freq * 0.72, now + 0.16);

  gain.gain.setValueAtTime(0.16, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.19);
  if (distance <= 25) triggerVibration([35]);
}

function playQuizSuccessSound() {
  if (!state.soundEnabled) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
    const now = ctx.currentTime + idx * 0.08;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.26);
  });
  triggerVibration([40, 30, 70]);
}

function playChestHitSound() {
  if (!state.soundEnabled) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sawtooth';
  osc.frequency.setValueAtTime(220, now);
  osc.frequency.exponentialRampToValueAtTime(65, now + 0.14);
  gain.gain.setValueAtTime(0.26, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.16);
  triggerVibration([60]);
}

function playVictoryFanfare() {
  if (!state.soundEnabled) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  [
    { f: 523.25, d: 0.12, t: 0 },
    { f: 659.25, d: 0.12, t: 0.12 },
    { f: 783.99, d: 0.12, t: 0.24 },
    { f: 1046.5, d: 0.35, t: 0.36 },
    { f: 987.77, d: 0.12, t: 0.72 },
    { f: 1046.5, d: 0.5, t: 0.85 }
  ].forEach(n => {
    const now = ctx.currentTime + n.t;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(n.f, now);
    gain.gain.setValueAtTime(0.24, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + n.d);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + n.d + 0.02);
  });
  triggerVibration([80, 40, 80, 40, 160]);
}

function playErrorSound() {
  if (!state.soundEnabled) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sawtooth';
  osc.frequency.setValueAtTime(190, now);
  osc.frequency.setValueAtTime(145, now + 0.12);
  gain.gain.setValueAtTime(0.18, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.3);
}

/* ==================== 4. 폭죽 컨페티 캔버스 ==================== */
let confettiPieces = [];
let confettiAnimating = false;

function launchConfettiBurst() {
  const canvas = document.getElementById('confetti-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;

  const colors = ['#FFD166', '#FF6B6B', '#4DABF7', '#38D9A9', '#FFFFFF'];
  for (let i = 0; i < 120; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = Math.random() * 14 + 4;
    confettiPieces.push({
      x: canvas.width / 2,
      y: canvas.height / 2,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 4,
      size: Math.random() * 9 + 5,
      color: colors[Math.floor(Math.random() * colors.length)],
      rot: Math.random() * 360,
      vRot: (Math.random() - 0.5) * 14,
      alpha: 1
    });
  }

  if (!confettiAnimating) {
    confettiAnimating = true;
    function step() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      confettiPieces.forEach(p => {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.32;
        p.rot += p.vRot;
        p.alpha -= 0.012;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate((p.rot * Math.PI) / 180);
        ctx.globalAlpha = Math.max(0, p.alpha);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.65);
        ctx.restore();
      });
      confettiPieces = confettiPieces.filter(p => p.alpha > 0);
      if (confettiPieces.length > 0) {
        requestAnimationFrame(step);
      } else {
        confettiAnimating = false;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
    requestAnimationFrame(step);
  }
}

/* ==================== 5. GPS 거리·방위각 & 소나 레이더 ==================== */
function computeDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = deg => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function computeBearingDegrees(lat1, lng1, lat2, lng2) {
  const toRad = deg => (deg * Math.PI) / 180;
  const toDeg = rad => (rad * 180) / Math.PI;
  const dLng = toRad(lng2 - lng1);
  const y = Math.sin(dLng) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function stopSonarLoop() {
  if (state.sonarTimer) {
    clearTimeout(state.sonarTimer);
    state.sonarTimer = null;
  }
}

function startSonarLoop() {
  stopSonarLoop();
  function tick() {
    const radarStage = document.getElementById('stage-radar');
    if (state.mode === 'IDLE' || !radarStage || radarStage.classList.contains('hidden')) return;
    const dist = getCurrentDistance();
    playSonarPing(dist);
    const nextInterval = Math.max(360, Math.min(2200, dist * 16));
    state.sonarTimer = setTimeout(tick, nextInterval);
  }
  state.sonarTimer = setTimeout(tick, 700);
}

function getCurrentDistance() {
  const t = state.roomData?.activeTreasure;
  if (state.sensorsConnected && state.userLat != null && t && t.lat != null) {
    return computeDistanceMeters(state.userLat, state.userLng, t.lat, t.lng);
  }
  return state.simulatedDistance;
}

function getCurrentRelativeAngle() {
  const t = state.roomData?.activeTreasure;
  if (state.sensorsConnected && state.userLat != null && t && t.lat != null) {
    const bearing = computeBearingDegrees(state.userLat, state.userLng, t.lat, t.lng);
    return (bearing - state.deviceHeading + 360) % 360;
  }
  return (state.simulatedAngleOffset + 360) % 360;
}

function updateRadarVisuals() {
  const dist = getCurrentDistance();
  const relAngle = getCurrentRelativeAngle();

  const distEl = document.getElementById('radar-distance-num');
  const arrowEl = document.getElementById('radar-direction-arrow');
  const dialEl = document.getElementById('compass-dial-ring');
  const blipEl = document.getElementById('radar-target-blip');
  const heatWrap = document.getElementById('radar-heat-container');
  const heatFill = document.getElementById('heat-meter-fill');
  const heatText = document.getElementById('heat-status-text');
  const heatChip = document.getElementById('radar-heat-chip');
  const guideText = document.getElementById('radar-guidance-text');

  if (distEl) distEl.textContent = dist;
  if (arrowEl) arrowEl.style.transform = `rotate(${relAngle}deg)`;
  if (dialEl) dialEl.style.transform = `rotate(${-state.deviceHeading}deg)`;

  if (blipEl) {
    const normRadius = Math.min(40, Math.max(12, (dist / 150) * 40));
    const rad = ((relAngle - 90) * Math.PI) / 180;
    blipEl.style.left = `${50 + Math.cos(rad) * normRadius}%`;
    blipEl.style.top = `${50 + Math.sin(rad) * normRadius}%`;
  }

  const heatPercent = Math.max(10, Math.min(100, Math.round((1 - dist / 160) * 100)));
  if (heatFill) heatFill.style.width = `${heatPercent}%`;

  if (dist <= 20) {
    if (heatWrap) heatWrap.setAttribute('data-heat', 'hot');
    if (heatText) heatText.textContent = '⚡ RED HOT! 코앞!';
    if (heatChip) heatChip.textContent = '🔥 보물 근접 경보!';
  } else if (dist <= 75) {
    if (heatWrap) heatWrap.setAttribute('data-heat', 'warm');
    if (heatText) heatText.textContent = '🔥 접근 중';
    if (heatChip) heatChip.textContent = '● 탐색 중 · SONAR';
  } else {
    if (heatWrap) heatWrap.setAttribute('data-heat', 'cold');
    if (heatText) heatText.textContent = '❄️ 장거리 추적';
    if (heatChip) heatChip.textContent = '● 탐색 중';
  }

  if (guideText) {
    if (dist <= 15) {
      guideText.innerHTML = '🎉 <strong>보물 반경 15m 이내!</strong> 은신처 힌트를 보거나 <strong>AR 카메라</strong>를 켜세요!';
    } else if (relAngle <= 22 || relAngle >= 338) {
      guideText.textContent = '⬆️ 정면 방향 일치! 그대로 직진하세요';
    } else if (relAngle < 180) {
      guideText.textContent = `↪️ 오른쪽으로 약 ${Math.round(relAngle)}° 돌려 이동하세요`;
    } else {
      guideText.textContent = `↩️ 왼쪽으로 약 ${Math.round(360 - relAngle)}° 돌려 이동하세요`;
    }
  }

  const arDist = document.getElementById('ar-hud-dist');
  if (arDist) arDist.textContent = `DIST: ${dist}m`;
}

async function connectRealSensors() {
  const btn = document.getElementById('btn-connect-sensors');
  if (
    typeof DeviceOrientationEvent !== 'undefined' &&
    typeof DeviceOrientationEvent.requestPermission === 'function'
  ) {
    try {
      const perm = await DeviceOrientationEvent.requestPermission();
      if (perm === 'granted') window.addEventListener('deviceorientation', handleOrientation, true);
    } catch (_) {}
  } else {
    window.addEventListener('deviceorientationabsolute', handleOrientation, true);
    window.addEventListener('deviceorientation', handleOrientation, true);
  }

  if ('geolocation' in navigator) {
    if (btn) btn.textContent = '🛰️ GPS 수신 중...';
    state.geoWatchId = navigator.geolocation.watchPosition(
      pos => {
        state.sensorsConnected = true;
        state.userLat = pos.coords.latitude;
        state.userLng = pos.coords.longitude;
        if (btn) btn.textContent = '✅ GPS · 나침반 연결됨';
        updateRadarVisuals();
      },
      () => {
        if (btn) btn.textContent = '🕹️ 가상 시뮬레이션 작동 중';
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 8000 }
    );
  }
}

function handleOrientation(event) {
  let heading = null;
  if (typeof event.webkitCompassHeading === 'number') {
    heading = event.webkitCompassHeading;
  } else if (typeof event.alpha === 'number') {
    heading = (360 - event.alpha) % 360;
  }
  if (heading !== null) {
    state.deviceHeading = Math.round(heading);
    updateRadarVisuals();
  }
}

/* ==================== 6. 열린 게임방 목록 & 입장 ==================== */
function renderQuickRoomsList() {
  const container = document.getElementById('quick-rooms-list');
  if (!container) return;

  if (!state.isAdmin) {
    container.innerHTML = `
      <div style="grid-column:1/-1; padding:12px; text-align:center; color:var(--muted); font-size:13px;">
        🔒 보안을 위해 게임방 목록은 비공개입니다.<br />진행자에게 안내받은 <strong>방 참여 코드</strong>를 입력하거나 <strong>초대 링크·QR</strong>로 입장해 주세요!
      </div>
    `;
    return;
  }

  const entries = Object.entries(state.publicRoomsMap || {});
  if (entries.length === 0) {
    container.innerHTML = `
      <div style="grid-column:1/-1; padding:12px; text-align:center; color:var(--muted); font-size:13px;">
        개설된 게임방이 없습니다. 관리자 탭에서 새 방을 개설해 주세요.
      </div>
    `;
    return;
  }

  container.innerHTML = entries
    .map(([code, r]) => {
      const treasures = Object.keys(r.treasures || {});
      const claims = r.claims || {};
      const rem = treasures.filter(id => !claims[id]).length;
      return `
        <div class="quick-room-item" data-quick-code="${code}">
          <div class="quick-room-top">
            <span class="quick-room-code">방 코드: ${code}</span>
            <span class="quick-room-rem">남은 보물 ${rem} / ${treasures.length}</span>
          </div>
          <div class="quick-room-name">${r.meta?.title || code}</div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('[data-quick-code]').forEach(el => {
    el.addEventListener('click', () => openJoinModal(el.getAttribute('data-quick-code')));
  });
}

function openJoinModal(prefillCode = '') {
  const modal = document.getElementById('modal-join');
  const codeInput = document.getElementById('input-join-code');
  const errEl = document.getElementById('join-error-msg');
  if (errEl) errEl.classList.add('hidden');
  if (codeInput) codeInput.value = prefillCode || '';
  if (modal) modal.classList.remove('hidden');
}

function startDemoMode() {
  unsubscribeActiveRoom();
  state.mode = 'DEMO';
  state.roomCode = 'DEMO';
  state.nickname = '체험탐험가';
  state.simulatedDistance = 100;
  state.simulatedAngleOffset = 35;

  state.roomData = {
    code: 'DEMO',
    title: '숲속 탐험 · 오프라인 체험 모드',
    subtitle: '실제 행사 전 퀴즈, 레이더, AR 스캐너를 자유롭게 연습해 보세요.',
    theme: 'deungbul',
    totalCount: 1,
    remainingCount: 1,
    claimedCount: 0,
    allComplete: false,
    player: {
      uid: 'demo',
      nickname: '체험탐험가',
      score: 0,
      foundCount: 0,
      targetTreasureId: 'demo_1'
    },
    activeTreasure: {
      id: 'demo_1',
      name: '숲속의 작은 보물상자 (체험용)',
      points: 500,
      rarity: 'DEMO',
      icon: '🎁',
      lat: 37.5665,
      lng: 126.978,
      hint: '체험용 은신처 힌트입니다! 확인 코드 입력창에 DEMO01 을 입력해 보세요.',
      quiz: {
        question: '나침반에서 북쪽(North)을 뜻하는 알파벳 한 글자는 무엇일까요?',
        hint: '알파벳 N 또는 "북쪽"을 입력해 보세요.'
      },
      quizSolved: false
    },
    myTreasures: [],
    leaderboard: [{ nickname: '체험탐험가 (나)', score: 0, foundCount: 0 }],
    feed: [{ id: 'df1', message: '🎮 오프라인 체험 모드가 시작되었습니다! 퀴즈를 풀어 레이더를 열어 보세요.' }]
  };

  switchTab('explore');
  renderActiveHuntView();
}

function unsubscribeActiveRoom() {
  if (Array.isArray(state.activeRoomUnsubs)) {
    state.activeRoomUnsubs.forEach(unsub => {
      try { unsub(); } catch (_) {}
    });
  }
  state.activeRoomUnsubs = [];
  state.liveRoomCache = null;
}

// 참가자 보안 규칙(경로별 읽기 허용)에 맞춰 허용된 하위 경로만 조합해 읽는 함수
async function fetchGranularRoomSnapshot(roomCode, uid) {
  const metaSnap = await get(ref(db, `rooms_public/${roomCode}/meta`));
  if (!metaSnap.exists()) return null;

  const [treasuresSnap, feedSnap, nickSnap, targetSnap, joinedSnap, activeSnap, solvedSnap] = await Promise.all([
    get(ref(db, `rooms_public/${roomCode}/treasures`)),
    get(ref(db, `rooms_public/${roomCode}/feed`)),
    get(ref(db, `rooms_public/${roomCode}/participants/${uid}/nickname`)),
    get(ref(db, `rooms_public/${roomCode}/participants/${uid}/targetTreasureId`)),
    get(ref(db, `rooms_public/${roomCode}/participants/${uid}/joinedAt`)),
    get(ref(db, `rooms_public/${roomCode}/participants/${uid}/lastActive`)),
    get(ref(db, `rooms_public/${roomCode}/participants/${uid}/solved`))
  ]);

  const treasures = treasuresSnap.exists() ? treasuresSnap.val() : {};
  const claims = {};

  await Promise.all(
    Object.keys(treasures).map(async tId => {
      const [cUidSnap, cNickSnap, cAtSnap] = await Promise.all([
        get(ref(db, `rooms_public/${roomCode}/claims/${tId}/uid`)),
        get(ref(db, `rooms_public/${roomCode}/claims/${tId}/nickname`)),
        get(ref(db, `rooms_public/${roomCode}/claims/${tId}/claimedAt`))
      ]);
      if (cUidSnap.exists()) {
        claims[tId] = {
          uid: cUidSnap.val(),
          nickname: cNickSnap.exists() ? cNickSnap.val() : '탐험가',
          claimedAt: cAtSnap.exists() ? cAtSnap.val() : ''
        };
      }
    })
  );

  const participants = {};
  if (nickSnap.exists()) {
    participants[uid] = {
      nickname: nickSnap.val(),
      targetTreasureId: targetSnap.exists() ? targetSnap.val() : null,
      joinedAt: joinedSnap.exists() ? joinedSnap.val() : '',
      lastActive: activeSnap.exists() ? activeSnap.val() : '',
      solved: solvedSnap.exists() ? solvedSnap.val() : {}
    };
  }

  return {
    meta: metaSnap.val(),
    treasures,
    feed: feedSnap.exists() ? feedSnap.val() : {},
    participants,
    claims
  };
}

async function joinLiveRoom(code, nickname) {
  const errEl = document.getElementById('join-error-msg');
  const cleanCode = (code || '').trim().toUpperCase();
  const cleanNick = (nickname || '').trim();
  if (!cleanCode || !cleanNick) return;

  if (!state.user) {
    errEl.textContent = '익명 로그인을 준비 중입니다. 잠시 후 다시 시도해 주세요.';
    errEl.classList.remove('hidden');
    return;
  }

  try {
    const uid = state.user.uid;
    const publicRoom = await fetchGranularRoomSnapshot(cleanCode, uid);
    if (!publicRoom) {
      errEl.textContent = '존재하지 않는 게임방 코드입니다. 코드를 다시 확인해 주세요.';
      errEl.classList.remove('hidden');
      playErrorSound();
      return;
    }

    const existingPlayer = publicRoom.participants?.[uid];
    const currentTargetId = existingPlayer?.targetTreasureId;
    const targetStillAvailable =
      currentTargetId && publicRoom.treasures?.[currentTargetId] && !publicRoom.claims?.[currentTargetId];

    const assignedTargetId = targetStillAvailable
      ? currentTargetId
      : pickRandomUnclaimedTreasureId(publicRoom);

    const nowIso = new Date().toISOString();
    const playerPayload = {
      nickname: cleanNick,
      joinedAt: existingPlayer?.joinedAt || nowIso,
      lastActive: nowIso
    };
    if (assignedTargetId) {
      playerPayload.targetTreasureId = assignedTargetId;
    }

    // 본인 uid 경로만 업데이트 (score 필드는 절대 쓰지 않음!)
    await update(ref(db, `rooms_public/${cleanCode}/participants/${uid}`), playerPayload);

    if (!existingPlayer) {
      await push(ref(db, `rooms_public/${cleanCode}/feed`), {
        uid,
        message: `🧭 [${cleanNick}]님이 탐험에 합류했습니다!`,
        timestamp: nowIso
      });
    }

    state.mode = 'LIVE';
    state.roomCode = cleanCode;
    state.nickname = cleanNick;
    state.unlockedHints = {};
    state.simulatedDistance = 105;
    state.simulatedAngleOffset = 28;

    document.getElementById('modal-join').classList.add('hidden');
    if (publicRoom.meta?.theme) setVisualTheme(publicRoom.meta.theme);

    subscribeToActiveRoom(cleanCode, publicRoom);
    switchTab('explore');
  } catch (err) {
    errEl.textContent = `입장 중 오류: ${err.message}`;
    errEl.classList.remove('hidden');
  }
}

function subscribeToActiveRoom(roomCode, initialSnapshot = null) {
  unsubscribeActiveRoom();
  const uid = state.user?.uid;
  if (!uid) return;

  const roomCache = initialSnapshot
    ? {
        meta: initialSnapshot.meta || {},
        treasures: initialSnapshot.treasures || {},
        feed: initialSnapshot.feed || {},
        participants: initialSnapshot.participants || {},
        claims: initialSnapshot.claims || {}
      }
    : { meta: {}, treasures: {}, feed: {}, participants: {}, claims: {} };

  if (!roomCache.participants[uid]) {
    roomCache.participants[uid] = { nickname: state.nickname || '탐험가', solved: {} };
  }
  state.liveRoomCache = roomCache;

  const claimUnsubsByTId = {};
  let handlingStolen = false;

  async function syncViewFromCache() {
    if (state.mode !== 'LIVE' || state.roomCode !== roomCode) return;
    const view = buildPlayerRoomView(roomCode, roomCache, uid);

    if (view.activeTreasure && view.activeTreasure.stolenBy && !handlingStolen) {
      handlingStolen = true;
      const stolenName = view.activeTreasure.name;
      const thief = view.activeTreasure.stolenBy;
      showAlertModal(
        '☁️',
        'A STEP TOO LATE',
        '한발 늦은 순간!',
        `추적 중이던 [${stolenName}] 보물을 방금 [${thief}]님이 먼저 발견했습니다! 남은 다른 보물로 타겟을 변경합니다.`
      );
      const nextId = pickRandomUnclaimedTreasureId(roomCache);
      try {
        await update(ref(db, `rooms_public/${roomCode}/participants/${uid}`), {
          nickname: state.nickname,
          targetTreasureId: nextId || null,
          lastActive: new Date().toISOString()
        });
      } finally {
        handlingStolen = false;
      }
      return;
    }

    state.roomData = view;
    if (view.activeTreasure && view.activeTreasure.quizSolved) {
      await fetchUnlockedHintIfNeeded(roomCode, view.activeTreasure.id);
    }
    renderActiveHuntView();
  }

  function syncClaimListeners(treasuresObj) {
    const tIds = Object.keys(treasuresObj || {});
    Object.keys(claimUnsubsByTId).forEach(existingId => {
      if (!tIds.includes(existingId)) {
        claimUnsubsByTId[existingId].forEach(fn => { try { fn(); } catch (_) {} });
        delete claimUnsubsByTId[existingId];
        delete roomCache.claims[existingId];
      }
    });
    tIds.forEach(tId => {
      if (claimUnsubsByTId[tId]) return;
      const updateClaimField = (field, val) => {
        if (val === null || val === undefined) {
          if (field === 'uid') delete roomCache.claims[tId];
          else if (roomCache.claims[tId]) delete roomCache.claims[tId][field];
        } else {
          if (!roomCache.claims[tId]) roomCache.claims[tId] = {};
          roomCache.claims[tId][field] = val;
        }
        syncViewFromCache();
      };
      const u1 = onValue(ref(db, `rooms_public/${roomCode}/claims/${tId}/uid`), s => updateClaimField('uid', s.exists() ? s.val() : null));
      const u2 = onValue(ref(db, `rooms_public/${roomCode}/claims/${tId}/nickname`), s => updateClaimField('nickname', s.exists() ? s.val() : null));
      const u3 = onValue(ref(db, `rooms_public/${roomCode}/claims/${tId}/claimedAt`), s => updateClaimField('claimedAt', s.exists() ? s.val() : null));
      claimUnsubsByTId[tId] = [u1, u2, u3];
      state.activeRoomUnsubs.push(u1, u2, u3);
    });
  }

  state.activeRoomUnsubs.push(
    onValue(ref(db, `rooms_public/${roomCode}/meta`), snap => {
      if (!snap.exists()) {
        showToast('게임방이 종료되었습니다.');
        leaveCurrentRoom();
        return;
      }
      roomCache.meta = snap.val();
      syncViewFromCache();
    }),
    onValue(ref(db, `rooms_public/${roomCode}/treasures`), snap => {
      roomCache.treasures = snap.exists() ? snap.val() : {};
      syncClaimListeners(roomCache.treasures);
      syncViewFromCache();
    }),
    onValue(ref(db, `rooms_public/${roomCode}/feed`), snap => {
      roomCache.feed = snap.exists() ? snap.val() : {};
      syncViewFromCache();
    }),
    onValue(ref(db, `rooms_public/${roomCode}/participants/${uid}/nickname`), snap => {
      if (!roomCache.participants[uid]) roomCache.participants[uid] = {};
      if (snap.exists()) roomCache.participants[uid].nickname = snap.val();
      syncViewFromCache();
    }),
    onValue(ref(db, `rooms_public/${roomCode}/participants/${uid}/targetTreasureId`), snap => {
      if (!roomCache.participants[uid]) roomCache.participants[uid] = {};
      roomCache.participants[uid].targetTreasureId = snap.exists() ? snap.val() : null;
      syncViewFromCache();
    }),
    onValue(ref(db, `rooms_public/${roomCode}/participants/${uid}/joinedAt`), snap => {
      if (!roomCache.participants[uid]) roomCache.participants[uid] = {};
      if (snap.exists()) roomCache.participants[uid].joinedAt = snap.val();
      syncViewFromCache();
    }),
    onValue(ref(db, `rooms_public/${roomCode}/participants/${uid}/lastActive`), snap => {
      if (!roomCache.participants[uid]) roomCache.participants[uid] = {};
      if (snap.exists()) roomCache.participants[uid].lastActive = snap.val();
      syncViewFromCache();
    }),
    onValue(ref(db, `rooms_public/${roomCode}/participants/${uid}/solved`), snap => {
      if (!roomCache.participants[uid]) roomCache.participants[uid] = {};
      roomCache.participants[uid].solved = snap.exists() ? snap.val() : {};
      syncViewFromCache();
    })
  );

  syncClaimListeners(roomCache.treasures);
  syncViewFromCache();
}

function leaveCurrentRoom() {
  unsubscribeActiveRoom();
  stopSonarLoop();
  state.mode = 'IDLE';
  state.roomCode = null;
  state.roomData = null;
  renderActiveHuntView();
}

/* ==================== 7. 액티브 탐험 화면 렌더링 ==================== */
function renderActiveHuntView() {
  const landingEl = document.getElementById('explore-landing');
  const activeEl = document.getElementById('explore-active');
  if (state.mode === 'IDLE' || !state.roomData) {
    landingEl.classList.remove('hidden');
    activeEl.classList.add('hidden');
    stopSonarLoop();
    return;
  }

  landingEl.classList.add('hidden');
  activeEl.classList.remove('hidden');

  const d = state.roomData;
  document.getElementById('active-room-badge').textContent =
    state.mode === 'DEMO' ? '체험 모드' : `방 코드 · ${d.code}`;
  document.getElementById('active-room-title').textContent = d.title;
  document.getElementById('active-room-subtitle').textContent = d.subtitle;
  document.getElementById('active-player-name').textContent = state.nickname;

  const stageQuiz = document.getElementById('stage-quiz');
  const stageRadar = document.getElementById('stage-radar');
  const stageFinale = document.getElementById('stage-finale');

  stageQuiz.classList.add('hidden');
  stageRadar.classList.add('hidden');
  stageFinale.classList.add('hidden');

  if (d.allComplete || !d.activeTreasure) {
    stageFinale.classList.remove('hidden');
    stopSonarLoop();
  } else if (!d.activeTreasure.quizSolved) {
    stageQuiz.classList.remove('hidden');
    stopSonarLoop();
    const t = d.activeTreasure;
    document.getElementById('quiz-remaining-pill').textContent = `남은 보물 ${d.remainingCount} / ${d.totalCount}`;
    document.getElementById('quiz-treasure-icon').textContent = t.icon || '👑';
    document.getElementById('quiz-treasure-rarity').textContent = t.rarity || 'LEGENDARY';
    document.getElementById('quiz-treasure-name').textContent = t.name;
    document.getElementById('quiz-treasure-pts').textContent = `+${t.points} PTS`;
    document.getElementById('quiz-question-text').textContent = t.quiz.question;
    document.getElementById('quiz-hint-text').textContent = t.quiz.hint || '힌트가 없습니다.';
    document.getElementById('quiz-hint-box').classList.add('hidden');
    document.getElementById('quiz-feedback-msg').classList.add('hidden');
    document.getElementById('input-quiz-answer').value = '';

    const skipQuizBtn = document.getElementById('btn-skip-quiz-target');
    if (skipQuizBtn) skipQuizBtn.style.display = d.remainingCount > 1 ? 'inline-flex' : 'none';
  } else {
    stageRadar.classList.remove('hidden');
    const t = d.activeTreasure;
    document.getElementById('radar-remaining-pill').textContent = `남은 보물 ${d.remainingCount} / ${d.totalCount}`;
    document.getElementById('radar-treasure-rarity').textContent = t.rarity || 'LEGENDARY';
    document.getElementById('radar-treasure-icon').textContent = t.icon || '👑';
    document.getElementById('radar-treasure-name').textContent = t.name;
    document.getElementById('radar-treasure-pts').textContent = `+${t.points}점`;
    updateRadarVisuals();
    startSonarLoop();
  }

  renderSidebarAndMetaOnly();
  renderCollectionVault();
}

function renderSidebarAndMetaOnly() {
  const d = state.roomData;
  if (!d) return;

  document.getElementById('active-player-score').textContent = `${d.player?.score || 0}점`;
  const foundCnt = d.myTreasures?.length || 0;
  document.getElementById('my-treasure-badge').textContent = foundCnt;
  const mBadge = document.getElementById('m-treasure-badge');
  if (mBadge) mBadge.textContent = foundCnt;
  document.getElementById('sidebar-my-found').textContent = `${foundCnt}개 발견`;

  const pct = d.totalCount > 0 ? Math.round((d.claimedCount / d.totalCount) * 100) : 100;
  document.getElementById('room-progress-fill').style.width = `${Math.max(8, pct)}%`;
  document.getElementById('room-progress-text').textContent = `전체 ${d.totalCount}개 중 남은 보물 ${d.remainingCount}개`;

  const syncEl = document.getElementById('sync-indicator-text');
  if (syncEl) syncEl.textContent = state.mode === 'DEMO' ? '체험 모드' : '실시간 자동 동기화';

  const hintTextEl = document.getElementById('location-hint-text');
  if (d.activeTreasure && d.activeTreasure.quizSolved) {
    const unlocked = state.mode === 'DEMO' ? d.activeTreasure.hint : state.unlockedHints[d.activeTreasure.id];
    hintTextEl.textContent = unlocked || '은신처 힌트를 불러오는 중입니다...';
  } else {
    hintTextEl.textContent = '🔒 먼저 퀴즈를 통과하면 보물 은신처 힌트가 열립니다.';
  }

  const skipWrap = document.getElementById('skip-target-wrap');
  if (skipWrap) skipWrap.style.display = d.remainingCount > 1 ? 'block' : 'none';

  const lbEl = document.getElementById('leaderboard-mini');
  if (lbEl) {
    const list = d.leaderboard || [];
    lbEl.innerHTML =
      list.length === 0
        ? '<p class="card-sub">아직 참여 기록이 없습니다.</p>'
        : list
            .map(
              (p, i) => `
          <div class="leader-row">
            <div>
              <span class="leader-rank">#${i + 1}</span>
              <strong>${p.nickname}</strong>
              <span style="font-size:11px; color:var(--muted);">(${p.foundCount}개)</span>
            </div>
            <span class="leader-pts">${p.score}점</span>
          </div>
        `
            )
            .join('');
  }

  const feedEl = document.getElementById('live-feed-list');
  if (feedEl) {
    feedEl.innerHTML = (d.feed || []).map(f => `<div class="feed-item">${f.message}</div>`).join('');
  }
}

/* ==================== 8. 서버 규칙 기반 퀴즈 검증 & 선착순 보물 선점 ==================== */
async function handleQuizSubmit(e) {
  e.preventDefault();
  const input = document.getElementById('input-quiz-answer');
  const feedback = document.getElementById('quiz-feedback-msg');
  const rawAns = (input.value || '').trim();
  if (!rawAns) return;

  if (state.mode === 'DEMO') {
    const norm = normalizeAnswerKey(rawAns);
    if (['n', '북', '북쪽', 'north'].includes(norm)) {
      playQuizSuccessSound();
      state.roomData.activeTreasure.quizSolved = true;
      renderActiveHuntView();
    } else {
      playErrorSound();
      feedback.textContent = '아쉽네요! 정답은 N 또는 북쪽 입니다.';
      feedback.classList.remove('hidden');
    }
    return;
  }

  const t = state.roomData?.activeTreasure;
  if (!t || !state.user) return;

  const normAns = normalizeAnswerKey(rawAns);
  try {
    // Firebase 서버 보안 규칙이 /rooms_secrets/{code}/{tId}/answers/{normAns} == true 인지 직접 검증!
    await set(ref(db, `rooms_public/${state.roomCode}/participants/${state.user.uid}/solved/${t.id}`), {
      answer: normAns,
      solvedAt: new Date().toISOString()
    });

    playQuizSuccessSound();
    await fetchUnlockedHintIfNeeded(state.roomCode, t.id);

    await push(ref(db, `rooms_public/${state.roomCode}/feed`), {
      uid: state.user.uid,
      message: `🔓 [${state.nickname}]님이 퀴즈를 풀고 [${t.name}] 추적을 시작했습니다!`,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    playErrorSound();
    feedback.textContent = '아쉽네요! 정답이 아닙니다. 힌트를 참고하여 다시 도전해 보세요.';
    feedback.classList.remove('hidden');
  }
}

async function handleSkipTarget() {
  if (state.mode !== 'LIVE' || !state.user || !state.roomCode) return;
  const publicRoom = await fetchGranularRoomSnapshot(state.roomCode, state.user.uid);
  if (!publicRoom) return;
  const currentId = state.roomData?.activeTreasure?.id || null;
  const nextId = pickRandomUnclaimedTreasureId(publicRoom, currentId);
  if (!nextId) return;

  await update(ref(db, `rooms_public/${state.roomCode}/participants/${state.user.uid}`), {
    nickname: state.nickname,
    targetTreasureId: nextId,
    lastActive: new Date().toISOString()
  });
  state.simulatedDistance = Math.floor(Math.random() * 75) + 50;
  state.simulatedAngleOffset = Math.floor(Math.random() * 140) - 70;
  showToast('🔄 다른 보물로 타겟을 변경했습니다.');
}

function openClaimModal() {
  const modal = document.getElementById('modal-claim');
  const input = document.getElementById('input-claim-code');
  const errEl = document.getElementById('claim-error-msg');
  const helper = document.getElementById('claim-code-helper');

  errEl.classList.add('hidden');
  input.value = '';

  if (state.mode === 'DEMO') {
    helper.textContent = '💡 체험 모드 안내: 현장 확인 코드에 DEMO01 을 입력해 보세요.';
    helper.classList.remove('hidden');
  } else {
    helper.classList.add('hidden');
  }

  modal.classList.remove('hidden');
  input.focus();
}

async function submitClaimCode(rawCode) {
  const cleanCode = (rawCode || '').trim().toUpperCase();
  const errEl = document.getElementById('claim-error-msg');
  if (!cleanCode) return;

  if (state.mode === 'DEMO') {
    if (cleanCode === 'DEMO01') {
      document.getElementById('modal-claim').classList.add('hidden');
      closeARModal();
      const t = state.roomData.activeTreasure;
      state.roomData.myTreasures.push({ ...t, claimedAt: new Date().toISOString() });
      state.roomData.player.score += t.points;
      state.roomData.remainingCount = 0;
      state.roomData.claimedCount = 1;
      state.roomData.allComplete = true;
      state.roomData.activeTreasure = null;
      openInteractiveChestCelebration(t, true);
    } else {
      playErrorSound();
      errEl.textContent = '체험용 확인 코드는 DEMO01 입니다.';
      errEl.classList.remove('hidden');
    }
    return;
  }

  const t = state.roomData?.activeTreasure;
  if (!t || !state.user) return;

  const nowIso = new Date().toISOString();
  try {
    // Firebase 서버 보안 규칙이 (!data.exists() && confirmCode 일치 && uid == auth.uid)를 원자적으로 검증!
    await set(ref(db, `rooms_public/${state.roomCode}/claims/${t.id}`), {
      uid: state.user.uid,
      nickname: state.nickname,
      claimedAt: nowIso,
      code: cleanCode
    });

    // 선점 성공! 피드 기록 및 다음 남은 보물 배정
    await push(ref(db, `rooms_public/${state.roomCode}/feed`), {
      uid: state.user.uid,
      message: `🎉 [${state.nickname}]님이 ${t.icon || '💎'} [${t.name}] 보물을 최초로 발견했습니다! (+${t.points}점)`,
      timestamp: nowIso
    });

    const latestRoom = await fetchGranularRoomSnapshot(state.roomCode, state.user.uid);
    const nextId = latestRoom ? pickRandomUnclaimedTreasureId(latestRoom, t.id) : null;

    await update(ref(db, `rooms_public/${state.roomCode}/participants/${state.user.uid}`), {
      nickname: state.nickname,
      targetTreasureId: nextId || null,
      lastActive: nowIso
    });

    document.getElementById('modal-claim').classList.add('hidden');
    closeARModal();
    openInteractiveChestCelebration(t, !nextId);
  } catch (_) {
    // 거절 원인 판별: 이미 누가 선점했는지 허용된 nickname 경로로만 확인
    const claimNickSnap = await get(ref(db, `rooms_public/${state.roomCode}/claims/${t.id}/nickname`));
    if (claimNickSnap.exists()) {
      const winner = claimNickSnap.val() || '다른 탐험가';
      document.getElementById('modal-claim').classList.add('hidden');
      closeARModal();
      showAlertModal('☁️', 'A STEP TOO LATE', '한발 늦은 순간!', `조금 전 [${winner}]님이 먼저 이 보물을 발견했습니다!`);
    } else {
      playErrorSound();
      errEl.textContent = '현장 확인 코드가 일치하지 않습니다. 보물에 적힌 코드를 다시 확인해 주세요.';
      errEl.classList.remove('hidden');
    }
  }
}

/* ==================== 9. 보물상자 오픈 축하 & AR 스캐너 ==================== */
function openInteractiveChestCelebration(treasure, isFinale = false) {
  stopSonarLoop();
  state.chestHitsRemaining = 3;
  state.pendingCelebration = { treasure, isFinale };

  document.getElementById('chest-tap-stage').classList.remove('hidden');
  document.getElementById('chest-opened-stage').classList.add('hidden');
  document.getElementById('chest-hit-counter').textContent = '터치 횟수: ⚡⚡⚡ (3회 터치!)';
  document.getElementById('modal-celebration').classList.remove('hidden');
  playChestHitSound();
}

function handleChestTap(instant = false) {
  state.chestHitsRemaining = instant ? 0 : state.chestHitsRemaining - 1;
  if (state.chestHitsRemaining > 0) {
    playChestHitSound();
    document.getElementById('chest-hit-counter').textContent = `터치 횟수: ${'⚡'.repeat(state.chestHitsRemaining)}`;
    return;
  }

  playVictoryFanfare();
  launchConfettiBurst();

  document.getElementById('chest-tap-stage').classList.add('hidden');
  document.getElementById('chest-opened-stage').classList.remove('hidden');

  const t = state.pendingCelebration?.treasure || { name: '보물상자', points: 500, rarity: 'LEGENDARY', icon: '👑' };
  document.getElementById('celeb-treasure-icon').textContent = t.icon || '👑';
  document.getElementById('celeb-treasure-rarity').textContent = t.rarity || 'LEGENDARY';
  document.getElementById('celeb-treasure-name').textContent = t.name;
  document.getElementById('celeb-treasure-pts').textContent = `+${t.points} PTS 획득!`;
  renderActiveHuntView();
}

function showAlertModal(icon, kicker, title, desc) {
  document.getElementById('alert-modal-icon').textContent = icon;
  document.getElementById('alert-modal-kicker').textContent = kicker;
  document.getElementById('alert-modal-title').textContent = title;
  document.getElementById('alert-modal-desc').textContent = desc;
  document.getElementById('modal-alert').classList.remove('hidden');
}

async function openARModal() {
  const modal = document.getElementById('modal-ar');
  const video = document.getElementById('ar-video');
  const t = state.roomData?.activeTreasure;

  document.getElementById('ar-hud-target').textContent = `TARGET: ${t ? t.name : '보물'}`;
  document.getElementById('ar-hud-dist').textContent = `DIST: ${getCurrentDistance()}m`;
  document.getElementById('ar-treasure-emoji').textContent = t?.icon || '🎁';
  modal.classList.remove('hidden');

  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      state.arStream = stream;
      video.srcObject = stream;
      video.style.opacity = '1';
      if ('BarcodeDetector' in window) {
        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        state.arScanInterval = setInterval(async () => {
          try {
            const codes = await detector.detect(video);
            if (codes.length > 0 && codes[0].rawValue) {
              clearInterval(state.arScanInterval);
              submitClaimCode(codes[0].rawValue);
            }
          } catch (_) {}
        }, 600);
      }
    } catch (_) {
      video.style.opacity = '0';
    }
  } else {
    video.style.opacity = '0';
  }
}

function closeARModal() {
  document.getElementById('modal-ar').classList.add('hidden');
  if (state.arScanInterval) {
    clearInterval(state.arScanInterval);
    state.arScanInterval = null;
  }
  if (state.arStream) {
    state.arStream.getTracks().forEach(tr => tr.stop());
    state.arStream = null;
  }
}

/* ==================== 10. 내 보물함 & 기기 이어하기 ==================== */
function renderCollectionVault() {
  const d = state.roomData;
  const myTreasures = d?.myTreasures || [];
  document.getElementById('vault-total-score').textContent = `${d?.player?.score || 0}점`;
  document.getElementById('vault-total-count').textContent = `${myTreasures.length}개`;
  document.getElementById('vault-current-room').textContent = d ? d.title : '없음';

  const gridEl = document.getElementById('vault-treasures-grid');
  if (!gridEl) return;
  if (myTreasures.length === 0) {
    gridEl.innerHTML = `
      <div class="sidebar-card" style="grid-column:1/-1; text-align:center;">
        <div style="font-size:40px; margin-bottom:8px;">🗝️</div>
        <h3>아직 발견한 보물이 없습니다</h3>
        <p class="card-sub">탐험하기 탭에서 퀴즈를 풀고 첫 번째 보물을 찾아 보세요!</p>
      </div>
    `;
    return;
  }

  gridEl.innerHTML = myTreasures
    .map(
      t => `
      <div class="treasure-trophy-card">
        <div class="trophy-icon">${t.icon || '👑'}</div>
        <span class="rarity-tag" style="color:var(--ink); background:var(--s2-bg);">${t.rarity}</span>
        <h3 style="margin-top:8px; font-size:15px;">${t.name}</h3>
        <div class="trophy-pts">+${t.points}점</div>
      </div>
    `
    )
    .join('');
}

async function handleLinkPlayerGoogle() {
  if (!auth.currentUser) return;
  try {
    if (auth.currentUser.isAnonymous) {
      await linkWithPopup(auth.currentUser, googleProvider);
      showToast('✅ Google 계정이 연결되었습니다! 다른 기기에서도 이어할 수 있습니다.');
    } else {
      showToast('✅ 이미 Google 계정이 연결되어 있습니다.');
    }
  } catch (err) {
    if (err.code === 'auth/credential-already-in-use') {
      await signInWithPopup(auth, googleProvider);
      showToast('✅ 기존 Google 계정 기록으로 불러왔습니다!');
    } else {
      showToast(`연결 취소 또는 오류: ${err.message}`);
    }
  }
}

/* ==================== 11. 관리자 스튜디오 (Google 로그인 · 운영자 추가 · 방 생성 · QR · CSV) ==================== */
async function handleAdminGoogleLogin() {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    await checkAdminPermissions(result.user);
    if (state.isAdmin) {
      showToast(`✅ 관리자로 로그인되었습니다 (${result.user.email})`);
    }
  } catch (err) {
    showToast(`로그인 실패: ${err.message}`);
  }
}

async function handleAdminLogout() {
  await signOut(auth);
  // 로그아웃 직후 참가자용 익명 로그인으로 복귀
  await signInAnonymously(auth);
  showToast('관리자 로그아웃되었습니다.');
}

async function loadOperatorsList() {
  const listEl = document.getElementById('operators-list');
  if (!listEl || !state.isSuperAdmin) return;
  try {
    const snap = await get(ref(db, 'admins'));
    const data = snap.exists() ? snap.val() : {};
    const keys = Object.keys(data).filter(k => data[k] === true);

    if (keys.length === 0) {
      listEl.innerHTML = '<p class="card-sub">추가 등록된 운영자가 아직 없습니다. 위 입력창에서 교사·사역자 Google 이메일을 추가해 보세요.</p>';
      return;
    }

    listEl.innerHTML = keys
      .map(
        k => `
        <div class="leader-row">
          <div><strong>👤 ${decodeEmailKey(k)}</strong></div>
          <button type="button" class="btn-danger-sm" data-remove-op="${k}">권한 회수</button>
        </div>
      `
      )
      .join('');

    listEl.querySelectorAll('[data-remove-op]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key = btn.getAttribute('data-remove-op');
        await remove(ref(db, `admins/${key}`));
        showToast(`운영자 권한이 회수되었습니다 (${decodeEmailKey(key)})`);
        loadOperatorsList();
      });
    });
  } catch (err) {
    console.warn('운영자 목록 로드 실패:', err.message);
  }
}

function getRoomInviteUrl(code) {
  return `${window.location.origin}${window.location.pathname}?join=${encodeURIComponent(code)}`;
}

async function copyInviteLink(code) {
  const url = getRoomInviteUrl(code);
  try {
    await navigator.clipboard.writeText(url);
    showToast(`🔗 초대 링크 복사 완료! (${url})`);
  } catch (_) {
    prompt('초대 링크를 복사해 공유하세요:', url);
  }
}

function renderAdminRoomsList() {
  const listEl = document.getElementById('admin-rooms-list');
  if (!listEl || !state.isAdmin) return;

  const entries = Object.entries(state.publicRoomsMap || {});
  if (entries.length === 0) {
    listEl.innerHTML = '<p class="card-sub">개설된 새 게임방이 없습니다. 오른쪽에서 새 게임방을 만들어 보세요!</p>';
    return;
  }

  listEl.innerHTML = entries
    .map(([code, r]) => {
      const tIds = Object.keys(r.treasures || {});
      const claims = r.claims || {};
      const rem = tIds.filter(id => !claims[id]).length;
      const pCount = Object.keys(r.participants || {}).length;
      return `
        <div class="admin-room-card">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
            <strong style="font-size:15.5px;">${r.meta?.title || code}</strong>
            <span class="quick-room-code">방 코드: ${code}</span>
          </div>
          <p style="font-size:12.5px; color:var(--muted); margin:5px 0;">
            총 보물 ${tIds.length}개 · 남은 보물 ${rem}개 · 참가자 ${pCount}명
          </p>
          <div class="admin-room-actions">
            <button type="button" class="btn-secondary-sm" data-admin-join="${code}">🚀 입장</button>
            <button type="button" class="btn-secondary-sm" data-admin-share="${code}">🔗 초대링크</button>
            <button type="button" class="btn-secondary-sm" data-admin-entry-qr="${code}">📱 입장 QR</button>
            <button type="button" class="btn-secondary-sm" data-admin-qr="${code}">🖨️ 보물 QR스티커</button>
            <button type="button" class="btn-secondary-sm" data-admin-csv="${code}">📊 결과 엑셀</button>
            <button type="button" class="btn-secondary-sm" data-admin-reset="${code}">🔄 초기화</button>
            <button type="button" class="btn-danger-sm" data-admin-delete="${code}">🗑️ 삭제</button>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-admin-join]').forEach(btn => {
    btn.addEventListener('click', () => openJoinModal(btn.getAttribute('data-admin-join')));
  });

  listEl.querySelectorAll('[data-admin-share]').forEach(btn => {
    btn.addEventListener('click', () => copyInviteLink(btn.getAttribute('data-admin-share')));
  });

  listEl.querySelectorAll('[data-admin-entry-qr]').forEach(btn => {
    btn.addEventListener('click', () => {
      const code = btn.getAttribute('data-admin-entry-qr');
      const r = state.publicRoomsMap[code];
      if (r) showRoomEntryQRModal(code, r);
    });
  });

  listEl.querySelectorAll('[data-admin-qr]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const code = btn.getAttribute('data-admin-qr');
      const r = state.publicRoomsMap[code];
      if (!r) return;
      const secSnap = await get(ref(db, `rooms_secrets/${code}`));
      const secrets = secSnap.exists() ? secSnap.val() : {};
      showTreasureQRPrintModal(code, r, secrets);
    });
  });

  listEl.querySelectorAll('[data-admin-csv]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const code = btn.getAttribute('data-admin-csv');
      const r = state.publicRoomsMap[code];
      if (!r) return;
      const secSnap = await get(ref(db, `rooms_secrets/${code}`));
      const secrets = secSnap.exists() ? secSnap.val() : {};
      downloadRoomCSV(code, r, secrets);
    });
  });

  listEl.querySelectorAll('[data-admin-reset]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const code = btn.getAttribute('data-admin-reset');
      await Promise.all([
        remove(ref(db, `rooms_public/${code}/claims`)),
        remove(ref(db, `rooms_public/${code}/participants`)),
        remove(ref(db, `rooms_public/${code}/feed`))
      ]);
      await push(ref(db, `rooms_public/${code}/feed`), {
        uid: state.user.uid,
        message: '🔄 관리자가 모든 보물과 참가 기록을 초기화했습니다.',
        timestamp: new Date().toISOString()
      });
      showToast(`🔄 [${code}] 방이 초기화되었습니다.`);
    });
  });

  listEl.querySelectorAll('[data-admin-delete]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const code = btn.getAttribute('data-admin-delete');
      if (!confirm(`[${code}] 게임방을 정말 삭제할까요?`)) return;
      await Promise.all([
        remove(ref(db, `rooms_public/${code}`)),
        remove(ref(db, `rooms_hints/${code}`)),
        remove(ref(db, `rooms_secrets/${code}`))
      ]);
      showToast(`🗑️ [${code}] 방이 삭제되었습니다.`);
    });
  });
}

function showRoomEntryQRModal(code, r) {
  const modal = document.getElementById('modal-qr-print');
  const inviteUrl = getRoomInviteUrl(code);
  document.getElementById('qr-modal-title').textContent = `📱 [${r.meta?.title || code}] 입장용 QR 코드`;
  document.getElementById('qr-modal-subtitle').textContent = '참가자가 스마트폰 카메라로 스캔하면 방 코드가 자동 입력됩니다.';
  document.getElementById('qr-cards-container').innerHTML = `
    <div class="qr-sticker-card" style="grid-column:1/-1; max-width:340px; margin:0 auto;">
      <h4>🧭 ${r.meta?.title || code}</h4>
      <img src="https://api.qrserver.com/v1/create-qr-code/?size=210x210&data=${encodeURIComponent(inviteUrl)}" width="200" height="200" />
      <div class="qr-confirm-code" style="font-size:24px;">${code}</div>
    </div>
  `;
  modal.classList.remove('hidden');
}

function showTreasureQRPrintModal(code, r, secrets) {
  const modal = document.getElementById('modal-qr-print');
  document.getElementById('qr-modal-title').textContent = `🖨️ [${r.meta?.title || code}] 보물 QR & 확인 코드 스티커`;
  document.getElementById('qr-modal-subtitle').textContent = '인쇄하여 실제 보물 은신처에 부착해 주세요. (확인 코드는 관리자만 열람 가능합니다)';

  const entries = Object.entries(r.treasures || {});
  document.getElementById('qr-cards-container').innerHTML = entries
    .map(([tId, t], idx) => {
      const confirmCode = secrets[tId]?.confirmCode || 'N/A';
      return `
        <div class="qr-sticker-card">
          <div style="font-size:11px; color:#64748b;">${r.meta?.title || code} (#${idx + 1})</div>
          <h4>${t.icon || '💎'} ${t.name}</h4>
          <img src="https://api.qrserver.com/v1/create-qr-code/?size=140x140&data=${encodeURIComponent(confirmCode)}" width="130" height="130" />
          <div style="font-size:11px; color:#475569;">현장 확인 코드</div>
          <div class="qr-confirm-code">${confirmCode}</div>
        </div>
      `;
    })
    .join('');
  modal.classList.remove('hidden');
}

function downloadRoomCSV(code, r, secrets) {
  const view = buildPlayerRoomView(code, r, null);
  const claims = r.claims || {};
  let csv = '\uFEFF';
  csv += `[${r.meta?.title || code}] 결과 리포트 (방 코드: ${code})\n\n`;
  csv += '=== 1. 참가자 순위 및 점수 ===\n';
  csv += '순위,별명,총 점수,발견 보물 수,최근 활동\n';
  view.leaderboard.forEach((p, idx) => {
    csv += `${idx + 1},"${p.nickname}",${p.score},${p.foundCount},"${p.lastActive}"\n`;
  });
  csv += '\n=== 2. 보물별 최초 발견자 ===\n';
  csv += '번호,보물 이름,배점,현장 확인 코드,최초 발견자,발견 시각\n';
  Object.entries(r.treasures || {}).forEach(([tId, t], idx) => {
    const c = claims[tId];
    csv += `${idx + 1},"${t.name}",${t.points || 300},"${secrets[tId]?.confirmCode || ''}","${c?.nickname || '미발견'}","${c?.claimedAt || '-'}"\n`;
  });

  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `보물찾기결과_${code}_${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  showToast(`📊 [${code}] 결과 엑셀(CSV) 다운로드 완료!`);
}

function addAdminTreasureFormRow() {
  const container = document.getElementById('admin-treasure-rows');
  const idx = container.children.length + 1;
  const randomCode = generateCryptoCode(6);
  const div = document.createElement('div');
  div.className = 'admin-treasure-item';
  div.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
      <strong>💎 보물 #${idx}</strong>
      ${idx > 1 ? '<button type="button" class="btn-danger-sm btn-remove-trow">삭제</button>' : ''}
    </div>
    <div class="form-row-2">
      <div class="form-group">
        <label>보물 이름</label>
        <input type="text" class="t-name" placeholder="예: 지혜의 황금 상자" required />
      </div>
      <div class="form-group">
        <label>현장 확인 코드 (자동 무작위 생성)</label>
        <div style="display:flex; gap:6px;">
          <input type="text" class="t-code" value="${randomCode}" required />
          <button type="button" class="btn-secondary-sm btn-rand-tcode">🎲 랜덤</button>
        </div>
      </div>
    </div>

    <div class="gps-capture-row">
      <span style="font-size:12px; font-weight:800;">🛰️ GPS:</span>
      <input type="number" step="any" class="t-lat" value="35.185400" placeholder="위도" required />
      <input type="number" step="any" class="t-lng" value="128.805000" placeholder="경도" required />
      <button type="button" class="btn-gps-pick">📍 내 현재 GPS 위치 찍기</button>
    </div>

    <div class="form-group">
      <label>미션 퀴즈 문제</label>
      <input type="text" class="t-question" placeholder="예: 성경 퀴즈 또는 행사 미션 문제를 입력하세요" required />
    </div>
    <div class="form-row-2">
      <div class="form-group">
        <label>퀴즈 정답 (쉼표로 복수 정답 가능 · 비공개 저장)</label>
        <input type="text" class="t-answers" placeholder="예: 사랑, 아가페" required />
      </div>
      <div class="form-group">
        <label>퀴즈 힌트</label>
        <input type="text" class="t-qhint" placeholder="예: 두 글자입니다" />
      </div>
    </div>
    <div class="form-group">
      <label>보물 은신처 힌트 (퀴즈 통과자만 열람 가능)</label>
      <input type="text" class="t-hint" placeholder="예: 본당 입구 오른쪽 화분 뒤" required />
    </div>
  `;

  const remBtn = div.querySelector('.btn-remove-trow');
  if (remBtn) remBtn.addEventListener('click', () => div.remove());

  const randBtn = div.querySelector('.btn-rand-tcode');
  const codeInput = div.querySelector('.t-code');
  randBtn.addEventListener('click', () => {
    codeInput.value = generateCryptoCode(6);
  });

  const gpsBtn = div.querySelector('.btn-gps-pick');
  const latInput = div.querySelector('.t-lat');
  const lngInput = div.querySelector('.t-lng');
  gpsBtn.addEventListener('click', () => {
    if (!('geolocation' in navigator)) return showToast('GPS를 지원하지 않는 브라우저입니다.');
    gpsBtn.textContent = '🛰️ 수신 중...';
    navigator.geolocation.getCurrentPosition(
      pos => {
        latInput.value = pos.coords.latitude.toFixed(6);
        lngInput.value = pos.coords.longitude.toFixed(6);
        gpsBtn.textContent = '✅ 위치 입력됨';
        showToast(`📍 GPS 좌표(${latInput.value}, ${lngInput.value}) 입력 완료!`);
      },
      () => {
        gpsBtn.textContent = '📍 내 현재 GPS 위치 찍기';
        showToast('GPS 권한이 거부되었거나 실내입니다.');
      },
      { enableHighAccuracy: true, timeout: 7000 }
    );
  });

  container.appendChild(div);
}

/* ==================== 12. PWA 설치 & 탭/테마 전환 & 이벤트 바인딩 ==================== */
function initPWAInstall() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredInstallPrompt = e;
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    showToast('🎉 앱이 성공적으로 설치되었습니다!');
    document.getElementById('modal-install').classList.add('hidden');
  });
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-tab, .m-nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
  });
  document.querySelectorAll('.view-section').forEach(sec => sec.classList.add('hidden'));
  const target = document.getElementById(`view-${tabName}`);
  if (target) target.classList.remove('hidden');
  if (tabName === 'collection') renderCollectionVault();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setVisualTheme(rawTheme) {
  const themeMap = {
    golden: 'deungbul',
    cyber: 'kodak',
    emerald: 'heavenin',
    deungbul: 'deungbul',
    kodak: 'kodak',
    heavenin: 'heavenin'
  };
  const theme = themeMap[rawTheme] || 'deungbul';
  document.documentElement.setAttribute('data-theme', theme);
  document.querySelectorAll('[data-set-theme]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-set-theme') === theme);
  });
}

window.addEventListener('DOMContentLoaded', () => {
  initPWAInstall();

  // Firebase Auth 상태 구독 (비로그인 시 자동 익명 로그인)
  onAuthStateChanged(auth, async user => {
    if (!user) {
      try {
        await signInAnonymously(auth);
      } catch (err) {
        console.error('익명 로그인 오류:', err);
      }
      return;
    }
    state.user = user;
    await checkAdminPermissions(user);
  });

  const newCodeInput = document.getElementById('admin-new-code');
  if (newCodeInput) newCodeInput.value = generateCryptoCode(6);
  document.getElementById('btn-gen-random-code').addEventListener('click', () => {
    newCodeInput.value = generateCryptoCode(6);
  });

  addAdminTreasureFormRow();

  // 네비게이션 및 테마
  document.querySelectorAll('[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });
  document.querySelectorAll('[data-go-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-go-tab')));
  });
  document.getElementById('btn-home-logo').addEventListener('click', () => switchTab('explore'));
  document.querySelectorAll('[data-set-theme]').forEach(btn => {
    btn.addEventListener('click', () => setVisualTheme(btn.getAttribute('data-set-theme')));
  });

  // 앱 설치 모달
  const openInstall = () => document.getElementById('modal-install').classList.remove('hidden');
  document.getElementById('btn-header-install').addEventListener('click', openInstall);
  document.getElementById('btn-hero-install').addEventListener('click', openInstall);
  document.getElementById('btn-guide-install').addEventListener('click', openInstall);
  document.getElementById('btn-trigger-pwa-install').addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      deferredInstallPrompt = null;
    } else {
      showToast('아래 기기별 안내에 따라 [홈 화면에 추가 / 앱 설치]를 눌러주세요.');
    }
  });

  // 사운드 토글
  const soundBtn = document.getElementById('btn-sound-toggle');
  soundBtn.addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    soundBtn.classList.toggle('active', state.soundEnabled);
    soundBtn.textContent = state.soundEnabled ? '🔊' : '🔇';
    showToast(state.soundEnabled ? '🔊 사운드 ON' : '🔇 사운드 OFF');
  });

  // 랜딩 CTA & 모달 닫기
  document.getElementById('btn-open-join-modal').addEventListener('click', () => openJoinModal(''));
  document.getElementById('btn-start-demo').addEventListener('click', startDemoMode);
  document.getElementById('btn-share-active-room').addEventListener('click', () => {
    if (state.roomCode) copyInviteLink(state.roomCode);
  });
  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.getAttribute('data-close-modal')).classList.add('hidden');
    });
  });

  // 방 입장 & 나가기
  document.getElementById('form-join-room').addEventListener('submit', e => {
    e.preventDefault();
    joinLiveRoom(
      document.getElementById('input-join-code').value,
      document.getElementById('input-join-nickname').value
    );
  });
  document.getElementById('btn-leave-room').addEventListener('click', leaveCurrentRoom);
  document.getElementById('btn-finale-home').addEventListener('click', leaveCurrentRoom);

  // 퀴즈 & 레이더 액션
  document.getElementById('form-quiz-answer').addEventListener('submit', handleQuizSubmit);
  document.getElementById('btn-toggle-quiz-hint').addEventListener('click', () => {
    document.getElementById('quiz-hint-box').classList.toggle('hidden');
  });
  document.getElementById('btn-skip-quiz-target').addEventListener('click', handleSkipTarget);
  document.getElementById('btn-skip-radar-target').addEventListener('click', handleSkipTarget);
  document.getElementById('btn-toggle-location-hint').addEventListener('click', () => {
    document.getElementById('location-hint-box').classList.toggle('hidden');
  });
  document.getElementById('btn-connect-sensors').addEventListener('click', connectRealSensors);

  document.getElementById('btn-sim-step').addEventListener('click', () => {
    state.simulatedDistance = Math.max(4, state.simulatedDistance - 20);
    state.simulatedAngleOffset = Math.round(state.simulatedAngleOffset * 0.6);
    playSonarPing(state.simulatedDistance);
    updateRadarVisuals();
  });
  document.getElementById('btn-sim-turn').addEventListener('click', () => {
    state.simulatedAngleOffset = 0;
    playSonarPing(state.simulatedDistance);
    updateRadarVisuals();
  });
  document.getElementById('btn-sim-close').addEventListener('click', () => {
    state.simulatedDistance = 5;
    state.simulatedAngleOffset = 0;
    playSonarPing(5);
    updateRadarVisuals();
  });

  // 확인 코드 & AR & 상자 오픈
  document.getElementById('btn-open-claim-modal').addEventListener('click', openClaimModal);
  document.getElementById('form-claim-code').addEventListener('submit', e => {
    e.preventDefault();
    submitClaimCode(document.getElementById('input-claim-code').value);
  });
  document.getElementById('btn-open-ar-modal').addEventListener('click', openARModal);
  document.getElementById('btn-sidebar-ar').addEventListener('click', openARModal);
  document.getElementById('btn-close-ar').addEventListener('click', closeARModal);
  document.getElementById('ar-floating-treasure').addEventListener('click', () => {
    closeARModal();
    openClaimModal();
  });
  document.getElementById('btn-ar-sim-scan').addEventListener('click', () => {
    if (state.mode === 'DEMO') return submitClaimCode('DEMO01');
    closeARModal();
    openClaimModal();
  });
  document.getElementById('btn-ar-manual-code').addEventListener('click', () => {
    closeARModal();
    openClaimModal();
  });

  document.getElementById('btn-tap-chest').addEventListener('click', () => handleChestTap(false));
  document.getElementById('btn-instant-open-chest').addEventListener('click', () => handleChestTap(true));
  document.getElementById('btn-celeb-next').addEventListener('click', () => {
    document.getElementById('modal-celebration').classList.add('hidden');
    if (state.pendingCelebration?.isFinale) {
      showAlertModal('🏆', 'ADVENTURE COMPLETE', '탐험 종료, 모두 수고했어요!', '모든 보물이 발견되었습니다!');
    }
  });
  document.getElementById('btn-alert-ok').addEventListener('click', () => {
    document.getElementById('modal-alert').classList.add('hidden');
  });

  // 가이드 미리보기
  document.getElementById('btn-preview-claim').addEventListener('click', () => {
    openInteractiveChestCelebration({ name: '발견의 순간 (미리보기)', points: 500, rarity: 'PREVIEW', icon: '👑' }, false);
  });
  document.getElementById('btn-preview-late').addEventListener('click', () => {
    playErrorSound();
    showAlertModal('☁️', 'A STEP TOO LATE', '한발 늦은 순간!', '다른 탐험가가 먼저 확인 코드를 입력했습니다.');
  });
  document.getElementById('btn-preview-finale').addEventListener('click', () => {
    playVictoryFanfare();
    launchConfettiBurst();
    showAlertModal('🏆', 'ADVENTURE FINALE', '탐험 종료, 모두 수고했어요!', '모든 보물이 발견되었습니다!');
  });

  // 참가자 Google 계정 이어하기 연결
  document.getElementById('btn-link-player-google').addEventListener('click', handleLinkPlayerGoogle);

  // 관리자 Google 로그인 / 로그아웃 / 운영자 추가 / 새 방 생성
  document.getElementById('btn-admin-google-login').addEventListener('click', handleAdminGoogleLogin);
  document.getElementById('btn-admin-logout').addEventListener('click', handleAdminLogout);
  document.getElementById('btn-refresh-admin-rooms').addEventListener('click', () => {
    renderAdminRoomsList();
    showToast('🔄 새로고침 완료');
  });

  document.getElementById('form-add-operator').addEventListener('submit', async e => {
    e.preventDefault();
    if (!state.isSuperAdmin) return;
    const rawEmail = document.getElementById('input-operator-email').value.trim().toLowerCase();
    if (!rawEmail || !rawEmail.includes('@')) return;
    const key = encodeEmailKey(rawEmail);
    await set(ref(db, `admins/${key}`), true);
    document.getElementById('input-operator-email').value = '';
    showToast(`✅ [${rawEmail}] 계정에 운영자 권한이 부여되었습니다!`);
    loadOperatorsList();
  });

  document.getElementById('btn-add-treasure-row').addEventListener('click', addAdminTreasureFormRow);

  document.getElementById('form-create-room').addEventListener('submit', async e => {
    e.preventDefault();
    if (!state.isAdmin) return showToast('관리자 권한이 필요합니다.');

    const code = (document.getElementById('admin-new-code').value.trim() || generateCryptoCode(6)).toUpperCase();
    const theme = document.getElementById('admin-new-theme').value;
    const title = document.getElementById('admin-new-title').value.trim();
    const subtitle = document.getElementById('admin-new-subtitle').value.trim() || '퀴즈를 풀고 숨겨진 보물을 찾으세요!';

    const rows = Array.from(document.querySelectorAll('#admin-treasure-rows .admin-treasure-item'));
    if (rows.length === 0) return showToast('보물을 최소 1개 이상 추가해 주세요.');

    const publicTreasures = {};
    const hintsMap = {};
    const secretsMap = {};
    const icons = ['👑', '🏆', '💎', '🌟', '🧭', '🎁'];

    rows.forEach((row, idx) => {
      const tId = `t${idx + 1}`;
      const confirmCode = row.querySelector('.t-code').value.trim().toUpperCase();
      const rawAnswers = row.querySelector('.t-answers').value.split(',').map(normalizeAnswerKey).filter(Boolean);
      const answersObj = {};
      rawAnswers.forEach(a => { answersObj[a] = true; });

      publicTreasures[tId] = {
        name: row.querySelector('.t-name').value.trim(),
        points: 300 + idx * 100,
        rarity: idx === 0 ? 'MYTHIC' : 'LEGENDARY',
        icon: icons[idx % icons.length],
        lat: Number(row.querySelector('.t-lat').value) || 35.1854,
        lng: Number(row.querySelector('.t-lng').value) || 128.805,
        quizQuestion: row.querySelector('.t-question').value.trim(),
        quizHint: row.querySelector('.t-qhint').value.trim()
      };

      hintsMap[tId] = row.querySelector('.t-hint').value.trim();
      secretsMap[tId] = {
        confirmCode,
        answers: answersObj
      };
    });

    const nowIso = new Date().toISOString();
    await Promise.all([
      set(ref(db, `rooms_public/${code}`), {
        meta: { code, title, subtitle, theme, createdAt: nowIso, createdBy: state.user.email },
        treasures: publicTreasures,
        feed: {
          init: {
            uid: state.user.uid,
            message: `✨ [${title}] 게임방이 개설되었습니다!`,
            timestamp: nowIso
          }
        }
      }),
      set(ref(db, `rooms_hints/${code}`), hintsMap),
      set(ref(db, `rooms_secrets/${code}`), secretsMap)
    ]);

    playVictoryFanfare();
    showToast(`🎉 [${title}] 방(코드: ${code})이 안전하게 생성되었습니다!`);
    document.getElementById('admin-new-code').value = generateCryptoCode(6);
    document.getElementById('admin-new-title').value = '';
    document.getElementById('admin-new-subtitle').value = '';
  });

  document.getElementById('btn-print-cards').addEventListener('click', () => window.print());

  const params = new URLSearchParams(window.location.search);
  const joinParam = params.get('join');
  if (joinParam) openJoinModal(joinParam.toUpperCase());
});
