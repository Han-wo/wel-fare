/**
 * 공공임대주택 단지정보 API → Qdrant + Neo4j 적재 시더
 *
 * 실행: ts-node --transpile-only src/database/seeds/rental-housing.seed.ts
 */
import axios from 'axios';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { embedDocuments } from '../../common/embedding';
import { recordSeedRun } from './sync-log.util';
import './http-agent'; // axios keepAlive 글로벌 적용
import { QdrantClient } from '@qdrant/js-client-rest';
import neo4j from 'neo4j-driver';
import { ensureNeo4jConstraints } from './neo4j-constraints';
import { getRequiredEnv } from '../../common/env.util';
import {
  buildIncrementalSyncPlan,
  makeSyncHash,
  type PreparedSyncItem,
} from './incremental-sync.util';
import { buildQdrantVectors } from '../../common/sparse-vector';
import { roundRobinByProvince } from './region-rotation.util';
import { effectivePageSize } from './page-size.util';
import { canonicalSidoCode, getSidoCode, getSidoName } from '@welfare-ai/shared-utils';

// ── 설정 ─────────────────────────────────────────────────
const API_KEY = getRequiredEnv('PUBLIC_DATA_API_KEY');
const HOUSING_BASE_URL = 'https://apis.data.go.kr/1613000/HWSPR04';
// 한 번에 받을 건수. data.go.kr 일일 한도가 요청 "횟수" 기준이라 이 값이 곧
// 전국 갱신 가능 여부를 가른다. 100건씩 받으면 250개 시군구에 ~1,300회가 필요해
// 하루 할당량에 들어가지 않고(실측: 188/250에서 소진), 그러면 전국 데이터가
// 상시 이틀 이상 묵는다. 그래서 크게 요청해 보고, API가 깎거나 거부하면 100으로 내린다.
const PAGE_SIZE_INITIAL = Number(process.env.RENTAL_PAGE_SIZE ?? 1000);
const PAGE_SIZE_FALLBACK = 100;
let pageSize = PAGE_SIZE_INITIAL;
// 전역 크기는 한 실행에서 한 번만 내린다. 매번 내리면 어느 시군구가 일시적으로
// 적게 응답한 것만으로 크기가 계속 깎여 요청 수가 오히려 늘어난다.
// 개별 요청의 정확성은 아래 effectivePageSize가 매번 따로 보장한다.
let pageSizeAdjusted = PAGE_SIZE_INITIAL <= PAGE_SIZE_FALLBACK;
const EMBED_BATCH = 100;
// data.go.kr은 초당 요청 제한이 있다. 10으로 두면 250개 시군구 중 절반이
// 제한에 걸려 통째로 빠졌다(실측). 페이지도 한 번에 다 던지지 않고 순차로 받는다.
const CONCURRENCY = 3;        // 동시 시군구 수
const EMBED_CONCURRENCY = 2;  // 동시에 처리할 임베딩 배치 수
const QDRANT_RETRY_LIMIT = 3;
const QDRANT_RETRY_DELAY_MS = 1500;
const COLLECTION = process.env.QDRANT_COLLECTION ?? 'welfare_policies';

const qdrant = new QdrantClient({
  url: process.env.QDRANT_URL ?? 'http://localhost:6333',
  apiKey: process.env.QDRANT_API_KEY,
});
const neo4jDriver = neo4j.driver(
  process.env.NEO4J_URI ?? 'bolt://localhost:7687',
  neo4j.auth.basic(
    process.env.NEO4J_USERNAME ?? 'neo4j',
    getRequiredEnv('NEO4J_PASSWORD'),
  ),
);

