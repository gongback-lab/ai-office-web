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
    tab: 'office',
    target: 'pickle',
    mode: 'meeting',
    turns: 4,
    officeIds: [],
    feed: [],
    clearedAt: null,
    timers: { office: null, chat: null },
    sending: false,
    forceScroll: false,
    ackedIds: new Set(),
  };

  // ------------------------------------------------------------------ 유틸
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const SS = {
    get(key, fallback) {
      try {
        const raw = sessionStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (error) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        sessionStorage.setItem(key, JSON.stringify(value));
      } catch (error) {
        /* 저장 실패는 무시 (사파리 프라이빗 모드 등) */
      }
    },
    remove(key) {
      try {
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

  function friendlyError(error) {
    if (!error) return '알 수 없는 오류가 났어요.';
    if (error.status === 429) return error.message;
    if (error.status === 404) return '항목을 찾지 못했어요. 새로고침해 주세요.';
    if (error.status === 0) return error.message;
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
    setTab('office');
    startPolling();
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
    const office = $('#tab-office');
    const chat = $('#tab-chat');
    office.classList.toggle('is-active', tab === 'office');
    chat.classList.toggle('is-active', tab === 'chat');
    if (tab === 'chat') {
      state.forceScroll = true;
      renderChat();
      refreshFeed();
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
  }

  function stopPolling() {
    clearInterval(state.timers.office);
    clearInterval(state.timers.chat);
    state.timers.office = null;
    state.timers.chat = null;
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
    };
  })();

  function demoApi(path, method, body) {
    if (path.startsWith('/api/agent-chat/feed')) return Demo.feed();
    if (path === '/api/muse-chat/send' && method === 'POST') return Demo.send(body || {});
    if (path === '/api/muse-chat/ack' && method === 'POST') return Demo.ack(body || {});
    if (path === '/api/auth/me') return { ok: true, kind: 'session', email: state.demoEmail };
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
