import 'reflect-metadata';
import { Roles, ROLES_KEY } from './roles.decorator';

describe('Roles decorator', () => {
  it('exposes the metadata key it sets', () => {
    expect(ROLES_KEY).toBe('roles');
  });

  it('builds a decorator carrying the given roles as metadata', () => {
    class Dummy {}
    Roles('ADMIN', 'STAFF')(Dummy);

    expect(Reflect.getMetadata(ROLES_KEY, Dummy)).toEqual(['ADMIN', 'STAFF']);
  });
});
