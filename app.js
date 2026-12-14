/* AI 비서실 — 공개 대시보드 (GitHub Pages)
 *
 * - Google 로그인 게이트: ID 토큰 → 릴레이가 24시간 세션 토큰 발급
 * - 세션 토큰은 sessionStorage 에만 둔다 (localStorage 사용 안 함)
 * - 1탭 비서실 지시: 대상 선택 → 1회 질문 → 25초 폴링 → 화면에 뜨면 즉시 ack
 * - 2탭 에이전트 채팅방: 28초 피드 동기화, 말풍선 대화, 정리·되돌리기는 화면에서만
 * - 비밀값 없음: 여기에는 공개 정보(GOOGLE_CLIENT_ID, RELAY_BASE_URL)만 쓴다.
 */
(() => {
  'use strict';

  const CONFIG = window.AI_OFFICE_CONFIG || {};
  const RELAY = String(CONFIG.RELAY_BASE_URL || '').replace(/\/+$/, '');
  const GOOGLE_CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || '');

  const KEYS = {
    session: 'aiOffice.session',
    officeIds: 'aiOffice.officeIds',
    clearedAt: 'aiOffice.clearedAt',
    mode: 'aiOffice.chatMode',
    turns: 'aiOffice.meetingTurns',
    target: 'aiOffice.target',
  };

  const OFFICE_POLL_MS = 25000; // 비서실 지시 폴링
  const CHAT_POLL_MS = 28000; // 에이전트 채팅방 동기화
  const MAX_TURNS = 10;

  const state = {
    session: null,
    demo: false,
    demoEmail: 'demo@ai-office.local',
    tab: 'rooms',
    target: 'pickle',
    mode: 'meeting',
    turns: 4,
    officeIds: [],
    feed: [],
    clearedAt: null,
    timers: { office: null, chat: null, rooms: null, board: null },
    sending: false,
    forceScroll: false,
    ackedIds: new Set(),
    // 확장: 회의방 · 업무 보드
    me: null,
    participants: [],
    rooms: [],
    activeRoomId: null,
    roomDetail: null,
    roomDetails: {},
    roomView: 'all',
    roomMode: 'turn',
    roomDrafts: {},
    tasks: [],
    openEvidence: null,
    openReject: null,
    boardBusy: false,
  };

  // ------------------------------------------------------------------ 유틸
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const SS = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key) ?? sessionStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (error) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch (error) {
        /* 저장 실패는 무시 (사파리 프라이빗 모드 등) */
      }
    },
    remove(key) {
      try {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
      } catch (error) {
        /* noop */
      }
    },
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function formatTime(isoString) {
    if (!isoString) return '';
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  }

  let toastTimer = null;
  function toast(message) {
    const node = $('#toast');
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      node.hidden = true;
    }, 3200);
  }

  const MEETING_HEADER = /^\s*\[자동 회의\s*\d+\s*\/\s*\d+\][^\n]*\n+/;
  /** 1턴 머리말([자동 회의 n/m] 주제:)을 떼고 원문만 보여 준다. */
  function stripMeetingHeader(text) {
    return String(text || '').replace(MEETING_HEADER, '').trim();
  }

  /** source 로 '누가 말하는지'를 가른다 — 이게 이 구조의 전부. */
  function responderFor(source) {
    if (source === 'pickle') {
      return { name: '피클AI', cls: 'pickle', avatarCls: 'avatar-pickle', initial: '피', bubbleCls: 'bubble-pickle' };
    }
    return { name: '메타 뮤즈', cls: 'muse', avatarCls: 'avatar-muse', initial: '뮤', bubbleCls: 'bubble-muse' };
  }

  function initialsOf(email) {
    const local = String(email || '').split('@')[0];
    return local ? local.slice(0, 1).toUpperCase() : '나';
  }

  // ------------------------------------------------------------------ API
  class ApiError extends Error {
    constructor(message, status, retryAfter) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.retryAfter = retryAfter;
    }
  }

  async function api(path, { method = 'GET', body } = {}) {
    if (state.demo) return demoApi(path, method, body);

    let response;
    try {
      response = await fetch(RELAY + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(state.session ? { Authorization: `Bearer ${state.session.token}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new ApiError('릴레이에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.', 0);
    }

    if (response.status === 401) {
      handleUnauthorized('세션이 만료됐어요. 다시 로그인해 주세요.');
      throw new ApiError('unauthorized', 401);
    }

    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }

    if (response.status === 429) {
      const retry = Number(response.headers.get('Retry-After') || (data && data.retry_after) || 30);
      throw new ApiError(`요청이 너무 많아요. ${retry}초 뒤에 다시 시도합니다.`, 429, retry);
    }
    if (!response.ok) {
      const detail = data && data.detail ? String(data.detail) : `요청 실패 (${response.status})`;
      throw new ApiError(detail, response.status);
    }
    return data || {};
  }

  const DETAIL_MESSAGES = {
    not_your_turn: '지금은 내 차례가 아니에요. 차례가 오면 말할 수 있어요.',
    room_closed: '이 방은 이번 라운드까지 끝났어요. 라운드를 늘리면 이어서 말할 수 있어요.',
    no_speaker: '이 방에는 지금 말할 수 있는 참가자가 없어요.',
    participant_disabled_in_room: '이 참가자는 이 방에서 꺼져 있어요.',
    participant_disabled: '이 참가자는 꺼져 있어요. 관리자가 켜야 다시 쓸 수 있어요.',
    message_required: '내용을 적어 주세요.',
    message_too_long: '내용이 너무 길어요 (8,000자까지).',
    evidence_required: '증거가 하나도 없으면 완료 신청을 할 수 없어요. 로그·테스트 결과·커밋 SHA·결과물 링크 중 하나를 적어 주세요.',
    reject_reason_required: '반려 사유를 적어 주세요.',
    assignee_and_reviewer_must_differ: '담당자와 검수자는 달라야 해요.',
    muse_cannot_be_assignee: '뮤즈는 사회자라 업무 담당자가 될 수 없어요.',
    assignee_inactive: '꺼진 참가자에게는 업무를 배정할 수 없어요.',
    assignee_disabled_in_room: '이 방에서 꺼진 참가자에게는 업무를 배정할 수 없어요.',
    reviewer_inactive: '꺼진 참가자는 검수자가 될 수 없어요.',
    not_task_assignee: '담당자만 할 수 있어요.',
    not_task_reviewer: '검수자만 검수할 수 있어요.',
    task_not_in_progress: '진행 중인 업무만 완료 신청을 할 수 있어요.',
    task_not_under_review: '검수 대기 상태에서만 검수할 수 있어요.',
    task_not_startable: '지금 상태에서는 시작할 수 없어요.',
    task_unassigned: '담당자가 없어요. 먼저 배정해 주세요.',
    task_already_done: '이미 끝난 업무예요.',
    cannot_assign_others: '다른 사람에게는 배정할 수 없어요.',
    admin_only: '관리자만 할 수 있어요. Google 로그인으로 다시 들어와 주세요.',
    title_required: '업무 제목을 적어 주세요.',
    room_not_found: '방을 찾지 못했어요.',
    task_not_found: '업무를 찾지 못했어요.',
    member_not_found: '이 방의 멤버가 아니에요.',
  };

  function friendlyError(error) {
    if (!error) return '알 수 없는 오류가 났어요.';
    if (error.status === 429) return error.message;
    if (error.status === 0) return error.message;
    if (error.message && DETAIL_MESSAGES[error.message]) return DETAIL_MESSAGES[error.message];
    if (error.status === 404) return '항목을 찾지 못했어요. 새로고침해 주세요.';
    if (error.status === 403) return '권한이 없어요. Google 로그인으로 다시 들어와 주세요.';
    return '요청을 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.';
  }

  // ------------------------------------------------------------------ 로그인
  function showLogin(message) {
    $('#app-view').hidden = true;
    $('#login-view').hidden = false;
    const errorBox = $('#login-error');
    if (message) {
      errorBox.textContent = message;
      errorBox.hidden = false;
    }
  }

  function handleUnauthorized(message) {
    state.session = null;
    SS.remove(KEYS.session);
    stopPolling();
    showLogin(message);
  }

  async function verifySession() {
    try {
      const me = await api('/api/auth/me');
      if (me && me.email) {
        state.session = { ...state.session, email: me.email };
        SS.set(KEYS.session, state.session);
      }
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return false;
      return true; // 네트워크 문제면 세션을 유지한 채 앱을 연다
    }
  }

  function loadGoogleScript() {
    return new Promise((resolve) => {
      if (window.google && window.google.accounts && window.google.accounts.id) return resolve(true);
      const existing = document.querySelector('script[data-gsi="1"]');
      if (existing) {
        existing.addEventListener('load', () => resolve(true));
        existing.addEventListener('error', () => resolve(false));
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.dataset.gsi = '1';
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.head.appendChild(script);
    });
  }

  async function initGoogleSignIn() {
    const warning = $('#config-warning');
    const errorBox = $('#login-error');

    if (!GOOGLE_CLIENT_ID || !RELAY) {
      warning.hidden = false;
      errorBox.hidden = true;
      return;
    }

    const loaded = await loadGoogleScript();
    if (!loaded) {
      errorBox.textContent = 'Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.';
      errorBox.hidden = false;
      return;
    }

    window.google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: onGoogleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: 'popup',
    });
    window.google.accounts.id.renderButton($('#google-button'), {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      shape: 'pill',
      text: 'signin_with',
      locale: 'ko',
      logo_alignment: 'left',
      width: 300,
    });
  }

  async function onGoogleCredential(response) {
    const spinner = $('#login-spinner');
    const errorBox = $('#login-error');
    errorBox.hidden = true;
    spinner.hidden = false;

    try {
      const result = await fetch(RELAY + '/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: response.credential }),
      });
      const payload = await result.json().catch(() => ({}));
      if (!result.ok) {
        const reason =
          payload.detail === 'email_not_allowed'
            ? '허용된 이메일이 아니에요. 관리자에게 이메일 추가를 요청해 주세요.'
            : payload.detail === 'audience_mismatch'
              ? '클라이언트 ID 가 릴레이 설정과 달라요. config.js 와 Render 환경변수를 확인해 주세요.'
              : '로그인에 실패했어요. 다시 시도해 주세요.';
        throw new Error(reason);
      }
      const session = {
        token: payload.session_token,
        email: payload.email,
        expiresAt: payload.expires_at,
      };
      SS.set(KEYS.session, session); // sessionStorage 에만 보관
      state.session = session;
      enterApp();
    } catch (error) {
      errorBox.textContent = error.message || '로그인에 실패했어요.';
      errorBox.hidden = false;
    } finally {
      spinner.hidden = true;
    }
  }

  function logout() {
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try {
        window.google.accounts.id.disableAutoSelect();
      } catch (error) {
        /* noop */
      }
    }
    state.session = null;
    state.ackedIds.clear();
    SS.remove(KEYS.session);
    stopPolling();
    showLogin();
    initGoogleSignIn();
  }

  // ------------------------------------------------------------------ 셸 · 탭
  function enterApp() {
    $('#login-view').hidden = true;
    $('#app-view').hidden = false;
    $('#demo-banner').hidden = !state.demo;
    $('#user-email').textContent = state.demo
      ? '데모 화면'
      : (state.session && state.session.email) || '';

    state.mode = SS.get(KEYS.mode, 'meeting') === 'single' ? 'single' : 'meeting';
    const savedTurns = Number(SS.get(KEYS.turns, 4));
    state.turns = [4, 6, 8].includes(savedTurns) ? savedTurns : 4;
    state.target = SS.get(KEYS.target, 'pickle') === 'muse' ? 'muse' : 'pickle';
    state.officeIds = SS.get(KEYS.officeIds, []);
    if (!Array.isArray(state.officeIds)) state.officeIds = [];
    state.clearedAt = SS.get(KEYS.clearedAt, null);

    renderTargetPicker();
    renderComposer();
    setTab('rooms');
    startPolling();
    loadMe();
    refreshOffice();
    refreshFeed();
  }

  function setTab(tab) {
    state.tab = tab;
    $$('.tab').forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    });
    $$('.tab-panel').forEach((panel) => {
      panel.classList.toggle('is-active', panel.id === `tab-${tab}`);
    });
    if (tab === 'chat') {
      state.forceScroll = true;
      renderChat();
      refreshFeed();
    } else if (tab === 'rooms') {
      refreshRooms();
    } else if (tab === 'board') {
      refreshBoard();
    } else {
      refreshOffice();
    }
  }

  function startPolling() {
    stopPolling();
    state.timers.office = setInterval(() => {
      if (!document.hidden) refreshOffice();
    }, OFFICE_POLL_MS);
    state.timers.chat = setInterval(() => {
      if (!document.hidden) refreshFeed();
    }, CHAT_POLL_MS);
    state.timers.rooms = setInterval(() => {
      if (!document.hidden && state.tab === 'rooms') refreshRooms();
    }, CHAT_POLL_MS);
    state.timers.board = setInterval(() => {
      if (!document.hidden && state.tab === 'board') refreshBoard();
    }, OFFICE_POLL_MS);
  }

  function stopPolling() {
    ['office', 'chat', 'rooms', 'board'].forEach((name) => {
      clearInterval(state.timers[name]);
      state.timers[name] = null;
    });
  }

  // ------------------------------------------------------------ 1탭: 지시
  function renderTargetPicker() {
    $$('.target').forEach((button) => {
      const active = button.dataset.target === state.target;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', String(active));
    });
    const input = $('#office-input');
    if (input) {
      input.placeholder =
        state.target === 'pickle'
          ? '피클AI에게 지시할 내용을 적어 주세요'
          : '메타 뮤즈에게 물어볼 내용을 적어 주세요';
    }
  }

  /**
   * 비서실 탭 항목: 이 브라우저에서 보낸 지시(id 기억) + 피클AI가 답하는 1회 질문.
   * (피클 단발 질문은 구조상 비서실에서만 생기므로 기억이 없어도 비서실로 보낸다.)
   */
  function isOfficeItem(item) {
    if (state.officeIds.includes(item.id)) return true;
    return item.source === 'pickle' && !item.meeting_id;
  }

  function officeItems() {
    return state.feed.filter(isOfficeItem);
  }

  function renderOffice() {
    const list = $('#office-list');
    const empty = $('#office-empty');
    const items = officeItems().slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

    list.replaceChildren();
    empty.hidden = items.length > 0;

    items.forEach((item) => list.appendChild(renderOfficeItem(item)));

    const pending = items.filter((item) => item.status === 'pending');
    const status = $('#office-status');
    if (pending.length) {
      status.textContent = `답변 기다리는 중 ${pending.length}건`;
      status.className = 'status-bar is-waiting';
    } else if (items.length) {
      status.textContent = '모두 확인했어요';
      status.className = 'status-bar is-done';
    } else {
      status.textContent = '대기 중';
      status.className = 'status-bar';
    }

    // 화면에 띄운 순간 확인(ack) 처리 — 서버가 '전달 완료'로 기억한다.
    const toAck = items
      .filter((item) => item.status === 'done' && !item.acked && !state.ackedIds.has(item.id))
      .map((item) => item.id);
    if (toAck.length) ackItems(toAck);
  }

  function renderOfficeItem(item) {
    const responder = responderFor(item.source);
    const li = el('li', 'office-item');

    const meta = el('div', 'office-meta');
    meta.appendChild(el('span', `who who-${responder.cls}`, responder.name));
    meta.appendChild(
      el('span', `chip ${item.status === 'done' ? 'chip-done' : 'chip-pending'}`,
        item.status === 'done' ? '답변 완료' : '전달 중')
    );
    meta.appendChild(el('span', 'time', formatTime(item.status === 'done' ? item.replied_at : item.created_at)));
    li.appendChild(meta);

    li.appendChild(el('p', 'office-message', stripMeetingHeader(item.message)));

    if (item.reply) {
      li.appendChild(el('div', `office-reply${responder.cls === 'muse' ? ' is-muse' : ''}`, item.reply));
    } else {
      const waitText =
        item.source === 'pickle' ? '피클AI가 5분 안에 확인해요.' : '메타 뮤즈가 60초 안에 확인해요.';
      li.appendChild(el('p', 'office-waiting', waitText));
    }
    return li;
  }

  async function ackItems(ids) {
    ids.forEach((id) => state.ackedIds.add(id));
    state.feed = state.feed.map((item) =>
      ids.includes(item.id) ? { ...item, acked: true } : item
    );
    try {
      await api('/api/muse-chat/ack', { method: 'POST', body: { ids } });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      // ack 실패는 치명적이지 않다 — 다음 폴링에서 다시 시도한다.
      ids.forEach((id) => state.ackedIds.delete(id));
    }
  }

  async function sendOffice(event) {
    event.preventDefault();
    const input = $('#office-input');
    const button = $('#office-send');
    const message = input.value.trim();
    if (!message || state.sending) return;

    state.sending = true;
    button.disabled = true;
    try {
      const data = await api('/api/muse-chat/send', {
        method: 'POST',
        body: { message, meeting_turns: 1, target: state.target },
      });
      const id = data && data.item && data.item.id;
      if (id) {
        state.officeIds = state.officeIds.filter((value) => value !== id).concat(id).slice(-60);
        SS.set(KEYS.officeIds, state.officeIds);
        state.forceScroll = false;
        await refreshOffice();
        await refreshFeed();
      }
      input.value = '';
      autoGrow(input);
      toast(state.target === 'pickle' ? '피클AI에게 전달했어요. 5분 안에 확인해요.' : '메타 뮤즈에게 전달했어요.');
    } catch (error) {
      toast(friendlyError(error));
    } finally {
      state.sending = false;
      button.disabled = false;
      input.focus();
    }
  }

  async function refreshOffice() {
    if (!state.session && !state.demo) return;
    try {
      const data = await api('/api/agent-chat/feed?limit=200');
      state.feed = (data && data.items) || [];
      renderOffice();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      const status = $('#office-status');
      if (status) {
        status.textContent = '연결 확인 중';
        status.className = 'status-bar';
      }
    }
  }

  // -------------------------------------------------- 2탭: 에이전트 채팅방
  function chatItems() {
    let items = state.feed.filter((item) => !isOfficeItem(item));
    if (state.clearedAt) {
      items = items.filter((item) => String(item.created_at || '') > state.clearedAt);
    }
    return items.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  }

  /** 정리하기 전 상태까지 포함한 방 전체 항목 — 상태 표시줄은 이걸로 판단한다. */
  function roomItems() {
    return state.feed
      .filter((item) => !isOfficeItem(item))
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  }

  function isNearBottom(node) {
    return node.scrollHeight - node.scrollTop - node.clientHeight < 80;
  }

  function renderChat() {
    const feed = $('#chat-feed');
    if (!feed) return;
    const stick = state.forceScroll || isNearBottom(feed);
    const items = chatItems();

    feed.replaceChildren();
    if (!items.length) {
      const empty = el('div', 'empty');
      empty.textContent = '아직 대화가 없어요. 아래에서 1회 질문이나 자동 회의를 시작해 보세요.';
      feed.appendChild(empty);
    } else {
      items.forEach((item) => feed.appendChild(renderChatItem(item)));
    }

    updateChatStatus(roomItems());
    if (stick) {
      feed.scrollTop = feed.scrollHeight;
      state.forceScroll = false;
    }
  }

  function renderChatItem(item) {
    const responder = responderFor(item.source);
    const isMeeting = Boolean(item.meeting_id);
    const fragment = document.createDocumentFragment();

    if (isMeeting && Number(item.turn_index) > 1) {
      // 2턴 이후 중계 메시지는 말풍선 대신 한 줄 배지로 접는다.
      fragment.appendChild(renderRelayBadge(item, responder));
    } else {
      fragment.appendChild(renderUserMessage(item, isMeeting));
    }

    if (item.reply) {
      fragment.appendChild(renderAiMessage(item, responder, isMeeting));
    } else {
      fragment.appendChild(renderTyping(item, responder));
    }
    return fragment;
  }

  function renderUserMessage(item, isMeeting) {
    const node = el('div', 'msg msg-right');
    const body = el('div', 'msg-body');
    const meta = el('div', 'msg-meta');
    meta.appendChild(el('span', '', '나'));
    if (isMeeting) meta.appendChild(el('span', 'turn-badge', `회의 ${item.turn_index}/${item.max_turns}`));
    meta.appendChild(el('span', 'time', formatTime(item.created_at)));
    body.appendChild(meta);
    body.appendChild(el('div', 'bubble bubble-user', stripMeetingHeader(item.message)));
    node.appendChild(body);
    node.appendChild(el('span', 'avatar avatar-user', '나'));
    return node;
  }

  function renderAiMessage(item, responder, isMeeting) {
    const node = el('div', 'msg');
    node.appendChild(el('span', `avatar ${responder.avatarCls}`, responder.initial));

    const body = el('div', 'msg-body');
    const meta = el('div', 'msg-meta');
    meta.appendChild(el('span', `who who-${responder.cls}`, responder.name));
    if (isMeeting) meta.appendChild(el('span', 'turn-badge', `회의 ${item.turn_index}/${item.max_turns}`));
    meta.appendChild(el('span', 'time', formatTime(item.replied_at)));
    body.appendChild(meta);
    body.appendChild(el('div', `bubble ${responder.bubbleCls}`, item.reply));
    node.appendChild(body);
    return node;
  }

  function renderTyping(item, responder) {
    const node = el('div', 'msg');
    node.appendChild(el('span', `avatar ${responder.avatarCls}`, responder.initial));
    const body = el('div', 'msg-body');
    const meta = el('div', 'msg-meta');
    meta.appendChild(el('span', `who who-${responder.cls}`, responder.name));
    meta.appendChild(el('span', 'time', '답변 준비 중'));
    body.appendChild(meta);
    const bubble = el('div', `bubble ${responder.bubbleCls} bubble-typing`);
    bubble.appendChild(el('span'));
    bubble.appendChild(el('span'));
    bubble.appendChild(el('span'));
    bubble.setAttribute('aria-label', `${responder.name} 답변 준비 중`);
    body.appendChild(bubble);
    node.appendChild(body);
    return node;
  }

  function renderRelayBadge(item, responder) {
    const wrap = el('div', `relay-badge${item.status === 'done' ? ' is-done' : ''}`);
    const pendingText = `🤝 회의 ${item.turn_index}/${item.max_turns} · ${responder.name}에게 전달 중`;
    const doneText = `🤝 회의 ${item.turn_index}/${item.max_turns} · ${responder.name} 답변 도착`;
    wrap.appendChild(el('span', '', item.status === 'done' ? doneText : pendingText));
    return wrap;
  }

  function updateChatStatus(items) {
    const status = $('#chat-status');
    if (!status) return;
    const pending = items.filter((item) => item.status === 'pending');
    if (pending.length) {
      const names = Array.from(new Set(pending.map((item) => responderFor(item.source).name))).join(', ');
      status.textContent = `다음 답변을 기다려요 · ${names}`;
      status.className = 'status-bar chat-status is-waiting';
    } else if (items.length) {
      status.textContent = '모든 답변이 도착했어요';
      status.className = 'status-bar chat-status is-done';
    } else {
      status.textContent = '아직 대화가 없어요';
      status.className = 'status-bar chat-status';
    }
  }

  async function refreshFeed() {
    if (!state.session && !state.demo) return;
    try {
      const data = await api('/api/agent-chat/feed?limit=200');
      state.feed = (data && data.items) || [];
      renderOffice();
      renderChat();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
    }
  }

  function renderComposer() {
    const meeting = state.mode === 'meeting';
    $$('.mode').forEach((button) => {
      const active = button.dataset.mode === state.mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', String(active));
    });
    const pills = $('#turn-pills');
    pills.hidden = !meeting;
    $$('.pill').forEach((button) => {
      const active = Number(button.dataset.turns) === state.turns;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', String(active));
    });
    const input = $('#chat-input');
    const helper = $('#composer-helper');
    if (meeting) {
      input.placeholder = `회의 주제나 지시를 입력하세요 (${state.turns}턴 회의)`;
      helper.textContent = `${state.turns}턴 회의를 시작해요. 메타 뮤즈가 기획·아이디어를 내고 피클AI가 실행 가능성을 검토해요.`;
    } else {
      input.placeholder = '한 번만 물어볼 내용을 입력하세요';
      helper.textContent = '한 번 묻고 한 번 답해요. 메타 뮤즈가 바로 답합니다.';
    }
  }

  async function sendChat(event) {
    event.preventDefault();
    const input = $('#chat-input');
    const button = $('#chat-send');
    const message = input.value.trim();
    if (!message || state.sending) return;

    const meeting = state.mode === 'meeting';
    const meetingTurns = Math.min(Math.max(meeting ? state.turns : 1, 1), MAX_TURNS);

    state.sending = true;
    button.disabled = true;
    try {
      await api('/api/muse-chat/send', {
        method: 'POST',
        body: { message, meeting_turns: meetingTurns, target: 'muse' },
      });
      input.value = '';
      autoGrow(input);
      state.forceScroll = true;
      await refreshFeed();
      if (meeting) toast(`${meetingTurns}턴 회의를 시작했어요.`);
    } catch (error) {
      toast(friendlyError(error));
    } finally {
      state.sending = false;
      button.disabled = false;
      input.focus();
    }
  }

  function clearChat() {
    state.clearedAt = new Date().toISOString();
    SS.set(KEYS.clearedAt, state.clearedAt);
    renderChat();
    toast('화면에서만 정리했어요. 서버 기록은 그대로예요.');
  }

  function restoreChat() {
    state.clearedAt = null;
    SS.remove(KEYS.clearedAt);
    state.forceScroll = true;
    renderChat();
    toast('정리하기 전 대화를 되돌렸어요.');
  }

  // ---------------------------------------------------------- 3탭: 회의방
  // 단체방 1 + 개인방 5. 방마다 피클을 켜고 끌 수 있고, 차례는 서버가 정한다.
  const TASK_ORDER = ['pending', 'assigned', 'in_progress', 'review', 'done', 'rejected'];
  const TASK_LABELS = {
    pending: '대기',
    assigned: '배정',
    in_progress: '진행 중',
    review: '검수 대기',
    done: '완료',
    rejected: '반려',
  };
  const EVIDENCE_LABELS = {
    log: '로그',
    test_result: '테스트 결과',
    commit_sha: '커밋 SHA',
    artifact_url: '결과물 링크',
  };
  const ROLE_CLASS = {
    '기획·조사': 'role-plan',
    '실행': 'role-exec',
    '검수': 'role-review',
    '사회': 'role-social',
  };

  function personOf(id) {
    if (!id) return null;
    const pools = [state.participants || [], (state.roomDetail && state.roomDetail.members) || []];
    for (const pool of pools) {
      const found = pool.find((person) => person.id === id);
      if (found) return found;
    }
    return null;
  }

  function personName(id) {
    if (!id) return '—';
    if (String(id).includes('@')) return '한상';
    if (id === 'admin') return '한상';
    const person = personOf(id);
    return person ? person.name : id;
  }

  function personRole(id) {
    const person = personOf(id);
    return person ? person.role : '';
  }

  function roomName(id) {
    const room = (state.rooms || []).find((item) => item.id === id);
    return room ? room.name : id;
  }

  async function loadMe() {
    try {
      const data = await api('/api/me');
      state.me = data;
      if (Array.isArray(data.participants)) state.participants = data.participants;
      else if (data.participant) state.participants = [data.participant];
      if (state.rooms && state.rooms.length) renderRoomList();
      if (state.tasks && state.tasks.length) renderBoard();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
    }
  }

  function syncRoomViewPills() {
    const pills = $$('#rooms-view-pills [data-action="room-view"]');
    pills.forEach((btn) => {
      const active = btn.dataset.view === state.roomView;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
    });
    const grid = $('#room-grid');
    const layout = $('#room-layout');
    const isSingle = state.roomView === 'single';
    if (grid) grid.hidden = isSingle;
    if (layout) layout.hidden = !isSingle;
  }

  function saveRoomDrafts() {
    $$('textarea[data-room-input]').forEach((ta) => {
      const rid = ta.dataset.roomInput;
      if (rid) state.roomDrafts[rid] = ta.value;
    });
  }

  function updateRoomCache(room) {
    if (!room || !room.id) return;
    state.roomDetails[room.id] = room;
    if (state.roomDetail && state.roomDetail.id === room.id) state.roomDetail = room;
    state.rooms = (state.rooms || []).map((r) => (r.id === room.id ? { ...r, ...room } : r));
  }

  async function refreshRooms() {
    if (!state.session && !state.demo) return;
    try {
      const data = await api('/api/rooms');
      state.rooms = (data && data.rooms) || [];
      if (state.roomView === 'single') {
        renderRoomList();
        const target =
          state.activeRoomId && state.rooms.some((room) => room.id === state.activeRoomId)
            ? state.activeRoomId
            : state.rooms[0] && state.rooms[0].id;
        if (target) await openRoom(target);
        else renderRoomDetail(null);
      } else {
        const details = await Promise.all(
          state.rooms.map((room) =>
            api(`/api/rooms/${encodeURIComponent(room.id)}`)
              .then((res) => res && res.room)
              .catch(() => state.roomDetails[room.id] || room)
          )
        );
        details.forEach((room) => updateRoomCache(room));
        renderRoomGrid();
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      toast(friendlyError(error));
    }
  }

  async function openRoom(roomId) {
    state.activeRoomId = roomId;
    renderRoomList();
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(roomId)}`);
      updateRoomCache(data.room);
      renderRoomDetail(data.room);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      toast(friendlyError(error));
    }
  }

  function renderRoomList() {
    const list = $('#room-list');
    if (!list) return;
    list.replaceChildren();
    if (!state.rooms.length) {
      list.appendChild(el('li', 'empty', '아직 방이 없어요.'));
      return;
    }
    state.rooms.forEach((room) => {
      const li = el('li');
      const button = el('button', `room-item${room.id === state.activeRoomId ? ' is-active' : ''}`);
      button.type = 'button';
      button.dataset.action = 'open-room';
      button.dataset.id = room.id;

      const top = el('div', 'room-item-top');
      top.appendChild(el('span', `room-kind kind-${room.kind}`, room.kind === 'private' ? '개인' : '단체'));
      top.appendChild(el('strong', 'room-item-name', room.name));
      button.appendChild(top);

      const status = el('div', 'room-item-status');
      if (room.closed) {
        status.appendChild(el('span', 'round-chip is-closed', '닫힘'));
      } else {
        status.appendChild(el('span', 'round-chip', `${room.round}/${room.max_rounds || '∞'} 라운드`));
        const speaker = room.current_speaker_id ? personName(room.current_speaker_id) : '없음';
        status.appendChild(el('span', 'speaker-chip', `차례 · ${speaker}`));
      }
      button.appendChild(status);
      li.appendChild(button);
      list.appendChild(li);
    });
  }

  function renderChatBubbleFeed(room, { compact = false } = {}) {
    const feed = el('div', `room-feed${compact ? ' is-compact' : ''}`);
    const messages = room.messages || [];
    if (!messages.length) {
      feed.appendChild(el('p', 'empty', '아직 이 방에 말이 없어요. 아래 입력 칸에 첫 말을 걸어 보세요!'));
      return feed;
    }
    messages.forEach((message) => {
      const aid = message.author_id || '';
      const isMine = aid === 'admin' || aid === 'user' || aid === 'hansang';
      const isMuse = aid === 'muse';
      const whoClass = isMine ? 'is-mine' : isMuse ? 'is-muse' : 'is-pickle';
      const row = el('div', `room-bubble-row ${whoClass}${message.kind === 'note' ? ' is-note' : ''}`);

      if (!isMine) {
        row.appendChild(
          el('span', `avatar avatar-xs ${isMuse ? 'avatar-muse' : 'avatar-pickle'}`, isMuse ? '뮤' : '피')
        );
      }

      const col = el('div', 'room-bubble-col');
      const meta = el('div', 'room-msg-meta');
      meta.appendChild(el('span', 'who', message.author_name || aid));
      if (message.author_role) meta.appendChild(el('span', 'role-tag', message.author_role));
      if (message.kind === 'note') meta.appendChild(el('span', 'note-tag', '📝 메모'));
      meta.appendChild(el('span', 'time', formatTime(message.created_at)));
      const delBtn = el('button', 'msg-delete', '삭제');
      delBtn.type = 'button';
      delBtn.dataset.action = 'delete-room-msg';
      delBtn.dataset.roomId = room.id;
      delBtn.dataset.id = message.id;
      meta.appendChild(delBtn);
      col.appendChild(meta);

      const bubble = el('div', 'room-bubble');
      bubble.appendChild(el('p', 'room-msg-body', message.body));
      col.appendChild(bubble);

      row.appendChild(col);
      feed.appendChild(row);
    });
    return feed;
  }

  function populateRoomContainer(container, room, { compact = false } = {}) {
    const draft = state.roomDrafts[room.id] || '';
    const head = el('div', 'room-head');
    const titleRow = el('div', 'room-title');
    titleRow.appendChild(el('span', `room-kind kind-${room.kind}`, room.kind === 'private' ? '개인' : '단체'));
    titleRow.appendChild(el('h3', '', room.name));
    if (compact) {
      const expandBtn = el('button', 'ghost-button room-expand-btn', '크게');
      expandBtn.type = 'button';
      expandBtn.dataset.action = 'expand-room';
      expandBtn.dataset.id = room.id;
      titleRow.appendChild(expandBtn);
    }
    head.appendChild(titleRow);
    if (!compact && room.topic) head.appendChild(el('p', 'room-topic', room.topic));

    const statusLine = el('div', 'room-status-line');
    if (room.closed) {
      statusLine.appendChild(el('span', 'round-chip is-closed', '이번 라운드까지 끝났어요'));
    } else {
      statusLine.appendChild(el('span', 'round-chip', `${room.round}/${room.max_rounds || '∞'} 라운드`));
      const speakerId = room.current_speaker_id;
      const speakerName = speakerId ? personName(speakerId) : '없음';
      statusLine.appendChild(el('span', 'speaker-chip', `차례 · ${speakerName}`));
    }
    statusLine.appendChild(el('span', 'member-count', `멤버 ${(room.members || []).length}명`));
    head.appendChild(statusLine);
    container.appendChild(head);

    // 멤버 — 피클은 방마다 켜고 끌 수 있다
    const strip = el('div', 'member-strip');
    (room.members || []).forEach((member) => {
      const isPickle = member.kind === 'pickle';
      const node = el(isPickle ? 'button' : 'div', `member-chip${member.enabled ? '' : ' is-off'}`);
      if (isPickle) {
        node.type = 'button';
        node.dataset.action = 'toggle-member';
        node.dataset.roomId = room.id;
        node.dataset.id = member.id;
        node.dataset.enabled = String(!member.enabled);
        node.setAttribute('aria-pressed', String(member.enabled));
        node.title = member.enabled ? '끄면 이 방의 발언 차례·업무 배정에서 빠집니다' : '켜면 다시 차례에 들어갑니다';
      }
      node.appendChild(el('span', `avatar avatar-xs ${member.kind === 'muse' ? 'avatar-muse' : 'avatar-pickle'}`, member.kind === 'muse' ? '뮤' : '피'));
      const text = el('span', 'member-text');
      text.appendChild(el('strong', '', member.name));
      if (member.kind === 'muse' && member.role) {
        text.appendChild(el('span', `role role-${ROLE_CLASS[member.role] ? ROLE_CLASS[member.role].replace('role-', '') : 'etc'}`, member.role));
      }
      node.appendChild(text);
      node.appendChild(el('span', `switch${member.enabled ? ' is-on' : ''}`, member.enabled ? 'ON' : 'OFF'));
      strip.appendChild(node);
    });
    container.appendChild(strip);

    // 대화 말풍선 영역
    const feed = renderChatBubbleFeed(room, { compact });
    container.appendChild(feed);

    // 입력 — 채팅방 아래에 배치 (차례 넘김 / 메모)
    const form = el('form', 'room-composer');
    if (!compact) form.id = 'room-form';
    form.dataset.roomId = room.id;
    form.autocomplete = 'off';
    const row = el('div', 'composer-row');
    const modes = el('div', 'modes');
    modes.setAttribute('role', 'radiogroup');
    modes.setAttribute('aria-label', '말하는 방식');
    [
      ['turn', '🗣 발언'],
      ['note', '📝 메모'],
    ].forEach(([value, label]) => {
      const button = el('button', `roommode${state.roomMode === value ? ' is-active' : ''}`, label);
      button.type = 'button';
      button.dataset.action = 'room-mode';
      button.dataset.roomId = room.id;
      button.dataset.mode = value;
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', String(state.roomMode === value));
      modes.appendChild(button);
    });
    row.appendChild(modes);
    const turns = el('div', 'turn-pills');
    turns.setAttribute('role', 'radiogroup');
    turns.setAttribute('aria-label', '회의 턴 수');
    [2, 4, 6, 8].forEach((n) => {
      const button = el('button', `pill${Number(room.max_rounds) === n ? ' is-active' : ''}`, `${n}턴`);
      button.type = 'button';
      button.dataset.action = 'room-rounds';
      button.dataset.roomId = room.id;
      button.dataset.rounds = String(n);
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', String(Number(room.max_rounds) === n));
      turns.appendChild(button);
    });
    row.appendChild(turns);
    form.appendChild(row);
    const inputRow = el('div', 'composer-input');
    const textarea = el('textarea');
    if (!compact) textarea.id = 'room-input';
    textarea.dataset.roomInput = room.id;
    textarea.rows = compact ? 1 : 2;
    textarea.maxLength = 2000;
    textarea.placeholder =
      state.roomMode === 'turn' ? '메시지를 보내세요 (차례가 넘어가요)' : '메모를 남기세요 (차례 유지)';
    inputRow.appendChild(textarea);
    const send = el('button', 'send-button', '보내기');
    send.type = 'submit';
    inputRow.appendChild(send);
    form.appendChild(inputRow);
    if (draft) {
      textarea.value = draft;
      autoGrow(textarea);
    }
    container.appendChild(form);

    requestAnimationFrame(() => {
      feed.scrollTop = feed.scrollHeight;
    });
  }

  function renderRoomDetail(room) {
    syncRoomViewPills();
    const host = $('#room-detail');
    if (!host) return;
    saveRoomDrafts();
    host.replaceChildren();
    if (!room) {
      host.appendChild(el('p', 'empty', '왼쪽에서 방을 골라 주세요.'));
      return;
    }
    populateRoomContainer(host, room, { compact: false });
  }

  function renderRoomGrid() {
    syncRoomViewPills();
    const grid = $('#room-grid');
    if (!grid) return;
    saveRoomDrafts();
    grid.replaceChildren();
    const rooms = (state.rooms || [])
      .filter((r) => (state.roomView === 'private' ? r.kind === 'private' : true))
      .map((r) => state.roomDetails[r.id] || r);
    if (!rooms.length) {
      grid.appendChild(el('p', 'empty', '표시할 채팅방이 없어요.'));
      return;
    }
    rooms.forEach((room) => {
      const card = el('article', `room-card kind-${room.kind}`);
      populateRoomContainer(card, room, { compact: true });
      grid.appendChild(card);
    });
  }

  function renderCurrentRoomsView(room) {
    if (room) updateRoomCache(room);
    if (state.roomView === 'single') {
      renderRoomList();
      renderRoomDetail(room || state.roomDetail);
    } else {
      renderRoomGrid();
    }
  }

  async function deleteRoomMessage(roomId, messageId) {
    const rid = roomId || (state.roomDetail && state.roomDetail.id);
    if (!rid || !messageId) return;
    if (state.demo) {
      const target = state.roomDetails[rid] || state.roomDetail;
      if (target) {
        target.messages = (target.messages || []).filter((m) => m.id !== messageId);
        renderCurrentRoomsView(target);
      }
      toast('삭제했어요');
      return;
    }
    try {
      const data = await api(
        `/api/rooms/${encodeURIComponent(rid)}/messages/${encodeURIComponent(messageId)}`,
        { method: 'DELETE' }
      );
      renderCurrentRoomsView(data.room);
      toast('삭제했어요');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      toast(friendlyError(error));
    }
  }

  async function setRoomRounds(roomId, rounds) {
    const rid = roomId || (state.roomDetail && state.roomDetail.id);
    if (!rid) return;
    if (state.demo) {
      const target = state.roomDetails[rid] || state.roomDetail;
      if (target) {
        target.max_rounds = rounds;
        target.status = 'open';
        target.closed = false;
        renderCurrentRoomsView(target);
      }
      toast(`회의 턴 수를 ${rounds}턴으로 바꿨어요`);
      return;
    }
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(rid)}/settings`, {
        method: 'POST',
        body: { max_rounds: rounds, status: 'open' },
      });
      renderCurrentRoomsView(data.room);
      toast(`회의 턴 수를 ${rounds}턴으로 바꿨어요`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      toast(friendlyError(error));
    }
  }

  async function toggleRoomMember(roomId, participantId, enabled) {
    const rid = roomId || (state.roomDetail && state.roomDetail.id);
    if (!rid) return;
    try {
      const data = await api(
        `/api/rooms/${encodeURIComponent(rid)}/members/${encodeURIComponent(participantId)}`,
        { method: 'POST', body: { enabled } }
      );
      renderCurrentRoomsView(data.room);
      toast(
        enabled
          ? `${personName(participantId)} 님을 이 방에서 켰어요`
          : `${personName(participantId)} 님을 껐어요 — 이 방 차례와 업무 배정에서 빠집니다`
      );
    } catch (error) {
      toast(friendlyError(error));
    }
  }

  async function sendRoomMessage(form) {
    const rid = form.dataset.roomId || (state.roomDetail && state.roomDetail.id);
    if (!rid) return;
    const input = $('textarea[data-room-input]', form) || $('#room-input', form);
    const body = input.value.trim();
    if (!body) return;
    const button = $('.send-button', form);
    button.disabled = true;
    try {
      await api(`/api/rooms/${encodeURIComponent(rid)}/messages`, {
        method: 'POST',
        body: { body, kind: state.roomMode },
      });
      input.value = '';
      state.roomDrafts[rid] = '';
      const data = await api(`/api/rooms/${encodeURIComponent(rid)}`);
      renderCurrentRoomsView(data.room);
      toast(state.roomMode === 'turn' ? '발언을 남기고 차례를 넘겼어요' : '메모를 남겼어요');
    } catch (error) {
      toast(friendlyError(error));
    } finally {
      button.disabled = false;
    }
  }

  // -------------------------------------------------------- 4탭: 업무 보드
  async function refreshBoard() {
    if (!state.session && !state.demo) return;
    try {
      const [taskData, meData] = await Promise.all([api('/api/tasks'), api('/api/me')]);
      state.tasks = (taskData && taskData.tasks) || [];
      if (meData && Array.isArray(meData.participants)) state.participants = meData.participants;
      else if (meData && meData.participant) state.participants = [meData.participant];
      renderTaskForm();
      // 증거/반려 입력 중에는 폴링이 화면을 갈아엎지 않는다
      if (!state.openEvidence && !state.openReject) renderBoard();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      toast(friendlyError(error));
    }
  }

  function renderTaskForm() {
    const assignee = $('#task-assignee');
    const reviewer = $('#task-reviewer');
    const room = $('#task-room');
    if (!assignee || !reviewer) return;
    const pickles = (state.participants || []).filter((person) => person.kind === 'pickle');
    const fill = (select, options, placeholder) => {
      const current = select.value;
      select.replaceChildren();
      if (placeholder) {
        const option = el('option', '', placeholder);
        option.value = '';
        select.appendChild(option);
      }
      options.forEach((person) => {
        const option = el('option', '', `${person.name}${person.active === false ? ' (꺼짐)' : ''}`);
        option.value = person.id;
        select.appendChild(option);
      });
      if (current && options.some((person) => person.id === current)) select.value = current;
    };
    fill(assignee, pickles, '배정 안 함 (대기)');
    fill(reviewer, pickles, '');
    if (reviewer.options.length === 1) reviewer.selectedIndex = 0;
    if (room) {
      const current = room.value;
      room.replaceChildren();
      const none = el('option', '', '방 없음');
      none.value = '';
      room.appendChild(none);
      (state.rooms || []).forEach((item) => {
        const option = el('option', '', item.name);
        option.value = item.id;
        room.appendChild(option);
      });
      if (current) room.value = current;
    }
  }

  function renderBoard() {
    const wrap = $('#board-columns');
    if (!wrap) return;
    wrap.replaceChildren();
    const groups = new Map(TASK_ORDER.map((status) => [status, []]));
    state.tasks.forEach((task) => {
      const bucket = groups.get(task.status) || groups.get('pending');
      bucket.push(task);
    });
    const open = state.tasks.filter((task) => !['done', 'rejected'].includes(task.status)).length;
    const status = $('#board-status');
    if (status) {
      status.textContent = open ? `진행 중인 업무 ${open}건` : '진행 중인 업무 없음';
      status.className = `status-bar${open ? ' is-waiting' : ' is-done'}`;
    }
    TASK_ORDER.forEach((statusKey) => {
      const tasks = groups.get(statusKey).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const group = el('section', `board-group status-${statusKey}`);
      const head = el('div', 'board-group-head');
      head.appendChild(el('h3', '', TASK_LABELS[statusKey]));
      head.appendChild(el('span', 'board-count', String(tasks.length)));
      group.appendChild(head);
      if (!tasks.length) group.appendChild(el('p', 'board-empty', '—'));
      tasks.forEach((task) => group.appendChild(renderTaskCard(task)));
      wrap.appendChild(group);
    });
  }

  function renderTaskCard(task) {
    const card = el('article', `task-card status-${task.status}`);
    const top = el('div', 'task-top');
    top.appendChild(el('span', 'task-id', task.id));
    top.appendChild(el('span', `task-badge status-${task.status}`, task.status_label || TASK_LABELS[task.status] || task.status));
    card.appendChild(top);
    card.appendChild(el('h4', 'task-title', task.title));
    if (task.detail) card.appendChild(el('p', 'task-detail', task.detail));

    const meta = el('div', 'task-meta');
    meta.appendChild(el('span', '', `담당 ${personName(task.assignee_id)}`));
    meta.appendChild(el('span', '', `검수 ${personName(task.reviewer_id)}`));
    if (task.room_id) meta.appendChild(el('span', '', roomName(task.room_id)));
    card.appendChild(meta);

    if (task.evidence && task.evidence.length) {
      const list = el('ul', 'task-evidence');
      task.evidence.forEach((entry) => {
        list.appendChild(el('li', '', `${EVIDENCE_LABELS[entry.type] || entry.type}: ${entry.value}`));
      });
      card.appendChild(list);
    }
    if (task.submit_note) card.appendChild(el('p', 'task-note', `신청 메모: ${task.submit_note}`));
    if (task.review_note) card.appendChild(el('p', 'task-note', `검수 의견: ${task.review_note}`));

    const actions = el('div', 'task-actions');
    if (task.status === 'pending') {
      const select = el('select', 'task-select');
      select.id = `assign-${task.id}`;
      const placeholder = el('option', '', '담당 고르기');
      placeholder.value = '';
      select.appendChild(placeholder);
      (state.participants || [])
        .filter((person) => person.kind === 'pickle' && person.active !== false)
        .forEach((person) => {
          const option = el('option', '', person.name);
          option.value = person.id;
          select.appendChild(option);
        });
      actions.appendChild(select);
      const assign = el('button', 'mini-button', '배정');
      assign.type = 'button';
      assign.dataset.action = 'task-assign';
      assign.dataset.id = task.id;
      actions.appendChild(assign);
    }
    if (['pending', 'assigned', 'rejected'].includes(task.status)) {
      const start = el('button', 'mini-button', '시작');
      start.type = 'button';
      start.dataset.action = 'task-start';
      start.dataset.id = task.id;
      actions.appendChild(start);
    }
    if (task.status === 'in_progress') {
      const submit = el('button', 'mini-button', '완료 신청');
      submit.type = 'button';
      submit.dataset.action = 'task-evidence';
      submit.dataset.id = task.id;
      actions.appendChild(submit);
    }
    if (task.status === 'review') {
      const approve = el('button', 'mini-button is-ok', '승인');
      approve.type = 'button';
      approve.dataset.action = 'task-review';
      approve.dataset.id = task.id;
      approve.dataset.decision = 'approve';
      actions.appendChild(approve);
      const reject = el('button', 'mini-button is-warn', '반려');
      reject.type = 'button';
      reject.dataset.action = 'task-reject';
      reject.dataset.id = task.id;
      actions.appendChild(reject);
    }
    card.appendChild(actions);

    if (state.openEvidence === task.id) {
      const form = el('form', 'evidence-form');
      form.dataset.taskId = task.id;
      const hint = el('p', 'evidence-hint', '증거가 하나도 없으면 완료 신청이 거부돼요. 채운 항목만 보냅니다.');
      form.appendChild(hint);
      [
        ['log', '로그', '예: pytest 78 passed'],
        ['test_result', '테스트 결과', '예: 78 passed / 0 failed'],
        ['commit_sha', '커밋 SHA', '예: a1b2c3d'],
        ['artifact_url', '결과물 링크', '예: https://...'],
      ].forEach(([type, label, placeholder]) => {
        const field = el('label', 'evidence-field');
        field.appendChild(el('span', '', label));
        const input = el('input', '');
        input.type = 'text';
        input.placeholder = placeholder;
        input.dataset.evidenceType = type;
        field.appendChild(input);
        form.appendChild(field);
      });
      const note = el('input', 'evidence-note');
      note.type = 'text';
      note.placeholder = '신청 메모 (선택)';
      note.dataset.evidenceNote = '1';
      form.appendChild(note);
      const submit = el('button', 'mini-button is-ok', '검수 대기로 보내기');
      submit.type = 'submit';
      form.appendChild(submit);
      card.appendChild(form);
    }

    if (state.openReject === task.id) {
      const form = el('form', 'reject-form');
      form.dataset.taskId = task.id;
      const input = el('input', 'reject-reason');
      input.type = 'text';
      input.placeholder = '반려 사유 (필수)';
      input.dataset.rejectNote = '1';
      form.appendChild(input);
      const send = el('button', 'mini-button is-warn', '반려 확정');
      send.type = 'submit';
      form.appendChild(send);
      card.appendChild(form);
    }
    return card;
  }

  async function createTask(form) {
    if (state.boardBusy) return;
    const title = $('#task-title', form).value.trim();
    if (!title) return;
    state.boardBusy = true;
    try {
      const body = {
        title,
        detail: $('#task-detail', form).value.trim(),
        assignee_id: $('#task-assignee', form).value || null,
        reviewer_id: $('#task-reviewer', form).value || null,
        room_id: $('#task-room', form).value || null,
      };
      await api('/api/tasks', { method: 'POST', body });
      form.reset();
      $('#task-form').hidden = true;
      await refreshBoard();
      toast('업무를 만들었어요');
    } catch (error) {
      toast(friendlyError(error));
    } finally {
      state.boardBusy = false;
    }
  }

  async function taskAction(action, taskId, extra = {}) {
    if (state.boardBusy) return false;
    state.boardBusy = true;
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/${action}`, { method: 'POST', body: extra });
      await refreshBoard();
      return true;
    } catch (error) {
      toast(friendlyError(error));
      return false;
    } finally {
      state.boardBusy = false;
    }
  }

  async function submitEvidence(form) {
    const taskId = form.dataset.taskId;
    const evidence = [];
    $$('input[data-evidence-type]', form).forEach((input) => {
      const value = input.value.trim();
      if (value) evidence.push({ type: input.dataset.evidenceType, value });
    });
    if (!evidence.length) {
      toast('증거를 하나 이상 적어 주세요 (로그·테스트 결과·커밋 SHA·링크)');
      return;
    }
    const noteInput = $('input[data-evidence-note]', form);
    const ok = await taskAction('submit', taskId, { evidence, note: noteInput ? noteInput.value.trim() : '' });
    if (ok) {
      state.openEvidence = null;
      renderBoard();
      toast('검수 대기로 보냈어요');
    }
  }

  async function rejectTask(form) {
    const taskId = form.dataset.taskId;
    const input = $('input[data-reject-note]', form);
    const note = input ? input.value.trim() : '';
    if (!note) {
      toast('반려 사유를 적어 주세요');
      return;
    }
    const ok = await taskAction('review', taskId, { decision: 'reject', note });
    if (ok) {
      state.openReject = null;
      renderBoard();
      toast('반려했어요');
    }
  }

  async function assignTask(taskId) {
    const select = $(`#assign-${taskId}`);
    const assignee = select ? select.value : '';
    if (!assignee) {
      toast('담당자를 골라 주세요');
      return;
    }
    const ok = await taskAction('assign', taskId, { assignee_id: assignee });
    if (ok) toast('담당자와 검수자를 배정했어요');
  }

  function bindExtensionUi() {
    state.roomView = SS.get('ao_room_view', 'all');
    syncRoomViewPills();

    const roomsRefresh = $('#rooms-refresh');
    if (roomsRefresh) roomsRefresh.addEventListener('click', () => refreshRooms());
    const boardRefresh = $('#board-refresh');
    if (boardRefresh) boardRefresh.addEventListener('click', () => refreshBoard());
    const boardNew = $('#board-new');
    if (boardNew) {
      boardNew.addEventListener('click', () => {
        const form = $('#task-form');
        form.hidden = !form.hidden;
        if (!form.hidden) {
          renderTaskForm();
          const title = $('#task-title');
          if (title) title.focus();
        }
      });
    }

    document.addEventListener('click', (event) => {
      const target = event.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;
      if (action === 'open-room') openRoom(target.dataset.id);
      else if (action === 'room-view') {
        const view = target.dataset.view;
        if (view === 'all' || view === 'private' || view === 'single') {
          state.roomView = view;
          SS.set('ao_room_view', view);
          syncRoomViewPills();
          refreshRooms();
        }
      } else if (action === 'expand-room') {
        state.roomView = 'single';
        SS.set('ao_room_view', 'single');
        syncRoomViewPills();
        openRoom(target.dataset.id);
      } else if (action === 'toggle-member') {
        toggleRoomMember(target.dataset.roomId, target.dataset.id, target.dataset.enabled === 'true');
      } else if (action === 'room-mode') {
        state.roomMode = target.dataset.mode === 'turn' ? 'turn' : 'note';
        renderCurrentRoomsView();
        const rid = target.dataset.roomId;
        const input = rid ? $(`textarea[data-room-input="${rid}"]`) : $('#room-input');
        if (input) input.focus();
      } else if (action === 'room-rounds') {
        setRoomRounds(target.dataset.roomId, Number(target.dataset.rounds));
      } else if (action === 'delete-room-msg') {
        deleteRoomMessage(target.dataset.roomId, target.dataset.id);
      } else if (action === 'task-start') taskAction('start', target.dataset.id);
      else if (action === 'task-evidence') {
        state.openEvidence = state.openEvidence === target.dataset.id ? null : target.dataset.id;
        state.openReject = null;
        renderBoard();
      } else if (action === 'task-review') {
        taskAction('review', target.dataset.id, { decision: 'approve' }).then((ok) => {
          if (ok) toast('승인했어요');
        });
      } else if (action === 'task-reject') {
        state.openReject = state.openReject === target.dataset.id ? null : target.dataset.id;
        state.openEvidence = null;
        renderBoard();
      } else if (action === 'task-assign') {
        assignTask(target.dataset.id);
      }
    });

    document.addEventListener('submit', (event) => {
      const form = event.target;
      if (form.id === 'room-form' || (form.classList && form.classList.contains('room-composer'))) {
        event.preventDefault();
        sendRoomMessage(form);
      } else if (form.classList && form.classList.contains('evidence-form')) {
        event.preventDefault();
        submitEvidence(form);
      } else if (form.classList && form.classList.contains('reject-form')) {
        event.preventDefault();
        rejectTask(form);
      } else if (form.id === 'task-form') {
        event.preventDefault();
        createTask(form);
      }
    });
  }

  // -------------------------------------------------------------- 입력 보조
  function autoGrow(textarea) {
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
  }

  // ------------------------------------------------------------------ 데모
  // config.js 가 비어 있어도 화면을 확인할 수 있도록 ?demo=1 에서만 동작한다.
  const Demo = (() => {
    const now = Date.now();
    const at = (minutesAgo) => new Date(now - minutesAgo * 60000).toISOString();
    const meetingId = 'demo-meeting-1';
    const items = [
      {
        id: 'demo-t1', message: '[자동 회의 1/4] 신제품 런칭 카피\n\n이번 주 신제품 런칭 카피 좀 잡아 줘. 20~30대 직장인이 대상이야.',
        source: 'agent-room', status: 'done',
        reply: '첫 문장에서 문제를 짚고 세 문장 안에 끝내는 걸 제안해요. “매일 아침 30분, 그 시간을 돌려드립니다” 같은 방향이면 타깃이 바로 이해할 거예요.',
        created_at: at(26), replied_at: at(25), acked: true,
        meeting_id: meetingId, topic: '신제품 런칭 카피', turn_index: 1, max_turns: 4, turns_left: 3,
      },
      {
        id: 'demo-t2', message: '[자동 회의 2/4] 신제품 런칭 카피\n\n메타 뮤즈의 직전 답변:\n> 첫 문장에서 문제를 짚고 세 문장 안에 끝내는 걸 제안해요.',
        source: 'pickle', status: 'done',
        reply: '카피 세 문장은 무료 플랜 범위에서 이번 주 안에 배포 가능합니다. 다만 A/B 테스트는 다음 주로 미루는 게 안전해요.',
        created_at: at(22), replied_at: at(21), acked: true,
        meeting_id: meetingId, topic: '신제품 런칭 카피', turn_index: 2, max_turns: 4, turns_left: 2,
      },
      {
        id: 'demo-t3', message: '[자동 회의 3/4] 신제품 런칭 카피\n\n피클AI의 직전 답변:\n> 카피 세 문장은 무료 플랜 범위에서 이번 주 안에 배포 가능합니다.',
        source: 'agent-room', status: 'pending', reply: null,
        created_at: at(3), replied_at: null, acked: false,
        meeting_id: meetingId, topic: '신제품 런칭 카피', turn_index: 3, max_turns: 4, turns_left: 1,
      },
      {
        id: 'demo-o1', message: '내일 9시 브리핑 자료 준비해 줘',
        source: 'pickle', status: 'pending', reply: null,
        created_at: at(1), replied_at: null, acked: false,
        meeting_id: null, topic: null, turn_index: 1, max_turns: 1, turns_left: 0,
      },
      {
        id: 'demo-o2', message: '이번 달 구독 결제일 알려 줘',
        source: 'pickle', status: 'done',
        reply: '이번 달 결제일은 12월 18일이에요. 무료 플랜이라 결제 예정 금액은 없습니다.',
        created_at: at(180), replied_at: at(176), acked: true,
        meeting_id: null, topic: null, turn_index: 1, max_turns: 1, turns_left: 0,
      },
    ];
    const participants = [
      { id: 'muse', name: '메타 뮤즈', kind: 'muse', role: '사회', active: true, has_key: true, key_fingerprint: '9f2c1a77' },
      { id: 'pickle-1', name: '피클1 · 기획', kind: 'pickle', role: '기획·조사', active: true, has_key: true, key_fingerprint: '3ab90e11' },
      { id: 'pickle-2', name: '피클2 · 조사', kind: 'pickle', role: '기획·조사', active: true, has_key: false, key_fingerprint: null },
      { id: 'pickle-3', name: '피클3 · 실행', kind: 'pickle', role: '실행', active: true, has_key: true, key_fingerprint: '77c0ab34' },
      { id: 'pickle-4', name: '피클4 · 검수', kind: 'pickle', role: '검수', active: true, has_key: true, key_fingerprint: '10fe88c2' },
      { id: 'pickle-5', name: '피클5 · 지원', kind: 'pickle', role: '실행', active: true, has_key: false, key_fingerprint: null },
    ];
    const memberOf = (ids) =>
      ids.map((id) => {
        const person = participants.find((item) => item.id === id);
        return { id, name: person.name, role: person.role, kind: person.kind, active: true, enabled: true };
      });
    const rooms = [
      {
        id: 'room-main',
        name: '전체 회의방',
        kind: 'group',
        topic: '전사 회의',
        owner_pickle_id: null,
        status: 'open',
        closed: false,
        round: 1,
        max_rounds: 2,
        turn_index: 2,
        current_speaker_id: 'pickle-3',
        speaking_order: ['pickle-1', 'pickle-2', 'pickle-3', 'pickle-4', 'pickle-5', 'muse'],
        active_speakers: ['pickle-1', 'pickle-2', 'pickle-3', 'pickle-4', 'pickle-5', 'muse'],
        members: memberOf(['muse', 'pickle-1', 'pickle-2', 'pickle-3', 'pickle-4', 'pickle-5']),
        messages: [
          { id: 'demo-m1', room_id: 'room-main', seq: 1, author_id: 'pickle-1', author_name: '피클1 · 기획', author_role: '기획·조사', kind: 'turn', body: '이번 주 런칭 카피는 3안까지 가고, 첫 문장에 문제를 짚는 쪽으로 잡겠습니다.', round: 1, turn_index: 0, created_at: at(30) },
          { id: 'demo-m2', room_id: 'room-main', seq: 2, author_id: 'pickle-2', author_name: '피클2 · 조사', author_role: '기획·조사', kind: 'turn', body: '경쟁사 3곳 문구 비교했어요. 전부 숫자 하나를 앞세웁니다.', round: 1, turn_index: 1, created_at: at(24) },
          { id: 'demo-m3', room_id: 'room-main', seq: 3, author_id: 'admin', author_name: '한상', author_role: '운영', kind: 'note', body: '오늘은 카피만 보고 끝냅시다.', round: 1, turn_index: 2, created_at: at(9) },
        ],
      },
      {
        id: 'room-pickle-1',
        name: '피클1 · 기획 개인방',
        kind: 'private',
        topic: '기획 단독 업무',
        owner_pickle_id: 'pickle-1',
        status: 'open',
        closed: false,
        round: 1,
        max_rounds: 1,
        turn_index: 0,
        current_speaker_id: 'pickle-1',
        speaking_order: ['pickle-1', 'muse'],
        active_speakers: ['pickle-1', 'muse'],
        members: memberOf(['muse', 'pickle-1']),
        messages: [],
      },
      {
        id: 'room-pickle-2',
        name: '피클2 · 조사 개인방',
        kind: 'private',
        topic: '조사 단독 업무',
        owner_pickle_id: 'pickle-2',
        status: 'open',
        closed: true,
        round: 2,
        max_rounds: 1,
        turn_index: 2,
        current_speaker_id: null,
        speaking_order: ['pickle-2', 'muse'],
        active_speakers: ['pickle-2', 'muse'],
        members: memberOf(['muse', 'pickle-2']),
        messages: [
          { id: 'demo-m4', room_id: 'room-pickle-2', seq: 1, author_id: 'pickle-2', author_name: '피클2 · 조사', author_role: '기획·조사', kind: 'turn', body: '경쟁사 문구 10개 정리해서 올렸습니다.', round: 1, turn_index: 0, created_at: at(120) },
          { id: 'demo-m5', room_id: 'room-pickle-2', seq: 2, author_id: 'muse', author_name: '메타 뮤즈', author_role: '사회', kind: 'turn', body: '확인했어요. 다음은 카피에 반영할게요.', round: 1, turn_index: 1, created_at: at(110) },
        ],
      },
    ];
    const tasks = [
      {
        id: 'TSK-0001', seq: 1, title: '런칭 카피 3안 작성', detail: '20~30대 직장인 타깃, 세 문장 안에 끝내기',
        room_id: 'room-main', status: 'assigned', status_label: '배정', priority: 'normal',
        assignee_id: 'pickle-3', reviewer_id: 'pickle-4', created_by: 'admin',
        created_at: at(50), updated_at: at(40), started_at: null, submitted_at: null, reviewed_at: null,
        evidence: [], review_note: null, submit_note: null,
      },
      {
        id: 'TSK-0002', seq: 2, title: '경쟁사 문구 10개 정리', detail: '',
        room_id: 'room-main', status: 'in_progress', status_label: '진행 중', priority: 'normal',
        assignee_id: 'pickle-2', reviewer_id: 'pickle-4', created_by: 'admin',
        created_at: at(80), updated_at: at(20), started_at: at(30), submitted_at: null, reviewed_at: null,
        evidence: [], review_note: null, submit_note: null,
      },
      {
        id: 'TSK-0003', seq: 3, title: '무료 플랜 배포 확인', detail: '이번 주 배포 가능한지',
        room_id: 'room-main', status: 'review', status_label: '검수 대기', priority: 'high',
        assignee_id: 'pickle-5', reviewer_id: 'pickle-4', created_by: 'admin',
        created_at: at(95), updated_at: at(10), started_at: at(60), submitted_at: at(10), reviewed_at: null,
        evidence: [{ type: 'test_result', value: 'pytest 78 passed', note: '' }, { type: 'artifact_url', value: 'https://example.com/deploy', note: '' }],
        review_note: null, submit_note: '이번 주 배포 가능합니다',
      },
    ];
    let sequence = 0;

    return {
      feed() {
        return {
          items: items.map((item) => ({ ...item })),
          count: items.length,
          pending_count: items.filter((item) => item.status === 'pending').length,
        };
      },
      send(body) {
        sequence += 1;
        const meeting = Number(body.meeting_turns) > 1;
        const topic = String(body.message).trim().split('\n')[0].slice(0, 40);
        const item = {
          id: `demo-new-${sequence}`,
          message: meeting ? `[자동 회의 1/${body.meeting_turns}] ${topic}\n\n${body.message}` : body.message,
          source: meeting ? 'agent-room' : body.target === 'pickle' ? 'pickle' : 'web',
          status: 'pending',
          reply: null,
          created_at: new Date().toISOString(),
          replied_at: null,
          acked: false,
          meeting_id: meeting ? `demo-meeting-new-${sequence}` : null,
          topic: meeting ? topic : null,
          turn_index: 1,
          max_turns: meeting ? body.meeting_turns : 1,
          turns_left: meeting ? body.meeting_turns - 1 : 0,
        };
        items.push(item);
        return { ok: true, item: { ...item } };
      },
      ack(body) {
        const ids = body.ids || [];
        items.forEach((item) => {
          if (ids.includes(item.id)) item.acked = true;
        });
        return { ok: true, acked: ids, count: ids.length };
      },
      me() {
        return { ok: true, kind: 'admin', email: state.demoEmail, participants: participants, rooms: Demo.rooms().rooms };
      },
      rooms() {
        return { ok: true, rooms: rooms.map(({ messages, ...room }) => ({ ...room })), count: rooms.length };
      },
      room(id) {
        const room = rooms.find((item) => item.id === id);
        if (!room) return null;
        return { ok: true, room: { ...room, messages: room.messages.map((message) => ({ ...message })) } };
      },
      toggleMember(id, participantId, enabled) {
        const room = rooms.find((item) => item.id === id);
        if (!room) return null;
        const member = room.members.find((item) => item.id === participantId);
        if (member) member.enabled = Boolean(enabled);
        room.active_speakers = room.members.filter((item) => item.enabled !== false).map((item) => item.id);
        return { ok: true, room: Demo.room(id).room };
      },
      sendRoom(id, body) {
        const room = rooms.find((item) => item.id === id);
        if (!room) return null;
        sequence += 1;
        const message = {
          id: `demo-msg-${sequence}`,
          room_id: id,
          seq: room.messages.length + 1,
          author_id: 'admin',
          author_name: '한상',
          author_role: '운영',
          kind: body.kind === 'turn' ? 'turn' : 'note',
          body: String(body.body || ''),
          round: room.round,
          turn_index: room.turn_index,
          created_at: new Date().toISOString(),
        };
        room.messages.push(message);
        if (message.kind === 'turn') {
          room.turn_index += 1;
          const speakers = room.active_speakers || [];
          room.current_speaker_id = speakers[room.turn_index % Math.max(speakers.length, 1)];
        }
        return { ok: true, message, room: Demo.room(id).room };
      },
      tasks() {
        return { ok: true, tasks: tasks.map((task) => ({ ...task })), count: tasks.length };
      },
      taskAction(id, action, body) {
        const task = tasks.find((item) => item.id === id);
        if (!task) return null;
        if (action === 'start') task.status = 'in_progress';
        else if (action === 'assign') {
          task.assignee_id = body.assignee_id;
          task.status = 'assigned';
        } else if (action === 'submit') {
          task.evidence = body.evidence || [];
          task.submit_note = body.note || '';
          task.status = 'review';
        } else if (action === 'review') {
          task.status = body.decision === 'approve' ? 'done' : 'rejected';
          task.review_note = body.note || '';
        }
        task.status_label = TASK_LABELS[task.status] || task.status;
        return { ok: true, task: { ...task } };
      },
    };
  })();

  function demoApi(path, method, body) {
    if (path.startsWith('/api/agent-chat/feed')) return Demo.feed();
    if (path === '/api/muse-chat/send' && method === 'POST') return Demo.send(body || {});
    if (path === '/api/muse-chat/ack' && method === 'POST') return Demo.ack(body || {});
    if (path === '/api/auth/me') return { ok: true, kind: 'session', email: state.demoEmail };
    if (path === '/api/me') return Demo.me();
    if (path === '/api/rooms') return Demo.rooms();
    if (path === '/api/tasks') return Demo.tasks();

    const roomMessage = path.match(/^\/api\/rooms\/([^/]+)\/messages$/);
    if (roomMessage && method === 'POST') return Demo.sendRoom(decodeURIComponent(roomMessage[1]), body || {});
    const memberToggle = path.match(/^\/api\/rooms\/([^/]+)\/members\/([^/]+)$/);
    if (memberToggle && method === 'POST') {
      return Demo.toggleMember(
        decodeURIComponent(memberToggle[1]),
        decodeURIComponent(memberToggle[2]),
        (body || {}).enabled
      );
    }
    const roomDetail = path.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomDetail) return Demo.room(decodeURIComponent(roomDetail[1]));

    const taskAction = path.match(/^\/api\/tasks\/([^/]+)\/(start|assign|submit|review)$/);
    if (taskAction && method === 'POST') {
      return Demo.taskAction(decodeURIComponent(taskAction[1]), taskAction[2], body || {});
    }
    return { ok: true };
  }

  // ------------------------------------------------------------------ 시작
  function bindUi() {
    $$('.tab').forEach((button) => {
      button.addEventListener('click', () => setTab(button.dataset.tab));
    });

    $$('.target').forEach((button) => {
      button.addEventListener('click', () => {
        state.target = button.dataset.target === 'muse' ? 'muse' : 'pickle';
        SS.set(KEYS.target, state.target);
        renderTargetPicker();
      });
    });

    $('#office-form').addEventListener('submit', sendOffice);
    $('#office-input').addEventListener('input', (event) => autoGrow(event.target));

    $('#chat-form').addEventListener('submit', sendChat);
    $('#chat-input').addEventListener('input', (event) => autoGrow(event.target));
    $('#chat-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        sendChat(event);
      }
    });

    $$('.mode').forEach((button) => {
      button.addEventListener('click', () => {
        state.mode = button.dataset.mode === 'single' ? 'single' : 'meeting';
        SS.set(KEYS.mode, state.mode);
        renderComposer();
        $('#chat-input').focus();
      });
    });

    $$('.pill').forEach((button) => {
      button.addEventListener('click', () => {
        const turns = Number(button.dataset.turns);
        if (![4, 6, 8].includes(turns)) return;
        state.turns = turns;
        SS.set(KEYS.turns, turns);
        renderComposer();
        $('#chat-input').focus();
      });
    });

    $('#clear-chat').addEventListener('click', clearChat);
    $('#restore-chat').addEventListener('click', restoreChat);
    $('#logout-button').addEventListener('click', logout);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      if (!state.session && !state.demo) return;
      refreshOffice();
      refreshFeed();
    });
  }

  async function init() {
    bindUi();
    bindExtensionUi();
    state.demo = new URLSearchParams(location.search).get('demo') === '1';

    const saved = SS.get(KEYS.session, null);
    if (saved && saved.token) {
      state.session = saved;
      const okay = await verifySession();
      if (okay) {
        enterApp();
        return;
      }
    }
    if (state.demo) {
      enterApp();
      return;
    }
    showLogin();
    initGoogleSignIn();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
