import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ErrorCode, type PaymentMode } from '@seatlock/shared';
import Stripe from 'stripe';
import { z } from 'zod';
import type { AppEnv } from '../config/env.js';

const DemoWebhookPayloadSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    object: z.object({
      id: z.string().min(1).optional(),
      metadata: z.record(z.string()).optional(),
    }),
  }),
});

export interface CreatePaymentIntentParams {
  amountCents: number;
  idempotencyKey: string;
  metadata: Record<string, string>;
}

export interface CreatePaymentIntentResult {
  paymentIntentId: string;
  clientSecret: string;
  paymentMode: PaymentMode;
}

export interface VerifyWebhookEventParams {
  rawBody: Buffer;
  stripeSignature?: string;
  demoSignature?: string;
}

export interface VerifiedWebhookEvent {
  eventId: string;
  eventType: string;
  paymentIntentId: string | null;
  metadata: Record<string, string>;
  rawPayloadHash: string;
}

export interface PaymentService {
  readonly mode: PaymentMode;
  createPaymentIntent(params: CreatePaymentIntentParams): Promise<CreatePaymentIntentResult>;
  retrievePaymentIntentClientSecret?(paymentIntentId: string): Promise<string | null>;
  verifyWebhookEvent(params: VerifyWebhookEventParams): VerifiedWebhookEvent;
}

/** Error raised when a Stripe or demo webhook signature is missing or invalid. */
export class InvalidWebhookSignatureError extends Error {
  readonly code = ErrorCode.INVALID_WEBHOOK_SIGNATURE;
  readonly statusCode = 400;

  constructor(message: string = 'Invalid webhook signature') {
    super(message);
    this.name = 'InvalidWebhookSignatureError';
  }
}

/** Error raised when a verified webhook body fails JSON or payload schema validation. */
export class InvalidWebhookPayloadError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidWebhookPayloadError';
  }
}

/** Computes a lowercase hex HMAC-SHA256 signature for a demo webhook payload string. */
export function signDemoWebhookPayload(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

function hashRawPayload(rawBody: Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

function extractStringMetadata(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      metadata[key] = value;
    }
  }
  return metadata;
}

function createDemoPaymentService(demoWebhookSecret: string): PaymentService {
  return {
    mode: 'demo',

    async createPaymentIntent(
      params: CreatePaymentIntentParams,
    ): Promise<CreatePaymentIntentResult> {
      // Derive a deterministic ID per idempotencyKey so concurrent retries converge cleanly.
      const digest = createHash('sha256').update(params.idempotencyKey, 'utf8').digest('hex');
      const paymentIntentId = `pi_demo_${digest.slice(0, 24)}`;
      return {
        paymentIntentId,
        clientSecret: `${paymentIntentId}_secret_demo`,
        paymentMode: 'demo',
      };
    },

    async retrievePaymentIntentClientSecret(paymentIntentId: string): Promise<string | null> {
      return `${paymentIntentId}_secret_demo`;
    },

    verifyWebhookEvent(params: VerifyWebhookEventParams): VerifiedWebhookEvent {
      const providedSignature = params.demoSignature?.trim();
      if (!providedSignature) {
        throw new InvalidWebhookSignatureError('Missing X-Demo-Signature header');
      }

      const expectedSignature = createHmac('sha256', demoWebhookSecret)
        .update(params.rawBody)
        .digest('hex');
      const expectedBuf = Buffer.from(expectedSignature, 'utf8');
      const providedBuf = Buffer.from(providedSignature, 'utf8');

      if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
        throw new InvalidWebhookSignatureError('Invalid X-Demo-Signature header');
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(params.rawBody.toString('utf8'));
      } catch {
        throw new InvalidWebhookPayloadError('Webhook payload must be valid JSON');
      }

      const parsed = DemoWebhookPayloadSchema.safeParse(parsedJson);
      if (!parsed.success) {
        const detail = parsed.error.issues[0]?.message ?? 'Invalid webhook payload';
        throw new InvalidWebhookPayloadError(`Invalid demo webhook payload: ${detail}`);
      }

      return {
        eventId: parsed.data.id,
        eventType: parsed.data.type,
        paymentIntentId: parsed.data.data.object.id ?? null,
        metadata: parsed.data.data.object.metadata ?? {},
        rawPayloadHash: hashRawPayload(params.rawBody),
      };
    },
  };
}

function createStripePaymentService(
  stripeSecretKey: string,
  stripeWebhookSecret: string,
): PaymentService {
  const stripe = new Stripe(stripeSecretKey);

  return {
    mode: 'stripe',

    async createPaymentIntent(
      params: CreatePaymentIntentParams,
    ): Promise<CreatePaymentIntentResult> {
      const intent = await stripe.paymentIntents.create(
        {
          amount: params.amountCents,
          currency: 'usd',
          automatic_payment_methods: { enabled: true },
          metadata: params.metadata,
        },
        { idempotencyKey: params.idempotencyKey },
      );

      if (!intent.client_secret) {
        throw new Error(`Stripe PaymentIntent ${intent.id} is missing client_secret`);
      }

      return {
        paymentIntentId: intent.id,
        clientSecret: intent.client_secret,
        paymentMode: 'stripe',
      };
    },

    async retrievePaymentIntentClientSecret(paymentIntentId: string): Promise<string | null> {
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
      return intent.client_secret ?? null;
    },

    verifyWebhookEvent(params: VerifyWebhookEventParams): VerifiedWebhookEvent {
      const stripeSignature = params.stripeSignature?.trim();
      if (!stripeSignature) {
        throw new InvalidWebhookSignatureError('Missing Stripe-Signature header');
      }

      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(params.rawBody, stripeSignature, stripeWebhookSecret);
      } catch {
        throw new InvalidWebhookSignatureError('Invalid Stripe-Signature header');
      }

      const object = event.data.object as { id?: unknown; metadata?: unknown };
      return {
        eventId: event.id,
        eventType: event.type,
        paymentIntentId: typeof object.id === 'string' ? object.id : null,
        metadata: extractStringMetadata(object.metadata),
        rawPayloadHash: hashRawPayload(params.rawBody),
      };
    },
  };
}

/** Creates the active payment service adapter; fails fast if Stripe mode lacks credentials. */
export function createPaymentService(env: AppEnv): PaymentService {
  if (env.PAYMENT_MODE === 'stripe') {
    const stripeSecretKey = env.STRIPE_SECRET_KEY?.trim();
    const stripeWebhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
    const missing: string[] = [];

    if (!stripeSecretKey) {
      missing.push('STRIPE_SECRET_KEY');
    }
    if (!stripeWebhookSecret) {
      missing.push('STRIPE_WEBHOOK_SECRET');
    }
    if (missing.length > 0) {
      throw new Error(
        `PAYMENT_MODE=stripe requires non-empty environment variable(s): ${missing.join(', ')}`,
      );
    }

    return createStripePaymentService(stripeSecretKey!, stripeWebhookSecret!);
  }

  return createDemoPaymentService(env.DEMO_WEBHOOK_SECRET);
}
