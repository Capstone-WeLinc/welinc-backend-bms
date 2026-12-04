import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ASSERTION_SIGNER, AssertionSigner, ServiceTokenClient, VERIFY_CONFIG, type VerifyConfig } from '../../auth/verify';

export const VRMS_TIMEOUT_MS = 5_000;
export type VrmsScope = 'repair.expedite.write' | 'repair.status.read';
/** `status` 0 means no answer: network error, timeout, no token or no gateway address. */
export type VrmsAnswer = { status: number; body: Record<string, unknown> | null; error: string | null };

/** Spec bms/0057: every call BMS makes to VRMS, through the suite gateway's internal address. */
@Injectable()
export class VrmsClient {
  private readonly logger = new Logger(VrmsClient.name);
  private readonly gateway: string;
  private readonly tokens = new Map<VrmsScope, ServiceTokenClient>();

  constructor(
    config: ConfigService,
    @Inject(VERIFY_CONFIG) private readonly verify: VerifyConfig,
    @Inject(ASSERTION_SIGNER) private readonly signer: AssertionSigner,
  ) {
    // Optional at startup, so a missing setting never takes dispatch down
    this.gateway = (config.get<string>('SUITE_GATEWAY_INTERNAL_URL') ?? '').replace(/\/+$/, '');
    if (!this.gateway) this.logger.warn('SUITE_GATEWAY_INTERNAL_URL is not set: BMS cannot reach VRMS');
  }

  private client(scope: VrmsScope) {
    let client = this.tokens.get(scope);
    if (!client) {
      client = new ServiceTokenClient({ tokenUrl: `${this.verify.internalUrl}/auth/token`, signer: this.signer, audience: 'VRMS', scope });
      this.tokens.set(scope, client);
    }
    return client;
  }

  async call(scope: VrmsScope, path: string, send?: { body: unknown; idempotencyKey: string }): Promise<VrmsAnswer> {
    if (!this.gateway) return { status: 0, body: null, error: 'VRMS_NOT_CONFIGURED' };
    const client = this.client(scope);
    try {
      const token = await client.token();
      const response = await fetch(this.gateway + path, {
        method: send ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          ...(send && { 'content-type': 'application/json', 'idempotency-key': send.idempotencyKey }),
        },
        body: send ? JSON.stringify(send.body) : undefined,
        signal: AbortSignal.timeout(VRMS_TIMEOUT_MS),
      });
      if (response.status === 401) client.drop();
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const code = typeof body?.code === 'string' ? body.code : `HTTP_${response.status}`;
      return { status: response.status, body, error: response.ok ? null : code };
    } catch (error) {
      return { status: 0, body: null, error: error instanceof Error ? error.name : 'network error' };
    }
  }
}