// ── 전국 시도/시군구 코드표 ───────────────────────────────
const REGION_CODES: { brtcCode: string; brtcNm: string; signguCode: string; signguNm: string }[] = [
  // 서울특별시
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '110', signguNm: '종로구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '140', signguNm: '중구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '170', signguNm: '용산구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '200', signguNm: '성동구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '215', signguNm: '광진구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '230', signguNm: '동대문구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '260', signguNm: '중랑구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '290', signguNm: '성북구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '305', signguNm: '강북구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '320', signguNm: '도봉구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '350', signguNm: '노원구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '380', signguNm: '은평구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '410', signguNm: '서대문구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '440', signguNm: '마포구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '470', signguNm: '양천구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '500', signguNm: '강서구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '530', signguNm: '구로구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '545', signguNm: '금천구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '560', signguNm: '영등포구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '590', signguNm: '동작구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '620', signguNm: '관악구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '650', signguNm: '서초구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '680', signguNm: '강남구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '710', signguNm: '송파구' },
  { brtcCode: '11', brtcNm: '서울특별시', signguCode: '740', signguNm: '강동구' },
  // 부산광역시
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '110', signguNm: '중구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '140', signguNm: '서구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '170', signguNm: '동구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '200', signguNm: '영도구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '230', signguNm: '부산진구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '260', signguNm: '동래구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '290', signguNm: '남구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '320', signguNm: '북구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '350', signguNm: '해운대구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '380', signguNm: '사하구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '410', signguNm: '금정구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '440', signguNm: '강서구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '470', signguNm: '연제구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '500', signguNm: '수영구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '530', signguNm: '사상구' },
  { brtcCode: '26', brtcNm: '부산광역시', signguCode: '710', signguNm: '기장군' },
  // 대구광역시
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '110', signguNm: '중구' },
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '140', signguNm: '동구' },
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '170', signguNm: '서구' },
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '200', signguNm: '남구' },
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '230', signguNm: '북구' },
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '260', signguNm: '수성구' },
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '290', signguNm: '달서구' },
  { brtcCode: '27', brtcNm: '대구광역시', signguCode: '710', signguNm: '달성군' },
  // 인천광역시
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '110', signguNm: '중구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '140', signguNm: '동구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '177', signguNm: '미추홀구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '185', signguNm: '연수구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '200', signguNm: '남동구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '237', signguNm: '부평구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '245', signguNm: '계양구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '260', signguNm: '서구' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '710', signguNm: '강화군' },
  { brtcCode: '28', brtcNm: '인천광역시', signguCode: '720', signguNm: '옹진군' },
  // 광주광역시
  { brtcCode: '29', brtcNm: '광주광역시', signguCode: '110', signguNm: '동구' },
  { brtcCode: '29', brtcNm: '광주광역시', signguCode: '140', signguNm: '서구' },
  { brtcCode: '29', brtcNm: '광주광역시', signguCode: '155', signguNm: '남구' },
  { brtcCode: '29', brtcNm: '광주광역시', signguCode: '170', signguNm: '북구' },
  { brtcCode: '29', brtcNm: '광주광역시', signguCode: '200', signguNm: '광산구' },
  // 대전광역시
  { brtcCode: '30', brtcNm: '대전광역시', signguCode: '110', signguNm: '동구' },
  { brtcCode: '30', brtcNm: '대전광역시', signguCode: '140', signguNm: '중구' },
  { brtcCode: '30', brtcNm: '대전광역시', signguCode: '170', signguNm: '서구' },
  { brtcCode: '30', brtcNm: '대전광역시', signguCode: '200', signguNm: '유성구' },
  { brtcCode: '30', brtcNm: '대전광역시', signguCode: '230', signguNm: '대덕구' },
  // 울산광역시
  { brtcCode: '31', brtcNm: '울산광역시', signguCode: '110', signguNm: '중구' },
  { brtcCode: '31', brtcNm: '울산광역시', signguCode: '140', signguNm: '남구' },
  { brtcCode: '31', brtcNm: '울산광역시', signguCode: '170', signguNm: '동구' },
  { brtcCode: '31', brtcNm: '울산광역시', signguCode: '200', signguNm: '북구' },
  { brtcCode: '31', brtcNm: '울산광역시', signguCode: '710', signguNm: '울주군' },
  // 세종특별자치시
  { brtcCode: '36', brtcNm: '세종특별자치시', signguCode: '110', signguNm: '세종특별자치시' },
  // 경기도
  { brtcCode: '41', brtcNm: '경기도', signguCode: '111', signguNm: '수원시 장안구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '113', signguNm: '수원시 권선구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '115', signguNm: '수원시 팔달구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '117', signguNm: '수원시 영통구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '131', signguNm: '성남시 수정구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '133', signguNm: '성남시 중원구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '135', signguNm: '성남시 분당구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '150', signguNm: '의정부시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '171', signguNm: '안양시 만안구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '173', signguNm: '안양시 동안구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '190', signguNm: '부천시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '210', signguNm: '광명시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '220', signguNm: '평택시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '250', signguNm: '동두천시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '271', signguNm: '안산시 상록구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '273', signguNm: '안산시 단원구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '281', signguNm: '고양시 덕양구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '285', signguNm: '고양시 일산동구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '287', signguNm: '고양시 일산서구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '290', signguNm: '과천시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '310', signguNm: '구리시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '360', signguNm: '남양주시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '370', signguNm: '오산시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '390', signguNm: '시흥시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '410', signguNm: '군포시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '430', signguNm: '의왕시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '450', signguNm: '하남시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '461', signguNm: '용인시 처인구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '463', signguNm: '용인시 기흥구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '465', signguNm: '용인시 수지구' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '480', signguNm: '파주시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '500', signguNm: '이천시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '550', signguNm: '안성시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '570', signguNm: '김포시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '590', signguNm: '화성시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '610', signguNm: '광주시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '630', signguNm: '양주시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '650', signguNm: '포천시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '670', signguNm: '여주시' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '800', signguNm: '연천군' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '820', signguNm: '가평군' },
  { brtcCode: '41', brtcNm: '경기도', signguCode: '830', signguNm: '양평군' },
  // 강원·전북은 개편 코드(51/52)로만 조회된다. 실측 2026-12-09:
  //   brtcCode=42 춘천 → NODATA_ERROR,  brtcCode=51 춘천 → 865건
  //   brtcCode=42 원주 → NODATA_ERROR,  brtcCode=51 원주 → 1,251건
  //   brtcCode=45 전주완산 → NODATA_ERROR, brtcCode=52 전주완산 → 873건
  // 구 코드를 쓰는 동안 강원 18 + 전북 15 = 33개 시군구가 조용히 0건이었다.
  // NODATA는 정상 응답이라 전체 0건 가드에도 걸리지 않는다.
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '110', signguNm: '춘천시' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '130', signguNm: '원주시' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '150', signguNm: '강릉시' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '170', signguNm: '동해시' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '190', signguNm: '태백시' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '210', signguNm: '속초시' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '230', signguNm: '삼척시' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '720', signguNm: '홍천군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '730', signguNm: '횡성군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '750', signguNm: '영월군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '760', signguNm: '평창군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '770', signguNm: '정선군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '780', signguNm: '철원군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '790', signguNm: '화천군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '800', signguNm: '양구군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '810', signguNm: '인제군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '820', signguNm: '고성군' },
  { brtcCode: '51', brtcNm: '강원특별자치도', signguCode: '830', signguNm: '양양군' },
  // 충청북도
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '111', signguNm: '청주시 상당구' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '112', signguNm: '청주시 서원구' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '113', signguNm: '청주시 흥덕구' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '114', signguNm: '청주시 청원구' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '130', signguNm: '충주시' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '150', signguNm: '제천시' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '720', signguNm: '보은군' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '730', signguNm: '옥천군' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '740', signguNm: '영동군' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '745', signguNm: '증평군' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '750', signguNm: '진천군' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '760', signguNm: '괴산군' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '770', signguNm: '음성군' },
  { brtcCode: '43', brtcNm: '충청북도', signguCode: '800', signguNm: '단양군' },
  // 충청남도
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '131', signguNm: '천안시 동남구' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '133', signguNm: '천안시 서북구' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '150', signguNm: '공주시' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '180', signguNm: '보령시' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '200', signguNm: '아산시' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '210', signguNm: '서산시' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '230', signguNm: '논산시' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '250', signguNm: '계룡시' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '270', signguNm: '당진시' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '710', signguNm: '금산군' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '760', signguNm: '부여군' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '770', signguNm: '서천군' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '790', signguNm: '청양군' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '800', signguNm: '홍성군' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '810', signguNm: '예산군' },
  { brtcCode: '44', brtcNm: '충청남도', signguCode: '825', signguNm: '태안군' },
  // 전라북도
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '111', signguNm: '전주시 완산구' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '113', signguNm: '전주시 덕진구' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '130', signguNm: '군산시' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '140', signguNm: '익산시' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '180', signguNm: '정읍시' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '190', signguNm: '남원시' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '210', signguNm: '김제시' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '710', signguNm: '완주군' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '720', signguNm: '진안군' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '730', signguNm: '무주군' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '740', signguNm: '장수군' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '750', signguNm: '임실군' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '770', signguNm: '순창군' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '790', signguNm: '고창군' },
  { brtcCode: '52', brtcNm: '전북특별자치도', signguCode: '800', signguNm: '부안군' },
  // 전라남도
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '110', signguNm: '목포시' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '130', signguNm: '여수시' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '150', signguNm: '순천시' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '170', signguNm: '나주시' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '230', signguNm: '광양시' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '710', signguNm: '담양군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '720', signguNm: '곡성군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '730', signguNm: '구례군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '770', signguNm: '고흥군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '780', signguNm: '보성군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '790', signguNm: '화순군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '800', signguNm: '장흥군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '810', signguNm: '강진군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '820', signguNm: '해남군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '830', signguNm: '영암군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '840', signguNm: '무안군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '860', signguNm: '함평군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '870', signguNm: '영광군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '880', signguNm: '장성군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '890', signguNm: '완도군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '900', signguNm: '진도군' },
  { brtcCode: '46', brtcNm: '전라남도', signguCode: '910', signguNm: '신안군' },
  // 경상북도
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '111', signguNm: '포항시 남구' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '113', signguNm: '포항시 북구' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '130', signguNm: '경주시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '150', signguNm: '김천시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '170', signguNm: '안동시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '190', signguNm: '구미시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '210', signguNm: '영주시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '230', signguNm: '영천시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '250', signguNm: '상주시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '280', signguNm: '문경시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '290', signguNm: '경산시' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '720', signguNm: '군위군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '730', signguNm: '의성군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '750', signguNm: '청송군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '760', signguNm: '영양군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '770', signguNm: '영덕군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '820', signguNm: '청도군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '830', signguNm: '고령군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '840', signguNm: '성주군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '850', signguNm: '칠곡군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '900', signguNm: '예천군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '920', signguNm: '봉화군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '930', signguNm: '울진군' },
  { brtcCode: '47', brtcNm: '경상북도', signguCode: '940', signguNm: '울릉군' },
  // 경상남도
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '121', signguNm: '창원시 의창구' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '123', signguNm: '창원시 성산구' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '125', signguNm: '창원시 마산합포구' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '127', signguNm: '창원시 마산회원구' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '129', signguNm: '창원시 진해구' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '170', signguNm: '진주시' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '220', signguNm: '통영시' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '240', signguNm: '사천시' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '250', signguNm: '김해시' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '270', signguNm: '밀양시' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '310', signguNm: '거제시' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '330', signguNm: '양산시' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '720', signguNm: '의령군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '730', signguNm: '함안군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '740', signguNm: '창녕군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '820', signguNm: '고성군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '840', signguNm: '남해군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '850', signguNm: '하동군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '860', signguNm: '산청군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '870', signguNm: '함양군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '880', signguNm: '거창군' },
  { brtcCode: '48', brtcNm: '경상남도', signguCode: '890', signguNm: '합천군' },
  // 제주특별자치도
  { brtcCode: '50', brtcNm: '제주특별자치도', signguCode: '110', signguNm: '제주시' },
  { brtcCode: '50', brtcNm: '제주특별자치도', signguCode: '130', signguNm: '서귀포시' },
];

