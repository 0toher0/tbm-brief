/**
 * TBM 브리핑 보조앱 — 데이터 프록시 (Cloudflare Workers)
 * =====================================================
 * 역할: 앱 대신 공공API를 호출하고, 서비스키를 앱에 노출하지 않는다.
 *
 * 앱이 보내는 요청 (키 없음):
 *   GET {worker}/forecast?base_date=20260729&base_time=0800&nx=74&ny=69
 *   GET {worker}/air?sidoName=전남
 *
 * 이 Worker가 하는 일:
 *   1) 경로(/forecast, /air)를 실제 공공API 엔드포인트로 매핑
 *   2) serviceKey와 고정 파라미터를 여기서 주입 (앱은 키를 모름)
 *   3) 공공API 응답 JSON을 그대로 반환 (+ CORS 헤더)
 *   4) 허용된 Origin + 공유 토큰만 통과시켜 무단 사용 차단
 *
 * ── 배포 전 설정 (Cloudflare 대시보드 → Workers → Settings → Variables) ──
 *   [Secret] DATA_GO_KR_KEY   : 공공데이터포털 일반 인증키(Decoding). 절대 코드에 넣지 말 것.
 *   [Secret] SHARED_TOKEN     : 앱과 나눠 갖는 임의 문자열(아무 긴 랜덤값). 아래 앱 APP.appToken과 동일해야 함.
 *   [Var]    ALLOWED_ORIGINS  : 앱이 배포된 주소(쉼표 구분). 예) https://xxx.netlify.app,https://아이디.github.io
 *   [Secret] ANTHROPIC_API_KEY : (선택) 엑셀 표 형식이 달라 자동인식 실패 시 AI로 대신 추출하는 /parse-ai용.
 *                               console.anthropic.com → API Keys에서 발급(사용량 기반 소액 과금,
 *                               현재 호출량 기준 부담 거의 없음 — 최신 요금은 anthropic.com/pricing 참고).
 *                               없으면 /parse-ai는 ai_not_configured 에러만 반환하고
 *                               나머지 기능(날씨/공용작업)은 그대로 동작함.
 *                               (2026-08: Gemini 무료 API를 썼었으나 Cloudflare Worker 발신 IP가
 *                               지역차단당해 실사용 불가 확인 → Anthropic API로 교체, 지오차단 없음 확인됨)
 */

// 논리적 피드 id → 실제 공공API 매핑. 새 API 추가 시 여기에 한 줄만.
const FEED_MAP = {
  forecast: {
    url: 'https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getVilageFcst',
    fixed: { numOfRows: '500', pageNo: '1', dataType: 'JSON' },
    allow: ['base_date', 'base_time', 'nx', 'ny'], // 앱이 넘길 수 있는 파라미터 화이트리스트
  },
  air: {
    url: 'https://apis.data.go.kr/B552584/ArpltnInforInqireSvc/getCtprvnRltmMesureDnsty',
    fixed: { returnType: 'json', numOfRows: '200', pageNo: '1', ver: '1.0' },
    allow: ['sidoName'],
  },
};

export default {
  // 이 밑에서 무슨 에러가 나든(어디서든) Cloudflare의 뭉뚱그린 1101 에러 대신
  // 실제 에러 메시지를 JSON으로 그대로 돌려준다 — Observability 설정 없이도 디버깅 가능.
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (e) {
      return new Response(JSON.stringify({
        error: 'unhandled_exception',
        message: String((e && e.message) || e),
        stack: e && e.stack ? String(e.stack) : undefined,
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      });
    }
  },
};

async function handleRequest(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const okOrigin = allowed.length === 0 ? '*' : (allowed.includes(origin) ? origin : '');

    const cors = {
      'Access-Control-Allow-Origin': okOrigin || 'null',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'X-App-Token, X-Admin-Pass, X-Editor-Pass, X-Editor-Name, Content-Type', // v3.1.1: 관리자 로그인 헤더 허용(빠지면 앱 주소에서 브라우저가 요청을 막음) · v3.9.0: 부관리자 이름
      'Cache-Control': 'no-store',
    };

    // Preflight
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    // 헬스체크: 배포 여부와 환경변수 설정 상태 확인 (값은 노출 안 함)
    // 사용: {worker}/health  → 브라우저로 열어 배포 성공·환경변수 세팅 확인
    if (url.pathname.replace(/^\/+/, '') === 'health') {
      return json({
        ok: true,
        worker: 'tbm-proxy',
        version: '3.17.0',
        env: {
          DATA_GO_KR_KEY: env.DATA_GO_KR_KEY ? 'set' : 'MISSING',
          SHARED_TOKEN: env.SHARED_TOKEN ? 'set' : 'MISSING',
          ALLOWED_ORIGINS: env.ALLOWED_ORIGINS || '(open: all origins)',
          ADMIN_PASS: env.ADMIN_PASS ? 'set' : 'MISSING',
          EDITOR_PASS: env.EDITOR_PASS ? 'set' : 'MISSING (관리자는 ADMIN_PASS로)',
          SUB_PASS: env.SUB_PASS ? 'set' : 'MISSING (부관리자 로그인 꺼짐)',
          TBM_KV: env.TBM_KV ? 'bound' : 'MISSING',
          ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ? 'set' : 'MISSING (optional — /parse-ai, /kakao/analyze만 영향)',
          KAKAO_DB: env.KAKAO_DB ? 'bound' : 'MISSING (optional — 현장톡 기능만 영향)',
        },
      }, 200, cors);
    }

    // ===== 현장톡 (카카오톡 알림 수집·분석) — 관리자 전용, 아래 handleKakao 참고 =====
    // 폰 자동화앱(MacroDroid)은 Origin/앱토큰 없이 호출하므로 일반 검사 전에 분기하고,
    // 대신 ADMIN_PASS로 모든 경로를 보호한다(개인 대화 내용이므로 공유 토큰으로는 부족).
    if (url.pathname.replace(/^\/+/, '').split('/')[0] === 'kakao') {
      if (origin && allowed.length && !allowed.includes(origin)) return json({ error: 'origin_not_allowed' }, 403, cors);
      // v3.9.0: 부관리자가 고친 것은 고치기 직전 상태를 남김(관리자가 모니터링 탭에서 복원)
      const ksub = url.pathname.replace(/^\/+/, '').split('/')[1] || '';
      if (request.method === 'POST' && SNAP_DEF[ksub] && env.KAKAO_DB) {
        const b0 = await readKakaoBody(request.clone(), url);
        if (!b0.__bad && editorRole(request, env, b0) === 'sub') {
          await kakaoSchema(env.KAKAO_DB);
          let snap = null; try { snap = await subSnapTake(env.KAKAO_DB, ksub, b0); } catch (e) { snap = null; }
          const res = await handleKakao(request, env, url, cors);
          if (res.status === 200 && snap) { try { await subLogWrite(env.KAKAO_DB, request, ksub, b0, snap); } catch (e) { /* 기록 실패해도 작업은 성공 */ } }
          return res;
        }
      }
      return await handleKakao(request, env, url, cors);
    }
    // ===== 현장메모 (순시 메모: 엑셀 표 서식 그대로 / 이미지) — 관리자 전용, 아래 handleMemo 참고 =====
    if (url.pathname.replace(/^\/+/, '').split('/')[0] === 'memo') {
      if (origin && allowed.length && !allowed.includes(origin)) return json({ error: 'origin_not_allowed' }, 403, cors);
      return await handleMemo(request, env, url, cors);
    }

    // Origin 차단 (허용목록이 설정된 경우)
    if (allowed.length && !allowed.includes(origin)) {
      return json({ error: 'origin_not_allowed' }, 403, cors);
    }

    // 공유 토큰 검사 (헤더 우선, 쿼리 fallback)
    const token = request.headers.get('X-App-Token') || url.searchParams.get('t') || '';
    if (env.SHARED_TOKEN && token !== env.SHARED_TOKEN) {
      return json({ error: 'invalid_token' }, 401, cors);
    }

    // ===== 공용 작업 공유 (Cloudflare KV) =====
    // GET  /tasks            → 공유된 모든 날짜의 작업 목록 반환 { updatedAt, dates:{ 'YYYY.MM.DD':[...] } }
    // GET  /tasks?date=...   → 특정 날짜만
    // POST /tasks            → 관리자만. body: { pass, date, tasks:[...] } 또는 { pass, all:{date:[...]} }
    //   헤더 X-Admin-Pass 또는 body.pass 로 ADMIN_PASS 검증
    const path0 = url.pathname.replace(/^\/+/, '').split('/')[0];
    if (path0 === 'tasks') {
      if (!env.TBM_KV) return json({ error: 'kv_not_bound' }, 500, cors);
      const KEY = 'shared_tasks_v1';

      if (request.method === 'GET') {
        const raw = await env.TBM_KV.get(KEY);
        const data = raw ? JSON.parse(raw) : { updatedAt: null, dates: {} };
        const date = url.searchParams.get('date');
        if (date) {
          return json({ updatedAt: data.updatedAt, date, tasks: (data.dates && data.dates[date]) || [] }, 200, cors);
        }
        return json(data, 200, cors);
      }

      if (request.method === 'POST') {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400, cors); }
        const pass = request.headers.get('X-Admin-Pass') || body.pass || '';
        if (!env.ADMIN_PASS || pass !== env.ADMIN_PASS) {
          return json({ error: 'admin_auth_failed' }, 401, cors);
        }
        // 기존 로드
        const raw = await env.TBM_KV.get(KEY);
        const data = raw ? JSON.parse(raw) : { updatedAt: null, dates: {} };
        if (!data.dates) data.dates = {};

        if (body.all && typeof body.all === 'object') {
          // 여러 날짜 한번에 교체 (올린 날짜만 갱신, 나머지 유지)
          for (const [d, arr] of Object.entries(body.all)) {
            if (Array.isArray(arr)) data.dates[d] = arr;
          }
        } else if (body.date && Array.isArray(body.tasks)) {
          data.dates[body.date] = body.tasks;
        } else if (body.clearDate) {
          delete data.dates[body.clearDate];
        } else {
          return json({ error: 'bad_payload' }, 400, cors);
        }
        data.updatedAt = new Date().toISOString();
        await env.TBM_KV.put(KEY, JSON.stringify(data));
        return json({ ok: true, updatedAt: data.updatedAt, dates: Object.keys(data.dates) }, 200, cors);
      }

      return json({ error: 'method_not_allowed' }, 405, cors);
    }

    // ===== AI 기반 작업표 파싱 (Anthropic Claude API) =====
    // POST /parse-ai  body: { text: "<붙여넣은 원본 텍스트>" }
    // 결정론적 파서(parsePaste, 앱 쪽)가 실패했을 때만 클라이언트가 호출하는 폴백.
    // 2026-08엔 Gemini 무료 API를 썼으나 Cloudflare Worker 발신 IP가 지역차단당해
    // 실사용 불가였음 → Anthropic API로 교체(지오차단 없음 확인됨). 응답은 클라이언트의
    // normalizeAiRows()가 필드 누락을 방어하므로 여기선 그대로 통과시킨다.
    if (path0 === 'parse-ai') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
      if (!env.ANTHROPIC_API_KEY) return json({ error: 'ai_not_configured' }, 500, cors);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400, cors); }
      const text = String(body.text || '').slice(0, 20000); // 과금 방지용 길이 상한
      if (!text.trim()) return json({ error: 'empty_text' }, 400, cors);

      const prompt = `아래는 건설현장 TBM(작업 전 안전미팅)용으로 붙여넣은 작업표입니다. 엑셀에서 복사한 표라 형식이 정형화되어 있지 않을 수 있습니다(열 순서가 다르거나, 표준 양식이 아니거나, 여러 표가 섞여 있을 수 있음). 표에 있는 각 작업 행을 정확히 추출해서, 다음 JSON 형식으로만 응답하세요(다른 텍스트나 설명, 마크다운 코드펜스 없이 JSON 객체만):

{"rows":[{
  "date": "작업 날짜, YYYY.MM.DD 형식. 없으면 빈 문자열",
  "contractor": "시공사(원청)명",
  "subcon": "하도사명",
  "headcount": "출력인원 숫자(문자열)",
  "vulnerable": "취약작업자 4종을 실적3회이하/65세이상/70세이상/입사6개월이하 순서로 슬래시 구분한 숫자. 예: 0/2/0/1. 정보 없으면 0/0/0/0",
  "task": "작업내용 전체 텍스트",
  "risks": ["밀폐공간","15m이내 활가스 배관","화재/폭발","철거/낙하","고소작업","중량물협착" 중 표에 체크·마킹된 것만, 배열로],
  "period": "작업기간",
  "manager": "현장책임자명(연락처 포함 가능)",
  "safety": "안전조치 내용 전체 텍스트"
}]}

원문에 없는 정보는 지어내지 말고 빈 문자열/빈 배열로 두세요. contractor와 task가 없는 행은 결과에서 제외하세요.

---
${text}
---`;

      try {
        const model = 'claude-haiku-4-5-20251001';
        const r = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: 8192,
            messages: [
              { role: 'user', content: prompt },
              { role: 'assistant', content: '{' }, // JSON 시작을 강제(프리필)해 형식 이탈 방지
            ],
          }),
        });
        const data = await r.json();
        if (!r.ok) return json({ error: 'anthropic_error', detail: data }, 502, cors);
        const continuation = data?.content?.[0]?.text;
        if (continuation === undefined) return json({ error: 'no_structured_output', detail: data }, 502, cors);
        const raw = '{' + continuation;
        let parsed;
        try { parsed = JSON.parse(raw); } catch (e) { return json({ error: 'bad_ai_json', raw }, 502, cors); }
        return json({ rows: parsed.rows || [] }, 200, cors);
      } catch (e) {
        return json({ error: 'ai_request_failed', message: String(e) }, 502, cors);
      }
    }

    // 경로 → 피드
    const feedId = url.pathname.replace(/^\/+/, '').split('/')[0];
    const feed = FEED_MAP[feedId];
    if (!feed) return json({ error: 'unknown_feed', feedId }, 404, cors);

    // 파라미터 조립: 화이트리스트로 받은 것만 + 고정값 + 키(주입)
    const params = new URLSearchParams();
    params.set('serviceKey', env.DATA_GO_KR_KEY || '');
    for (const [k, v] of Object.entries(feed.fixed)) params.set(k, v);
    for (const k of feed.allow) {
      const v = url.searchParams.get(k);
      if (v !== null) params.set(k, v);
    }

    const target = feed.url + '?' + params.toString();
    try {
      const upstream = await fetch(target, { cf: { cacheTtl: 0 } });
      const body = await upstream.text();
      return new Response(body, {
        status: upstream.status,
        headers: { ...cors, 'Content-Type': upstream.headers.get('Content-Type') || 'application/json' },
      });
    } catch (e) {
      return json({ error: 'upstream_failed', message: String(e) }, 502, cors);
    }
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

