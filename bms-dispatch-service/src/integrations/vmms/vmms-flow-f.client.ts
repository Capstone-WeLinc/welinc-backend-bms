import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ASSERTION_SIGNER, AssertionSigner, ServiceTokenClient, VERIFY_CONFIG, type VerifyConfig } from '../../auth/verify';

export const FLOW_F_VMMS_PATH = '/vmms/integrations/bms/pre-trip-inspections';
export const FLOW_F_VMMS_SCOPE = 'maintenance.inspection-defect.write';
export const FLOW_F_VMMS_TIMEOUT_MS = 5_000;

export type VmmsFlowFAnswer = { status: number; error: string | null };

@Injectable()
export class VmmsFlowFClient {
  private readonly logger = new Logger(VmmsFlowFClient.name);
  private readonly gateway: string;
  private readonly tokens: ServiceTokenClient;

  constructor(
    config: ConfigService,
    @Inject(VERIFY_CONFIG) verify: VerifyConfig,
    @Inject(ASSERTION_SIGNER) signer: AssertionSigner,
  ) {
    this.gateway = (config.get<string>('SUITE_GATEWAY_INTERNAL_URL') ?? '').replace(/\/+$/, '');
    if (!this.gateway) this.logger.warn('SUITE_GATEWAY_INTERNAL_URL is not set: BMS cannot reach VMMMS');
    this.tokens = new ServiceTokenClient({
      tokenUrl: `${verify.internalUrl}/auth/token`,
      signer,
      audience: 'VMMS',
      scope: FLOW_F_VMMS_SCOPE,
    });
  }

  async send(eventId: string, body: unknown): Promise<VmmsFlowFAnswer> {
    if (!this.gateway) return { status: 0, error: 'VMMS_NOT_CONFIGURED' };
    try {
      const token = await this.tokens.token();
      const response = await fetch(this.gateway + FLOW_F_VMMS_PATH, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': eventId,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FLOW_F_VMMS_TIMEOUT_MS),
      });
      if (response.status === 401) this.tokens.drop();
      return { status: response.status, error: response.ok ? null : `HTTP_${response.status}` };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UNKNOWN_ERROR';
      return { status: 0, error: name === 'ServiceUnavailableException' ? 'AUTH_UNAVAILABLE' : name };
    }
  }
}
