# annodock

![annodock 로그인 화면](docs/screenshot.jpg)

# 설치 · 실행

* setup 스크립트 없음 — 지금은 하네스 서버 안에서만 실행.
* 다른 PC 에서 clone 해서 띄우는 방법은 아직 없음 (공용 postgres 망 · 하네스 안의 auth-service 모듈에 연결).

준비

* 하네스 공용 postgres 기동 (`harness-shared-pg` 망, DB `annodock` · `auth`).
* auth-service 모듈 디렉터리(기본 `../../modules/auth-service`)에 키와 `.env`가 있어야 함.
* `.env.example` 을 `.env` 로 복사 후 값 입력 (아래 "환경변수" 참고).

| 방법 | 실행 | 학습 |
|---|---|---|
| 개발 서버 | `./dev.sh up` | 가능 (GPU) |
| docker | `docker compose -f docker-compose.auth.yml up -d` 다음 `docker compose up -d --build` | 불가 |

접속 : `http://localhost:<FRONTEND_PORT>`

* 개발 서버는 auth 만 docker 로, backend · frontend 는 호스트에서 실행 (메일은 auth-service `.env` 의 SMTP 로 보냄).
* docker 는 두 compose 를 같은 폴더에서 실행 (같은 compose 프로젝트여야 frontend 가 `auth` 에 연결).
* docker backend 는 GPU 전용 이미지 (NVIDIA GPU · nvidia container toolkit 필요).
* 컨테이너 안에서는 학습 시작이 막혀 있음 (503) — 학습은 개발 서버에서.
* 개발 서버와 docker 는 같은 포트를 쓰므로 동시 실행 불가.

---

* YOLO 데이터 라벨링 웹 서비스.
* 드래그앤드롭 업로드 (zip · 폴더 · 파일, YOLO · COCO · VOC · LabelMe 형식 자동 인식).
* 박스 · 다각형 라벨링 화면, 실행 취소 50단계 · 자동 저장.
* 원클릭 YOLO 학습 (preset `yolo26n/s/m/l/x`, 다각형은 세그멘테이션), 진행률 · 손실 · mAP 화면, 가중치 내려받기.
* 로그인 (아이디 · Naver · Kakao · Google · GitHub), 개인 · 팀 워크스페이스, 역할 · 초대 링크 · 작업 배정.
* 워크스페이스별 저장 용량 한도, 데이터셋 마켓 · 라벨링 마켓, 관리자 화면.

## 프로젝트 완료 기준

소유자와 관리자는 프로젝트를 펼쳐 준비된 데이터셋의 **완료** 버튼을 누를 수 있습니다. 이미지별 진행률은 참고용이며 라벨과 작업 배정은 그대로 유지됩니다. 모든 데이터셋이 **완료됨**으로 표시되면 프로젝트도 **완료**로 바뀝니다. 데이터셋이 없는 프로젝트는 **진행 중**입니다.

데이터셋 메뉴에서 **완료 취소**를 선택하거나 해당 데이터셋에 새 이미지를 추가하면 다시 **진행 중**으로 표시됩니다.

## 데이터셋 삭제

소유자와 관리자는 데이터셋을 체크한 뒤 하단 선택 바 맨 오른쪽의 **삭제**를 누르고 대상 목록을 확인합니다. 하나라도 삭제할 수 없으면 선택한 데이터셋이 모두 유지됩니다. 처리 중이거나 업로드에 실패해 선택할 수 없는 데이터셋은 행 메뉴에서 삭제할 수 있습니다.

## 학습 추천

