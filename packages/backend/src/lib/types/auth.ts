import { Request } from 'express';

export interface AuthUser {
  id: string;
  email: string;
  name?: string | null;
}

export interface AuthRequest extends Request {
  params: Record<string, string>;
  user?: AuthUser;
  workspaceId?: string;
}
