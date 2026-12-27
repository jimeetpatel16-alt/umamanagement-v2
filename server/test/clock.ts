// A test clock shared by the test server and the test "authenticator app", so
// tests can move time forward (codes can't be reused within 30 seconds).
let offsetMs = 0;
export const testNow = () => Date.now() + offsetMs;
export const testClock = () => new Date(testNow());
export function advance(ms: number) { offsetMs += ms; }