/* =====================================================================
 * 현장톡 — 카카오톡 알림 자동수집 + 대화 내보내기 업로드 + AI 이벤트 추출
 * =====================================================================
 * 저장소: Cloudflare D1 (바인딩명 KAKAO_DB). KV는 무료 쓰기 한도(1,000회/일)가
 *   단톡방 메시지량에 부족해서 D1(100,000행/일)을 쓴다. 테이블은 첫 호출 때 자동 생성.
 * 인증(v2.9.0~): 앱 공유 토큰(X-App-Token / 필드 t) 또는 ADMIN_PASS(X-Admin-Pass / 필드 k) 중 하나.
 *   사용자 결정(2026-11-18)으로 앱에서는 암호 없이 사용 — 공유 토큰은 앱 코드에 공개돼 있어 실질 보호는 약함.
 *
 *   POST /kakao/ingest     폰 알림 1건. 필드: title, text, subtext(선택), app(선택)
 *                          (form-urlencoded / JSON / 쿼리 모두 허용 — MacroDroid용)
 *   POST /kakao/import     내보내기 파일에서 파싱한 메시지 묶음 {room, messages:[{ts,sender,text}]}
 *   GET  /kakao/days       메시지가 있는 날짜 목록(최근 60일)
 *   GET  /kakao/summary?day=YYYY-MM-DD   그날 분석결과 + 이벤트 + 이전 미결
 *   GET  /kakao/messages?day=&room=      원문 보기
 *   GET  /kakao/rooms      방 목록(추적 여부·건수) / POST {room, tracked}
 *   POST /kakao/analyze    {day}  추적 중인 방의 그날 대화를 Claude로 분석해 이벤트 저장
 *   POST /kakao/event      {id, status:'open'|'done'}  체크 토글
 *   GET  /kakao/works?from=&to=   작업 기록(작업명·시작·종료·상태·특징·인원·장비) 기간 조회
 *   POST /kakao/work       {id, status?, end_at?}  작업 기록 수동 수정(재분석해도 보존)
 *   POST /kakao/star       {type:'work'|'event', id, starred}  ★주요 표시(재분석해도 보존)
 *   GET  /kakao/starred?from=&to=  ★표시한 작업·이벤트를 날짜순으로 (주요 이벤트 시트)
 *   GET  /kakao/raw        최근 수신 원본 30건(파싱 확인용, 본문은 앞 40자만 보관)
 *
 * 개인정보: 추적(tracked)으로 켠 방의 메시지만 본문을 저장한다. 처음 보는 방은
 *   방 이름·건수만 기록되고, 앱에서 '추적'을 켠 이후부터 저장된다.
 */
// 현장톡·순시메모 접근: 앱 공유 토큰 또는 관리자 암호 중 하나면 통과
function kakaoMemoAuthOk(request, env, body) {
  const pass = request.headers.get('X-Admin-Pass') || body.k || '';
  const tok = request.headers.get('X-App-Token') || body.t || '';
  if (env.ADMIN_PASS && pass === env.ADMIN_PASS) return true;
  return !env.SHARED_TOKEN || tok === env.SHARED_TOKEN;
}

// v3.0.0: 관리자(편집자) 확인 — 일일작업 올리기·삭제·AI 분석, 공정표·실적 수정은 관리자만.
// 암호 값은 Worker 비밀값 EDITOR_PASS(없으면 ADMIN_PASS)에만 있다. 앱은 X-Editor-Pass 헤더로 보냄.
// v3.9.0: 관리자(owner) = EDITOR_PASS/ADMIN_PASS — 모든 권한 · 부관리자(sub) = SUB_PASS — 공정·공정표·일일작업·회의결과·안전 쓰기만(활동 기록됨)
function editorRole(request, env, body) {
  const p = request.headers.get('X-Editor-Pass') || (body && body.ep) || '';
  if (!p) return null;
  if ((!!env.EDITOR_PASS && p === env.EDITOR_PASS) || (!!env.ADMIN_PASS && p === env.ADMIN_PASS)) return 'owner';
  if (!!env.SUB_PASS && p === env.SUB_PASS) return 'sub';
  return null;
}
function editorOk(request, env, body) { return !!editorRole(request, env, body); }

