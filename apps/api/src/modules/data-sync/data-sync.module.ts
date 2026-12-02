import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSyncService } from './data-sync.service';
import { DataSyncController } from './data-sync.controller';
import { DataSyncLog } from './entities/data-sync-log.entity';
import { SyncAlertService } from './sync-alert.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { UsersModule } from '../users/users.module';

@Module({
  // 동기화 실패를 관리자에게 알리기 위해 Notification 리포지토리와 WebPushService가
  // 필요하다(NotificationsModule), 관리자 조회에는 User 리포지토리가 필요하다(UsersModule).
  imports: [TypeOrmModule.forFeature([DataSyncLog]), NotificationsModule, UsersModule],
  controllers: [DataSyncController],
  providers: [DataSyncService, SyncAlertService],
  exports: [DataSyncService],
})
export class DataSyncModule {}