// ── 타입 ─────────────────────────────────────────────────
interface HousingItem {
  hsmpSn: number;
  insttNm: string;
  brtcNm: string;
  signguNm: string;
  hsmpNm: string;
  rnAdres: string;
  hshldCo: number;
  suplyTyNm: string;
  styleNm: string;
  suplyPrvuseAr: number;
  houseTyNm: string;
  bassRentGtn: number;
  bassMtRntchrg: number;
}

interface HousingComplex {
  id: string; // hsmpSn + suplyTyNm + styleNm
  hsmpSn: number;
  brtcNm: string;
  signguNm: string;
  insttNm: string;
  hsmpNm: string;
  rnAdres: string;
  hshldCo: number;
  units: { suplyTyNm: string; styleNm: string; area: number; houseTyNm: string; rentGtn: number; mtRnt: number }[];
}

type PreparedHousingComplex = PreparedSyncItem<HousingComplex>;

// ── 유틸 ─────────────────────────────────────────────────
function formatWon(amount: number): string {
  if (amount >= 10000) return `${(amount / 10000).toFixed(0)}만원`;
  return `${amount.toLocaleString()}원`;
}

function buildPageContent(c: HousingComplex): string {
  const parts: string[] = [];
  parts.push(`[정책명] ${c.units[0]?.suplyTyNm ?? '공공임대주택'} - ${c.signguNm}`);
  parts.push(`[유형] 공공임대주택`);
  parts.push(`[지역] ${c.brtcNm} ${c.signguNm}`);
  parts.push(`[단지명] ${c.hsmpNm}`);
  parts.push(`[주소] ${c.rnAdres}`);
  parts.push(`[관리기관] ${c.insttNm}`);
  parts.push(`[세대수] ${c.hshldCo}세대`);
  // 예전에는 이 줄이
  //   [신청링크] https://www.myhome.go.kr/hws/portal/hl/selectRentalHouseInfoList.do
  // 였다. 실측 HTTP 404 — 그런 경로가 없다. 코퍼스 28,525건이 전부 죽은
  // 주소를 달고 있었고, 근거 문서에 박힌 링크라 answer-grounding의 링크
  // 캐비엇도 통과해 "바로 신청하기"로 렌더됐다.
  //
  // 게다가 이 레코드는 임대주택 '단지' 정보다. 단지별 신청 페이지는 없고,
  // 신청은 입주자모집공고가 나올 때 한다. 마이홈포털에서 실제로 살아 있는
  // 모집공고 조회 페이지(실측 200)를 그 이름으로 싣는다.
  // seed-link-policy.spec.ts 참고.
  parts.push(
    `[입주자모집공고 조회] https://www.myhome.go.kr/hws/portal/sch/selectRsdtRcritNtcView.do`,
  );
  if (c.units.length > 0) {
    const types = [...new Set(c.units.map((u) => u.suplyTyNm))].join(', ');
    parts.push(`[공급유형] ${types}`);
    const houseTypes = [...new Set(c.units.map((u) => u.houseTyNm).filter(Boolean))].join(', ');
    if (houseTypes) parts.push(`[주택유형] ${houseTypes}`);
    const uniqueAreas = [...new Set(c.units.map((u) => u.area))].slice(0, 5);
    parts.push(`[면적] ${uniqueAreas.map((a) => `${a}㎡`).join(', ')}`);
    // 최대 3개 세대유형만 (토큰 초과 방지)
    const topUnits = c.units.slice(0, 3);
    const rentInfo = topUnits
      .map((u) => `${u.suplyTyNm} ${u.area}㎡: 보증금 ${formatWon(u.rentGtn)}, 월임대료 ${formatWon(u.mtRnt)}`)
      .join('\n');
    parts.push(`[임대조건]\n${rentInfo}`);
  }
  // 최대 800자 제한 (임베딩 토큰 초과 방지)
  return parts.join('\n').slice(0, 800);
}

