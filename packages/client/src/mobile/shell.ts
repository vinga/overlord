/**
 * Which app shell to mount. A narrow screen gets the phone interface; the
 * desktop office needs width it does not have there.
 *
 * `?desktop=1` / `?mobile=1` force a shell and are remembered, so the phone can
 * reach the full desktop UI and the laptop can test the phone one.
 * `?shell=auto` forgets the choice.
 */
export type Shell = 'mobile' | 'desktop';

export const MOBILE_MAX_WIDTH = 820;
export const SHELL_OVERRIDE_KEY = 'overlord:shellOverride';

export function overrideFromSearch(search: string): Shell | 'auto' | null {
  const params = new URLSearchParams(search);
  if (params.get('shell') === 'auto') return 'auto';
  if (params.get('desktop') === '1') return 'desktop';
  if (params.get('mobile') === '1') return 'mobile';
  return null;
}

export function resolveShell(input: { search: string; stored: string | null; narrow: boolean }): Shell {
  const fromUrl = overrideFromSearch(input.search);
  if (fromUrl === 'mobile' || fromUrl === 'desktop') return fromUrl;
  if (fromUrl !== 'auto' && (input.stored === 'mobile' || input.stored === 'desktop')) return input.stored;
  return input.narrow ? 'mobile' : 'desktop';
}
