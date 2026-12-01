import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Re-export the singleton QueryClient from the provider
// This ensures loaders and components use the same instance
export { queryClient } from "./providers/query-client";
