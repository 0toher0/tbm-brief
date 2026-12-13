---
name: skill-check
description: 이 프로젝트에서 새 에이전트(.claude/agents/*.md)나 새 스킬(.claude/skills/*/SKILL.md)을 만들거나 수정할 때 반드시 사용한다. "스킬 만들어줘", "에이전트 만들어줘" 같은 요청에서 트리거된다. 이 프로젝트의 실제 업무(TBM 앱 개발) 자체는 이 스킬의 범위가 아니다 — 그 업무를 처리하는 스킬/에이전트를 "만드는" 메타 단계에서만 쓴다.
---

# 스킬·에이전트 제작 체크리스트

이 프로젝트의 규정 원천은 두 곳뿐이다: **① 하네스 엔지니어링 책** (원문은 상위 허브 저장소 `reference/`에 있음, 이 저장소엔 없음), **② 앤트로픽 공식 문서**(code.claude.com/docs). 둘이 충돌하면 ②(공식 문서, 최신 사양)를 우선한다 — 책은 특정 시점의 설명이라 이후 사양이 바뀔 수 있기 때문이다.

> 이 파일은 상위 허브 저장소(거버넌스)의 `.claude/skills/skill-check/`에서 복사된 것입니다. 원본을 고치려면 거버넌스 저장소에서 고치고 여기도 다시 복사하세요.

## 절차

1. **먼저 필요성 판단**: 지금 만들려는 게 정말 새 파일이 필요한 반복 절차인가? 1회성이면 그냥 대화로 처리하고 스킬/에이전트로 승격하지 않는다 (하네스북 7장, Phase 4: 반복 관찰 후에만 승격).
2. **WHO vs HOW 판정**: "누가 맡을 역할"이면 에이전트(`.claude/agents/{name}.md`), "어떤 절차로 할지"면 스킬(`.claude/skills/{name}/SKILL.md`). 애매하면 하네스북 1-6절 참고.
3. 아래 표로 파일을 작성한다.
4. **공식 문서 교차검증**: WebFetch로 해당 문서를 다시 확인하고, 아래 표의 항목이 최신 사양과 맞는지 점검한다.
   - 에이전트: https://code.claude.com/docs/en/sub-agents
   - 스킬: https://code.claude.com/docs/en/skills
   - CLAUDE.md/메모리/rules: https://code.claude.com/docs/en/memory
   - 훅: https://code.claude.com/docs/en/hooks · 설정·권한: https://code.claude.com/docs/en/settings, https://code.claude.com/docs/en/permissions
   - 변경 이력: https://code.claude.com/docs/en/changelog (아래 표의 "버전" 표시 기능은 설치 버전이 그 이상이어야 동작 — `claude --version`)
5. 결과를 사용자에게 보고할 때 이 체크리스트 표를 함께 제시한다 (✅/⚠️/❌).

## 에이전트 체크리스트 (`.claude/agents/{name}.md`)