1. 학습할 데이터셋을 선택하고 **Run 이름**을 입력합니다. 비우면 학습 목록과 상세 화면에 Run 번호가 표시됩니다. 학습 목표는 **빠른 학습**, **균형 학습**(기본), **정확도 우선** 중에서 고릅니다.
2. **클래스별 이미지 수**에서 학습할 클래스만 체크합니다. 데이터셋이 하나거나 여러 데이터셋의 클래스 이름이 모두 같으면 바로 학습할 수 있습니다. 프로젝트별 클래스 목록이 다르면 **클래스 맞추기**에서 연결을 확인합니다. **클래스 적용**을 누른 뒤에만 **클래스 수정** 버튼이 표시됩니다. 체크를 해제한 라벨은 학습용 사본에서만 삭제되며 해당 객체는 배경으로 학습됩니다. 원본 라벨과 이미지는 유지됩니다. 추천은 데이터셋별로 선택한 클래스의 객체 크기와 짧은 변, 원본 해상도, 사진·영상 묶음 수를 반영합니다.
3. 추천 이유를 확인하고 **학습 시작**을 누릅니다. 직접 조정한 값은 **추천값 적용**을 누르기 전까지 유지됩니다. 배치가 `-1`이면 학습 시작 시 GPU에서 AutoBatch를 실행합니다.
4. Run 상세 화면의 **학습 터미널**에서 워커 출력을 실시간으로 확인합니다. 배치 진행률은 같은 줄에서 갱신됩니다. 위로 스크롤하면 자동 스크롤이 멈추고, 아래로 돌아오면 다시 켜집니다.
5. 학습이 정상 완료되면 조기 종료를 포함해 중간 체크포인트(`epoch*.pt`)를 자동으로 삭제합니다. `best.pt`, `last.pt`, `results.csv`, 학습 로그와 테스트 결과 조회용 이미지는 보관합니다. 실패하거나 취소한 학습은 중간 체크포인트도 보관합니다.

학습 목록에서 Run 삭제를 확인하면 해당 기록과 파일이 함께 삭제됩니다. 기본 보관 정책에 따라 워크스페이스에서 최근 종료한 Run 10개를 벗어나거나 종료 후 30일이 지나면 결과 파일은 자동으로 삭제되고 기록과 성능 지표는 남습니다.

분할 seed는 기본 `0`이고 비우면 매번 새로 생성합니다. 이력은 데이터 버전, 클래스 매핑, 분할 조건이 같고 실제 이미지 배정도 같은 실행끼리 비교합니다. 버전이 없는 과거 기록은 조회만 가능합니다. 빠른 학습은 검증 mAP50-95 최고점에서 3%p, 균형 학습은 1%p 이내인 실행 중 소요 시간이 짧은 쪽을 우선합니다. 정확도 우선은 최고점을 기준으로 합니다. 추천값은 검증할 초기 설정입니다.

## 오토 라벨링

* 소유자와 관리자는 프로젝트에서 박스 데이터셋을 여러 개 선택하고 **오토 라벨링**을 누른다. 탐지 클래스 한 개, YOLO26 모델, 신뢰도 임계값을 고르면 원본별 임시 검수 작업이 생긴다.
* 추론은 HTTPS 또는 localhost에서 WebGPU를 지원하는 브라우저로 실행한다. 검수 목록을 떠나면 추론이 멈춘다. **추론 계속**을 누르면 마지막으로 서버에 저장한 묶음 다음부터 실행한다. 한 묶음은 최대 4장이다.
* 프로젝트에서 `원본 이름 (오토 라벨링)`을 열면 마지막 검수 위치가 복원된다. `1`은 PASS, `2`는 FAIL, `Backspace`는 직전 판정 취소다. 임계값은 판정마다 저장되므로 기존 판정에 새 임계값을 적용하려면 해당 사진을 다시 판정한다.
* 모두 검수한 뒤 완료하면 `_pass`에 판정 당시 임계값 이상의 박스가 저장되고 `_fail`은 미라벨로 생성된다. 원본 이미지와 라벨은 유지된다. 프로젝트에 같은 이름의 클래스가 없으면 추가한다. 단, person은 이름이 0인 기존 클래스도 사용한다.

배포에는 Alembic `0031_auto_labeling`과 브라우저용 모델이 필요하다. 모델은 Git에 포함되지 않는다. `backend/scripts/export_webgpu.py` 상단의 변환 절차에 따라 로컬 프리셋을 `backend/webgpu_models/`에 준비한다. Compose는 이 폴더를 읽기 전용으로 연결한다. 브라우저에는 변환이 끝난 모델만 표시된다.

# 환경변수 (`.env`)

* 비밀번호 · OAuth 키가 들어가므로 이 파일은 공유 금지.
* 업로드 한도 · 보관 기간 등 나머지 값은 `.env.example` 의 기본값 그대로 유지.

