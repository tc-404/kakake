import type { ReactNode } from 'react';

export function AuthGuard({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function clearAuthGateCache(): void {
  void 0;
}