function itemId(c: HousingComplex): number {
  const key = `housing_${c.id}`;
  let hash = 5381;
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) + hash + key.charCodeAt(i)) & 0x7fffffff;
  }
  return (hash + 2_000_000_000) % 2_147_483_647;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableQdrantError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('UND_ERR_SOCKET')
    || message.includes('fetch failed')
    || message.includes('socket')
    || message.includes('ECONNRESET')
    || message.includes('ETIMEDOUT')
  );
}

// ── API 호출 ─────────────────────────────────────────────
/**
 * data.go.kr 초당 요청 제한 응답.
 *
 * 정상 응답과 봉투 자체가 다르다 — `response`가 아니라
 * `OpenAI_ServiceResponse.cmmMsgHeader`로 온다. 예전 코드는 `data?.response?.body`가
 * 없으면 무조건 "데이터 없음"으로 처리해서, 제한에 걸린 시군구가 통째로 조용히
 * 빠졌다. 250개 중 120개(48%)가 이렇게 사라지고 있었고, 실행마다 걸리는
 * 시군구가 달라지는 데다 이 시더에는 삭제 경로가 없어서, 과거 실행들의
 * 합집합이 Qdrant에 3만 건으로 누적돼 있었다(실제 현재 보유량이 아니다).
 */
// 두 제한을 반드시 구분한다 — 메시지가 비슷해 보이지만 대응이 정반대다.
//   초당: 잠깐 쉬었다 다시 치면 된다.
//   일일: 자정(KST)까지 절대 안 풀린다. 재시도는 할당량만 더 태운다.
const PER_SECOND_LIMIT = /PER_SECOND_EXCEEDS_ERROR|초당 서비스 요청제한/;
const DAILY_LIMIT = /LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR|일일 서비스 요청제한/;

/** 일일 한도에 걸리면 남은 시군구를 도는 의미가 없다. 한 번만 세우고 중단한다. */
class DailyQuotaExceeded extends Error {
  constructor(msg: string) {
    super(`일일 요청 한도 소진: ${msg}`);
    this.name = 'DailyQuotaExceeded';
  }
}

const FETCH_RETRY_ATTEMPTS = 5;
const FETCH_RETRY_BASE_MS = 1200;

function readRateLimitError(data: unknown): string | null {
  const envelope = (data as Record<string, unknown> | undefined)?.[
    'OpenAPI_ServiceResponse'
  ] as Record<string, unknown> | undefined;
  const header = envelope?.cmmMsgHeader as Record<string, unknown> | undefined;
  if (!header) return null;
  const msg = String(header.errMsg ?? header.returnAuthMsg ?? 'unknown');
  return msg;
}

/**
 * 한 페이지를 받는다.
 *
 * `size`를 넘기면 그 크기로 고정해 요청한다. 2페이지 이후에는 반드시 1페이지가
 * 실제로 쓴 크기를 넘겨야 한다 — 중간에 크기가 바뀌면 offset이 어긋나 레코드가
 * 통째로 빠진다. 그래서 크기를 낮추는 판정은 1페이지에서만 한다.
 *
 * 돌려주는 `size`는 "요청한 값"이 아니라 "실제로 적용된 값"이다.
 */
