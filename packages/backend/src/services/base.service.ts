import { PrismaClient } from '@prisma/client';

import { prisma } from '@/lib/utils/db';

export abstract class BaseService {
  protected prisma: PrismaClient;

  constructor() {
    this.prisma = prisma;
  }
}
