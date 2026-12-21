// Even T3CODE_HOME alone marks a CLI as a possible T3 Code session on Windows.
// In-process fixtures save the caller's values for their existing cleanup hook.
export function stripT3Markers(env, original) {
  for (const key of Object.keys(env)) {
    if (!/^T3CODE_/i.test(key)) continue;
    if (original && !original.has(key)) original.set(key, env[key]);
    delete env[key];
  }
  return env;
}
