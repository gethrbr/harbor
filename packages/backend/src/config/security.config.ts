/**
 * Rate limiter settings. Config, not middleware: `lib/utils/middleware.ts`
 * builds the live limiters from it. `general` is mounted on /v1.
 * CORS and Helmet headers live in '@/middleware/security.ts'.
 */
export const securityConfig = {
  rateLimiter: {
    // General API rate limiting
    general: {
      windowMs: 15 * 60 * 1000, // 15 minutes
      max: process.env.NODE_ENV === 'production' ? 1000 : 10000, // Relaxed in dev
      message: {
        status: 'error',
        message: 'Too many requests from this IP, please try again later',
      },
      standardHeaders: true,
      legacyHeaders: false,
    },
  },
};
