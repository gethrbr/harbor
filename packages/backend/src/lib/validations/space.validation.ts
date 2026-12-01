import { z } from 'zod';

export const createSpaceSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  description: z.string().optional(),
  icon: z.string().optional(),
  prompt: z.string().optional(),
});

export const updateSpaceSchema = z.object({
  name: z.string().min(1, 'Name is required').optional(),
  description: z.string().optional(),
  icon: z.string().optional(),
});

export const getSpaceSchema = z.object({
  spaceId: z.string().min(1, 'Space ID is required'),
});

export const deleteSpaceSchema = z.object({
  spaceId: z.string().min(1, 'Space ID is required'),
});
