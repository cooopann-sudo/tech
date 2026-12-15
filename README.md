# 친구 위치 공유 앱 (Android MVP) — 작업 중

명세서: `친구_위치공유앱_Android_MVP_Claude_개발명세서.md`

## 현재 상태
- `functions/` Firebase Cloud Functions 백엔드 — 명세서 API 전체, 1분 주기 좌표 정리 작업 구현.
  - `npm test` 단위 테스트 25개 통과
  - `npm run test:integration` 에뮬레이터 통합 테스트 9개 통과 (가입·10분 만료·권한·삭제)
- `firestore.rules` 클라이언트 직접 접근 전면 차단, `firestore.indexes.json` TTL 보조 설정
- `android/` Kotlin/Compose 앱 — **진행 중 (빌드 미완료)**
- 관리자 웹, 개인정보 처리방침 등 문서 — 미착수

## 비밀값
`functions/.env.example`, `android/local.properties.example` 참고. 키·서비스 계정 파일은 커밋하지 않는다 (`.gitignore`).
