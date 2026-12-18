'use strict';

/**
 * 블로그 콘텐츠 비서실 · 회의 API
 * ------------------------------------------------------------
 * Vercel Serverless Function (Node.js 18+ / global fetch).
 * 외부 npm 패키지 의존성 0개.
 *
 * POST /api/meeting
 *   body: {
 *     topic: "글 주제",
 *     models: { openaiKey, claudeKey, geminiKey },
 *     blogContext: "참고 자료(선택)",
 *     roles: ["researcher","title","writer","factchecker"],   // 선택(기본: 전체)
 *     modelOverrides: { openai, claude, gemini }              // 선택: 모델 이름 변경
 *   }
 *   응답: { ok, topic, opinions[], final{}, models[], elapsedMs }
 *
 * GET /api/meeting  → 배포 상태 확인용 정보
 *
 * API 키는 요청 본문으로만 받아 각 AI 회사로 그대로 전달하며,
 * 이 함수는 어떤 키도 저장하지 않습니다.
 */

const TIMEOUT_MS = 28000; // 모델 1회 호출 제한 시간
const MAX_BODY_BYTES = 40000;

// ── 사용할 수 있는 AI 제공자 ─────────────────────────────────
const PROVIDERS = {
  openai: {
    id: 'openai',
    label: 'OpenAI GPT',
    keyField: 'openaiKey',
    defaultModel: process.env.OPENAI_MODEL || 'gpt-6-luna',
    keyPrefix: 'sk-'
  },
  claude: {
    id: 'claude',
    label: 'Anthropic Claude',
    keyField: 'claudeKey',
    defaultModel: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    keyPrefix: 'sk-ant-'
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    keyField: 'geminiKey',
    defaultModel: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
    keyPrefix: 'AIza'
  }
};

// 최종 종합 초안을 맡길 순서 (앞에 있는 모델이 있으면 그 모델이 씁니다)
const CHIEF_ORDER = ['claude', 'openai', 'gemini'];

// ── 비서실 공통 인격 ─────────────────────────────────────────
const PERSONA = [
  "당신은 네이버 블로그 '청년농부 하린파파'의 콘텐츠 비서실에서 일하는 참모입니다.",
  "블로그 주인은 인천 강화도에서 쌀을 짓는 청년 농부이고, 블로그는 '논에서 밥상까지, 강화의 제철을 전합니다'를 내세웁니다.",
  "독자는 강화·인천 지역 주민, 귀농·청년농에 관심 있는 30~60대, 제철 먹거리와 농촌 생활을 궁금해하는 사람들입니다.",
  "문체는 담백한 한국어입니다. 과장, 낚시성 제목, 확인되지 않은 수치를 쓰지 않습니다.",
  "정책·가격·통계처럼 틀리면 큰일 나는 숫자는 '확인 필요'로 분명히 표시합니다."
].join('\n');

