/**
 * data.go.kr 응답을 보고 "이 API의 한 페이지가 실제로 몇 건인지" 판정한다.
 *
 * 왜 따로 떼어놨나: 이 판정이 틀리면 레코드가 조용히 누락된다. API가 300건으로
 * 깎는데 1,000건으로 알고 있으면 2페이지를 1,000 단위로 요청해 601~1200번째
 * 레코드를 통째로 건너뛴다. 로그에 에러가 안 남는다. 그래서 시드 본체(모듈
 * 로드만으로 Qdrant·Neo4j 클라이언트를 만든다)에서 분리해 단위 테스트가
 * 가능하게 뒀다.
 *
 * 판정 규칙은 폴백 상수를 추측하지 않는다 — API가 100으로 깎는지 300으로 깎는지
 * 미리 알 수 없다. 대신 "전체가 더 많다는데 덜 줬으면, 준 만큼이 한 페이지"로 본다.
 */
export function effectivePageSize(args: {
  /** 이 요청에 실어 보낸 numOfRows. */
  requested: number;
  /** 응답의 totalCount. */
  total: number;
  /** 실제로 받은 항목 수. */
  received: number;
}): number {
  const { requested, total, received } = args;

  // 0건은 판정 근거가 못 된다. 그대로 두지 않으면 pages 계산이 Infinity가 된다.
  if (received <= 0) return requested;

  // 더 받을 게 없다 — 지역 레코드가 그만큼뿐이다. 페이지 크기는 알 수 없고
  // 알 필요도 없다(다음 페이지를 요청하지 않는다).
  if (total <= received) return requested;

  // 전체가 더 많은데 덜 왔다 — 받은 만큼이 이 API가 한 번에 주는 크기다.
  // requested보다 클 수는 없으므로 min은 필요 없지만, 이상한 응답에 대비해 둔다.
  return Math.min(received, requested);
}
