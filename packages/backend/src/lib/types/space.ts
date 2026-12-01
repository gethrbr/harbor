// The shape `services/space.service.ts` creates a space (a Space) from.

export interface NewSpace {
  workspaceId: string;
  name: string;
  description?: string;
  icon?: string;
  prompt?: string;
}