// ── 역할 정의 ───────────────────────────────────────────────
const ROLES = [
  {
    id: 'researcher',
    label: '리서처',
    task:
      '주제의 배경과 최근 흐름을 정리하고, 독자가 실제로 궁금해할 지점을 짚습니다. ' +
      '강화 지역(강화읍·화도면·길상면 등)이나 농사 현장과 연결되는 사실, 취재·확인이 필요한 항목을 뽑습니다.',
    schema:
      '{"opinion":"3~6문장 총평","keyFacts":["배경·사실 3~5개 (확인 필요하면 끝에 (확인 필요) 표시)"],"questions":["취재·확인 항목 3~5개"]}'
  },
  {
    id: 'title',
    label: '제목·키워드',
    task:
      '네이버 검색 유입을 노리는 제목 후보와 키워드·태그를 제안합니다. ' +
      '네이버 모바일 홈판(홈피드) 노출을 노리는 각도도 함께 짚습니다.',
    schema:
      '{"opinion":"3~5문장 총평","titles":["제목 후보 5개 (20~32자, 낚시 없이 궁금하게)"],"keywords":["검색 키워드·태그 12~18개 (조사 없이 명사형)"],"homeBoard":"홈판 노출을 노리는 한 줄 전략"}'
  },
  {
    id: 'writer',
    label: '작가',
    task:
      '독자가 끝까지 읽는 구성을 설계합니다. 도입 훅, 소제목 4~6개, 단락별로 할 말, 마무리의 행동 제안까지 잡습니다. ' +
      '블로그 주인의 1인칭 경험담이 자연스럽게 들어갈 자리를 표시합니다.',
    schema:
      '{"opinion":"3~6문장 총평","outline":["소제목 — 단락별 요지 (4~6개)"],"sample":"도입부 샘플 2~3문단"}'
  },
  {
    id: 'factchecker',
    label: '팩트체커',
    task:
      '이 주제로 글을 쓸 때 틀리기 쉬운 사실, 과장·오해 소지, 법적·정책적 리스크(보조금·가격·효능·원산지 표현)를 짚고, ' +
      '반드시 원문으로 확인해야 할 출처를 제시합니다.',
    schema:
      '{"opinion":"3~5문장 총평","flags":[{"claim":"위험한 주장","why":"왜 위험한지","fix":"이렇게 고치기"}],"sources":["확인할 원문·기관 3~5개"]}'
  }
];

const ROLE_IDS = ROLES.map(function (r) { return r.id; });

// ── 유틸 ────────────────────────────────────────────────────
function str(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return max ? trimmed.slice(0, max) : trimmed;
}

function modelName(value, fallback) {
  const name = str(value, 64);
  return /^[A-Za-z0-9._:\-]{2,64}$/.test(name) ? name : fallback;
}

function clampList(list, maxItems, maxLen) {
  if (!Array.isArray(list)) return [];
  return list
    .map(function (item) {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const parts = [];
        Object.keys(item).forEach(function (key) {
          const v = item[key];
          if (typeof v === 'string' && v.trim()) parts.push(v.trim());
        });
        return parts.join(' — ');
      }
      return '';
    })
    .filter(Boolean)
    .map(function (s) { return s.slice(0, maxLen || 400); })
    .slice(0, maxItems || 12);
}

/** 모델 답변에서 JSON 객체 하나를 뽑아냅니다. 실패하면 null. */
function extractJson(text) {
  if (!text) return null;
  let body = String(text).trim();
  body = body.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const first = body.indexOf('{');
  const last = body.lastIndexOf('}');
  if (first !== -1 && last > first) body = body.slice(first, last + 1);
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    if (req.body && typeof req.body === 'object') return resolve(req.body);
    if (typeof req.body === 'string') {
      try {
        return resolve(JSON.parse(req.body || '{}'));
      } catch (err) {
        return reject(new Error('요청 본문이 올바른 JSON이 아닙니다.'));
      }
    }
    let raw = '';
    let size = 0;
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('요청이 너무 큽니다. 주제와 참고 자료를 줄여 주세요.'));
        return;
      }
      raw += chunk;
    });
    req.on('end', function () {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('요청 본문이 올바른 JSON이 아닙니다.'));
      }
    });
    req.on('error', reject);
  });
}

