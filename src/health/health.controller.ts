import { Controller, Get } from '@nestjs/common';
import { HealthCheckService, MongooseHealthIndicator, HealthCheck, DiskHealthIndicator, MemoryHealthIndicator } from '@nestjs/terminus';

@Controller('health')
export class HealthController {
    constructor(
        private health: HealthCheckService,
        private mongoose: MongooseHealthIndicator,
        private disk: DiskHealthIndicator,
        private memory: MemoryHealthIndicator,
    ) { }

    @Get()
    @HealthCheck()
    check() {
        return this.health.check([
            // Database health check
            () => this.mongoose.pingCheck('mongodb'),
            // Disk space check - threshold 50% of total
            () => this.disk.checkStorage('storage', { path: '/', thresholdPercent: 0.5 }),
            // Memory heap check - threshold 150MB
            () => this.memory.checkHeap('memory_heap', 150 * 1024 * 1024),
            // Memory RSS check - threshold 150MB
            () => this.memory.checkRSS('memory_rss', 150 * 1024 * 1024),
        ]);
    }
}