| 변수 | 값 | 설명 |
|---|---|---|
| `BACKEND_PORT` | 필수 | 백엔드 API 포트 |
| `FRONTEND_PORT` | 필수 | 웹 화면 포트 (브라우저 접속 주소) |
| `AUTH_SERVICE_DIR` | 선택 | auth-service 모듈 경로 (기본 `../../modules/auth-service`) |
| `AUTH_PORT` | 필수 | auth-service 포트 |
| `DATABASE_URL` | 필수 | 앱 DB 주소 (공용 postgres 의 `annodock`) |
| `TEST_DATABASE_URL` | 선택 | 시험용 DB 주소 (`annodock_test`) |
| `STORAGE_DIR` | 필수 | 업로드 · 학습 결과 저장 폴더 (상대 경로면 `backend/` 기준) |
| `AUTH_BASE_URL` | 필수 | 개발 서버의 auth-service 주소 (`http://localhost:<AUTH_PORT>`) |
| `CORS_ORIGINS` | 필수 | 허용 출처 (보통 `http://localhost:<FRONTEND_PORT>`) |
| `PUBLIC_APP_URL` | 필수 | 서비스 공개 주소 (OAuth 콜백 · 메일 링크 기준) |
| `NAVER_*` · `KAKAO_*` · `GOOGLE_*` | 개발&nbsp;서버&nbsp;필수 | OAuth 앱 키 6개 |
| `AUTH_DATABASE_URL` | 선택 | 관리자 화면의 계정 목록 · 계정 삭제용 auth DB 주소 |
| `MARKET_SOURCE_ROOT` | 선택 | 마켓 자동 등록용 NAS 폴더. 데이터셋 마켓은 `annodock/[번호]_분야`의 분야명만 번호순으로 표시하고 각 분야의 `[1]_store`에서 상품 원본 이름을 찾음 (비우면 NAS 연동 꺼짐) |
| `MARKET_NAS_ROOT` | 선택 | 마켓 관리에서 탐색할 NAS 최상위 폴더(예: `/mnt/nas-weave/annodock`). 기존 `MARKET_SOURCE_ROOT`를 포함해야 하며, 생략하면 기존 경로부터 탐색 |
| `MARKET_SOURCE_ALIASES` | 선택 | 이동한 기존 상품의 NAS 상대 경로를 원래 등록 폴더명에 연결하는 JSON 객체. 예: `{"분야/[1]_store/새이름_bbox":"[1]_옛이름"}`. 불러오기 내역과 재등록에 같은 식별자를 사용 |
| `QUOTA_BYTES_PER_USER` | 선택 | 워크스페이스 저장 한도 |

* `DATABASE_URL` 은 docker 망 이름(`harness-shared-postgres:5432`)으로 입력 — 개발 서버는 `localhost:5435` 로 바꿔 사용.
* `AUTH_DATABASE_URL` 은 호스트 주소(`localhost:5435`)로 입력 — docker backend 는 `harness-shared-postgres:5432` 로 바꿔 사용.
* docker 의 backend 는 `AUTH_BASE_URL` 대신 compose 망의 `http://auth:8000` 사용.

# 포트 · 방화벽

| 서비스 | 포트 | 용도 | 외부 개방 |
|---|---|---|---|
| Frontend | `FRONTEND_PORT` (tcp) | 웹 화면 · `/api` · `/auth` | 필요 |
| Backend | `BACKEND_PORT` (tcp) | API | 불필요 |
| auth-service | `AUTH_PORT` (tcp) | 로그인 · 토큰 | 불필요 |

* 화면이 `/api` · `/auth` 를 같은 주소로 부르고, 개발 서버는 Vite · docker 는 nginx 가 넘김.
* 외부 공개(도메인 · HTTPS)는 이 저장소에 없음 — 서버별 리버스 프록시 · 터널로 따로 구성.

# 주의

* 학습은 GPU 한 장에서 한 번에 하나.
* preset 가중치만 사용 — 처음 쓸 때 인터넷에서 받음.
* 업로드 데이터 · 학습 결과는 `STORAGE_DIR` 에 쌓이고, 워크스페이스 한도로 제한.
* 데이터셋 내보내기(YOLO export)는 없음.