function applyCors(res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function providerError(provider, status, payload, rawText) {
  let detail = '';
  if (payload) {
    if (payload.error) {
      detail = str(payload.error.message || payload.error.status || '', 300);
      if (!detail && typeof payload.error === 'string') detail = payload.error.slice(0, 300);
    } else if (typeof payload.message === 'string') {
      detail = payload.message.slice(0, 300);
    }
  }
  if (!detail && rawText) detail = String(rawText).slice(0, 300);

  let message;
  if (status === 401 || status === 403) {
    message = provider.label + ' API 키가 올바르지 않거나 권한이 없습니다. 설정에서 키를 다시 확인해 주세요.';
  } else if (status === 404) {
    message = provider.label + ' 모델을 찾을 수 없습니다. 설정의 모델 이름을 확인해 주세요.';
  } else if (status === 429) {
    message = provider.label + ' 요청 한도를 넘었습니다. 잠시 뒤 다시 시도하거나 결제·한도 설정을 확인해 주세요.';
  } else if (status === 400) {
    message = provider.label + ' 요청을 거부했습니다. 모델 이름이나 입력 내용을 확인해 주세요.';
  } else if (status >= 500) {
    message = provider.label + ' 서버가 응답하지 않습니다. 잠시 뒤 다시 시도해 주세요.';
  } else {
    message = provider.label + ' 요청이 실패했습니다 (HTTP ' + status + ').';
  }
  return { status: status, message: message, detail: detail };
}

// ── 각 AI 호출 ──────────────────────────────────────────────
async function postJson(url, headers, payload) {
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const rawText = await resp.text();
    let data = null;
    try { data = JSON.parse(rawText); } catch (err) { data = null; }
    return { ok: resp.ok, status: resp.status, data: data, rawText: rawText };
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAI(apiKey, model, system, user, maxTokens) {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
  const url = 'https://api.openai.com/v1/chat/completions';
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey };

  // 새 세대 모델은 max_completion_tokens 를 쓰고 temperature 를 거부합니다.
  // 구 세대 모델만 max_tokens 를 받습니다. 파라미터 때문에 거절되면 한 번만 다시 보냅니다.
  const bodies = [
    { model: model, messages: messages, max_completion_tokens: maxTokens, reasoning_effort: 'none' },
    { model: model, messages: messages, max_completion_tokens: maxTokens },
    { model: model, messages: messages, max_tokens: maxTokens }
  ];

  let result = null;
  for (let attempt = 0; attempt < bodies.length; attempt += 1) {
    result = await postJson(url, headers, bodies[attempt]);
    if (result.ok) break;
    const detail = (result.data && result.data.error && String(result.data.error.message || '')) || result.rawText || '';
    const paramIssue = result.status === 400 && /max_completion_tokens|max_tokens|reasoning_effort|unsupported|not supported/i.test(detail);
    if (!paramIssue || attempt === bodies.length - 1) break;
  }

  if (!result.ok) throw providerError(PROVIDERS.openai, result.status, result.data, result.rawText);
  const choice = result.data && result.data.choices && result.data.choices[0];
  const text = choice && choice.message && choice.message.content;
  if (!text) throw { status: 502, message: 'OpenAI가 빈 답변을 보냈습니다. 다시 시도해 주세요.', detail: '' };
  return String(text);
}

async function callClaude(apiKey, model, system, user, maxTokens) {
  const result = await postJson(
    'https://api.anthropic.com/v1/messages',
    {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    {
      model: model,
      max_tokens: maxTokens,
      system: system,
      messages: [{ role: 'user', content: user }]
    }
  );
  if (!result.ok) throw providerError(PROVIDERS.claude, result.status, result.data, result.rawText);
  const blocks = (result.data && result.data.content) || [];
  const text = blocks
    .filter(function (b) { return b && b.type === 'text'; })
    .map(function (b) { return b.text; })
    .join('\n');
  if (!text) throw { status: 502, message: 'Claude가 빈 답변을 보냈습니다. 다시 시도해 주세요.', detail: '' };
  return text;
}

async function callGemini(apiKey, model, system, user, maxTokens) {
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) +
    ':generateContent?key=' +
    encodeURIComponent(apiKey);
  const result = await postJson(
    url,
    { 'Content-Type': 'application/json' },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { maxOutputTokens: maxTokens }
    }
  );
  if (!result.ok) throw providerError(PROVIDERS.gemini, result.status, result.data, result.rawText);
  const candidates = (result.data && result.data.candidates) || [];
  const parts = (candidates[0] && candidates[0].content && candidates[0].content.parts) || [];
  const text = parts.map(function (p) { return p && p.text ? p.text : ''; }).join('\n');
  if (!text) {
    const blocked = result.data && result.data.promptFeedback && result.data.promptFeedback.blockReason;
    throw {
      status: 502,
      message: blocked
        ? 'Gemini가 이 주제의 답변을 보류했습니다 (' + blocked + '). 주제를 조금 바꿔 보세요.'
        : 'Gemini가 빈 답변을 보냈습니다. 다시 시도해 주세요.',
      detail: ''
    };
  }
  return text;
}

