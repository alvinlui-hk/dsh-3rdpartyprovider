/**
 * Mock standard DSH slot props for tests that render `ThirdPartySettingsCard` /
 * `ThirdPartyUsagePill` directly (outside the dsh-provider-ui adapter bridge).
 *
 * In production the kit's `registerProviderSettings` / `registerComposerQuotaSlot` bridge
 * supplies these hooks and populates UiContext. The card/pill bodies only destructure
 * `remote`/`api`/`locale`/`store`, so these mocks exist purely to satisfy the
 * `DshSettingsSectionProps` / `DshComposerSlotProps` prop types under React 19 + kit 1.x.
 */
import React from 'react'
import type {
  DshComposerSlotProps,
  DshSettingsSectionProps,
  DshThemeSnapshot,
  UiPortalProps,
} from 'dsh-provider-ui'

const themeSnapshot: DshThemeSnapshot = {
  preference: 'system',
  fontSizes: { text: 14, code: 13, terminal: 13 },
  fontFamilies: { text: 'sans-serif', code: 'monospace', terminal: 'monospace' },
  active: { id: 'default', colorScheme: 'light', tokens: {} },
  revision: 0,
  themes: [],
}

const PassthroughPortal: React.ComponentType<UiPortalProps> = ({ children }) =>
  React.createElement(React.Fragment, null, children)

const useTheme: DshSettingsSectionProps['useTheme'] = (selector) => selector(themeSnapshot)

const standardProps = {
  useDocumentPortal: () => PassthroughPortal,
  useDocumentViewport: () => ({ width: 1280, height: 800 }),
  useTheme,
  useMobile: () => false,
  useMediaQuery: () => false,
}

/** Standard slot props for a settings-section component (`ThirdPartySettingsCard`). */
export const settingsSlotProps: DshSettingsSectionProps = {
  ...standardProps,
  close: () => {},
}

/** Standard slot props for a composer-slot component (`ThirdPartyUsagePill`). */
export const composerSlotProps: DshComposerSlotProps = {
  ...standardProps,
  sessionId: 'test-session',
}
