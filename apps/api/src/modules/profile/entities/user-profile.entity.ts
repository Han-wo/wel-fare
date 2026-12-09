import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  OneToOne,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

@Entity('user_profiles')
export class UserProfile {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /**
   * 이 테이블이 실제로 쓰는 사용자 키. 모든 조회·저장이 이 컬럼을 쓴다
   * (profile.service의 findByUserId/upsert).
   */
  @Column()
  userId: string;

  /**
   * ⚠️ 이 관계는 동작하지 않는다. 쓰지 말 것.
   *
   * @JoinColumn이 가리키는 user_id 컬럼을 아무도 채우지 않는다 — 실측
   * 2026-12-09: user_profiles 5행 중 userId 5건, user_id 0건. 그래서
   * `relations: ['profile']`이나 `relations: ['user']`로 로드하면 조용히
   * null이 온다. 지금은 레포 전체에서 그렇게 로드하는 곳이 0곳이라 동작에
   * 드러난 문제는 없다.
   *
   * 제대로 고치려면 userId(varchar)를 users.id(uuid)를 가리키는 FK로 바꾸고
   * user_id를 없애야 한다. 기존 사용자 행의 컬럼 타입을 바꾸는 작업이라
   * 마이그레이션으로 따로 다룬다. 그때까지는 userId만 쓴다.
   */
  @OneToOne(() => User, (user) => user.profile)
  @JoinColumn({ name: 'user_id' })
  user: User;

  @Column({ type: 'date', nullable: true })
  birthDate?: string;

  @Column({ nullable: true })
  gender?: string;

  @Column({ nullable: true })
  sidoCode?: string;

  @Column({ nullable: true })
  sigunguCode?: string;

  @Column({ nullable: true })
  dongName?: string;

  @Column({ nullable: true })
  householdType?: string;

  @Column({ default: 1 })
  householdCount: number;

  @Column({ nullable: true })
  occupationType?: string;

  @Column({ nullable: true })
  employmentMonths?: number;

  @Column({ type: 'bigint', nullable: true })
  annualIncome?: number;

  @Column({ nullable: true })
  incomeBracket?: number;

  @Column({ default: false })
  isHomeowner: boolean;

  @Column({ default: false })
  isDisabled: boolean;

  @Column({ nullable: true })
  disabilityGrade?: number;

  @Column({ default: false })
  isVeteran: boolean;

  @Column({ default: false })
  isSingleParent: boolean;

  @Column({ default: false })
  hasChildren: boolean;

  @Column({ default: 0 })
  childrenCount: number;

  @Column({ default: false })
  isImmigrant: boolean;

  @Column({ nullable: true })
  educationLevel?: string;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