function callModel(provider, apiKey, model, system, user, maxTokens) {
  if (provider === 'openai') return callOpenAI(apiKey, model, system, user, maxTokens);
  if (provider === 'claude') return callClaude(apiKey, model, system, user, maxTokens);
  if (provider === 'gemini') return callGemini(apiKey, model, system, user, maxTokens);
  return Promise.reject(new Error('알 수 없는 제공자입니다: ' + provider));
}

// ── 프롬프트 ────────────────────────────────────────────────
function rolePrompt(role, topic, blogContext) {
  const lines = [
    '[주제]',
    topic,
    ''
  ];
  if (blogContext) {
    lines.push('[참고 자료 / 최근 글 맥락]', blogContext, '');
  }
  lines.push(
    '[이번 회의에서 당신이 맡은 역할]',
    role.label + ' — ' + role.task,
    '',
    '[출력 규칙]',
    '- 아래 형식의 JSON 객체 하나만 출력합니다. 설명, 인사말, 코드펜스(```) 없이.',
    '- 모든 값은 한국어로 씁니다.',
    '- 확인되지 않은 수치·정책·가격은 단정하지 말고 (확인 필요)를 붙입니다.',
    '- 문장은 짧게, 실제로 글을 쓸 때 바로 쓸 수 있게 구체적으로.',
    '',
    role.schema
  );
  return lines.join('\n');
}

function synthesisPrompt(topic, blogContext, opinions, finalRoleLabel) {
  const minutes = opinions
    .map(function (o) {
      return '■ ' + o.roleLabel + ' (' + o.modelLabel + ')\n' + o.text;
    })
    .join('\n\n');

  const lines = [
    '[주제]',
    topic,
    ''
  ];
  if (blogContext) lines.push('[참고 자료]', blogContext, '');
  lines.push(
    '[비서실 회의록]',
    minutes,
    '',
    '[당신의 일]',
    '위 회의록을 종합해, 블로그 주인이 바로 다듬어 발행할 수 있는 최종 초안을 만듭니다.',
    '- 제목: 하나. 20~32자, 검색어가 앞쪽에 오게.',
    '- 초안: plain text 1,000~1,600자. 소제목 줄과 본문 문단으로 구성하고 문단 사이는 빈 줄 하나.',
    '  인사말·설명·목록 기호 없이 글 자체만. 1인칭 농부의 목소리로 담백하게, 과장 없이.',
    '  확인되지 않은 수치는 (확인 필요)로 남깁니다.',
    '- 태그: 네이버 블로그 태그 10~15개 (# 없이).',
    '- 홈판: 모바일 홈피드 노출을 노린 키워드 조합 3~5개.',
    '- 체크리스트: 발행 전에 주인이 확인할 것 4~6개.',
    '',
    '[출력 규칙]',
    '아래 형식의 JSON 객체 하나만 출력합니다. 코드펜스 없이.',
    '{"title":"","subtitle":"한 줄 부제","draft":"","tags":[],"homeTags":[],"checklist":[],"note":"회의 요약 한 줄"}'
  );
  return { system: PERSONA, user: lines.join('\n'), chief: finalRoleLabel };
}

