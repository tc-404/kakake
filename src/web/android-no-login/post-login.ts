export type PostLoginTarget = '/';
export const SETUP_PASSWORD_ROUTE = '/' as PostLoginTarget;

export async function resolvePostLoginTarget(): Promise<PostLoginTarget> {
  return '/';
}
