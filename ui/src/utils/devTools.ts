// Firebase project used by local development and PR preview deploys. Production
// runs on a separate project (badminton-ledger-prod), so anything gated here
// never appears there.
export const DEV_FIREBASE_PROJECT_ID = 'badminton-ledger';

export function isDevToolsEnabled(): boolean {
  return process.env.REACT_APP_FIREBASE_PROJECT_ID === DEV_FIREBASE_PROJECT_ID;
}
