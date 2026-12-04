import { Controller, Get } from '@nestjs/common';
import { BS_DATASET_METADATA, getClinicBusinessDateAd, adToBs } from '@dpms/bs-calendar';
import { DatabaseService } from '../../common/db/database.service';
import { EntitlementCacheService } from '../../common/cache/entitlement-cache.service';

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly cache: EntitlementCacheService,
  ) {}

  @Get()
  async getHealth() {
    let dbOk = false;
    try {
      dbOk = await this.db.ping();
    } catch {
      dbOk = false;
    }
    const redisOk = await this.cache.ping();
    const businessDateAd = getClinicBusinessDateAd(new Date());
    let businessDateBs: string | null = null;
    try {
      businessDateBs = adToBs(businessDateAd);
    } catch {
      businessDateBs = null;
    }

    return {
      data: {
        status: dbOk ? 'ok' : 'degraded',
        dependencies: {
          postgres: dbOk ? 'up' : 'down',
          redis: redisOk ? 'up' : 'down',
        },
        clinicClock: {
          timezone: 'Asia/Kathmandu',
          businessDateAd,
          businessDateBs,
          bsDatasetVersion: BS_DATASET_METADATA.datasetVersion,
        },
      },
      meta: { timestamp_utc: new Date().toISOString() },
      error: null,
    };
  }
}
