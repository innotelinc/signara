import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY, TENANT_REQUIRED_KEY } from '../../common/decorators';
import { SignaturesController } from './signatures.controller';
import { SignaturesService } from './signatures.service';

describe('SignaturesController delete route', () => {
  it('exposes DELETE /signatures/requests/:id behind signing.delete in a tenant', () => {
    const handler = SignaturesController.prototype.remove;

    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('requests/:id');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.DELETE);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['signing.delete']);
    expect(Reflect.getMetadata(TENANT_REQUIRED_KEY, handler)).toBe(true);
  });

  it('delegates to the service with the caller and request id', () => {
    const signatures = { deleteRequest: jest.fn().mockReturnValue({ success: true }) };
    const controller = new SignaturesController(signatures as unknown as SignaturesService);
    const user = { id: 'u-1' } as never;

    expect(controller.remove(user, 'req-1')).toEqual({ success: true });
    expect(signatures.deleteRequest).toHaveBeenCalledWith(user, 'req-1');
  });
});
