export type SettingsTab = 'config' | 'offline' | 'backup' | 'info';

const SETTINGS_TABS: readonly SettingsTab[] = ['config', 'offline', 'backup', 'info'];

/** Resolve the persisted Settings tab, migrating the old `reset` tab to `info`. */
export function resolveSettingsTab(saved: string | null | undefined): SettingsTab {
    if (saved === 'reset')
        return 'info';
    if (saved && (SETTINGS_TABS as readonly string[]).includes(saved))
        return saved as SettingsTab;
    return 'config';
}