/* ---- v3.9.0 부관리자 활동 기록: 고치기 직전 행을 통째로 저장 → 복원은 그 행을 되돌려 씀(없던 행이면 지움) ---- */
const SNAP_K = { day: b => String(b.day || '') };
const SNAP_DEF = {
  'sched': { t: 'sched_doc', k: [['key', () => 'plan']] },
  'sched-actual': { t: 'sched_actual', k: [['id', b => String(b.id || '')]] },
  'sched-actual-undo': { t: 'sched_actual', k: [['id', b => String(b.id || '')]] },
  'daily': { t: 'daily_work', k: [['day', SNAP_K.day]] },
  'daily-delete': { t: 'daily_work', k: [['day', SNAP_K.day]] },
  'daily-edit': { t: 'daily_work', k: [['day', SNAP_K.day]] },
  'daily-undo': { t: 'daily_work', k: [['day', SNAP_K.day]] },
  'manpower': { t: 'manpower_co', k: [['day', SNAP_K.day], ['shift', b => String(b.shift || '')], ['co', b => String(b.co || 'P-E&C')]] },
  'manpower-delete': { t: 'manpower_co', k: [['day', SNAP_K.day], ['shift', b => String(b.shift || '')], ['co', b => String(b.co || 'P-E&C')]] },
  'meeting': { t: 'meeting', k: [['day', SNAP_K.day], ['kind', b => String(b.kind || '')]] },
  'meeting-delete': { t: 'meeting', k: [['day', SNAP_K.day], ['kind', b => String(b.kind || '')]] },
  'progress-img': { t: 'progress_img', k: [['day', SNAP_K.day]] },
  'progress-img-delete': { t: 'progress_img', k: [['day', SNAP_K.day]] },
  'progress-map': { t: 'progress_map', k: [['day', SNAP_K.day]] },
  'progress-map-delete': { t: 'progress_map', k: [['day', SNAP_K.day]] },
  'report': { t: 'site_daily', k: [['day', SNAP_K.day]] },
  'report-delete': { t: 'site_daily', k: [['day', SNAP_K.day]] },
  'daily-mark': { t: 'daily_mark', k: [['day', SNAP_K.day], ['k', b => String(b.k || '').slice(0, 80)]] },
};
const snapWhere = keys => keys.map(([c]) => c + '=?').join(' AND ');
// 행 내용 지문(SHA-256) — 고친 뒤 상태와 지금 상태가 같은지(그 뒤 또 바뀌었는지) 비교. 시간은 분 단위라 못 씀
async function rowSig(row) {
  if (!row) return null;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(row)));
  return 'h:' + [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function subSnapTake(db, route, body) {
  const d = SNAP_DEF[route]; const keys = d.k.map(([c, f]) => [c, f(body)]);
  const row = await db.prepare(`SELECT * FROM ${d.t} WHERE ${snapWhere(keys)}`).bind(...keys.map(x => x[1])).first();
  return { keys, row: row || null };
}
async function subLogWrite(db, request, route, body, snap) {
  const d = SNAP_DEF[route], now = kstNow();
  const after = await db.prepare(`SELECT * FROM ${d.t} WHERE ${snapWhere(snap.keys)}`).bind(...snap.keys.map(x => x[1])).first();
  let who = request.headers.get('X-Editor-Name') || ''; try { who = decodeURIComponent(who); } catch (e) { /* 그대로 */ }
  who = who.replace(/[<>]/g, '').trim().slice(0, 20) || '부관리자';
  let before = JSON.stringify(snap.row); if (before.length > 1500000) before = '__big__'; // 너무 큰 원본(이미지 등)은 복원 대신 일일작업 되돌리기 사용
  const summary = await subSummary(db, route, body, snap.row);
  await db.prepare(`INSERT INTO sub_log(at,day,who,route,keyj,summary,before,after_at) VALUES(?,?,?,?,?,?,?,?)`)
    .bind(now.ts, now.day, who, route, JSON.stringify(snap.keys), summary.slice(0, 600), before, await rowSig(after)).run(); // after_at 칸 = 고친 뒤 행 지문
  await db.prepare(`DELETE FROM sub_log WHERE id NOT IN (SELECT id FROM sub_log ORDER BY id DESC LIMIT 3000)`).run();
}
async function subSummary(db, route, b, prev) {
  const K = { safety: '일일안전회의', cp: 'C.P회의', etc1: '기타회의', etc2: '기타회의', etc3: '기타회의', etc4: '기타회의', etc5: '기타회의', etc6: '기타회의', etc7: '기타회의', etc8: '기타회의', etc9: '기타회의' };
  const act = async id => { try { const doc = await db.prepare(`SELECT json FROM sched_doc WHERE key='plan'`).first(); const a = doc && (JSON.parse(doc.json).acts || []).find(x => x.id === id); return a ? a.name : ''; } catch (e) { return ''; } };
  const list = (a, n = 3) => a.slice(0, n).join(', ') + (a.length > n ? ` 외 ${a.length - n}` : '');
  switch (route) {
    case 'sched': {
      const o = prev ? (JSON.parse(prev.json).acts || []) : [], nw = (b.plan && b.plan.acts) || [];
      const om = Object.fromEntries(o.map(a => [a.id, a])), nm = Object.fromEntries(nw.map(a => [a.id, a]));
      const sig = a => JSON.stringify([a.name, a.dur, a.phase, a.cls, a.preds || [], a.fix || null]);
      const add = nw.filter(a => !om[a.id]).map(a => a.name), del = o.filter(a => !nm[a.id]).map(a => a.name), chg = nw.filter(a => om[a.id] && sig(om[a.id]) !== sig(a)).map(a => a.name);
      const parts = [add.length ? `추가 ${list(add)}` : '', chg.length ? `수정 ${list(chg)}` : '', del.length ? `삭제 ${list(del)}` : ''].filter(Boolean);
      return '공정표 — ' + (parts.join(' · ') || '설정·기타 변경');
    }
    case 'sched-actual': {
      const nm = await act(b.id); const clear = !b.s && !b.f && (b.pct == null || b.pct === '') && !b.note;
      return `실적 ${b.id} ${nm} — ` + (clear ? '실적 지움' : [b.s ? `착수 ${b.s}` : '', b.f ? `완료 ${b.f}` : '', b.pct != null && b.pct !== '' ? `진도 ${b.pct}%` : '', b.note ? `메모 ${String(b.note).slice(0, 30)}` : ''].filter(Boolean).join(' · '));
    }
    case 'sched-actual-undo': return `실적 되돌리기 ${b.id} ${await act(b.id)}`;
    case 'daily': return `일일작업 ${b.day} ${prev ? '교체' : '올림'}`;
    case 'daily-delete': return `일일작업 ${b.day} 삭제`;
    case 'daily-edit': return `일일작업 ${b.day} 분석 내용 수정`;
    case 'daily-undo': return `일일작업 ${b.day} 되돌리기`;
    case 'manpower': return `출력인원 ${b.day} ${b.shift} ${b.co || 'P-E&C'} ${prev ? '교체' : '저장'}`;
    case 'manpower-delete': return `출력인원 ${b.day} ${b.shift} ${b.co || 'P-E&C'} 삭제`;
    case 'meeting': {
      const p = [b.raw != null ? `회의록 ${prev && prev.raw ? '교체' : '올림'}` : '', b.actions != null ? `액션·미결 ${Array.isArray(b.actions) ? b.actions.length + '건' : ''}` : '', b.marks != null ? '형광펜' : ''].filter(Boolean);
      return `${K[b.kind] || b.kind} ${b.day} — ${p.join(' · ')}`;
    }
    case 'meeting-delete': return `${K[b.kind] || b.kind} ${b.day} 삭제`;
    case 'progress-map': return `모식도 ${b.day} ${prev ? '수정' : '저장'}${b.data && b.data.note ? ` — ${String(b.data.note).slice(0, 40)}` : ''}`;
    case 'progress-map-delete': return `모식도 ${b.day} 삭제`;
    case 'progress-img': return `진행률 그림 ${b.day} ${prev ? '교체' : '올림'}`;
    case 'progress-img-delete': return `진행률 그림 ${b.day} 삭제`;
    case 'report': return `일일 현황 ${b.day} ${prev ? '교체' : '저장'}`;
    case 'report-delete': return `일일 현황 ${b.day} 삭제`;
    case 'daily-mark': return `일일작업 ${b.day} 형광펜 ${b.c ? '표시' : '지움'} — ${String(b.t || '').slice(0, 50)}`;
  }
  return route;
}
// 부관리자 알람 기본값(관리자가 아직 저장 안 했을 때) — 사용자 요청 2026-11-22
const SUB_ALERTS_DEFAULT = [
  { id: 'a1', time: '06:00', kind: 'quote', text: '', on: true },
  { id: 'a2', time: '08:00', kind: 'text', text: '출력인원 탭에 카카오톡 출력인원을 붙여 주세요.', on: true },
  { id: 'a3', time: '14:00', kind: 'text', text: 'C.P 회의 회의록을 올려 주세요.', on: true },
  { id: 'a4', time: '18:00', kind: 'text', text: '모식도를 업데이트 해주세요.', on: true },
];

let KAKAO_SCHEMA_READY = false;
async function kakaoSchema(db) {
  if (KAKAO_SCHEMA_READY) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS kakao_rooms (room TEXT PRIMARY KEY, tracked INTEGER NOT NULL DEFAULT 0, seen_count INTEGER NOT NULL DEFAULT 0, first_seen TEXT, last_seen TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS kakao_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, ts TEXT NOT NULL, day TEXT NOT NULL, src TEXT NOT NULL, UNIQUE(room, sender, ts, text))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_kakao_msgs_day ON kakao_msgs(day, room)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS kakao_events (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, room TEXT, kind TEXT, title TEXT, detail TEXT, who TEXT, at TEXT, status TEXT NOT NULL DEFAULT 'open', manual INTEGER NOT NULL DEFAULT 0, note TEXT, updated_at TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_kakao_events_day ON kakao_events(day)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS kakao_analysis (day TEXT PRIMARY KEY, summary TEXT, msg_count INTEGER, truncated INTEGER, model TEXT, analyzed_at TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS kakao_works (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, room TEXT, wkey TEXT, title TEXT, place TEXT, company TEXT, start_at TEXT, end_at TEXT, status TEXT, features TEXT, people TEXT, equipment TEXT, manual INTEGER NOT NULL DEFAULT 0, note TEXT, updated_at TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_kakao_works_day ON kakao_works(day)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS kakao_raw (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, title TEXT, subtext TEXT, text40 TEXT, room TEXT, sender TEXT, stored INTEGER)`),
    // v2.10.0: 일일 작업현황 공지(진도율·출력인원·장비) — 날짜당 1건
    db.prepare(`CREATE TABLE IF NOT EXISTS site_daily (day TEXT PRIMARY KEY, data TEXT NOT NULL, raw TEXT, src TEXT, updated_at TEXT)`),
    // v2.12.0: 순회 체크 — 📌 고른 항목 + 상태·메모·사진
    db.prepare(`CREATE TABLE IF NOT EXISTS patrol_items (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, src TEXT NOT NULL, ref TEXT NOT NULL, title TEXT, sub TEXT, memo TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', created_at TEXT, updated_at TEXT, UNIQUE(day, src, ref))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS patrol_photos (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, data TEXT NOT NULL, created_at TEXT)`),
    // v3.0.0: 공정관리 — 공정표(문서 1개, rev 잠금) · 공정별 실적 · 일일작업(엑셀/이미지 원본 + 분석 결과)
    db.prepare(`CREATE TABLE IF NOT EXISTS sched_doc (key TEXT PRIMARY KEY, json TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sched_actual (id TEXT PRIMARY KEY, s TEXT, f TEXT, pct REAL, note TEXT, updated_at TEXT)`),
    // v3.2.0: 실적을 바꾸기 직전 상태(되돌리기용). existed=0이면 '실적 없음' 상태였음
    db.prepare(`CREATE TABLE IF NOT EXISTS sched_actual_hist (hid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, existed INTEGER NOT NULL, s TEXT, f TEXT, pct REAL, note TEXT, updated_at TEXT, saved_at TEXT, what TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS daily_work (day TEXT PRIMARY KEY, kind TEXT, payload TEXT, analysis TEXT, updated_at TEXT)`),
    // v3.1.0: 일일작업 되돌리기용 이전 판(교체·수정·삭제 직전 상태) · 일일 출력인원(정규/연장/철야)
    db.prepare(`CREATE TABLE IF NOT EXISTS daily_work_hist (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, kind TEXT, payload TEXT, analysis TEXT, updated_at TEXT, reason TEXT, saved_at TEXT)`),
    // v3.3.0: 고로 진행률 그림(PPT 캡처) — 날짜당 1장, 추이 재생용
    db.prepare(`CREATE TABLE IF NOT EXISTS progress_img (day TEXT PRIMARY KEY, data TEXT NOT NULL, note TEXT, w INTEGER, h INTEGER, updated_at TEXT)`),
    // v3.4.0: 고로 모식도 부위별 상태 — 날짜당 1건 {states:{부위:상태}, note}
    db.prepare(`CREATE TABLE IF NOT EXISTS progress_map (day TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS manpower (day TEXT NOT NULL, shift TEXT NOT NULL, data TEXT NOT NULL, raw TEXT, updated_at TEXT, PRIMARY KEY(day, shift))`),
    // v3.5.0: 출력인원을 메인 시공사(P-E&C·플랜텍·P-DX)별로 — 날짜·근무조·시공사당 1건
    // v3.7.0: 회의결과 — 날짜·회의(safety=일일안전회의, cp=C.P회의)당 1건, 회의록 원문 + 액션 체크 목록(JSON)
    db.prepare(`CREATE TABLE IF NOT EXISTS meeting (day TEXT NOT NULL, kind TEXT NOT NULL, raw TEXT, actions TEXT, updated_at TEXT, PRIMARY KEY(day, kind))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS manpower_co (day TEXT NOT NULL, shift TEXT NOT NULL, co TEXT NOT NULL, data TEXT NOT NULL, raw TEXT, updated_at TEXT, PRIMARY KEY(day, shift, co))`),
    // v3.9.0: 부관리자 활동 기록(고치기 직전 행 before, 고친 뒤 updated_at) · 앱 설정(부관리자 알람 등)
    db.prepare(`CREATE TABLE IF NOT EXISTS sub_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, day TEXT, who TEXT, route TEXT, keyj TEXT, summary TEXT, before TEXT, after_at TEXT, restored_at TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_sub_log_day ON sub_log(day)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT)`),
    // v3.17.0: Lessons Learned(교훈 등록부) — 날짜당 1건, 바꾸기 전 본은 lessons_hist(날짜당 최근 10개)
    db.prepare(`CREATE TABLE IF NOT EXISTS lessons (day TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS lessons_hist (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, json TEXT, updated_at TEXT, saved_at TEXT)`),
    // v3.10.0: 일일작업 주요 작업 형광펜 — 날짜·작업키당 1건(c=y|g|p)
    db.prepare(`CREATE TABLE IF NOT EXISTS daily_mark (day TEXT NOT NULL, k TEXT NOT NULL, c TEXT NOT NULL, t TEXT, updated_at TEXT, PRIMARY KEY(day, k))`),
  ]);
  // v3.5.0: 예전 manpower(시공사 구분 없음) → manpower_co 로 옮김(시공사는 내용으로 추정)
  try {
    const old = await db.prepare(`SELECT day, shift, data, raw, updated_at FROM manpower`).all();
    if (old.results.length) {
      const st = old.results.map(x => db.prepare(`INSERT OR IGNORE INTO manpower_co(day,shift,co,data,raw,updated_at) VALUES(?,?,?,?,?,?)`).bind(x.day, x.shift, mpCoGuess(x.data + '\n' + (x.raw || '')), x.data, x.raw, x.updated_at));
      st.push(db.prepare(`DELETE FROM manpower`));
      await db.batch(st);
    }
  } catch (e) { /* 다음 기동 때 다시 시도 */ }
  // v2.5.0: ★주요 표시 컬럼 (이미 있으면 에러 → 무시)
  // v3.8.0: 회의록 형광펜 [{t,n,c}]
  try { await db.prepare(`ALTER TABLE meeting ADD COLUMN marks TEXT`).run(); } catch (e) { /* 이미 있음 */ }
  try { await db.prepare(`ALTER TABLE meeting ADD COLUMN title TEXT`).run(); } catch (e) { /* 이미 있음 — v3.15.0 기타회의 회의명 */ }
  // v3.16.0: 전체 공정(시공사 SD 공정표 전체 작업 + 주간 진도선) — key=plan|prog, 바꿀 때마다 이전본을 master_hist에 남김(키당 최근 20개)
  try { await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS master_doc (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS master_hist (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT, saved_at TEXT)`),
  ]); } catch (e) { /* 이미 있음 */ }
  for (const t of ['kakao_works', 'kakao_events']) {
    try { await db.prepare(`ALTER TABLE ${t} ADD COLUMN starred INTEGER NOT NULL DEFAULT 0`).run(); } catch (e) { /* 이미 있음 */ }
  }
  KAKAO_SCHEMA_READY = true;
}

// 출력인원 메인 시공사 이름 → 표준 코드
const MP_COS = ['P-E&C', '플랜텍', 'P-DX'];
function mpCoGuess(t) {
  t = String(t || '');
  if (/플랜텍|plantec/i.test(t)) return '플랜텍';
  if (/P-?\s*DX|포스코\s*(DX|디엑스)|디엑스/i.test(t)) return 'P-DX';
  return 'P-E&C';
}

// 한국시간(KST, UTC+9) 기준 'YYYY-MM-DD HH:MM'
function kstNow() {
  const s = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
  return { ts: s.slice(0, 10) + ' ' + s.slice(11, 16), day: s.slice(0, 10) };
}
function addMinutes(ts, m) {
  const d = new Date(ts.replace(' ', 'T') + ':00Z');
  return new Date(d.getTime() + m * 60000).toISOString().slice(0, 16).replace('T', ' ');
}

// 카카오톡 알림 → {room, sender, text}. 기종/버전마다 필드 구성이 달라 방어적으로 해석한다.
//   1:1     title=보낸사람, text=메시지
//   단톡    title=보낸사람, subtext=방이름   또는  title=방이름, text="보낸사람 : 메시지"
function parseKakaoNotification(title, text, subtext) {
  title = String(title || '').trim();
  text = String(text || '').trim();
  subtext = String(subtext || '').trim();
  if (!title || !text) return null;
  // 요약/시스템성 알림은 버린다 (예: "새 메시지 3개", "3개의 안 읽은 메시지")
  if (/^(새\s*메시지\s*\d+개|\d+개의\s*(새로운\s*|안\s*읽은\s*)?메시지)/.test(text)) return null;
  if (subtext && !/^\d+$/.test(subtext)) return { room: subtext, sender: title, text };
  const m = text.match(/^([^:\n]{1,20}?)\s?:\s([\s\S]+)$/);
  if (m && !/^\d/.test(m[1])) return { room: title, sender: m[1].trim(), text: m[2].trim() };
  return { room: title, sender: title, text };
}

async function readKakaoBody(request, url) {
  const out = Object.fromEntries(url.searchParams.entries());
  if (request.method !== 'POST') return out;
  const ct = request.headers.get('Content-Type') || '';
  try {
    if (ct.includes('application/json')) Object.assign(out, await request.json());
    else if (ct.includes('form')) {
      const fd = await request.formData();
      for (const [k, v] of fd.entries()) out[k] = String(v);
    } else {
      const t = await request.text();
      if (t.trim().startsWith('{')) Object.assign(out, JSON.parse(t));
      else Object.assign(out, Object.fromEntries(new URLSearchParams(t).entries()));
    }
  } catch (e) { out.__bad = String(e); }
  return out;
}

async function handleKakao(request, env, url, cors) {
  const sub = url.pathname.replace(/^\/+/, '').split('/')[1] || '';
  const body = await readKakaoBody(request, url);
  if (body.__bad) return json({ error: 'bad_body', message: body.__bad }, 400, cors);
  // 2026-11-18 사용자 결정: 앱에서는 관리자 암호 없이 사용. 앱에 내장된 공유 토큰(X-App-Token)만 확인해
  // 주소만 아는 자동 수집기 접근을 막는다(진짜 비밀은 아님 — HANDOFF 12장 참고). 폰 MacroDroid는 기존처럼 관리자 암호도 허용.
  if (!kakaoMemoAuthOk(request, env, body)) return json({ error: 'auth_failed' }, 401, cors);
  if (!env.KAKAO_DB) return json({ error: 'kakao_db_not_bound' }, 500, cors);
  const db = env.KAKAO_DB;
  await kakaoSchema(db);
  const now = kstNow();

  // ---- 폰 알림 수신 ----
  if (sub === 'ingest') {
    const p = parseKakaoNotification(body.title, body.text, body.subtext);
    if (!p) return json({ ok: true, skipped: 'empty_or_summary' }, 200, cors);
    const roomRow = await db.prepare(`SELECT tracked FROM kakao_rooms WHERE room=?`).bind(p.room).first();
    const tracked = roomRow ? roomRow.tracked === 1 : false;
    const stmts = [
      db.prepare(`INSERT INTO kakao_rooms(room, tracked, seen_count, first_seen, last_seen) VALUES(?,0,1,?,?)
                  ON CONFLICT(room) DO UPDATE SET seen_count=seen_count+1, last_seen=excluded.last_seen`).bind(p.room, now.ts, now.ts),
      db.prepare(`INSERT INTO kakao_raw(at,title,subtext,text40,room,sender,stored) VALUES(?,?,?,?,?,?,?)`)
        .bind(now.ts, String(body.title || '').slice(0, 60), String(body.subtext || '').slice(0, 60), String(body.text || '').slice(0, 40), p.room, p.sender, tracked ? 1 : 0),
      db.prepare(`DELETE FROM kakao_raw WHERE id <= (SELECT MAX(id) - 30 FROM kakao_raw)`),
    ];
    if (tracked) {
      stmts.push(db.prepare(`INSERT OR IGNORE INTO kakao_msgs(room,sender,text,ts,day,src) VALUES(?,?,?,?,?,'noti')`)
        .bind(p.room, p.sender, p.text.slice(0, 4000), now.ts, now.day));
    }
    await db.batch(stmts);
    return json({ ok: true, room: p.room, sender: p.sender, stored: tracked }, 200, cors);
  }

  // ---- 내보내기 파일 업로드 (앱에서 파싱해 400건씩 보냄) ----
  if (sub === 'import') {
    const room = String(body.room || '').trim();
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    if (!room || !msgs.length) return json({ error: 'bad_payload' }, 400, cors);
    if (msgs.length > 500) return json({ error: 'too_many', max: 500 }, 400, cors);
    const stmts = [
      db.prepare(`INSERT INTO kakao_rooms(room, tracked, seen_count, first_seen, last_seen) VALUES(?,1,0,?,?)
                  ON CONFLICT(room) DO UPDATE SET tracked=1`).bind(room, now.ts, now.ts),
    ];
    let valid = 0;
    for (const m of msgs) {
      const ts = String(m.ts || '');
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(ts) || !m.sender || !m.text) continue;
      valid++;
      // 알림으로 이미 들어온 같은 메시지(수신 시각이 1~2분 다를 수 있음)는 건너뛴다
      stmts.push(db.prepare(`INSERT OR IGNORE INTO kakao_msgs(room,sender,text,ts,day,src)
        SELECT ?,?,?,?,?,'export' WHERE NOT EXISTS (
          SELECT 1 FROM kakao_msgs WHERE room=? AND sender=? AND text=? AND ts BETWEEN ? AND ?)`)
        .bind(room, String(m.sender).slice(0, 60), String(m.text).slice(0, 4000), ts, ts.slice(0, 10),
              room, String(m.sender).slice(0, 60), String(m.text).slice(0, 4000), addMinutes(ts, -3), addMinutes(ts, 3)));
    }
    const res = await db.batch(stmts);
    const inserted = res.slice(1).reduce((a, r) => a + ((r.meta && r.meta.changes) || 0), 0);
    return json({ ok: true, room, received: msgs.length, valid, inserted, duplicates: valid - inserted }, 200, cors);
  }

  if (sub === 'days') {
    const r = await db.prepare(`SELECT day, COUNT(*) AS n FROM kakao_msgs GROUP BY day ORDER BY day DESC LIMIT 60`).all();
    const a = await db.prepare(`SELECT day, analyzed_at FROM kakao_analysis ORDER BY day DESC LIMIT 60`).all();
    return json({ today: now.day, days: r.results, analyzed: a.results }, 200, cors);
  }

  if (sub === 'rooms') {
    if (request.method === 'POST') {
      const room = String(body.room || '').trim();
      if (!room) return json({ error: 'bad_payload' }, 400, cors);
      const tracked = body.tracked === true || body.tracked === 'true' || body.tracked === 1 || body.tracked === '1' ? 1 : 0;
      await db.prepare(`INSERT INTO kakao_rooms(room, tracked, seen_count, first_seen, last_seen) VALUES(?,?,0,?,?)
                        ON CONFLICT(room) DO UPDATE SET tracked=excluded.tracked`).bind(room, tracked, now.ts, now.ts).run();
    }
    const r = await db.prepare(`SELECT r.room, r.tracked, r.seen_count, r.last_seen,
        (SELECT COUNT(*) FROM kakao_msgs m WHERE m.room=r.room) AS stored
      FROM kakao_rooms r ORDER BY r.tracked DESC, r.last_seen DESC`).all();
    return json({ rooms: r.results }, 200, cors);
  }

  if (sub === 'messages') {
    const day = String(body.day || now.day);
    const room = body.room ? String(body.room) : null;
    const q = room
      ? db.prepare(`SELECT id, room, sender, text, ts, src FROM kakao_msgs WHERE day=? AND room=? ORDER BY ts, id LIMIT 2000`).bind(day, room)
      : db.prepare(`SELECT id, room, sender, text, ts, src FROM kakao_msgs WHERE day=? ORDER BY ts, id LIMIT 2000`).bind(day);
    return json({ day, messages: (await q.all()).results }, 200, cors);
  }

  if (sub === 'raw') {
    const r = await db.prepare(`SELECT * FROM kakao_raw ORDER BY id DESC LIMIT 30`).all();
    return json({ raw: r.results }, 200, cors);
  }

  if (sub === 'summary') {
    const day = String(body.day || now.day);
    const [an, ev, prev, cnt, wk] = await db.batch([
      db.prepare(`SELECT * FROM kakao_analysis WHERE day=?`).bind(day),
      db.prepare(`SELECT * FROM kakao_events WHERE day=? ORDER BY at, id`).bind(day),
      db.prepare(`SELECT * FROM kakao_events WHERE day<? AND day>=date(?, '-30 day') AND status='open' AND kind IN ('지시','이슈','일정','안전','자재·장비') ORDER BY day DESC, at LIMIT 100`).bind(day, day),
      db.prepare(`SELECT room, COUNT(*) AS n FROM kakao_msgs WHERE day=? GROUP BY room ORDER BY n DESC`).bind(day),
      db.prepare(`SELECT * FROM kakao_works WHERE day=? ORDER BY CASE WHEN start_at='' THEN '99' ELSE start_at END, id`).bind(day),
    ]);
    return json({ day, analysis: an.results[0] || null, events: ev.results, openPrev: prev.results, msgCounts: cnt.results, works: wk.results }, 200, cors);
  }

  // ---- 일일 작업현황 (카톡 공지: 진도율·출력인원·장비). 앱이 파싱해 보냄. 날짜당 1건, 다시 올리면 덮어씀 ----
  if (sub === 'report') {
    if (request.method === 'POST') {
      const day = String(body.day || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !body.data || typeof body.data !== 'object') return json({ error: 'bad_payload' }, 400, cors);
      const data = JSON.stringify(body.data);
      if (data.length > 300000) return json({ error: 'too_large' }, 400, cors);
      const prev = await db.prepare(`SELECT day FROM site_daily WHERE day=?`).bind(day).first();
      await db.prepare(`INSERT INTO site_daily(day,data,raw,src,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(day) DO UPDATE SET data=excluded.data, raw=excluded.raw, src=excluded.src, updated_at=excluded.updated_at`)
        .bind(day, data, String(body.raw || '').slice(0, 30000), String(body.src || 'paste').slice(0, 20), now.ts).run();
      return json({ ok: true, day, replaced: !!prev }, 200, cors);
    }
    const r = await db.prepare(`SELECT * FROM site_daily WHERE day=?`).bind(String(body.day || '')).first();
    return json({ report: r ? { ...r, data: JSON.parse(r.data) } : null }, 200, cors);
  }
  if (sub === 'reports') {
    const from = String(body.from || '2000-01-01'), to = String(body.to || '2999-12-31');
    const r = await db.prepare(`SELECT day, data, updated_at FROM site_daily WHERE day BETWEEN ? AND ? ORDER BY day DESC LIMIT 400`).bind(from, to).all();
    return json({ reports: r.results.map(x => ({ day: x.day, updated_at: x.updated_at, data: JSON.parse(x.data) })) }, 200, cors);
  }
  if (sub === 'report-delete') {
    if (request.method !== 'POST') return json({ error: 'post_only' }, 405, cors);
    const r = await db.prepare(`DELETE FROM site_daily WHERE day=?`).bind(String(body.day || '')).run();
    return json({ ok: true, deleted: (r.meta && r.meta.changes) || 0 }, 200, cors);
  }

  // 작업 기록 기간 조회 (CSV 내보내기용) GET /kakao/works?from=YYYY-MM-DD&to=YYYY-MM-DD
  if (sub === 'works') {
    const from = String(body.from || '2000-01-01'), to = String(body.to || '2999-12-31');
    const r = await db.prepare(`SELECT * FROM kakao_works WHERE day BETWEEN ? AND ? ORDER BY day, start_at, id`).bind(from, to).all();
    return json({ works: r.results }, 200, cors);
  }

  if (sub === 'event') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const id = parseInt(body.id, 10);
    const status = body.status === 'done' ? 'done' : 'open';
    if (!id) return json({ error: 'bad_payload' }, 400, cors);
    await db.prepare(`UPDATE kakao_events SET status=?, manual=1, updated_at=? WHERE id=?`).bind(status, now.ts, id).run();
    return json({ ok: true, id, status }, 200, cors);
  }

  // ---- 순회 체크: 📌 고른 항목(작업·현장톡 작업·이벤트·직접 추가)에 상태·메모·사진 ----
  // ---- 관리자 로그인 확인 ----
  if (sub === 'editor-check') {
    const role = editorRole(request, env, body);
    if (!role) await new Promise(r => setTimeout(r, 1200)); // 무작위 대입을 느리게
    return json({ ok: !!role, role }, role ? 200 : 401, cors);
  }
  // 쓰기는 관리자·부관리자만 (읽기는 누구나)
  const EDITOR_ONLY = { 'sched': 'POST', 'sched-actual': 'POST', 'daily': 'POST', 'daily-delete': 'POST', 'daily-ai': 'POST', 'daily-edit': 'POST', 'daily-undo': 'POST', 'sched-actual-undo': 'POST', 'manpower': 'POST', 'manpower-delete': 'POST', 'progress-img': 'POST', 'progress-img-delete': 'POST', 'progress-map': 'POST', 'progress-map-delete': 'POST', 'meeting': 'POST', 'meeting-delete': 'POST', 'daily-mark': 'POST' };
  if (EDITOR_ONLY[sub] && request.method === 'POST' && !editorOk(request, env, body)) {
    if (request.headers.get('X-Editor-Pass')) await new Promise(r => setTimeout(r, 1200)); // 틀린 암호로 두드리기 느리게
    return json({ error: 'editor_required' }, 403, cors);
  }
  // ---- v3.9.0: 부관리자 알람(GET 관리자·부관리자 / POST 관리자만) · 활동 기록·복원(관리자만) ----
  if (sub === 'alerts') {
    const role = editorRole(request, env, body);
    if (!role) return json({ error: 'editor_required' }, 403, cors);
    if (request.method === 'POST') {
      if (role !== 'owner') return json({ error: 'owner_required' }, 403, cors);
      const list = (Array.isArray(body.list) ? body.list : []).slice(0, 30).map((x, i) => ({
        id: String(x.id || ('a' + Date.now().toString(36) + i)).slice(0, 24), time: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(x.time || '')) ? String(x.time) : '08:00',
        kind: x.kind === 'quote' ? 'quote' : 'text', text: String(x.text || '').slice(0, 300), on: x.on !== false,
      })).filter(x => x.kind === 'quote' || x.text.trim());
      await db.prepare(`INSERT INTO app_kv(key,json,updated_at) VALUES('sub_alerts',?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at`).bind(JSON.stringify(list), now.ts).run();
      return json({ ok: true, list }, 200, cors);
    }
    const r = await db.prepare(`SELECT json, updated_at FROM app_kv WHERE key='sub_alerts'`).first();
    return json({ today: now.day, now: now.ts, list: r ? JSON.parse(r.json) : SUB_ALERTS_DEFAULT, saved: !!r, updated_at: r ? r.updated_at : null, role }, 200, cors);
  }
  if (sub === 'sub-log' || sub === 'sub-restore') {
    if (editorRole(request, env, body) !== 'owner') return json({ error: 'owner_required' }, 403, cors);
    if (sub === 'sub-log') {
      const from = String(body.from || '2000-01-01'), to = String(body.to || '2999-12-31');
      const r = await db.prepare(`SELECT id, at, day, who, route, keyj, summary, after_at, restored_at, (before='__big__') AS big FROM sub_log WHERE day BETWEEN ? AND ? ORDER BY id DESC LIMIT 800`).bind(from, to).all();
      return json({ today: now.day, items: r.results.map(x => ({ ...x, keys: JSON.parse(x.keyj || '[]'), big: !!x.big })) }, 200, cors);
    }
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const L = await db.prepare(`SELECT * FROM sub_log WHERE id=?`).bind(parseInt(body.id, 10) || 0).first();
    if (!L) return json({ error: 'not_found' }, 404, cors);
    if (L.restored_at) return json({ error: 'already_restored', at: L.restored_at }, 409, cors);
    if (L.before === '__big__') return json({ error: 'no_snapshot' }, 400, cors);
    const d = SNAP_DEF[L.route]; if (!d) return json({ error: 'bad_route' }, 400, cors);
    const keys = JSON.parse(L.keyj || '[]'), W = snapWhere(keys), kv = keys.map(x => x[1]);
    const cur = await db.prepare(`SELECT * FROM ${d.t} WHERE ${W}`).bind(...kv).first();
    const changed = (await rowSig(cur)) !== (L.after_at || null);
    if (changed && !body.force) return json({ error: 'changed_since', cur_at: cur ? cur.updated_at : null }, 409, cors);
    const before = JSON.parse(L.before);
    if (!before) await db.prepare(`DELETE FROM ${d.t} WHERE ${W}`).bind(...kv).run();
    else {
      if (d.t === 'sched_doc') { before.rev = (cur ? cur.rev : 0) + 1; before.updated_at = now.ts; } // 공정표는 rev를 앞으로(다른 기기 충돌 검사 유지)
      const cols = Object.keys(before);
      await db.prepare(`INSERT OR REPLACE INTO ${d.t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`).bind(...cols.map(c => before[c])).run();
    }
    await db.prepare(`UPDATE sub_log SET restored_at=? WHERE id=?`).bind(now.ts, L.id).run();
    return json({ ok: true, route: L.route, removed: !before }, 200, cors);
  }
  // 고치기·지우기 전용 주소는 POST만 (GET으로 우회 금지)
  if (['daily-edit','daily-undo','daily-delete','manpower-delete','sched-actual','sched-actual-undo','daily-ai','progress-img-delete','progress-map-delete','meeting-delete'].includes(sub) && request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);

  // ---- 공정관리: 공정표 + 실적 ----
  if (sub === 'sched') {
    if (request.method === 'POST') {
      // 공정표 저장: 다른 기기가 먼저 저장했으면(rev 다름) 덮어쓰지 않고 최신본을 돌려준다
      const json0 = JSON.stringify(body.plan || null);
      if (!body.plan || json0.length > 500000) return json({ error: 'bad_payload' }, 400, cors);
      const cur = await db.prepare(`SELECT rev FROM sched_doc WHERE key='plan'`).first();
      const base = body.rev == null ? null : parseInt(body.rev, 10);
      if (cur && base !== null && cur.rev !== base) {
        const doc = await db.prepare(`SELECT * FROM sched_doc WHERE key='plan'`).first();
        return json({ error: 'conflict', plan: JSON.parse(doc.json), rev: doc.rev }, 409, cors);
      }
      const rev = cur ? cur.rev + 1 : 1;
      await db.prepare(`INSERT INTO sched_doc(key,json,rev,updated_at) VALUES('plan',?,?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json, rev=excluded.rev, updated_at=excluded.updated_at`)
        .bind(json0, rev, now.ts).run();
      return json({ ok: true, rev }, 200, cors);
    }
    const [doc, act, hist] = await db.batch([
      db.prepare(`SELECT * FROM sched_doc WHERE key='plan'`),
      db.prepare(`SELECT * FROM sched_actual`),
      db.prepare(`SELECT id, COUNT(*) AS n FROM sched_actual_hist GROUP BY id`),
    ]);
    const d = doc.results[0];
    return json({ today: now.day, plan: d ? JSON.parse(d.json) : null, rev: d ? d.rev : null, updated_at: d ? d.updated_at : null, actual: act.results, hist: Object.fromEntries(hist.results.map(x => [x.id, x.n])) }, 200, cors);
  }
  if (sub === 'sched-actual') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const id = String(body.id || ''); if (!id) return json({ error: 'bad_payload' }, 400, cors);
    const dt = v => (/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(String(v || '')) ? String(v) : null); // v3.6.0: 시간(선택) 'YYYY-MM-DD HH:MM'
    // 바꾸기 전 상태를 이력에 남김(되돌리기) — 공정당 최근 20개
    const before = await db.prepare(`SELECT * FROM sched_actual WHERE id=?`).bind(id).first();
    await db.prepare(`INSERT INTO sched_actual_hist(id,existed,s,f,pct,note,updated_at,saved_at,what) VALUES(?,?,?,?,?,?,?,?,?)`)
      .bind(id, before ? 1 : 0, before ? before.s : null, before ? before.f : null, before ? before.pct : null, before ? before.note : null, before ? before.updated_at : null, now.ts, String(body.what || '').slice(0, 40)).run();
    await db.prepare(`DELETE FROM sched_actual_hist WHERE id=? AND hid NOT IN (SELECT hid FROM sched_actual_hist WHERE id=? ORDER BY hid DESC LIMIT 20)`).bind(id, id).run();
    if (!body.s && !body.f && (body.pct == null || body.pct === '') && !body.note) {
      await db.prepare(`DELETE FROM sched_actual WHERE id=?`).bind(id).run();
      return json({ ok: true, cleared: true }, 200, cors);
    }
    const pct = body.pct == null || body.pct === '' ? null : Math.max(0, Math.min(100, Number(body.pct)));
    await db.prepare(`INSERT INTO sched_actual(id,s,f,pct,note,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET s=excluded.s, f=excluded.f, pct=excluded.pct, note=excluded.note, updated_at=excluded.updated_at`)
      .bind(id, dt(body.s), dt(body.f), pct, String(body.note || '').slice(0, 500), now.ts).run();
    return json({ ok: true, at: now.ts }, 200, cors);
  }
  // 실적 되돌리기: 그 공정의 가장 최근 변경 직전 상태로
  if (sub === 'sched-actual-undo') {
    const id = String(body.id || '');
    const hh = await db.prepare(`SELECT * FROM sched_actual_hist WHERE id=? ORDER BY hid DESC LIMIT 1`).bind(id).first();
    if (!hh) return json({ error: 'nothing_to_undo' }, 404, cors);
    await db.batch([
      hh.existed
        ? db.prepare(`INSERT INTO sched_actual(id,s,f,pct,note,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET s=excluded.s, f=excluded.f, pct=excluded.pct, note=excluded.note, updated_at=excluded.updated_at`).bind(id, hh.s, hh.f, hh.pct, hh.note, hh.updated_at)
        : db.prepare(`DELETE FROM sched_actual WHERE id=?`).bind(id),
      db.prepare(`DELETE FROM sched_actual_hist WHERE hid=?`).bind(hh.hid),
    ]);
    return json({ ok: true, id, restored: hh.existed ? { s: hh.s, f: hh.f, pct: hh.pct, note: hh.note, updated_at: hh.updated_at } : null, undid: hh.what || '' }, 200, cors);
  }

  // ---- 일일작업: 엑셀 표/이미지 원본 + 분석 결과 (날짜당 1건, 다시 올리면 교체) ----
  // v3.12.0: 마지막으로 올린 일일작업 날짜만(앱 열 때 '오늘 표 없음' 알림용 — 목록 전체를 받지 않게)
  // v3.13.0: 기간별 일일작업(엑셀 출력용) — 날짜·분석 내용만, 최대 200일
  if (sub === 'daily-range') {
    const from = String(body.from || ''), to = String(body.to || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return json({ error: 'bad_payload' }, 400, cors);
    const r = await db.prepare(`SELECT day, analysis FROM daily_work WHERE day BETWEEN ? AND ? ORDER BY day LIMIT 1000`).bind(from, to).all();
    return json({ items: r.results.map(x => ({ day: x.day, analysis: JSON.parse(x.analysis) })) }, 200, cors);
  }
  // v3.15.0: 기간별 엑셀 출력 전용 — 총괄 관리자(owner)만 (부관리자·일반 사용자 불가)
  // v3.16.0: 전체 공정 — 읽기는 누구나, 올리기(바꾸기)는 총괄 관리자만
  if (sub === 'master') {
    if (request.method === 'POST') {
      const role = editorRole(request, env, body);
      if (role !== 'owner') {
        if (!role && request.headers.get('X-Editor-Pass')) await new Promise(r => setTimeout(r, 1200));
        return json({ error: role ? 'owner_required' : 'editor_required' }, 403, cors);
      }
      const key = String(body.key || '');
      if (!['plan', 'prog'].includes(key)) return json({ error: 'bad_payload' }, 400, cors);
      const j = JSON.stringify(body.data || null);
      if (!body.data || typeof body.data !== 'object' || j.length > 1500000) return json({ error: 'bad_payload' }, 400, cors);
      const cur = await db.prepare(`SELECT json, updated_at FROM master_doc WHERE key=?`).bind(key).first();
      if (cur) {
        await db.prepare(`INSERT INTO master_hist(key,json,updated_at,saved_at) VALUES(?,?,?,?)`).bind(key, cur.json, cur.updated_at, now.ts).run();
        await db.prepare(`DELETE FROM master_hist WHERE key=? AND id NOT IN (SELECT id FROM master_hist WHERE key=? ORDER BY id DESC LIMIT 20)`).bind(key, key).run();
      }
      await db.prepare(`INSERT INTO master_doc(key,json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at`).bind(key, j, now.ts).run();
      return json({ ok: true, at: now.ts }, 200, cors);
    }
    const r = await db.prepare(`SELECT key, json, updated_at FROM master_doc`).all();
    const o = { today: now.day };
    r.results.forEach(x => { o[x.key] = JSON.parse(x.json); o[x.key + '_at'] = x.updated_at; });
    return json(o, 200, cors);
  }
  // v3.17.0: Lessons Learned — 감정·느낀점이 들어가므로 읽기·쓰기 모두 총괄 관리자(owner)만
  if (sub === 'lessons') {
    const role = editorRole(request, env, body);
    if (role !== 'owner') {
      if (!role && request.headers.get('X-Editor-Pass')) await new Promise(r => setTimeout(r, 1200));
      return json({ error: role ? 'owner_required' : 'editor_required' }, 403, cors);
    }
    if (request.method === 'POST') {
      const day = String(body.day || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: 'bad_payload' }, 400, cors);
      const cur = await db.prepare(`SELECT json, updated_at FROM lessons WHERE day=?`).bind(day).first();
      if (cur) {
        await db.prepare(`INSERT INTO lessons_hist(day,json,updated_at,saved_at) VALUES(?,?,?,?)`).bind(day, cur.json, cur.updated_at, now.ts).run();
        await db.prepare(`DELETE FROM lessons_hist WHERE day=? AND id NOT IN (SELECT id FROM lessons_hist WHERE day=? ORDER BY id DESC LIMIT 10)`).bind(day, day).run();
      }
      if (body.del) { await db.prepare(`DELETE FROM lessons WHERE day=?`).bind(day).run(); return json({ ok: true, at: now.ts }, 200, cors); }
      const j = JSON.stringify(body.data || null);
      if (!body.data || typeof body.data !== 'object' || j.length > 200000) return json({ error: 'bad_payload' }, 400, cors);
      await db.prepare(`INSERT INTO lessons(day,json,updated_at) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at`).bind(day, j, now.ts).run();
      return json({ ok: true, at: now.ts }, 200, cors);
    }
    const r = await db.prepare(`SELECT day, json, updated_at FROM lessons ORDER BY day`).all();
    return json({ items: r.results.map(x => ({ day: x.day, data: JSON.parse(x.json), at: x.updated_at })) }, 200, cors);
  }
  if (sub === 'daily-export') {
    const role = editorRole(request, env, body);
    if (role !== 'owner') {
      if (!role && request.headers.get('X-Editor-Pass')) await new Promise(r => setTimeout(r, 1200));
      return json({ error: role ? 'owner_required' : 'editor_required' }, 403, cors);
    }
    const from = String(body.from || ''), to = String(body.to || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return json({ error: 'bad_payload' }, 400, cors);
    const r = await db.prepare(`SELECT day, analysis FROM daily_work WHERE day BETWEEN ? AND ? ORDER BY day LIMIT 1000`).bind(from, to).all();
    return json({ items: r.results.map(x => ({ day: x.day, analysis: JSON.parse(x.analysis) })) }, 200, cors);
  }
  if (sub === 'daily-latest') {
    const r = await db.prepare(`SELECT MAX(day) AS day FROM daily_work`).first();
    return json({ day: (r && r.day) || null, today: now.day }, 200, cors);
  }
  if (sub === 'daily') {
    if (request.method === 'POST') {
      const day = String(body.day || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !['excel', 'image'].includes(body.kind)) return json({ error: 'bad_payload' }, 400, cors);
      const payload = JSON.stringify(body.payload || null), analysis = JSON.stringify(body.analysis || null);
      if (payload.length + analysis.length > 1900000) return json({ error: 'too_large' }, 400, cors);
      const prev = await db.prepare(`SELECT day FROM daily_work WHERE day=?`).bind(day).first();
      if (prev) await dailyKeep(db, day, 'replace', now);
      await db.prepare(`INSERT INTO daily_work(day,kind,payload,analysis,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET kind=excluded.kind, payload=excluded.payload, analysis=excluded.analysis, updated_at=excluded.updated_at`)
        .bind(day, body.kind, payload, analysis, now.ts).run();
      return json({ ok: true, day, replaced: !!prev }, 200, cors);
    }
    if (body.day) {
      const r = await db.prepare(`SELECT * FROM daily_work WHERE day=?`).bind(String(body.day)).first();
      return json({ item: r ? { ...r, payload: JSON.parse(r.payload), analysis: JSON.parse(r.analysis) } : null }, 200, cors);
    }
    // v3.14.0: 날짜 목록은 전체(최대 1000일)를 주고, 분석 내용은 최근 60일치만 함께 보냄(무게 제한) — 그 이전 날짜는 앱이 볼 때 daily-range로 불러옴
    const r = await db.prepare(`SELECT d.day, d.kind, d.updated_at, json_array_length(d.analysis, '$.today') AS cnt, (SELECT COUNT(*) FROM daily_work_hist h WHERE h.day=d.day) AS hist FROM daily_work d ORDER BY d.day DESC LIMIT 1000`).all();
    const full = await db.prepare(`SELECT day, analysis FROM daily_work ORDER BY day DESC LIMIT 60`).all();
    const an = new Map(full.results.map(x => [x.day, x.analysis]));
    // 삭제됐지만 되돌릴 수 있는 날짜
    const del = await db.prepare(`SELECT day, MAX(saved_at) AS saved_at FROM daily_work_hist WHERE day NOT IN (SELECT day FROM daily_work) GROUP BY day ORDER BY day DESC LIMIT 200`).all();
    return json({ today: now.day, items: r.results.map(x => ({ ...x, analysis: an.has(x.day) ? JSON.parse(an.get(x.day)) : null })), deleted: del.results }, 200, cors);
  }
  if (sub === 'daily-delete') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const day = String(body.day || '');
    await dailyKeep(db, day, 'delete', now);
    await db.prepare(`DELETE FROM daily_work WHERE day=?`).bind(day).run();
    return json({ ok: true }, 200, cors);
  }
  // 분석 결과만 고치기(원본은 그대로)
  if (sub === 'daily-edit') {
    const day = String(body.day || ''), analysis = JSON.stringify(body.analysis || null);
    if (!body.analysis || analysis.length > 600000) return json({ error: 'bad_payload' }, 400, cors);
    const cur = await db.prepare(`SELECT day FROM daily_work WHERE day=?`).bind(day).first();
    if (!cur) return json({ error: 'not_found' }, 404, cors);
    await dailyKeep(db, day, 'edit', now);
    await db.prepare(`UPDATE daily_work SET analysis=?, updated_at=? WHERE day=?`).bind(analysis, now.ts, day).run();
    return json({ ok: true }, 200, cors);
  }
  // 되돌리기: 가장 최근 이전 판으로 복원(교체·수정·삭제 모두)
  if (sub === 'daily-undo') {
    const day = String(body.day || '');
    const h = await db.prepare(`SELECT * FROM daily_work_hist WHERE day=? ORDER BY id DESC LIMIT 1`).bind(day).first();
    if (!h) return json({ error: 'nothing_to_undo' }, 404, cors);
    await db.batch([
      db.prepare(`INSERT INTO daily_work(day,kind,payload,analysis,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET kind=excluded.kind, payload=excluded.payload, analysis=excluded.analysis, updated_at=excluded.updated_at`)
        .bind(day, h.kind, h.payload, h.analysis, h.updated_at),
      db.prepare(`DELETE FROM daily_work_hist WHERE id=?`).bind(h.id),
    ]);
    return json({ ok: true, restored: h.reason, from: h.updated_at }, 200, cors);
  }

  // ---- v3.10.0 일일작업 형광펜: GET ?from=&to= 목록 / POST {day,k,c,t} (c 비우면 지움) ----
  if (sub === 'daily-mark') {
    if (request.method === 'POST') {
      const day = String(body.day || ''), k = String(body.k || '').slice(0, 80), c = String(body.c || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !k || (c && !['y', 'g', 'p'].includes(c))) return json({ error: 'bad_payload' }, 400, cors);
      if (!c) await db.prepare(`DELETE FROM daily_mark WHERE day=? AND k=?`).bind(day, k).run();
      else await db.prepare(`INSERT INTO daily_mark(day,k,c,t,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(day,k) DO UPDATE SET c=excluded.c, t=excluded.t, updated_at=excluded.updated_at`).bind(day, k, c, String(body.t || '').slice(0, 200), now.ts).run();
      return json({ ok: true }, 200, cors);
    }
    const from = String(body.from || '2000-01-01'), to = String(body.to || '2999-12-31');
    const r = await db.prepare(`SELECT day, k, c FROM daily_mark WHERE day BETWEEN ? AND ? LIMIT 6000`).bind(from, to).all();
    return json({ items: r.results }, 200, cors);
  }
  // ---- 일일 출력인원 (카톡 보고: 정규/연장/철야) — 앱이 파싱해 보냄. 날짜·근무조·메인 시공사당 1건 ----
  if (sub === 'manpower') {
    if (request.method === 'POST') {
      const day = String(body.day || ''), shift = String(body.shift || ''), co = String(body.co || 'P-E&C');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !['정규', '연장', '철야'].includes(shift) || !MP_COS.includes(co) || !body.data) return json({ error: 'bad_payload' }, 400, cors);
      const data = JSON.stringify(body.data); if (data.length > 300000) return json({ error: 'too_large' }, 400, cors);
      const prev = await db.prepare(`SELECT day FROM manpower_co WHERE day=? AND shift=? AND co=?`).bind(day, shift, co).first();
      await db.prepare(`INSERT INTO manpower_co(day,shift,co,data,raw,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(day,shift,co) DO UPDATE SET data=excluded.data, raw=excluded.raw, updated_at=excluded.updated_at`)
        .bind(day, shift, co, data, String(body.raw || '').slice(0, 60000), now.ts).run();
      return json({ ok: true, replaced: !!prev }, 200, cors);
    }
    const from = String(body.from || '2000-01-01'), to = String(body.to || '2999-12-31');
    const r = await db.prepare(`SELECT day, shift, co, data, updated_at FROM manpower_co WHERE day BETWEEN ? AND ? ORDER BY day DESC LIMIT 1800`).bind(from, to).all();
    return json({ today: now.day, cos: MP_COS, items: r.results.map(x => ({ ...x, data: JSON.parse(x.data) })) }, 200, cors);
  }
  if (sub === 'manpower-delete') {
    await db.prepare(`DELETE FROM manpower_co WHERE day=? AND shift=? AND co=?`).bind(String(body.day || ''), String(body.shift || ''), String(body.co || 'P-E&C')).run();
    return json({ ok: true }, 200, cors);
  }
  // ---- 회의결과 (v3.7.0): GET 목록(원문 제외) / GET ?day=&kind= 한 건(원문 포함) / POST 저장(raw 생략 시 액션만) ----
  if (sub === 'meeting') {
    const MK = ['safety', 'cp', 'etc1', 'etc2', 'etc3', 'etc4', 'etc5', 'etc6', 'etc7', 'etc8', 'etc9']; // v3.15.0: 기타회의는 하루 9건까지(etc1~9) + 회의명(title)
    const cleanActs = a => (Array.isArray(a) ? a : []).slice(0, 200).map(x => ({
      id: String(x.id || '').slice(0, 24), t: String(x.t || '').slice(0, 1000), who: String(x.who || '').slice(0, 60),
      due: /^\d{4}-\d{2}-\d{2}$/.test(String(x.due || '')) ? String(x.due) : '', done: !!x.done, doneAt: String(x.doneAt || '').slice(0, 20),
    })).filter(x => x.id && x.t);
    const cleanMarks = a => (Array.isArray(a) ? a : []).slice(0, 300).map(x => ({ t: String(x.t || '').slice(0, 400), n: Math.max(0, parseInt(x.n, 10) || 0), c: ['y', 'g', 'p'].includes(x.c) ? x.c : 'y' })).filter(x => x.t);
    if (request.method === 'POST') {
      // v3.8.0: raw·actions·marks 중 보낸 것만 바꿈. 없는 날에 액션만 보내면 회의록 없이 새로 만듦(미결사항 직접 추가)
      const day = String(body.day || ''), kind = String(body.kind || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !MK.includes(kind)) return json({ error: 'bad_payload' }, 400, cors);
      const set = {};
      if (body.raw != null) { const raw = String(body.raw); if (!raw.trim() || raw.length > 100000) return json({ error: 'bad_payload' }, 400, cors); set.raw = raw; }
      if (body.actions != null) set.actions = JSON.stringify(cleanActs(body.actions));
      if (body.marks != null) set.marks = JSON.stringify(cleanMarks(body.marks));
      if (body.title != null) set.title = String(body.title).replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!Object.keys(set).length) return json({ error: 'bad_payload' }, 400, cors);
      const prev = await db.prepare(`SELECT day FROM meeting WHERE day=? AND kind=?`).bind(day, kind).first();
      if (!prev) {
        await db.prepare(`INSERT INTO meeting(day,kind,raw,actions,marks,title,updated_at) VALUES(?,?,?,?,?,?,?)`)
          .bind(day, kind, set.raw ?? null, set.actions ?? '[]', set.marks ?? '[]', set.title ?? null, now.ts).run();
      } else {
        const ks = Object.keys(set);
        await db.prepare(`UPDATE meeting SET ${ks.map(k => k + '=?').join(', ')}, updated_at=? WHERE day=? AND kind=?`)
          .bind(...ks.map(k => set[k]), now.ts, day, kind).run();
      }
      return json({ ok: true, replaced: !!prev && set.raw != null }, 200, cors);
    }
    if (body.day && body.kind) {
      const r = await db.prepare(`SELECT day, kind, raw, actions, marks, title, updated_at FROM meeting WHERE day=? AND kind=?`).bind(String(body.day), String(body.kind)).first();
      return json({ today: now.day, item: r ? { ...r, actions: JSON.parse(r.actions || '[]'), marks: JSON.parse(r.marks || '[]') } : null }, 200, cors);
    }
    const r = await db.prepare(`SELECT day, kind, actions, title, length(raw) AS len, updated_at FROM meeting ORDER BY day DESC LIMIT 2000`).all();
    return json({ today: now.day, items: r.results.map(x => ({ ...x, actions: JSON.parse(x.actions || '[]') })) }, 200, cors);
  }
  if (sub === 'meeting-delete') {
    await db.prepare(`DELETE FROM meeting WHERE day=? AND kind=?`).bind(String(body.day || ''), String(body.kind || '')).run();
    return json({ ok: true }, 200, cors);
  }
  // ---- 고로 진행률 그림: 날짜당 1장 (GET 목록 / GET ?day= 한 장 / POST 저장) ----
  if (sub === 'progress-img') {
    if (request.method === 'POST') {
      const day = String(body.day || ''), data = String(body.data || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^data:image\/(png|jpeg|webp);base64,/.test(data)) return json({ error: 'bad_payload' }, 400, cors);
      if (data.length > 1900000) return json({ error: 'too_large' }, 400, cors);
      const prev = await db.prepare(`SELECT day FROM progress_img WHERE day=?`).bind(day).first();
      await db.prepare(`INSERT INTO progress_img(day,data,note,w,h,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET data=excluded.data, note=excluded.note, w=excluded.w, h=excluded.h, updated_at=excluded.updated_at`)
        .bind(day, data, String(body.note || '').slice(0, 200), parseInt(body.w, 10) || null, parseInt(body.h, 10) || null, now.ts).run();
      return json({ ok: true, replaced: !!prev }, 200, cors);
    }
    const day = String(body.day || '');
    if (day) {
      const r = await db.prepare(`SELECT day, data, note, w, h, updated_at FROM progress_img WHERE day=?`).bind(day).first();
      return json({ item: r || null }, 200, cors);
    }
    const r = await db.prepare(`SELECT day, note, w, h, updated_at, length(data) AS size FROM progress_img ORDER BY day LIMIT 1000`).all();
    return json({ today: now.day, items: r.results }, 200, cors);
  }
  if (sub === 'progress-map') {
    if (request.method === 'POST') {
      const day = String(body.day || ''), d = body.data;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !d || typeof d.states !== 'object') return json({ error: 'bad_payload' }, 400, cors);
      const states = {}; for (const [k, v] of Object.entries(d.states)) if (/^[\w-]{1,24}$/.test(k) && ['keep', 'none', 'rmw', 'rm', 'inw', 'in'].includes(v)) states[k] = v;
      const data = JSON.stringify({ states, note: String(d.note || '').slice(0, 200) });
      const prev = await db.prepare(`SELECT day FROM progress_map WHERE day=?`).bind(day).first();
      await db.prepare(`INSERT INTO progress_map(day,data,updated_at) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`).bind(day, data, now.ts).run();
      return json({ ok: true, replaced: !!prev }, 200, cors);
    }
    const r = await db.prepare(`SELECT day, data, updated_at FROM progress_map ORDER BY day LIMIT 2000`).all();
    return json({ today: now.day, items: r.results.map(x => ({ ...x, data: JSON.parse(x.data) })) }, 200, cors);
  }
  if (sub === 'progress-map-delete') {
    const r = await db.prepare(`DELETE FROM progress_map WHERE day=?`).bind(String(body.day || '')).run();
    return json({ ok: true, deleted: (r.meta && r.meta.changes) || 0 }, 200, cors);
  }
  if (sub === 'progress-img-delete') {
    const r = await db.prepare(`DELETE FROM progress_img WHERE day=?`).bind(String(body.day || '')).run();
    return json({ ok: true, deleted: (r.meta && r.meta.changes) || 0 }, 200, cors);
  }
  // 이미지(또는 표 텍스트)를 AI로 읽어 금일·명일 작업 구조화
  if (sub === 'daily-ai') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'ai_not_configured' }, 500, cors);
    const r = await analyzeDailyWork(env, body);
    return json(r, r.ok ? 200 : 502, cors);
  }

  if (sub === 'patrol') {
    const from = String(body.from || body.day || now.day), to = String(body.to || body.day || now.day);
    const r = await db.prepare(`SELECT i.*, (SELECT group_concat(p.id) FROM patrol_photos p WHERE p.item_id=i.id) AS photo_ids
      FROM patrol_items i WHERE i.day BETWEEN ? AND ? ORDER BY i.day DESC, i.id`).bind(from, to).all();
    const d = await db.prepare(`SELECT day, COUNT(*) AS n, SUM(CASE WHEN status<>'' THEN 1 ELSE 0 END) AS done FROM patrol_items GROUP BY day ORDER BY day DESC LIMIT 60`).all();
    return json({ today: now.day, items: r.results.map(x => ({ ...x, photo_ids: x.photo_ids ? String(x.photo_ids).split(',').map(Number) : [] })), days: d.results }, 200, cors);
  }
  if (sub === 'patrol-pin') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const day = String(body.day || now.day), src = String(body.src || ''), ref = String(body.ref || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !src || !ref) return json({ error: 'bad_payload' }, 400, cors);
    if (body.on === false || body.on === 'false') {
      const it = await db.prepare(`SELECT id, memo, status, (SELECT COUNT(*) FROM patrol_photos p WHERE p.item_id=patrol_items.id) AS ph FROM patrol_items WHERE day=? AND src=? AND ref=?`).bind(day, src, ref).first();
      if (!it) return json({ ok: true, removed: false }, 200, cors);
      if ((it.memo || it.status || it.ph) && !body.force) return json({ ok: false, error: 'has_content', id: it.id }, 200, cors);
      await db.batch([db.prepare(`DELETE FROM patrol_photos WHERE item_id=?`).bind(it.id), db.prepare(`DELETE FROM patrol_items WHERE id=?`).bind(it.id)]);
      return json({ ok: true, removed: true }, 200, cors);
    }
    await db.prepare(`INSERT INTO patrol_items(day,src,ref,title,sub,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(day,src,ref) DO UPDATE SET title=excluded.title, sub=excluded.sub`)
      .bind(day, src, ref, String(body.title || '').slice(0, 300), String(body.sub || '').slice(0, 300), now.ts, now.ts).run();
    const it = await db.prepare(`SELECT id FROM patrol_items WHERE day=? AND src=? AND ref=?`).bind(day, src, ref).first();
    return json({ ok: true, id: it && it.id }, 200, cors);
  }
  if (sub === 'patrol-save') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const id = parseInt(body.id, 10); if (!id) return json({ error: 'bad_payload' }, 400, cors);
    const sets = [], args = [];
    if (body.memo != null) { sets.push('memo=?'); args.push(String(body.memo).slice(0, 20000)); }
    if (body.status != null) { sets.push('status=?'); args.push(['', '양호', '지적', '조치완료'].includes(body.status) ? body.status : ''); }
    if (body.title != null) { sets.push('title=?'); args.push(String(body.title).slice(0, 300)); }
    if (!sets.length) return json({ error: 'nothing' }, 400, cors);
    await db.prepare(`UPDATE patrol_items SET ${sets.join(',')}, updated_at=? WHERE id=?`).bind(...args, now.ts, id).run();
    return json({ ok: true, id, at: now.ts }, 200, cors);
  }
  if (sub === 'patrol-delete') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const id = parseInt(body.id, 10);
    await db.batch([db.prepare(`DELETE FROM patrol_photos WHERE item_id=?`).bind(id), db.prepare(`DELETE FROM patrol_items WHERE id=?`).bind(id)]);
    return json({ ok: true }, 200, cors);
  }
  if (sub === 'patrol-photo') {
    if (request.method === 'POST') {
      const item = parseInt(body.item_id, 10), data = String(body.data || '');
      if (!item || !/^data:(image|audio)\//.test(data)) return json({ error: 'bad_payload' }, 400, cors); // v3.11.0: 고위험작업 항목에 음성 녹음도
      if (data.length > 1400000) return json({ error: 'too_large' }, 400, cors);
      const r = await db.prepare(`INSERT INTO patrol_photos(item_id,data,created_at) VALUES(?,?,?)`).bind(item, data, now.ts).run();
      return json({ ok: true, id: r.meta && r.meta.last_row_id }, 200, cors);
    }
    const r = await db.prepare(`SELECT data FROM patrol_photos WHERE id=?`).bind(parseInt(body.id, 10)).first();
    return json({ data: r ? r.data : null }, 200, cors);
  }
  if (sub === 'patrol-photo-delete') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    await db.prepare(`DELETE FROM patrol_photos WHERE id=?`).bind(parseInt(body.id, 10)).run();
    return json({ ok: true }, 200, cors);
  }

  // 이전 미결 일괄 처리: {before:'YYYY-MM-DD'} → 그 날짜 이전의 미결(이전 미결 목록과 같은 종류) 전부 완료
  //                      {ids:[...], status:'open'} → 되돌리기
  if (sub === 'events-bulk') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const status = body.status === 'open' ? 'open' : 'done';
    let ids = Array.isArray(body.ids) ? body.ids.map(x => parseInt(x, 10)).filter(Boolean).slice(0, 2000) : [];
    if (!ids.length && /^\d{4}-\d{2}-\d{2}$/.test(String(body.before || '')) && status === 'done') {
      const r = await db.prepare(`SELECT id FROM kakao_events WHERE day<? AND status='open' AND kind IN ('지시','이슈','일정','안전','자재·장비') LIMIT 2000`).bind(String(body.before)).all();
      ids = r.results.map(x => x.id);
    }
    if (!ids.length) return json({ ok: true, ids: [], changed: 0 }, 200, cors);
    const res = await db.batch(ids.map(id => db.prepare(`UPDATE kakao_events SET status=?, manual=1, updated_at=? WHERE id=?`).bind(status, now.ts, id)));
    const changed = res.reduce((a, r) => a + ((r.meta && r.meta.changes) || 0), 0);
    return json({ ok: true, ids, status, changed }, 200, cors);
  }

  // ★주요 표시 토글 {type:'work'|'event', id, starred}. 표시한 항목은 manual=1이 되어 재분석해도 보존
  if (sub === 'star') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const id = parseInt(body.id, 10);
    const table = body.type === 'event' ? 'kakao_events' : body.type === 'work' ? 'kakao_works' : null;
    if (!id || !table) return json({ error: 'bad_payload' }, 400, cors);
    const on = body.starred === true || body.starred === 1 || body.starred === '1' || body.starred === 'true' ? 1 : 0;
    await db.prepare(`UPDATE ${table} SET starred=?, manual=1, updated_at=? WHERE id=?`).bind(on, now.ts, id).run();
    return json({ ok: true, id, starred: on }, 200, cors);
  }

  // ★주요 이벤트 시트: 기간 내 표시한 작업·이벤트를 날짜순으로 GET /kakao/starred?from=&to=
  if (sub === 'starred') {
    const from = String(body.from || '2000-01-01'), to = String(body.to || '2999-12-31');
    const [w, e] = await db.batch([
      db.prepare(`SELECT 'work' AS type, id, day, room, title, place, company, start_at, end_at, status, features, people, equipment, note FROM kakao_works WHERE starred=1 AND day BETWEEN ? AND ?`).bind(from, to),
      db.prepare(`SELECT 'event' AS type, id, day, room, kind, title, detail, who, at, status, note FROM kakao_events WHERE starred=1 AND day BETWEEN ? AND ?`).bind(from, to),
    ]);
    const items = [...w.results, ...e.results].sort((a, b) => (a.day + (a.start_at || a.at || '99')).localeCompare(b.day + (b.start_at || b.at || '99')));
    return json({ from, to, items }, 200, cors);
  }

  // 작업 기록 수동 수정 (종료시각·상태). 수정한 항목은 재분석해도 보존
  if (sub === 'work') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    const id = parseInt(body.id, 10);
    if (!id) return json({ error: 'bad_payload' }, 400, cors);
    const cur = await db.prepare(`SELECT * FROM kakao_works WHERE id=?`).bind(id).first();
    if (!cur) return json({ error: 'not_found' }, 404, cors);
    const status = KAKAO_WORK_STATUS.includes(body.status) ? body.status : cur.status;
    const endAt = body.end_at !== undefined ? String(body.end_at).slice(0, 5) : cur.end_at;
    await db.prepare(`UPDATE kakao_works SET status=?, end_at=?, manual=1, updated_at=? WHERE id=?`).bind(status, endAt, now.ts, id).run();
    return json({ ok: true, id, status, end_at: endAt }, 200, cors);
  }

  if (sub === 'analyze') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'ai_not_configured' }, 500, cors);
    const day = String(body.day || now.day);
    return json(await analyzeKakaoDay(db, env, day, now), 200, cors);
  }

  return json({ error: 'unknown_kakao_route', sub }, 404, cors);
}

const KAKAO_EVENT_KINDS = ['완료', '지시', '이슈', '일정', '안전', '자재·장비', '기타'];
const KAKAO_WORK_STATUS = ['예정', '진행', '완료', '중단'];
// 중복 판정용 키: 방 + 작업명(공백·기호 제거)
const workKey = (room, title) => `${room}|${String(title || '').replace(/[\s·.,\-_/()\[\]]/g, '').toLowerCase()}`;
const KAKAO_MAX_CHARS = 150000; // 한 번 분석에 넣는 대화 길이 상한(비용 보호). 넘으면 최근 대화 위주로 넣고 truncated 표시

// 일일작업 이전 판 보관(되돌리기용) — 날짜당 최근 10개, v3.14.0: 삭제할 때 남긴 판은 개수와 상관없이 영구 보관
async function dailyKeep(db, day, reason, now) {
  await db.prepare(`INSERT INTO daily_work_hist(day,kind,payload,analysis,updated_at,reason,saved_at) SELECT day,kind,payload,analysis,updated_at,?,? FROM daily_work WHERE day=?`).bind(reason, now.ts, day).run();
  await db.prepare(`DELETE FROM daily_work_hist WHERE day=? AND reason<>'delete' AND id NOT IN (SELECT id FROM daily_work_hist WHERE day=? ORDER BY id DESC LIMIT 10)`).bind(day, day).run();
}

// 'SD 공사 일일작업' 표(이미지 조각 또는 표 텍스트) → 금일·명일 작업, 인원표
async function analyzeDailyWork(env, body) {
  const images = (Array.isArray(body.images) ? body.images : []).slice(0, 6);
  const text = String(body.text || '').slice(0, 200000);
  if (!images.length && !text.trim()) return { ok: false, error: 'bad_payload' };
  const S = { type: 'string' };
  const obj = (props) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props });
  const schema = obj({
    date: S, dplus: S, overall_actual: S, overall_plan: S,
    today: { type: 'array', items: obj({ gong: S, cls: S, task: S, equip: S, company: S, period: S, progress: S, shift: S }) },
    tomorrow: { type: 'array', items: obj({ gong: S, cls: S, task: S, equip: S, company: S, hazard: S, measures: S, manager: S }) },
    people: { type: 'array', items: obj({ company: S, day: S, night: S, overnight: S }) },
    notes: S,
  });
  const content = [];
  images.forEach((src, i) => {
    const m = String(src).match(/^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/);
    if (m) content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
  });
  const prompt = `광양 2고로 SD(Shut Down) 개수공사 '일일작업' 표입니다.${images.length > 1 ? ` 이미지 ${images.length}장은 한 표를 위에서 아래로 나눈 조각이며 경계가 조금씩 겹칩니다(겹친 행은 한 번만).` : ''}
표 구조: 왼쪽은 '금일 작업'(공종 / 설비 #1000~#9000 / 작업 내용 / 장비 사용 / 업체명 / 일정(계획) / 진도율(실적) / 공정: 주간·20시·22시·철야 표시),
오른쪽은 '명일 작업'(작업 내용 / 장비 사용 / 업체명 / 명일 예정 작업 위험요인 / 위험요인 대책 / 안전 점검 및 관리 담당자 주간·야간·철야의 관리·안전).
한 행에 금일 작업과 명일 작업이 나란히 있을 수 있고, 한쪽만 있을 수도 있습니다. 공종(기계·전기·토목·건축)과 설비 번호는 첫 행에만 쓰여 있으면 아래 행이 이어받습니다.
맨 아래 '인원' 표는 업체별 주간·야간·철야 인원이고, 맨 위에는 날짜·[D+n]·공사진도(실적/계획)가 있습니다.

규칙:
- 표에 있는 글자를 그대로 옮기세요. 추측해 채우지 말고, 읽을 수 없거나 빈 칸은 "" 로 두세요. 장비가 "-" 이면 "".
- cls 는 설비 번호의 숫자 4자리만(예: "1000"). date 는 YYYY-MM-DD. dplus 는 "D+8" 형식.
- today 는 금일 작업 내용이 있는 행만, tomorrow 는 명일 작업 내용이 있는 행만. 행 순서는 표 순서.
- shift 는 공정 칸에 표시된 것(주간/20시/22시/철야)을 '·'로 이어서, 없으면 "".
- measures(대책)는 항목마다 줄바꿈(\\n)으로 구분하고 앞의 "-" 기호는 지우세요.
- manager 는 "주간 관리 이름·안전 이름" 형식, 야간·철야 칸이 있으면 " / "로 이어서.
- people 은 인원표의 업체별 숫자(합계 행 포함, 업체명 "합계"). 빈 칸은 "".
- notes 에는 야간·철야 근무자 명단 등 위에 안 들어간 내용을 짧게.
${text ? `\n표 텍스트(엑셀에서 복사, 탭 구분):\n${text}` : ''}`;
  content.push({ type: 'text', text: prompt });
  const model = 'claude-opus-5-5';
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 32000,
      fallbacks: 'default',
      output_config: { effort: 'high', format: { type: 'json_schema', schema } }, // 표 전사는 정확도 우선
      messages: [{ role: 'user', content }],
    }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, error: 'anthropic_error', detail: data };
  if (data.stop_reason === 'refusal') return { ok: false, error: 'refused', detail: data.stop_details || null };
  if (data.stop_reason === 'max_tokens') return { ok: false, error: 'output_too_long' };
  const tb = (data.content || []).find(b => b.type === 'text');
  try { return { ok: true, model: data.model || model, result: JSON.parse(tb ? tb.text : '') }; }
  catch (e) { return { ok: false, error: 'bad_ai_json' }; }
}

async function analyzeKakaoDay(db, env, day, now) {
  const [msgsR, prevR, prevWorkR] = await db.batch([
    db.prepare(`SELECT m.room, m.sender, m.text, m.ts FROM kakao_msgs m JOIN kakao_rooms r ON r.room=m.room
                WHERE m.day=? AND r.tracked=1 ORDER BY m.room, m.ts, m.id`).bind(day),
    db.prepare(`SELECT id, day, room, kind, title FROM kakao_events WHERE day<? AND day>=date(?, '-14 day') AND status='open'
                AND kind IN ('지시','이슈','일정','안전','자재·장비') ORDER BY day DESC LIMIT 80`).bind(day, day),
    // 전날까지 끝나지 않은 작업(야간작업·여러 날 작업) — 오늘 종료되면 새로 만들지 않고 이어서 닫는다
    db.prepare(`SELECT id, day, room, title, place, company, start_at FROM kakao_works WHERE day<? AND day>=date(?, '-3 day')
                AND status IN ('예정','진행') ORDER BY day DESC, start_at LIMIT 60`).bind(day, day),
  ]);
  const msgs = msgsR.results;
  if (!msgs.length) return { ok: false, error: 'no_messages', day };

  // 방별로 묶어 "[HH:MM] 보낸사람: 내용" 형태로. 길면 각 방의 앞부분부터 잘라낸다(최근 대화 보존).
  const byRoom = {};
  for (const m of msgs) (byRoom[m.room] = byRoom[m.room] || []).push(`[${m.ts.slice(11)}] ${m.sender}: ${m.text.replace(/\n/g, ' / ')}`);
  let blocks = Object.entries(byRoom).map(([room, lines]) => ({ room, lines }));
  let total = blocks.reduce((a, b) => a + b.lines.join('\n').length, 0);
  let truncated = false;
  while (total > KAKAO_MAX_CHARS) {
    const big = blocks.reduce((a, b) => (b.lines.length > a.lines.length ? b : a));
    const drop = Math.max(1, Math.floor(big.lines.length * 0.1));
    total -= big.lines.slice(0, drop).join('\n').length;
    big.lines = big.lines.slice(drop);
    truncated = true;
  }
  const convo = blocks.map(b => `### 방: ${b.room}\n${b.lines.join('\n')}`).join('\n\n');
  const prevList = prevR.results.map(e => `- id ${e.id} (${e.day}, ${e.room || ''}, ${e.kind}) ${e.title}`).join('\n') || '(없음)';
  const prevWorkList = prevWorkR.results.map(w => `- id ${w.id} (${w.day} ${w.start_at || '?'} 시작, ${w.room || ''}) ${w.title}${w.place ? ' / ' + w.place : ''}${w.company ? ' / ' + w.company : ''}`).join('\n') || '(없음)';

  const prompt = `당신은 건설현장(포스코 광양 2고로 개수공사) 관리자의 보좌관입니다. 아래는 관리자가 속한 현장 카카오톡 방들의 ${day} 대화입니다.
관리자가 놓치면 안 되는 사항을 이벤트로 뽑아 주세요.

이벤트 종류(kind):
- 완료: 작업·공정·조치가 끝났다는 보고 (예: "OO 배관 용접 완료", 사진과 함께 "끝났습니다")
- 지시: 누군가에게 요청·지시된 일 (아직 끝났다는 말이 없음)
- 이슈: 문제·하자·지연·민원·사고 직전 상황·변경 요청
- 일정: 검사·입회·회의·반입·작업 예정 시각 등 날짜/시간이 있는 약속
- 안전: 안전 관련 지적·위험 보고·작업중지·허가 관련
- 자재·장비: 자재 반입·부족, 장비 고장·투입
- 기타: 위에 안 맞지만 관리자가 알아야 할 결정사항

규칙:
- 대화에 근거가 있는 것만. 추측해서 만들지 말 것. 인사·잡담·단순 확인("네", "알겠습니다")은 제외.
- 같은 일에 대한 여러 메시지는 하나로 합칠 것. 지시 후 같은 날 완료 보고가 있으면 kind=완료, status=done 하나로.
- title은 25자 안팎의 짧은 한 줄(무엇을/어디서), detail은 근거가 되는 핵심 내용과 수치·위치·업체명.
- who는 보고하거나 요청받은 사람/업체, at은 근거 메시지의 HH:MM, room은 방 이름 그대로.
- status: 완료면 "done", 그 외는 "open".
- summary: 그날 전체를 관리자 관점에서 3~6줄로 요약(완료된 것, 남은 것, 주의할 것).
- 아래 '이전 미결 목록' 중 오늘 대화에서 처리·완료가 확인되는 항목이 있으면 resolved_prev에 그 id와 근거를 넣을 것(확실한 것만).

작업 기록(works) — 이벤트와 별도로, 현장에서 실제 수행된 '작업' 단위로 정리:
- 작업 하나 = 같은 장소·같은 업체의 같은 일. 시작 보고·중간 보고·완료 보고가 여러 메시지에 흩어져 있어도 반드시 한 건으로 합칠 것(중복 금지).
- start: 작업 시작을 알린 메시지 시각(HH:MM). 시작 언급이 없으면 그 작업 관련 첫 메시지 시각을 쓰고 features에 "(시작 시각은 첫 언급 기준)"이라고 적을 것. 전혀 없으면 "".
- end: 종료·완료·철수 보고 시각(HH:MM). 아직 안 끝났으면 "".
- status: 예정(앞으로 할 일) / 진행(시작했으나 종료 보고 없음) / 완료 / 중단(중지·보류·취소).
- features: 작업 특징을 짧게 — 작업 방식, 위험요소(고소·화기·밀폐·중량물 등), 허가·입회 여부, 특이사항·지연 사유.
- people: 투입 인원(언급된 경우, 예 "5명"), equipment: 장비(크레인 50t 등). 없으면 "".
- place: 위치(층·구역·설비명), company: 업체/팀. 없으면 "".
- 아래 '전날까지 끝나지 않은 작업' 중 오늘 대화에서 종료·완료·중단이 확인되면 works에 새로 넣지 말고 works_update에 그 id와 end 시각·status를 넣을 것. 오늘도 계속 진행 중이면 아무것도 하지 말 것(중복 생성 금지).

전날까지 끝나지 않은 작업:
${prevWorkList}

이전 미결 목록:
${prevList}

---
${convo}
---`;

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'works', 'works_update', 'events', 'resolved_prev'],
    properties: {
      summary: { type: 'string' },
      works: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['room', 'title', 'place', 'company', 'start', 'end', 'status', 'features', 'people', 'equipment'],
          properties: {
            room: { type: 'string' }, title: { type: 'string' }, place: { type: 'string' }, company: { type: 'string' },
            start: { type: 'string' }, end: { type: 'string' },
            status: { type: 'string', enum: KAKAO_WORK_STATUS },
            features: { type: 'string' }, people: { type: 'string' }, equipment: { type: 'string' },
          },
        },
      },
      works_update: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'end', 'status', 'evidence'],
          properties: { id: { type: 'integer' }, end: { type: 'string' }, status: { type: 'string', enum: KAKAO_WORK_STATUS }, evidence: { type: 'string' } },
        },
      },
      events: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['room', 'kind', 'title', 'detail', 'who', 'at', 'status'],
          properties: {
            room: { type: 'string' },
            kind: { type: 'string', enum: KAKAO_EVENT_KINDS },
            title: { type: 'string' },
            detail: { type: 'string' },
            who: { type: 'string' },
            at: { type: 'string' },
            status: { type: 'string', enum: ['open', 'done'] },
          },
        },
      },
      resolved_prev: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'evidence'],
          properties: { id: { type: 'integer' }, evidence: { type: 'string' } },
        },
      },
    },
  };

  const model = 'claude-opus-5-5';
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 16000,
      fallbacks: 'default', // 안전분류기 거절 시 서버가 다른 모델로 자동 재시도
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, error: 'anthropic_error', detail: data };
  if (data.stop_reason === 'refusal') return { ok: false, error: 'refused', detail: data.stop_details || null };
  if (data.stop_reason === 'max_tokens') return { ok: false, error: 'output_too_long' };
  const textBlock = (data.content || []).find(b => b.type === 'text');
  let parsed;
  try { parsed = JSON.parse(textBlock ? textBlock.text : ''); } catch (e) { return { ok: false, error: 'bad_ai_json' }; }

  const prevIds = new Set(prevR.results.map(e => e.id));
  // 사람이 이미 체크한 항목과 같은 이벤트는 다시 만들지 않는다(재분석 시 중복 방지)
  const manualR = await db.prepare(`SELECT room, kind, title FROM kakao_events WHERE day=? AND manual=1`).bind(day).all();
  const manualKeys = new Set(manualR.results.map(e => `${e.room}|${e.kind}|${e.title}`));
  const manualWorkR = await db.prepare(`SELECT wkey FROM kakao_works WHERE day=? AND manual=1`).bind(day).all();
  const seenWork = new Set(manualWorkR.results.map(w => w.wkey));
  const prevWorkIds = new Set(prevWorkR.results.map(w => w.id));
  const hhmm = (s) => (/^\d{1,2}:\d{2}$/.test(String(s || '').trim()) ? String(s).trim().padStart(5, '0') : '');
  const stmts = [
    db.prepare(`DELETE FROM kakao_works WHERE day=? AND manual=0`).bind(day),
    // 다시 분석하면 그날 자동 생성분은 교체하되, 사람이 체크한(manual) 항목은 보존
    db.prepare(`DELETE FROM kakao_events WHERE day=? AND manual=0`).bind(day),
    db.prepare(`INSERT INTO kakao_analysis(day, summary, msg_count, truncated, model, analyzed_at) VALUES(?,?,?,?,?,?)
                ON CONFLICT(day) DO UPDATE SET summary=excluded.summary, msg_count=excluded.msg_count, truncated=excluded.truncated, model=excluded.model, analyzed_at=excluded.analyzed_at`)
      .bind(day, parsed.summary || '', msgs.length, truncated ? 1 : 0, data.model || model, now.ts),
  ];
  const seenEv = new Set();
  for (const e of parsed.events || []) {
    if (manualKeys.has(`${e.room}|${e.kind}|${e.title}`)) continue;
    const ek = workKey(e.room, e.kind + e.title);
    if (seenEv.has(ek)) continue; // 같은 이벤트 중복 방지
    seenEv.add(ek);
    stmts.push(db.prepare(`INSERT INTO kakao_events(day, room, kind, title, detail, who, at, status, manual, updated_at) VALUES(?,?,?,?,?,?,?,?,0,?)`)
      .bind(day, e.room, e.kind, e.title, e.detail, e.who, e.at, e.status === 'done' ? 'done' : 'open', now.ts));
  }
  // 작업 기록: 같은 방·같은 작업명은 한 건만 (AI가 합치지 못한 경우의 안전장치 — 시각·특징은 병합)
  const works = [];
  const byKey = {};
  for (const w of parsed.works || []) {
    const key = workKey(w.room, w.title);
    if (seenWork.has(key)) continue; // 사람이 수정한 기록이 이미 있음
    const s = hhmm(w.start), e = hhmm(w.end);
    if (byKey[key]) {
      const a = byKey[key];
      if (s && (!a.start || s < a.start)) a.start = s;
      if (e && (!a.end || e > a.end)) a.end = e;
      if (w.status === '완료' || w.status === '중단') a.status = w.status;
      if (w.features && !a.features.includes(w.features)) a.features += (a.features ? ' / ' : '') + w.features;
      for (const f of ['place', 'company', 'people', 'equipment']) if (!a[f] && w[f]) a[f] = w[f];
      continue;
    }
    byKey[key] = { ...w, key, start: s, end: e, features: w.features || '' };
    works.push(byKey[key]);
  }
  for (const w of works) {
    stmts.push(db.prepare(`INSERT INTO kakao_works(day, room, wkey, title, place, company, start_at, end_at, status, features, people, equipment, manual, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)`)
      .bind(day, w.room, w.key, w.title, w.place || '', w.company || '', w.start, w.end, KAKAO_WORK_STATUS.includes(w.status) ? w.status : '진행', w.features, w.people || '', w.equipment || '', now.ts));
  }
  let worksClosed = 0;
  for (const u of parsed.works_update || []) {
    if (!prevWorkIds.has(u.id)) continue; // 목록에 없던 id는 무시(환각 방어)
    worksClosed++;
    stmts.push(db.prepare(`UPDATE kakao_works SET status=?, end_at=?, note=?, updated_at=? WHERE id=? AND manual=0`)
      .bind(KAKAO_WORK_STATUS.includes(u.status) ? u.status : '완료', `${day.slice(5)} ${hhmm(u.end) || ''}`.trim(), `${day} 대화에서 종료 확인: ${String(u.evidence).slice(0, 200)}`, now.ts, u.id));
  }

  let resolved = 0;
  for (const rp of parsed.resolved_prev || []) {
    if (!prevIds.has(rp.id)) continue; // 목록에 없던 id는 무시(환각 방어)
    resolved++;
    stmts.push(db.prepare(`UPDATE kakao_events SET status='done', note=?, updated_at=? WHERE id=? AND manual=0`)
      .bind(`${day} 대화에서 완료 확인: ${String(rp.evidence).slice(0, 200)}`, now.ts, rp.id));
  }
  await db.batch(stmts);
  return { ok: true, day, msgCount: msgs.length, works: works.length, worksClosed, events: (parsed.events || []).length, resolvedPrev: resolved, truncated, model: data.model || model };
}

/* =====================================================================
 * 현장메모 — 순시용 메모 (본문 + 엑셀 표(서식 그대로) / 이미지 블록)
 * =====================================================================
 * 원본: GitHub 0toher0/memo (Streamlit memo_attach)의 붙여넣기·렌더 방식을 앱용으로 옮김.
 * 저장소: 같은 D1(KAKAO_DB). 블록 하나 = 한 행(D1 행 크기 상한 2MB 때문에 블록별로 분리).
 * 인증(v2.9.0~): 앱 공유 토큰 또는 ADMIN_PASS — 현장톡과 동일(kakaoMemoAuthOk).
 *   GET  /memo/list?from=&to=        날짜 범위 메모 목록(블록 개수 포함)
 *   GET  /memo/note?id=              메모 + 블록 전체
 *   POST /memo/note {id?, day, title, body}   생성/수정
 *   POST /memo/note-delete {id}       메모와 블록 삭제
 *   POST /memo/block {note_id, kind:'table'|'image'|'text', caption, payload}
 *   POST /memo/note 에 rev를 같이 보내면, 다른 기기가 먼저 저장했을 때 덮어쓰지 않고 409 conflict
 *   POST /memo/block-update {id, caption?, payload?}
 *   POST /memo/block-cell {id, r, c, v}   표 한 칸만 저장(동시 체크해도 안 덮어씀)
 *   POST /memo/block-delete {id}
 *   POST /memo/block-move {id, dir:-1|1}
 */
let MEMO_SCHEMA_READY = false;
const MEMO_MAX_PAYLOAD = 1900000; // D1 행 크기 상한(2,000,000 bytes) 아래로

async function memoSchema(db) {
  if (MEMO_SCHEMA_READY) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS memo_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, title TEXT, body TEXT, created_at TEXT, updated_at TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_memo_notes_day ON memo_notes(day)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS memo_blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id INTEGER NOT NULL, ord INTEGER NOT NULL, kind TEXT NOT NULL, caption TEXT, payload TEXT NOT NULL, created_at TEXT, updated_at TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_memo_blocks_note ON memo_blocks(note_id, ord)`),
  ]);
  // v2.8.0: 관리자 전용 참고문서(법령정리 중 Role별·판례·회의대응 등 — 공개 저장소에 두지 않는 내용)
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_docs (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT)`).run();
  // v2.7.0: 제목·본문 동시 수정 감지용 버전 번호 (이미 있으면 에러 → 무시)
  try { await db.prepare(`ALTER TABLE memo_notes ADD COLUMN rev INTEGER NOT NULL DEFAULT 0`).run(); } catch (e) { /* 이미 있음 */ }
  MEMO_SCHEMA_READY = true;
}

async function handleMemo(request, env, url, cors) {
  const sub = url.pathname.replace(/^\/+/, '').split('/')[1] || '';
  let body = Object.fromEntries(url.searchParams.entries());
  if (request.method === 'POST') {
    try { Object.assign(body, await request.json()); } catch (e) { return json({ error: 'bad_json' }, 400, cors); }
  }
  if (!kakaoMemoAuthOk(request, env, body)) return json({ error: 'auth_failed' }, 401, cors); // 관리자 암호 불필요(앱 토큰)
  if (!env.KAKAO_DB) return json({ error: 'kakao_db_not_bound' }, 500, cors);
  const db = env.KAKAO_DB;
  await memoSchema(db);
  const now = kstNow();
  const needPost = () => request.method !== 'POST' ? json({ error: 'method_not_allowed' }, 405, cors) : null;

  if (sub === 'list') {
    const from = String(body.from || '2000-01-01'), to = String(body.to || '2999-12-31');
    const r = await db.prepare(`SELECT n.id, n.day, n.title, substr(n.body,1,80) AS preview, n.updated_at,
        (SELECT COUNT(*) FROM memo_blocks b WHERE b.note_id=n.id AND b.kind='table') AS tables,
        (SELECT COUNT(*) FROM memo_blocks b WHERE b.note_id=n.id AND b.kind='image') AS images
      FROM memo_notes n WHERE n.day BETWEEN ? AND ? ORDER BY n.day DESC, n.id DESC`).bind(from, to).all(); // 개수 제한 없음 — 오래된 메모도 항상 목록에
    return json({ today: now.day, notes: r.results }, 200, cors);
  }

  if (sub === 'note' && request.method === 'GET') {
    const id = parseInt(body.id, 10);
    const [n, b] = await db.batch([
      db.prepare(`SELECT * FROM memo_notes WHERE id=?`).bind(id),
      db.prepare(`SELECT id, ord, kind, caption, payload, updated_at FROM memo_blocks WHERE note_id=? ORDER BY ord, id`).bind(id),
    ]);
    if (!n.results[0]) return json({ error: 'not_found' }, 404, cors);
    return json({ note: n.results[0], blocks: b.results.map(x => ({ ...x, payload: JSON.parse(x.payload) })) }, 200, cors);
  }

  if (sub === 'note') {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(body.day || '')) ? body.day : now.day;
    const title = String(body.title || '').slice(0, 200), text = String(body.body || '').slice(0, 200000);
    const id = parseInt(body.id, 10);
    if (id) {
      // 동시 수정 방지: 앱이 마지막으로 받은 rev와 같을 때만 덮어쓴다.
      // 다른 기기가 먼저 저장해 rev가 올라갔으면 덮어쓰지 않고 conflict + 서버 최신본을 돌려준다.
      const baseRev = body.rev === undefined || body.rev === null ? null : parseInt(body.rev, 10);
      const r = baseRev === null
        ? await db.prepare(`UPDATE memo_notes SET day=?, title=?, body=?, rev=rev+1, updated_at=? WHERE id=?`).bind(day, title, text, now.ts, id).run()
        : await db.prepare(`UPDATE memo_notes SET day=?, title=?, body=?, rev=rev+1, updated_at=? WHERE id=? AND rev=?`).bind(day, title, text, now.ts, id, baseRev).run();
      const cur = await db.prepare(`SELECT * FROM memo_notes WHERE id=?`).bind(id).first();
      if (!cur) return json({ error: 'not_found' }, 404, cors);
      if (!r.meta.changes) return json({ error: 'conflict', note: cur }, 409, cors);
      return json({ ok: true, id, rev: cur.rev }, 200, cors);
    }
    const r = await db.prepare(`INSERT INTO memo_notes(day, title, body, created_at, updated_at) VALUES(?,?,?,?,?)`).bind(day, title, text, now.ts, now.ts).run();
    return json({ ok: true, id: r.meta.last_row_id, rev: 0 }, 200, cors);
  }

  if (sub === 'note-delete') {
    const e = needPost(); if (e) return e;
    const id = parseInt(body.id, 10);
    await db.batch([
      db.prepare(`DELETE FROM memo_blocks WHERE note_id=?`).bind(id),
      db.prepare(`DELETE FROM memo_notes WHERE id=?`).bind(id),
    ]);
    return json({ ok: true }, 200, cors);
  }

  if (sub === 'block') {
    const e = needPost(); if (e) return e;
    const noteId = parseInt(body.note_id, 10);
    const kind = ['table', 'image', 'text', 'audio'].includes(body.kind) ? body.kind : null; // v3.11.0: audio = 점검메모 음성 녹음
    if (!noteId || !kind || !body.payload) return json({ error: 'bad_payload' }, 400, cors);
    if (kind === 'audio' && !/^data:audio\//.test(String(body.payload.data || ''))) return json({ error: 'bad_payload' }, 400, cors);
    const payload = JSON.stringify(body.payload);
    if (payload.length > MEMO_MAX_PAYLOAD) return json({ error: 'too_large', bytes: payload.length, max: MEMO_MAX_PAYLOAD }, 413, cors);
    const mx = await db.prepare(`SELECT COALESCE(MAX(ord),0) AS m FROM memo_blocks WHERE note_id=?`).bind(noteId).first();
    const r = await db.prepare(`INSERT INTO memo_blocks(note_id, ord, kind, caption, payload, created_at, updated_at) VALUES(?,?,?,?,?,?,?)`)
      .bind(noteId, (mx ? mx.m : 0) + 1, kind, String(body.caption || '').slice(0, 300), payload, now.ts, now.ts).run();
    await db.prepare(`UPDATE memo_notes SET updated_at=? WHERE id=?`).bind(now.ts, noteId).run();
    return json({ ok: true, id: r.meta.last_row_id }, 200, cors);
  }

  if (sub === 'block-update') {
    const e = needPost(); if (e) return e;
    const id = parseInt(body.id, 10);
    const cur = await db.prepare(`SELECT * FROM memo_blocks WHERE id=?`).bind(id).first();
    if (!cur) return json({ error: 'not_found' }, 404, cors);
    const payload = body.payload !== undefined ? JSON.stringify(body.payload) : cur.payload;
    if (payload.length > MEMO_MAX_PAYLOAD) return json({ error: 'too_large' }, 413, cors);
    const caption = body.caption !== undefined ? String(body.caption).slice(0, 300) : cur.caption;
    await db.batch([
      db.prepare(`UPDATE memo_blocks SET caption=?, payload=?, updated_at=? WHERE id=?`).bind(caption, payload, now.ts, id),
      db.prepare(`UPDATE memo_notes SET updated_at=? WHERE id=?`).bind(now.ts, cur.note_id),
    ]);
    return json({ ok: true, id }, 200, cors);
  }

  // 표 한 칸만 저장 (순시 체크). 서버에서 최신 표를 읽어 그 칸만 바꾸므로
  // 두 기기에서 서로 다른 칸을 동시에 체크해도 서로 덮어쓰지 않는다.
  if (sub === 'block-cell') {
    const e = needPost(); if (e) return e;
    const id = parseInt(body.id, 10), r = parseInt(body.r, 10), c = parseInt(body.c, 10);
    const cur = await db.prepare(`SELECT * FROM memo_blocks WHERE id=? AND kind='table'`).bind(id).first();
    if (!cur) return json({ error: 'not_found' }, 404, cors);
    const p = JSON.parse(cur.payload);
    const cell = p.grid && p.grid[r] && p.grid[r][c];
    if (!cell) return json({ error: 'bad_cell' }, 400, cors);
    cell.v = String(body.v == null ? '' : body.v).slice(0, 2000);
    await db.batch([
      db.prepare(`UPDATE memo_blocks SET payload=?, updated_at=? WHERE id=?`).bind(JSON.stringify(p), now.ts, id),
      db.prepare(`UPDATE memo_notes SET updated_at=? WHERE id=?`).bind(now.ts, cur.note_id),
    ]);
    return json({ ok: true, id, r, c, v: cell.v }, 200, cors);
  }

  if (sub === 'block-delete') {
    const e = needPost(); if (e) return e;
    await db.prepare(`DELETE FROM memo_blocks WHERE id=?`).bind(parseInt(body.id, 10)).run();
    return json({ ok: true }, 200, cors);
  }

  if (sub === 'block-move') {
    const e = needPost(); if (e) return e;
    const id = parseInt(body.id, 10), dir = body.dir === -1 || body.dir === '-1' ? -1 : 1;
    const cur = await db.prepare(`SELECT id, note_id, ord FROM memo_blocks WHERE id=?`).bind(id).first();
    if (!cur) return json({ error: 'not_found' }, 404, cors);
    const nb = await db.prepare(dir < 0
      ? `SELECT id, ord FROM memo_blocks WHERE note_id=? AND ord<? ORDER BY ord DESC LIMIT 1`
      : `SELECT id, ord FROM memo_blocks WHERE note_id=? AND ord>? ORDER BY ord ASC LIMIT 1`).bind(cur.note_id, cur.ord).first();
    if (!nb) return json({ ok: true, moved: false }, 200, cors);
    await db.batch([
      db.prepare(`UPDATE memo_blocks SET ord=? WHERE id=?`).bind(nb.ord, cur.id),
      db.prepare(`UPDATE memo_blocks SET ord=? WHERE id=?`).bind(cur.ord, nb.id),
    ]);
    return json({ ok: true, moved: true }, 200, cors);
  }

  // 관리자 전용 참고문서 조회 GET /memo/admin-doc?key=legal (내용은 wrangler로 D1에 직접 넣음)
  if (sub === 'admin-doc') {
    const row = await db.prepare(`SELECT json, updated_at FROM admin_docs WHERE key=?`).bind(String(body.key || '')).first();
    if (!row) return json({ error: 'not_found' }, 404, cors);
    return json({ key: body.key, updated_at: row.updated_at, doc: JSON.parse(row.json) }, 200, cors);
  }

  return json({ error: 'unknown_memo_route', sub }, 404, cors);
}