async function fetchHousing(
  brtcCode: string,
  signguCode: string,
  pageNo: number,
  size?: number,
): Promise<{ total: number; items: HousingItem[]; size: number }> {
  let lastError: unknown;
  // size가 없으면 1페이지 탐색이다 — 실패하면 아래에서 낮출 수 있다.
  const probing = size === undefined && pageNo === 1;
  let requested = size ?? pageSize;

  for (let attempt = 1; attempt <= FETCH_RETRY_ATTEMPTS; attempt++) {
    try {
      const { data } = await axios.get(`${HOUSING_BASE_URL}/rentalHouseGwList`, {
        params: { serviceKey: API_KEY, brtcCode, signguCode, numOfRows: requested, pageNo },
        // 1,000건 응답은 100건보다 한참 크다. 타임아웃을 같이 올린다.
        timeout: requested > PAGE_SIZE_FALLBACK ? 30000 : 10000,
      });

      const limitMsg = readRateLimitError(data);
      if (limitMsg) {
        if (DAILY_LIMIT.test(limitMsg)) throw new DailyQuotaExceeded(limitMsg);
        lastError = new Error(`요청 제한: ${limitMsg}`);
        if (PER_SECOND_LIMIT.test(limitMsg) && attempt < FETCH_RETRY_ATTEMPTS) {
          await sleep(FETCH_RETRY_BASE_MS * attempt);
          continue;
        }
        throw lastError;
      }

      const body = data?.response?.body;
      // 여기서 body가 없으면 진짜 "데이터 없음"(resultCode 03)이다.
      if (!body) return { total: 0, items: [], size: requested };
      const total = parseInt(body.totalCount ?? '0', 10);
      if (total === 0) return { total: 0, items: [], size: requested };
      const rawItems = body.item;
      const arr: HousingItem[] = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];

      // API가 numOfRows를 조용히 깎아서 주는 경우가 있다. 깎였으면 "받은 만큼"이
      // 이 API의 한 페이지 크기다 — 100인지 300인지 미리 추측하지 않는다.
      const effective = probing
        ? effectivePageSize({ requested, total, received: arr.length })
        : requested;
      if (probing && !pageSizeAdjusted && effective < pageSize) {
        pageSizeAdjusted = true;
        pageSize = effective;
        console.log(`\n   ℹ️ API가 한 번에 ${effective}건만 줍니다 — 페이지 크기를 맞췄습니다`);
      }
      return { total, items: arr, size: effective };
    } catch (error) {
      if (error instanceof DailyQuotaExceeded) throw error;
      // axios는 429를 예외로 던진다. 본문에 어떤 제한인지 적혀 있으므로 본다.
      const payload = (error as { response?: { data?: unknown } })?.response?.data;
      const payloadMsg = readRateLimitError(payload) ?? JSON.stringify(payload ?? '');
      if (DAILY_LIMIT.test(payloadMsg)) throw new DailyQuotaExceeded(payloadMsg.slice(0, 120));

      // 큰 numOfRows를 아예 거부하는 API일 수 있다. 한도 오류가 아니라면
      // 100건으로 낮춰 다시 본다. 1페이지 탐색일 때만 — 2페이지 이후에
      // 크기를 바꾸면 offset이 어긋난다.
      //
      // 첫 시도 실패로는 낮추지 않는다. 일시적 타임아웃 한 번에 전역 크기가
      // 떨어지면 남은 시군구 전부가 10배 많은 요청을 쓰게 된다. 같은 크기로
      // 한 번 더 해보고 그래도 실패할 때 낮춘다.
      if (probing && requested > PAGE_SIZE_FALLBACK && attempt >= 2) {
        requested = PAGE_SIZE_FALLBACK;
        if (!pageSizeAdjusted) {
          pageSizeAdjusted = true;
          pageSize = PAGE_SIZE_FALLBACK;
          console.log(
            `\n   ℹ️ numOfRows를 키운 요청이 거부됨 — 페이지 크기를 ${PAGE_SIZE_FALLBACK}건으로 내립니다`,
          );
        }
      }

      lastError = error;
      if (attempt === FETCH_RETRY_ATTEMPTS) break;
      await sleep(FETCH_RETRY_BASE_MS * attempt);
    }
  }

  // 조용히 0건을 돌려주지 않는다 — 호출부가 실패를 세어 보고한다.
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}


// ── 진행 상태 (이어받기) ──────────────────────────────────
/**
 * data.go.kr 일일 한도(실측: 250개 시군구를 한 번에 못 돈다) 때문에
 * 한 번 실행으로 전국을 다 받을 수 없다. 끝까지 받은 시군구를 기록해 두고,
 * 다음 실행에서 그 지역을 건너뛰어 남은 곳부터 이어받는다.
 *
 * ⚠️ 이 파일은 캐시지 원본이 아니다. 지워도 전부 다시 받을 뿐 데이터는
 *    안전하다(증분 동기화가 syncHash로 중복을 거른다).
 *
 * 왜 순서를 섞는가: 지역 코드 순으로 돌면 한도에 걸릴 때마다 뒤쪽 시도
 *    (전남·경북·제주…)가 통째로 비어 영영 안 들어온다. 실제로 그렇게 돼서
 *    서울 7,202 / 전남 0 같은 23.9배 편차가 생겼다. 시도별로 하나씩 돌아가며
 *    뽑으면 중간에 끊겨도 모든 시도가 고르게 채워진다.
 */
const STATE_PATH =
  process.env.RENTAL_SYNC_STATE_PATH ??
  path.join(__dirname, '..', '..', '..', '..', '..', 'scripts', '.sync-state', 'rental-housing.json');

/** 완료 기록의 유효기간. 지나면 다시 받아 최신화한다. */
const STATE_TTL_DAYS = Number(process.env.RENTAL_SYNC_STATE_TTL_DAYS ?? 7);

type SyncState = { completed: Record<string, string> };

