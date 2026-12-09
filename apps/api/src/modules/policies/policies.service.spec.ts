import { describe, expect, it, jest } from '@jest/globals';
import { Brackets, type Repository } from 'typeorm';
import { PoliciesService } from './policies.service';
import { Policy } from './entities/policy.entity';

function createQueryBuilderMock() {
  return {
    andWhere: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    getMany: jest.fn().mockResolvedValue([]),
  };
}

describe('PoliciesService', () => {
  it('uses camelCase column names for region filtering and synced ordering', async () => {
    const queryBuilder = createQueryBuilderMock();
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    } as unknown as Repository<Policy>;
    const service = new PoliciesService(repo);

    await service.findAll({ sidoCode: '11', page: 2, limit: 10 });

    // 지역 조건은 Brackets로 감싸야 한다. 감싸지 않으면 TypeORM이 문자열 조건을
    // 그대로 이어 붙여 SQL 우선순위상 (앞의 모든 조건 AND 지역) OR ('ALL' 포함)이
    // 되고, 지역을 고르는 순간 카테고리·상태·검색어 필터가 전부 무력화된다.
    const regionCall = queryBuilder.andWhere.mock.calls.find(
      (call: unknown[]) => call[0] instanceof Brackets,
    );
    expect(regionCall).toBeDefined();

    const sub = {
      where: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
    };
    (regionCall![0] as Brackets).whereFactory(sub as never);

    // 개편 전·후 코드를 함께 비교한다 — 한 코드만 보면 해당 지역 정책이 통째로 빠진다.
    expect(sub.where).toHaveBeenCalledWith('p.sidoCodes && :sidoCodes::text[]', {
      sidoCodes: ['11'],
    });
    expect(sub.orWhere).toHaveBeenCalledWith("'ALL' = ANY(p.sidoCodes)");
    expect(queryBuilder.orderBy).toHaveBeenCalledWith('p.syncedAt', 'DESC');
    expect(queryBuilder.addOrderBy).toHaveBeenCalledWith('p.createdAt', 'DESC');
  });

  it('supports broad category groups and text search', async () => {
    const queryBuilder = createQueryBuilderMock();
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    } as unknown as Repository<Policy>;
    const service = new PoliciesService(repo);

    await service.findAll({ categoryGroup: 'FINANCE', q: '청년' });

    expect(
      queryBuilder.andWhere.mock.calls.some((call: unknown[]) => call[0] instanceof Brackets),
    ).toBe(true);
  });

  it('sorts by nearest deadline with open-ended policies last', async () => {
    const queryBuilder = createQueryBuilderMock();
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    } as unknown as Repository<Policy>;
    const service = new PoliciesService(repo);

    await service.findAll({ sort: 'deadline' });

    expect(queryBuilder.orderBy).toHaveBeenCalledWith(
      'CASE WHEN p.applicationEnd IS NULL THEN 1 ELSE 0 END',
      'ASC',
    );
    expect(queryBuilder.addOrderBy).toHaveBeenCalledWith('p.applicationEnd', 'ASC');
  });

  it('searches targetSummary instead of the old snake_case column name', async () => {
    const queryBuilder = createQueryBuilderMock();
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    } as unknown as Repository<Policy>;
    const service = new PoliciesService(repo);

    await service.search('청년');

    expect(queryBuilder.where).toHaveBeenCalledWith(
      'p.name ILIKE :q OR p.summary ILIKE :q OR p.targetSummary ILIKE :q',
      { q: '%청년%' },
    );
  });
});