// ── 핸들러 ──────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  applyCors(res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method === 'GET') {
    res.status(200).json({
      ok: true,
      service: '블로그 콘텐츠 비서실 · 회의 API',
      method: 'POST /api/meeting',
      roles: ROLES.map(function (r) { return { id: r.id, label: r.label }; }),
      defaultModels: {
        openai: PROVIDERS.openai.defaultModel,
        claude: PROVIDERS.claude.defaultModel,
        gemini: PROVIDERS.gemini.defaultModel
      },
      note: 'API 키는 요청 본문으로만 받으며 서버에 저장하지 않습니다.'
    });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: { message: 'POST 요청만 지원합니다.' } });
    return;
  }

  const startedAt = Date.now();

  try {
    const body = await readBody(req).catch(function (err) {
      throw { status: 400, message: err.message };
    });

    const topic = str(body.topic, 500);
    if (topic.length < 2) {
      res.status(400).json({ ok: false, error: { message: '주제를 두 글자 이상 적어 주세요.' } });
      return;
    }
    const blogContext = str(body.blogContext, 6000);

    const incomingKeys = body.models && typeof body.models === 'object' ? body.models : {};
    const overrides = body.modelOverrides && typeof body.modelOverrides === 'object' ? body.modelOverrides : {};

    // 키가 있는 제공자만 참여
    const participants = [];
    ['openai', 'claude', 'gemini'].forEach(function (id) {
      const provider = PROVIDERS[id];
      const key = str(incomingKeys[provider.keyField], 200);
      if (key.length >= 8) {
        participants.push({ provider: id, apiKey: key, model: modelName(overrides[id], provider.defaultModel) });
      }
    });

    if (!participants.length) {
      res.status(400).json({
        ok: false,
        error: { message: '사용할 AI 키가 없습니다. 설정에서 OpenAI·Claude·Gemini 중 하나 이상의 키를 저장해 주세요.' }
      });
      return;
    }

    // 역할 선택 (없으면 전체)
    let roleIds = Array.isArray(body.roles) && body.roles.length
      ? body.roles.filter(function (id) { return ROLE_IDS.indexOf(id) !== -1; })
      : ROLE_IDS.slice();
    if (!roleIds.length) roleIds = ROLE_IDS.slice();

    // 역할을 참여 모델에 고르게 배분
    const jobs = roleIds.map(function (roleId, index) {
      const role = ROLES.find(function (r) { return r.id === roleId; });
      const participant = participants[index % participants.length];
      return { role: role, participant: participant };
    });

    // 1단계: 역할별 의견을 병렬로
    const settled = await Promise.allSettled(
      jobs.map(function (job) {
        const provider = PROVIDERS[job.participant.provider];
        return callModel(
          job.participant.provider,
          job.participant.apiKey,
          job.participant.model,
          PERSONA,
          rolePrompt(job.role, topic, blogContext),
          job.role.id === 'writer' ? 2000 : 1600
        );
      })
    );

    const opinions = settled.map(function (outcome, index) {
      const job = jobs[index];
      const provider = PROVIDERS[job.participant.provider];
      const base = {
        role: job.role.id,
        roleLabel: job.role.label,
        provider: provider.id,
        modelLabel: provider.label,
        model: job.participant.model
      };

      if (outcome.status === 'rejected') {
        const reason = outcome.reason || {};
        const isAbort = reason.name === 'AbortError';
        return Object.assign({}, base, {
          ok: false,
          text: '',
          error: {
            message: isAbort
              ? provider.label + ' 응답이 ' + Math.round(TIMEOUT_MS / 1000) + '초를 넘어 끊겼습니다. 다시 시도해 주세요.'
              : str(reason.message, 400) || '알 수 없는 오류가 발생했습니다.',
            detail: str(reason.detail, 400)
          }
        });
      }

      const raw = outcome.value;
      const parsed = extractJson(raw);
      const opinionText = parsed && typeof parsed.opinion === 'string' ? parsed.opinion.trim() : '';
      const notes = [];
      if (parsed) {
        if (Array.isArray(parsed.titles)) notes.push.apply(notes, parsed.titles);
        if (Array.isArray(parsed.keyFacts)) notes.push.apply(notes, parsed.keyFacts);
        if (Array.isArray(parsed.questions)) notes.push.apply(notes, parsed.questions);
        if (Array.isArray(parsed.outline)) notes.push.apply(notes, parsed.outline);
        if (Array.isArray(parsed.keywords)) notes.push.apply(notes, parsed.keywords);
        if (Array.isArray(parsed.flags)) notes.push.apply(notes, parsed.flags);
        if (Array.isArray(parsed.sources)) notes.push.apply(notes, parsed.sources);
        if (typeof parsed.sample === 'string' && parsed.sample.trim()) notes.push(parsed.sample.trim());
        if (typeof parsed.homeBoard === 'string' && parsed.homeBoard.trim()) notes.push(parsed.homeBoard.trim());
      }

      return Object.assign({}, base, {
        ok: true,
        text: opinionText || str(raw, 1500),
        notes: clampList(notes, 10, 600),
        raw: str(raw, 3000)
      });
    });

    const usable = opinions.filter(function (o) { return o.ok && o.text; });
    if (!usable.length) {
      res.status(502).json({
        ok: false,
        error: { message: '모든 AI가 답하지 못했습니다. 키와 모델 이름을 확인한 뒤 다시 시도해 주세요.' },
        opinions: opinions
      });
      return;
    }

    // 2단계: 종합 초안
    // 답을 낸 모델 중 우선순위(Claude → OpenAI → Gemini)가 높은 모델이 씁니다.
    // 그 모델이 실패하면, 시간이 남아 있을 때 다음 모델로 한 번 더 시도합니다.
    const answered = {};
    usable.forEach(function (o) { answered[o.provider] = true; });

    const candidates = [];
    CHIEF_ORDER.forEach(function (id) {
      const found = participants.find(function (p) { return p.provider === id; });
      if (found && answered[id] && candidates.indexOf(found) === -1) candidates.push(found);
    });
    participants.forEach(function (p) {
      if (candidates.indexOf(p) === -1) candidates.push(p);
    });

    const prompt = synthesisPrompt(
      topic,
      blogContext,
      usable.map(function (o) {
        return { roleLabel: o.roleLabel, modelLabel: o.modelLabel, text: o.text };
      })
    );

    let final = null;
    let finalError = null;
    let chief = candidates[0];

    for (let attempt = 0; attempt < candidates.length; attempt += 1) {
      const candidate = candidates[attempt];
      const candidateProvider = PROVIDERS[candidate.provider];
      // 첫 시도가 실패한 뒤에는 남은 시간이 있을 때만 다음 모델로 넘어갑니다.
      if (attempt > 0 && Date.now() - startedAt > 32000) break;
      if (attempt > 0) chief = candidate;

      try {
        const rawFinal = await callModel(
          candidate.provider,
          candidate.apiKey,
          candidate.model,
          prompt.system,
          prompt.user,
          5000
        );
        const parsedFinal = extractJson(rawFinal);
        if (parsedFinal && typeof parsedFinal.draft === 'string' && parsedFinal.draft.trim()) {
          final = {
            title: str(parsedFinal.title, 200) || topic,
            subtitle: str(parsedFinal.subtitle, 200),
            draft: str(parsedFinal.draft, 6000),
            tags: clampList(parsedFinal.tags, 16, 40),
            homeTags: clampList(parsedFinal.homeTags, 6, 60),
            checklist: clampList(parsedFinal.checklist, 8, 200),
            note: str(parsedFinal.note, 300),
            writtenBy: candidateProvider.label,
            model: candidate.model
          };
          finalError = null;
          break;
        }
        finalError = {
          message: candidateProvider.label + '가 초안을 JSON 형식으로 보내지 않았습니다. 회의록은 그대로 남아 있습니다.',
          detail: str(rawFinal, 400)
        };
      } catch (err) {
        finalError = {
          message: str((err && err.message) || '종합 초안을 만들지 못했습니다.', 400),
          detail: str(err && err.detail, 400)
        };
      }
    }

    const chiefProvider = PROVIDERS[chief.provider];

    res.status(200).json({
      ok: true,
      topic: topic,
      opinions: opinions,
      final: final,
      finalError: finalError,
      models: participants.map(function (p) {
        return { provider: p.provider, label: PROVIDERS[p.provider].label, model: p.model };
      }),
      chief: { provider: chief.provider, label: chiefProvider.label, model: chief.model },
      elapsedMs: Date.now() - startedAt
    });
  } catch (err) {
    res.status(err && err.status ? err.status : 500).json({
      ok: false,
      error: {
        message: str((err && err.message) || '알 수 없는 오류가 발생했습니다.', 400),
        detail: str(err && err.detail, 400)
      }
    });
  }
};
