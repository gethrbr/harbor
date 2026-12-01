// Jest global setup - cleanup resources after all tests

// Set a reasonable timeout for test cleanup
jest.setTimeout(30000);

afterAll(async () => {
  // Stop service registry cleanup timer if it was started
  try {
    const { serviceRegistry } = await import('../services/service-registry');
    serviceRegistry.stopCleanupTimer();
    serviceRegistry.clearAll();
  } catch {
    // Service registry may not have been imported
  }

  // Disconnect prisma if it was connected
  try {
    const { prisma } = await import('../lib/utils/db');
    await prisma.$disconnect();
  } catch {
    // Prisma may not have been imported
  }
});
