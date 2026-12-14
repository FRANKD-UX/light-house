export type InstallationEnvironment = 'DEVELOPMENT' | 'PRODUCTION';

export function supportedInstallationEnvironment(
  value: unknown,
): value is InstallationEnvironment {
  return value === 'DEVELOPMENT' || value === 'PRODUCTION';
}
