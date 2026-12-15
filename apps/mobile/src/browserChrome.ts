import { computed, onScopeDispose, ref, watch } from 'vue';

type Theme = 'light' | 'dark' | 'dopamine';
type ThemePreference = Theme | 'system';
type Surface = 'navigation' | 'chat' | 'pairing';

function storedPreference(value: string | null): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'dopamine' ? value : 'system';
}

const nativeScheme = (theme: Theme) => theme === 'dark' ? 'dark' : 'light';

export function syncBrowserChrome(theme: Theme, surface: Surface) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  if (root.dataset.desktopWorkspace !== undefined) root.classList.toggle('dark-theme', theme === 'dark');
  root.dataset.surface = surface;
  const color = getComputedStyle(root).getPropertyValue('--chrome-background').trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', nativeScheme(theme));
}

export function useBrowserTheme(surface: () => Surface) {
  const key = 'codex-mobile-theme';
  const chosen = ref(storedPreference(localStorage.getItem(key)));
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const systemDark = ref(media.matches);
  const preference = computed<ThemePreference>({
    get: () => chosen.value,
    set(value) {
      chosen.value = value;
      if (value === 'system') localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    },
  });
  const theme = computed(() => chosen.value === 'system' ? (systemDark.value ? 'dark' : 'light') : chosen.value);
  const colorScheme = computed(() => nativeScheme(theme.value));
  function refreshSystemTheme() {
    if (!document.hidden) systemDark.value = media.matches;
  }
  function refreshStoredTheme(event: StorageEvent) {
    if (event.key !== key && event.key !== null) return;
    chosen.value = storedPreference(event.key === null ? localStorage.getItem(key) : event.newValue);
    refreshSystemTheme();
  }
  media.addEventListener('change', refreshSystemTheme);
  document.addEventListener('visibilitychange', refreshSystemTheme);
  window.addEventListener('pageshow', refreshSystemTheme);
  window.addEventListener('storage', refreshStoredTheme);
  onScopeDispose(() => {
    media.removeEventListener('change', refreshSystemTheme);
    document.removeEventListener('visibilitychange', refreshSystemTheme);
    window.removeEventListener('pageshow', refreshSystemTheme);
    window.removeEventListener('storage', refreshStoredTheme);
  });
  watch([theme, surface], ([value, current]) => syncBrowserChrome(value, current), { immediate: true });
  return { preference, colorScheme };
}
