/** The packaged native desktop engine currently exists only for Windows x64. */
export function isNativeDesktopSupported(platform: string = process.platform, architecture: string = process.arch): boolean {
  return platform === 'win32' && architecture === 'x64'
}
