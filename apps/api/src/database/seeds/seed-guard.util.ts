/**
 * 상류에서 0건을 받은 것을 "변경 없음"으로 넘기지 않게 막는 가드.
 *
 * 왜 필요한가: 시더들이 공통적으로 이 모양이었다.
 *
 *   const items = await fetchAll();          // 실패 → catch로 []
 *   const plan = await buildIncrementalSyncPlan({ preparedItems: prepare(items) });
 *   if (plan.vectorUpdates.length === 0 && plan.graphUpdates.length === 0) {
 *     console.log('✅ 변경 없음');
 *     return;                                // exit 0 — SUCCESS로 기록된다
 *   }
 *
 * 0건을 받으면 증분 계획도 0건이고, 0건 계획은 "바뀐 게 없다"와 구분되지 않는다.
 * 그래서 상류가 막혀도 data_sync_logs에 SUCCESS가 남고 야간 크론은 조용히
 * 아무것도 하지 않는다. welfare-facility는 이 모양으로 몇 달간 컬렉션이 비어
 * 있었고, rental-housing은 일일 한도 초과를 "이 지역엔 0건"으로 삼켜 188/250에서
 * 멈춘 실행을 SUCCESS로 남겼다. 같은 버그를 시더마다 따로 고치는 일을 네 번
 * 반복했으니, 이번에는 공통 경로에서 막는다.
 *
 * 2중 방어다.
 *   1) assertCollected — 수집 직후 호출한다. 어느 시더의 무엇이 비었는지
 *      메시지에 남아 원인 추적이 쉽다.
 *   2) buildIncrementalSyncPlan의 기본 동작 — preparedItems가 비면 던진다.
 *      1)을 깜빡한 새 시더도 조용히 성공하지는 못한다. 배치 루프 안에서
 *      호출하는 시더(welfare-api·local-welfare·gov24)만 allowEmpty로 끈다.
 *
 * 정상적으로 0건일 수 있는 경우(예: 체크포인트가 전부 신선해서 보낼 요청이
 * 없는 rental-housing)는 요청을 보내기 전에 따로 빠져나가야 한다. 이 가드는
 * "요청은 보냈는데 아무것도 못 받았다"만 잡는다.
 */
export function assertCollected(label: string, count: number, hint?: string): void {
  if (count > 0) return;
  throw new Error(
    `${label}: 한 건도 받지 못했습니다 — 수집 실패로 처리합니다. ` +
      (hint ?? '상류 API 응답과 일일 요청 한도를 확인하세요.'),
  );
}
