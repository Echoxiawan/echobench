export function isInternalAppUrl(candidate: string, appUrl: string): boolean {
  try {
    const actual = new URL(candidate);
    const expected = new URL(appUrl);
    return actual.origin === expected.origin && !actual.username && !actual.password;
  } catch {
    return false;
  }
}