const regionKey = (r: { brtcCode: string; signguCode: string }) => `${r.brtcCode}_${r.signguCode}`;

function loadState(): SyncState {
  try {
    const raw = fs.readFileSync(STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as SyncState;
    if (parsed && typeof parsed.completed === 'object') return parsed;
  } catch {
    // 파일이 없거나 깨졌으면 빈 상태로 시작한다 — 전부 다시 받을 뿐이다.
  }
  return { completed: {} };
}

function saveState(state: SyncState): void {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch (e) {
    console.warn(`  진행 상태 저장 실패(무시): ${(e as Error).message}`);
  }
}

function isFresh(state: SyncState, r: { brtcCode: string; signguCode: string }): boolean {
  const at = state.completed[regionKey(r)];
  if (!at) return false;
  const age = Date.now() - new Date(at).getTime();
  return Number.isFinite(age) && age < STATE_TTL_DAYS * 24 * 60 * 60 * 1000;
}

function markDone(state: SyncState, r: { brtcCode: string; signguCode: string }): void {
  state.completed[regionKey(r)] = new Date().toISOString();
}

function countDone(state: SyncState): number {
  return Object.keys(state.completed).length;
}


// ── 단지별 집계 ──────────────────────────────────────────
function aggregateToComplexes(items: HousingItem[], brtcNm: string, signguNm: string): HousingComplex[] {
  const map = new Map<number, HousingComplex>();
  for (const item of items) {
    if (!map.has(item.hsmpSn)) {
      map.set(item.hsmpSn, {
        id: String(item.hsmpSn),
        hsmpSn: item.hsmpSn,
        brtcNm,
        signguNm,
        insttNm: item.insttNm,
        hsmpNm: item.hsmpNm,
        rnAdres: item.rnAdres,
        hshldCo: item.hshldCo,
        units: [],
      });
    }
    map.get(item.hsmpSn)!.units.push({
      suplyTyNm: item.suplyTyNm,
      styleNm: item.styleNm,
      area: item.suplyPrvuseAr,
      houseTyNm: item.houseTyNm,
      rentGtn: item.bassRentGtn,
      mtRnt: item.bassMtRntchrg,
    });
  }
  return [...map.values()];
}

// ── 임베딩 ─────────────────────────────────────────────
async function embedTexts(texts: string[]): Promise<number[][]> {
  // 공급자·차원·배치는 common/embedding.ts가 단독으로 정한다.
  return embedDocuments(texts);
}

function prepareComplexes(items: HousingComplex[]): PreparedHousingComplex[] {
  return items.map((item) => {
    const policyId = `housing_${item.hsmpSn}`;
    const content = buildPageContent(item);
    return {
      item,
      policyId,
      graphId: policyId,
      content,
      syncHash: makeSyncHash({
        policyId,
        content,
        region: item.brtcNm,
        sigungu: item.signguNm,
        householdCount: item.hshldCo,
        units: item.units,
      }),
    };
  });
}

// ── Qdrant upsert ────────────────────────────────────────
async function upsertToQdrant(
  complexes: PreparedHousingComplex[],
  embeddings: number[][],
): Promise<void> {
  const points = complexes.map(({ item: c, policyId, content, syncHash }, i) => ({
    id: itemId(c),
    vector: buildQdrantVectors(embeddings[i], `공공임대주택 - ${c.signguNm}\n${content}`),
    payload: {
      policyId,
      policyName: `공공임대주택 - ${c.signguNm}`,
      category: '주거',
      region: c.brtcNm,
      sigungu: c.signguNm,
      ministry: c.insttNm,
      content,
      status: 'active',
      source: 'lh_housing',
      hsmpNm: c.hsmpNm,
      rnAdres: c.rnAdres,
      syncHash,
    },
  }));
  let lastError: unknown;

  for (let attempt = 1; attempt <= QDRANT_RETRY_LIMIT; attempt += 1) {
    try {
      await qdrant.upsert(COLLECTION, { wait: true, points });
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryableQdrantError(error) || attempt === QDRANT_RETRY_LIMIT) {
        throw error;
      }
      console.warn(`  Qdrant 재시도 ${attempt}/${QDRANT_RETRY_LIMIT}: ${(error as Error).message}`);
      await sleep(QDRANT_RETRY_DELAY_MS * attempt);
    }
  }

  throw lastError;
}

// ── Neo4j upsert (배치 UNWIND) ───────────────────────────
async function upsertToNeo4j(complexes: PreparedHousingComplex[]): Promise<void> {
  const rows = complexes
    .filter(({ item: c }) => Boolean(c.hsmpSn))
    .map(({ item: c, policyId: id, syncHash }) => ({
      id,
      name: c.hsmpNm ?? '',
      address: c.rnAdres ?? '',
      region: c.brtcNm ?? '',
    // Region 노드는 code로 MERGE한다 — 이름으로만 MERGE하면 code가 비어서
    // housing-graph의 r.code 비교가 한 건도 매칭되지 않는다(실측 31,089건 전부).
    regionCode: canonicalSidoCode(getSidoCode(c.brtcNm ?? '') ?? ''),
    regionName: getSidoName(canonicalSidoCode(getSidoCode(c.brtcNm ?? '') ?? '')),
      sigungu: c.signguNm ?? '',
      manager: c.insttNm ?? '',
      hshldCo: c.hshldCo ?? 0,
      syncHash,
    }));
  if (rows.length === 0) return;

  const session = neo4jDriver.session();
  try {
    await session.run(
      `
      UNWIND $rows AS row
      MERGE (h:HousingComplex {id: row.id})
      SET h.name = row.name,
          h.address = row.address,
          h.region = row.region,
          h.sigungu = row.sigungu,
          h.manager = row.manager,
          h.hshldCo = row.hshldCo,
          h.source = 'lh_housing',
          h.syncHash = row.syncHash,
          h.updatedAt = datetime()
      WITH h, row
      FOREACH (code IN CASE WHEN row.regionCode <> '' THEN [row.regionCode] ELSE [] END |
        MERGE (r:Region {code: code})
          SET r.name = row.regionName
        MERGE (h)-[:LOCATED_IN]->(r)
      )
      `,
      { rows },
    );
  } catch (e) {
    console.warn(`  Neo4j 배치 실패 (${rows.length}건): ${(e as Error).message}`);
  } finally {
    await session.close();
  }
}

