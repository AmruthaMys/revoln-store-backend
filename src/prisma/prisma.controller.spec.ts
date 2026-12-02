import { PrismaService } from './prisma.service';

describe('PrismaService', () => {
  it('should construct', () => {
    const service = new PrismaService();
    expect(service).toBeDefined();
  });
});
