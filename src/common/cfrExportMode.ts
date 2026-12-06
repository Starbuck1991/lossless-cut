// Keep fallback for unsupported source profiles distinct from conflicting export settings.
export function getCfrExportMode(enabled: boolean, sourceCompatible: boolean, settingsCompatible: boolean) {
  if (!enabled) return 'standard';
  if (!sourceCompatible) return 'unsupported';
  if (!settingsCompatible) return 'blocked';
  return 'cfr';
}