| 항목 | 기준 |
|---|---|
| 위치 | `.claude/agents/{name}.md` (프로젝트) 또는 `~/.claude/agents/{name}.md` (전역) |
| `name` | 필수. 공식 스펙: `:` 금지, `-`로 시작 금지, 256자 이내. 이 프로젝트 관례: 소문자+하이픈만, 폴더 안에서 고유. **파일명이 name과 같아야 할 필요는 없음** |
| `description` | 필수. 메인세션이 언제 위임할지 판단하는 근거 — 무엇을/어떤 기준으로/언제 3요소 포함 |
| `tools` / `disallowedTools` | 필요한 도구만 나열(쉼표 문자열 또는 YAML 리스트). 생략하면 전체 상속 — 도구 15개 이내 권장(하네스북: 많을수록 정확도 하락). 상속은 두되 일부만 빼려면 `disallowedTools` |
| `model` | 명시 권장(재현성). 값: `sonnet`/`opus`/`haiku`/`fable`/전체 모델 ID/`inherit`(생략시 기본) |
| `effort` | 선택. `low`/`medium`/`high`/`xhigh`/`max` — 감사·검증처럼 꼼꼼해야 하면 높게 |
| `permissionMode` | 선택. `default`/`acceptEdits`/`auto`/`dontAsk`/`bypassPermissions`/`plan`. **`bypassPermissions`는 쓰지 않는다**(안전 원칙) |
| `memory` | 선택. `user`/`project`/`local` — 에이전트가 세션을 넘어 배운 것을 쌓아야 할 때만(예: 반복 감사에서 자주 나는 드리프트) |
| `skills` | 선택. 에이전트 시작 시 미리 불러올 스킬 이름 목록 |
| `isolation` | 선택. `worktree` — 코드를 고치는 에이전트를 별도 작업 트리에서 돌릴 때 |
| 기타 | `maxTurns`, `background`, `color`(`red`/`blue`/`green`/`yellow`/`purple`/`orange`/`pink`/`cyan`), `hooks`, `mcpServers`, `initialPrompt`, `omitClaudeMd`(v2.1.271+), `autoCompactWindow`(v2.1.296+). 필드명은 camelCase, **모르는 필드는 경고 없이 무시**되므로 오타 주의 |
| 본문 | 시스템 프롬프트. 최소 "핵심 역할"+"작업 원칙"+"품질 자체 검증"은 포함. 팀모드 아니면 "팀 통신 프로토콜" 생략 가능 |
| 금지 | `type:` 필드는 공식 스펙에 없음(무시됨) |

## 스킬 체크리스트 (`.claude/skills/{name}/SKILL.md`)

| 항목 | 기준 |
|---|---|
| 위치 | 반드시 **폴더 안에 대문자 `SKILL.md`**. 단일 파일(`skills/이름.md`)로 만들면 인식 자체가 안 됨 |
| `name` | 선택 필드. 있으면 목록에 표시되는 이름일 뿐이고, **호출 명령어(`/이름`)는 항상 폴더명에서 온다**(에이전트의 `name`과 역할이 다름 — 에이전트는 필수+식별자, 스킬은 선택+표시용) |
| `description` | 동사(뭘 하는지) → 트리거 상황(사용자가 실제 쓸 표현) → 경계조건(이 스킬이 아닌 경우) 3단계로. 첫 문장에 핵심. `description`+`when_to_use` 합쳐 1,536자에서 잘림 |
| `when_to_use` | 선택(밑줄 표기). 트리거 표현이 길면 description에서 떼어 여기로 |
| 본문 | 500줄 넘으면 `references/`, `workflows/`로 분리(Progressive Disclosure). Why-First — 이유 없는 명령 나열 지양 |
| `allowed-tools` / `disallowed-tools` | 필요시만. 공백/쉼표 문자열 또는 YAML 리스트 |
| `disable-model-invocation` | 부작용 있는 작업(발송·삭제 등)이면 `true`로 — 사용자가 직접 `/이름`으로만 호출 |
| `user-invocable` | `false`면 `/` 메뉴에서 숨김(모델만 자동 호출하는 배경지식형 스킬) |
| `argument-hint` / `arguments` | 인자를 받으면 표시. 본문에서 `$ARGUMENTS`, `$0`·`$1`, `$이름`으로 받음 |
| `context: fork` + `agent` | 스킬을 별도 서브에이전트 컨텍스트에서 실행(예: `audit` → `auditor`). 결과만 돌아와 메인 컨텍스트가 깨끗함 |
| `paths` | 특정 파일 경로를 다룰 때만 자동 활성화(글롭) |
| `model` / `effort` / `shell` | 선택. `shell: powershell`이면 `!` 명령을 PowerShell로 실행 |
| 동적 컨텍스트 | 본문에 `` !`명령` `` 을 쓰면 스킬 로드 시 실행 결과가 들어감. 실패하면 스킬이 중단되므로 `|| true` 붙이기 |
| 변수 | `${CLAUDE_SKILL_DIR}`(스킬 폴더), `${CLAUDE_PROJECT_DIR}`, `${CLAUDE_SESSION_ID}` — 경로를 하드코딩하지 않기 |
| 금지 | CLAUDE.md에 있는 내용(에이전트/스킬 목록, 디렉토리 구조)을 스킬 본문에 다시 베끼지 않기 — 링크로 가리키기 |

