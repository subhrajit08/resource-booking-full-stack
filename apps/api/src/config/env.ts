import type { PaymentMode } from '@seatlock/shared';
import { z } from 'zod';

const PAYMENT_MODES = ['stripe', 'demo'] as const satisfies readonly PaymentMode[];

const optionalNonEmptyString = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const envBoolean = (defaultValue: boolean) =>
  z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? defaultValue : value === 'true'));

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z
    .string()
    .trim()
    .min(1)
    .default('postgresql://seatlock:seatlock@localhost:5432/seatlock'),
  REDIS_URL: z.string().trim().min(1).default('redis://localhost:6379'),
  CORS_ORIGIN: z.string().trim().min(1).default('http://localhost:3000'),
  HOLD_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  PAYMENT_MODE: z.enum(PAYMENT_MODES).default('demo'),
  STRIPE_SECRET_KEY: optionalNonEmptyString,
  STRIPE_WEBHOOK_SECRET: optionalNonEmptyString,
  DEMO_WEBHOOK_SECRET: z.string().trim().min(1).default('dev_demo_webhook_secret'),
  ALLOW_DEMO_SIMULATION: envBoolean(true),
  ALLOW_DEMO_RESET: envBoolean(true),
});

export type AppEnv = z.infer<typeof EnvSchema>;

/** Parses and validates API runtime configuration from environment variables. */
export function loadEnv(env: Record<string, string | undefined> = process.env): AppEnv {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return result.data;
}
