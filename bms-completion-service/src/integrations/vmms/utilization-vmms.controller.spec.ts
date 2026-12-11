import { Reflector } from '@nestjs/core';
import { UtilizationVmmsController } from './utilization-vmms.controller';

function rolesOf(handler: keyof UtilizationVmmsController) {
  return new Reflector().getAllAndOverride<string[]>('bmsRoles', [
    UtilizationVmmsController.prototype[handler] as never,
    UtilizationVmmsController,
  ]);
}

describe('Flow E roles', () => {
  it('allows Admin and Operations to view summaries', () => {
    expect(rolesOf('list')).toEqual(['ADMIN', 'OPERATIONS']);
  });

  it('allows only Operations to generate or retry summaries', () => {
    expect(rolesOf('generate')).toEqual(['OPERATIONS']);
    expect(rolesOf('retry')).toEqual(['OPERATIONS']);
  });
});