## 스킬·에이전트가 아닌 게 맞을 때 — rules / 훅 / 권한

만들려는 것이 "절차"나 "역할"이 아니라 **항상 지켜야 할 규칙**이면 스킬이 아니다(스킬은 호출될 때만 로드된다).

| 필요한 것 | 쓸 곳 | 기준 |
|---|---|---|
| 모든 프로젝트에 항상 적용될 규칙 | `~/.claude/rules/*.md` | frontmatter 없이 두면 세션 시작 시 항상 로드 |
| 이 프로젝트·특정 경로에서만 적용될 규칙 | `.claude/rules/*.md` | 경로 한정이면 frontmatter `paths:`(YAML 리스트 또는 쉼표 문자열, 글롭) — 그 파일을 다룰 때만 로드 |
| 모델이 "잊어도" 반드시 막아야 하는 것 | `settings.json`의 `permissions.deny`/`ask` | 결정론적. 평가 순서 deny → ask → allow, deny가 항상 이김. 규칙 예: `Read(**/.env)`, `Bash(git push *)` |
| 특정 시점에 자동으로 돌아야 하는 동작 | `settings.json`의 `hooks` | 이벤트(`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop` 등) → `matcher` → `{"type":"command", ...}`. PreToolUse에서 exit 2면 차단 |

하네스북 1-3절(바깥은 결정론적으로)과 같은 취지: "꼭 지켜야 하는데 지시문으로만 적어둔 것"은 권한·훅으로 옮길 후보다.
설정 파일 우선순위: managed > CLI > `.claude/settings.local.json` > `.claude/settings.json` > `~/.claude/settings.json` (권한 목록은 합쳐짐).

## 스킬 내부 세분화 — `workflows/`·`references/` (Progressive Disclosure)

**언제 만드나**: 개별 스킬의 SKILL.md 본문이 500줄에 근접/초과하거나, 조건부로만 필요한 상세지식(자주 안 쓰이는 참고자료)이 있을 때만. 스킬이 작고 단순하면 만들지 않는다 — 소속될 스킬이 아직 없는데 이 폴더만 미리 만들어두지 않는다(빈 폴더는 book의 Why-First 원칙에 위배 — 실체 없는 규칙은 지어낸 것이 됨).

**구조**: 둘 다 **그 스킬 폴더의 형제(sibling) 폴더**다 — 하나가 다른 하나 안에 들어가지 않는다.
```
.claude/skills/{그 스킬 이름}/
├── SKILL.md          ← 라우터: "어떤 모드/상황인가"만 판별
├── workflows/          ← "어떻게 하는가" 구체 절차 (모드별 파일)
│   └── 01-{모드명}.md
└── references/         ← 조건부 상세지식, 필요해질 때만 열림
    └── {주제}.md
```
- 근거(책, book-writer 스킬 실제 사례): "7 에이전트의 역할·호출 조건은 `references/agent-catalog.md` 참조... 사용자가 '통합본 만들어줘'라고 하면 compile 모드로 라우팅되고, 그 시점에야 `workflows/03-compile.md`가 컨텍스트에 올라갑니다."
- 근거(공식문서, code.claude.com/docs/en/skills): `workflows/`·`references/`라는 이름 자체는 공식 스펙에 없다 — "SKILL.md + 임의의 지원 파일들"만 규정하고 예시는 `reference.md`, `examples/`, `scripts/` 등 자유 명명. 즉 이 명칭은 책의 관례이며, 이 프로젝트에서는 그 관례를 따르기로 함(2026-08-20 확정).

## 검증 후 보고 형식

```
| 항목 | 상태 | 비고 |
|---|---|---|
| 파일 위치/명명 | ✅ | |
| frontmatter 필드 | ✅ | |
| 공식문서 교차검증 | ✅ (code.claude.com/docs/en/... 확인일: YYYY-MM-DD) | |
| 하네스북 원칙 위반 없음 | ✅ | |
```