// ── 메인 ─────────────────────────────────────────────────
async function main() {
  console.log('🏠 공공임대주택 단지정보 적재 시작');
  await ensureNeo4jConstraints(neo4jDriver);

  const state = loadState();
  const ordered = roundRobinByProvince(REGION_CODES);
  const pending = ordered.filter((r) => !isFresh(state, r));
  const skipped = ordered.length - pending.length;
  console.log(`   대상: ${ordered.length}개 시군구 (최근 ${STATE_TTL_DAYS}일 내 완료 ${skipped}개 건너뜀 → ${pending.length}개)`);

  // 전부 신선하면 받을 게 없다. 이건 수집 실패가 아니라 정상적인 '할 일 없음'이다.
  // 아래 0건 가드가 이 경우까지 실패로 올려서, 체크포인트가 250/250인 날의
  // 수동 실행이 data_sync_logs에 FAILED를 남겼다. 근거가 있는 0건은 통과시킨다.
  if (pending.length === 0) {
    console.log(
      `\n✅ 전국 ${ordered.length}개 시군구가 모두 ${STATE_TTL_DAYS}일 내에 갱신됐습니다 — 받을 게 없습니다.\n` +
        `   다시 받으려면 ${STATE_PATH} 를 지우거나 해당 지역 항목을 제거하세요.`,
    );
    return;
  }

  const allComplexes: HousingComplex[] = [];
  const seen = new Set<number>();
  let quotaHit = false;

  // 끝까지 못 받은 시군구. 조용히 넘기지 않고 마지막에 보고한다.
  const failedRegions: { name: string; reason: string }[] = [];

  // 시도 단위 0건 집계. 상류가 지역 코드 체계를 바꾸면 그 시도의 모든 시군구가
  // NODATA로 떨어지는데, NODATA는 정상 응답이라 전체 0건 가드에 걸리지 않는다.
  // 강원·전북이 구 코드(42/45) 때문에 그렇게 통째로 비어 있었다.
  //
  // 단, 그 시도의 시군구를 이번 실행에서 전부 요청했을 때만 신호로 쓴다.
  // 체크포인트 때문에 일부만 대상이 되는 게 보통이고, 그 일부가 우연히 0건인
  // 일은 흔하다 — 실측으로 전라남도 22개 중 7개만 대상이던 실행에서 바로
  // 오탐이 났다. 코드 체계가 바뀌면 그 시도는 어차피 전부 0건이 된다.
  const totalByProvince = new Map<string, number>();
  for (const region of REGION_CODES) {
    totalByProvince.set(region.brtcNm, (totalByProvince.get(region.brtcNm) ?? 0) + 1);
  }
  const requestedByProvince = new Map<string, number>();
  const emptyByProvince = new Map<string, number>();
  for (const region of pending) {
    requestedByProvince.set(region.brtcNm, (requestedByProvince.get(region.brtcNm) ?? 0) + 1);
  }

  async function fetchRegion(region: typeof REGION_CODES[0]): Promise<HousingComplex[]> {
    const { brtcCode, brtcNm, signguCode, signguNm } = region;
    try {
      const first = await fetchHousing(brtcCode, signguCode, 1);
      if (first.total === 0) {
        emptyByProvince.set(brtcNm, (emptyByProvince.get(brtcNm) ?? 0) + 1);
        return [];
      }
      let allItems = [...first.items];
      // 1페이지가 실제로 적용받은 크기를 그대로 쓴다. 다른 시군구가 동시에
      // 크기를 낮춰도 이 시군구의 offset은 흔들리지 않는다.
      const size = first.size;
      const pages = Math.ceil(first.total / size);
      // 페이지를 한꺼번에 던지면 그 자체로 초당 제한을 넘긴다. 순차로 받는다.
      for (let p = 2; p <= pages; p++) {
        const more = await fetchHousing(brtcCode, signguCode, p, size);
        allItems = allItems.concat(more.items);
      }
      return aggregateToComplexes(allItems, brtcNm, signguNm);
    } catch (error) {
      // 일일 한도는 더 돌아도 소용없다 — 위로 올려 전체를 멈춘다.
      if ((error as Error).name === 'DailyQuotaExceeded') throw error;
      failedRegions.push({
        name: `${brtcNm} ${signguNm}`,
        reason: (error as Error).message.slice(0, 80),
      });
      return [];
    }
  }

  for (let i = 0; i < pending.length && !quotaHit; i += CONCURRENCY) {
    const chunk = pending.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(chunk.map(fetchRegion));

    results.forEach((res, idx) => {
      if (res.status === 'rejected') {
        // fetchRegion은 일일 한도만 위로 던진다.
        if ((res.reason as Error)?.name === 'DailyQuotaExceeded') quotaHit = true;
        return;
      }
      // 끝까지 받은 시군구만 완료로 기록한다 — 중간에 끊긴 지역을
      // 완료로 표시하면 다음 실행에서 영영 건너뛴다.
      markDone(state, chunk[idx]);
      for (const c of res.value) {
        if (!seen.has(c.hsmpSn)) {
          seen.add(c.hsmpSn);
          allComplexes.push(c);
        }
      }
    });

    process.stdout.write(`   수집 중: ${Math.min(i + CONCURRENCY, pending.length)}/${pending.length} 시군구\r`);
  }
  saveState(state);
  console.log(`\n✅ 수집 완료: ${allComplexes.length}개 단지`);

  const deadProvinces = [...requestedByProvince.entries()].filter(
    ([name, requested]) =>
      requested > 0 &&
      requested === totalByProvince.get(name) &&
      (emptyByProvince.get(name) ?? 0) === requested,
  );
  if (deadProvinces.length > 0) {
    console.warn(
      `⚠️  시도 전체가 0건입니다 — 지역 코드 체계가 바뀌었을 수 있습니다: ` +
        deadProvinces.map(([name, n]) => `${name}(${n}개 시군구)`).join(', '),
    );
  }

  // 여기까지 왔으면 pending > 0이다 — 요청을 보냈는데 0건이면 상류 문제다.
  if (allComplexes.length === 0) {
    // 빈 수집을 "변경 없음"으로 넘기면 상류가 막힌 것이 성공으로 기록되고,
    // data_sync_logs가 최신인 척한다. 오늘 시설·임대 시더가 그래서 몇 달간
    // 깨진 채 방치됐다. 0건은 무조건 실패로 올린다.
    throw new Error(
      quotaHit
        ? '일일 요청 한도로 한 건도 받지 못했습니다 — 자정(KST) 이후 재실행하세요'
        : '단지를 한 건도 받지 못했습니다 — 상류 API를 확인하세요',
    );
  }

  if (quotaHit) {
    console.error(
      `\n⛔ 일일 요청 한도 소진 — 여기까지만 적재합니다.\n` +
        `   완료 ${countDone(state)}/${ordered.length} 시군구. 자정(KST) 이후 다시 실행하면 이어서 받습니다.`,
    );
  }

  // 시도별 수집 현황. 특정 지역이 통째로 비면 여기서 바로 보인다.
  const byProvince = new Map<string, number>();
  for (const c of allComplexes) byProvince.set(c.brtcNm, (byProvince.get(c.brtcNm) ?? 0) + 1);
  if (byProvince.size) {
    const line = [...byProvince.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
    console.log(`   시도별: ${line}`);
  }

  // 실패한 시군구가 있으면 적재를 진행하되 반드시 드러낸다. 이 시더에는
  // 삭제 경로가 없어서, 일부만 받은 채 "성공"으로 끝나면 빠진 지역이 영영
  // 빈 채로 남거나 과거 데이터가 최신인 척 남는다.
  if (failedRegions.length > 0) {
    console.error(`\n⚠️ ${failedRegions.length}/${REGION_CODES.length}개 시군구 수집 실패`);
    for (const f of failedRegions.slice(0, 10)) {
      console.error(`   - ${f.name}: ${f.reason}`);
    }
    if (failedRegions.length > 10) {
      console.error(`   ... 외 ${failedRegions.length - 10}개`);
    }
  }

  const prepared = prepareComplexes(allComplexes);
  const plan = await buildIncrementalSyncPlan({
    client: qdrant,
    collectionName: COLLECTION,
    preparedItems: prepared,
    driver: neo4jDriver,
    graphLabel: 'HousingComplex',
  });
  console.log(
    `   증분 대상 - 벡터 ${plan.vectorUpdates.length}개, 그래프 ${plan.graphUpdates.length}개, 스킵 ${plan.skippedCount}개`,
  );

  if (plan.vectorUpdates.length === 0 && plan.graphUpdates.length === 0) {
    console.log('✅ 변경 없음');
    if (quotaHit) {
      throw new Error('일일 한도로 전국을 다 돌지 못했습니다 — 이어받기 필요');
    }
    return;
  }

  console.log('🔍 임베딩 + 저장 중...');
  const graphUpdateIds = new Set(plan.graphUpdates.map((item) => item.policyId));
  let vectorDone = 0;

  async function processVectorBatch(batch: PreparedHousingComplex[]): Promise<void> {
    const embeddings = await embedTexts(batch.map((item) => item.content));
    const graphBatch = batch.filter((item) => graphUpdateIds.has(item.policyId));
    await upsertToQdrant(batch, embeddings);
    if (graphBatch.length > 0) {
      await upsertToNeo4j(graphBatch);
    }
    vectorDone += batch.length;
    process.stdout.write(`   벡터 [${vectorDone}/${plan.vectorUpdates.length}] 처리 완료\r`);
  }

  for (let i = 0; i < plan.vectorUpdates.length; i += EMBED_BATCH * EMBED_CONCURRENCY) {
    const concurrentBatches: PreparedHousingComplex[][] = [];
    for (
      let j = i;
      j < Math.min(i + EMBED_BATCH * EMBED_CONCURRENCY, plan.vectorUpdates.length);
      j += EMBED_BATCH
    ) {
      concurrentBatches.push(plan.vectorUpdates.slice(j, j + EMBED_BATCH));
    }
    const results = await Promise.allSettled(concurrentBatches.map(processVectorBatch));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) {
      throw failed.reason;
    }
  }

  if (plan.graphOnlyUpdates.length > 0) {
    let graphDone = 0;
    for (let i = 0; i < plan.graphOnlyUpdates.length; i += EMBED_BATCH) {
      const batch = plan.graphOnlyUpdates.slice(i, i + EMBED_BATCH);
      await upsertToNeo4j(batch);
      graphDone += batch.length;
      process.stdout.write(`   그래프 [${graphDone}/${plan.graphOnlyUpdates.length}] 처리 완료\r`);
    }
  }

  console.log(`\n🎉 공공임대주택 증분 동기화 완료!`);
}

// CLI 실행도 동기화 로그를 남긴다 — RAG 캐시 버전이 이 기록에서 나온다.
recordSeedRun('rental-housing', main)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => { await neo4jDriver.close(); });
