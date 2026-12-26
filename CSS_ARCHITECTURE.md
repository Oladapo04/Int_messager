# Int-Messager CSS Architecture — v4.11.4

## Global CSS layers

Keep global CSS in this order:

1. **Foundation**
   - `Version3.css`
   - `layout-v474.css`
   - `premium-v474.css`
   - `themes.css`

2. **Feature CSS**
   - messaging / group chat
   - attachments
   - chat info
   - presence
   - contacts / privacy
   - calls
   - disappearing messages
   - scheduled messages
   - reactions

3. **Current theme system**
   - `unified-theme-system-v4117.css`
   - `dark-mode-professional-v4120.css`
   - `dark-mode-premium-v4121.css`
   - `mobile-conversation-premium-v4122.css`
   - `light-mode-premium-v4123.css`

4. **Refresh layer (always last)**
   - `refresh-v5.css`: the current look. Add new visual rules here, using the `--r-*` variables.

4. **Premium responsive product layer**
   - `premium-experience-v4110.css`
   - `mobile-chats-premium-v4111.css`
   - `desktop-premium-v4112.css`
   - `desktop-chat-filters-v4112a.css`

## Retired global dark-mode layers

These are intentionally no longer imported by `App.jsx`:

- `dark-mode-v491.css`
- `dark-mode-visibility-v4113.css`
- `dark-mode-contrast-v4114.css`
- `dark-mode-critical-text-v4115.css`
- `dark-mode-settings-chat-v4116.css`

Do not re-add them. Their responsibilities have been superseded by the current premium theme stack.

## Component CSS

The Admin Dashboard and status updates import their own stylesheets. They are part of the main app file, not loaded on demand: separately loaded files went missing for apps left open during a site update, which blanked the page.
