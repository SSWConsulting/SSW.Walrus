// Tailwind config aligned to the SSW Design System tokens
// (values from @sswconsulting/design-system). ssw-* scales kept for the
// generated content, brand reds nudged to the DS primary #CD4242.
//
// build-dashboard.py compiles the dashboard's CSS with this file (Tailwind CLI, content = the
// rendered page), so the browser builds nothing. When the CLI is not installed it falls back to
// the Tailwind Play CDN and inlines this file as `tailwind.config`, so keep it a plain object:
// no require(), no functions.
module.exports = {
    theme: {
        extend: {
            colors: {
                // DS semantic tokens
                primary: { DEFAULT: '#CD4242', foreground: '#FFFFFF' },
                secondary: { DEFAULT: '#333333', foreground: '#FFFFFF' },
                success: '#067957',
                warning: '#8F6C19',
                destructive: '#DC2828',
                info: '#4E19A9',
                // SSW Primary Red (DS primary #CD4242)
                'ssw-red': {
                    DEFAULT: '#CD4242',
                    50: '#FCE9E9', 100: '#F8D4D4', 200: '#F1A9A9', 300: '#E97D7D',
                    400: '#E25252', 500: '#CD4242', 600: '#A33636', 700: '#7A2828',
                    800: '#521B1B', 900: '#290D0D'
                },
                // SSW Charcoal (DS secondary #333333)
                'ssw-charcoal': {
                    DEFAULT: '#333333',
                    50: '#F5F5F5', 100: '#E8E8E8', 200: '#D1D1D1', 300: '#B0B0B0',
                    400: '#888888', 500: '#666666', 600: '#4D4D4D', 700: '#333333',
                    800: '#1A1A1A', 900: '#0D0D0D'
                },
                'ssw-gray': {
                    50: '#FAFAFA', 100: '#F4F4F5', 200: '#E4E4E7', 300: '#D4D4D8',
                    400: '#A1A1AA', 500: '#71717A', 600: '#52525B', 700: '#3F3F46',
                    800: '#27272A', 900: '#18181B'
                }
            },
            fontFamily: {
                'sans': ['Inter', 'Helvetica Neue', 'Helvetica', 'sans-serif'],
                'mono': ['"IBM Plex Mono"', 'ui-monospace', 'monospace'],
            },
            borderRadius: { 'ds': '8px', 'ds-sm': '4px' },
            boxShadow: {
                'ds-raised': '0px 2px 4px 0px #00000014, 0px 4px 8px 0px #0000000a',
                'ds-overlay': '0px 8px 8px 0px #0000000a, 0px 20px 24px 0px #00000014',
            }
        }
    }
};
