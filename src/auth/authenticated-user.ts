import { RoleType } from '@prisma/client';

export interface AuthenticatedUser {
  userId: string;
  email: string;
  role: RoleType;
}