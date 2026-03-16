import {
  AbilityBuilder,
  createMongoAbility,
  ExtractSubjectType,
  InferSubjects,
  MongoAbility,
} from '@casl/ability';
import { Action } from '../actionEnum';
import { Injectable } from '@nestjs/common';
import { UserPayload } from '../../auth/auth.service';

// Use 'User' as a string for the subject type since Prisma classes aren't available at runtime.
type Subjects = 'User' | 'all';

export type AppAbility = MongoAbility<[Action, Subjects]>;

@Injectable()
export class CaslAbilityFactory {
  createForUser(user: UserPayload) {
    const { can, cannot, build } = new AbilityBuilder(createMongoAbility);

    if (user.roles?.includes('ADMIN')) {
      can(Action.Manage, 'all'); // read-write access to everything
    } else {
      can(Action.Read, 'all'); // read-only access to everything
      // Using string 'User' for subject and checking by id.
      can(Action.Update, 'User', { id: user.id });
    }

    return build({
      detectSubjectType: (item) =>
        item.constructor as unknown as ExtractSubjectType<Subjects>,
    });
  }
}
