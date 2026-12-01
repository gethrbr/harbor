import { User } from '@prisma/client';
import { Prisma } from '@prisma/client';

import {
  handlePrismaError,
  PrismaErrorCode,
} from '@/lib/utils/prisma-error.util';
import { BaseService } from '@/services/base.service';

/**
 * Deep merge two objects
 * Nested objects are merged recursively, arrays are replaced
 */
function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>
): Record<string, unknown> {
  if (typeof target !== 'object' || target === null) {
    return source;
  }
  if (typeof source !== 'object' || source === null) {
    return source;
  }

  const result = { ...target };

  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      if (
        typeof source[key] === 'object' &&
        source[key] !== null &&
        !Array.isArray(source[key])
      ) {
        result[key] = deepMerge(
          target[key] as Record<string, unknown>,
          source[key] as Record<string, unknown>
        );
      } else {
        result[key] = source[key];
      }
    }
  }

  return result;
}

/**
 * What `updateUser` accepts.
 */
type UserUpdateInput = Omit<Partial<User>, 'notificationSettings'>;

export class UserService extends BaseService {
  async getUser(id: string): Promise<User | null> {
    try {
      const user = (await this.prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          email: true,
          name: true,
          avatar: true,
          identityId: true,
          preferences: true,
          // Note: userNotifications removed for performance - fetch separately when needed
        },
      })) as User | null;

      if (!user) {
        // Instead of throwing an error, just return null
        // This allows the caller to handle the case where the user doesn't exist
        return null;
      }

      return user;
    } catch (error) {
      const errorResponse = handlePrismaError(error, 'user', {
        [PrismaErrorCode.RECORD_NOT_FOUND]: 'User not found',
        [PrismaErrorCode.INVALID_VALUE]:
          'Please provide valid user information',
      });
      throw new Error(errorResponse.message);
    }
  }

  async updateUser(id: string, user: UserUpdateInput): Promise<User> {
    try {
      // Create an object with only the provided fields
      const updateData: Prisma.UserUpdateInput = {};
      if (user.name !== undefined) updateData.name = user.name;
      if (user.avatar !== undefined) updateData.avatar = user.avatar;

      // Deep merge preferences to preserve nested data
      if (user.preferences !== undefined) {
        const currentUser = await this.prisma.user.findUnique({
          where: { id },
          select: { preferences: true },
        });

        if (!currentUser) {
          throw new Error('User not found');
        }

        const currentPreferences =
          (currentUser.preferences as Record<string, unknown>) || {};
        const mergedPreferences = deepMerge(
          currentPreferences,
          (user.preferences as Record<string, unknown>) || {}
        );
        updateData.preferences = mergedPreferences as Prisma.InputJsonValue;
      }

      if (user.provider !== undefined) updateData.provider = user.provider;

      return await this.prisma.user.update({
        where: { id },
        data: updateData,
      });
    } catch (error) {
      const errorResponse = handlePrismaError(error, 'user', {
        [PrismaErrorCode.RECORD_NOT_FOUND]: 'User not found',
        [PrismaErrorCode.INVALID_VALUE]:
          'Please provide valid user information',
      });
      throw new Error(errorResponse.message);
    }
  }

  async getCurrentUser(id: string): Promise<User | null> {
    return await this.prisma.user
      .findUnique({
        where: { id },
      })
      .catch((error) => {
        const errorResponse = handlePrismaError(error, 'user', {
          [PrismaErrorCode.RECORD_NOT_FOUND]: 'User not found',
          [PrismaErrorCode.INVALID_VALUE]:
            'Please provide valid user information',
        });
        throw new Error(errorResponse.message);
      });
  }
}
